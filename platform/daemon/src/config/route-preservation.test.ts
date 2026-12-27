import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CURRENT_CONFIG_VERSION,
	parseRoutingConfig,
	parseRuntimeYaml,
	resolveRoutingDecision,
	type RoutingConfig,
} from "@signet/core";
import { logger } from "../runtime/logging/logger";
import { loadMemoryConfig } from "./memory-config";
import { migrateAgentConfig } from "./migration";

let dir = "";
let warnings: string[] = [];
let warn = spyOn(logger, "warn");

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "signet-route-preservation-"));
	warnings = [];
	warn = spyOn(logger, "warn").mockImplementation((_category, message, details) => {
		warnings.push(`${message} ${JSON.stringify(details)}`);
	});
});

afterEach(() => {
	warn.mockRestore();
	rmSync(dir, { recursive: true, force: true });
});

async function migrate(text: string): Promise<string> {
	const file = join(dir, "agent.yaml");
	writeFileSync(file, text);
	await migrateAgentConfig(dir);
	const after = readFileSync(file, "utf8");
	await migrateAgentConfig(dir);
	expect(readFileSync(file, "utf8")).toBe(after);
	return after;
}

function routing(text: string) {
	const parsed = parseRoutingConfig(parseRuntimeYaml(text));
	if (!parsed.ok) throw new Error(parsed.error.message);
	return parsed.value;
}

function inference(text: string): unknown {
	return parseRuntimeYaml(text).inference;
}

function stamp(version: number | null): string {
	return version === null ? "" : `configVersion: ${version}\n`;
}

const FLAT = "memory:\n  pipelineV2:\n    extractionProvider: ollama\n    extractionModel: old-model\n";
const NESTED = "memory:\n  pipelineV2:\n    extraction:\n      provider: openrouter\n      model: old-model\n";
const MINE = "    mine:\n      executor: ollama\n      models:\n        default:\n          model: my-model\n";
const POLICIES = "  policies:\n    operator:\n      mode: strict\n      defaultTargets: [mine/default]\n";

const ROUTES = {
	"a policy binding": `inference:\n  targets:\n${MINE}${POLICIES}  workloads:\n    memoryExtraction: { policy: operator }\n`,
	"a snake_case policy binding": `inference:\n  targets:\n${MINE}${POLICIES}  workloads:\n    memory_extraction:\n      policy: operator\n`,
	"a target under providers": `inference:\n  providers:\n${MINE}  workloads:\n    memoryExtraction:\n      target: mine/default\n`,
	"a snake_case target under providers": `inference:\n  providers:\n${MINE}  workloads:\n    memory_extraction:\n      target: mine/default\n`,
	"a task class binding": `inference:\n  targets:\n${MINE}  task_classes:\n    background:\n      preferred_targets: [mine/default]\n  workloads:\n    memoryExtraction:\n      task_class: background\n`,
	"a binding through a YAML alias": `inference:\n  targets:\n${MINE}  workloads:\n    interactive: &route\n      target: mine/default\n    memoryExtraction: *route\n`,
	"a target the generator would name the same": `inference:\n  targets:\n${MINE.replace("mine", "legacy-extraction")}${POLICIES.replace("mine", "legacy-extraction")}  workloads:\n    memoryExtraction: { policy: operator }\n`,
};

describe("routes the user configured (#2669)", () => {
	for (const [name, block] of Object.entries(ROUTES)) {
		it(`keeps ${name}`, async () => {
			for (const legacy of [FLAT, NESTED]) {
				for (const version of [null, 1, 2, 3, 4]) {
					const before = `${stamp(version)}${legacy}${block}`;
					const after = await migrate(before);
					expect(inference(after)).toEqual(inference(before));
					expect(routing(after)).toEqual(routing(before));
					expect(after).not.toContain("old-model");
					expect(() => loadMemoryConfig(dir)).not.toThrow();
				}
			}
		});
	}

	it("keeps routing written at the top level of the file", async () => {
		const block = ROUTES["a policy binding"].replace("inference:\n", "").replaceAll(/^ {2}/gm, "");
		const after = await migrate(`${FLAT}${block}`);
		expect(routing(after)).toEqual(routing(block));
	});

	it("adds the legacy route beside taken names instead of replacing them", async () => {
		const taken = `inference:\n  accounts:\n    legacy-openrouter:\n      kind: api\n      providerFamily: openrouter\n      credentialRef: MY_KEY\n  targets:\n${MINE.replace("mine", "legacy-extraction")}`;
		const config = routing(await migrate(`${NESTED}${taken}`));
		expect(config.accounts["legacy-openrouter"]?.credentialRef).toBe("MY_KEY");
		expect(config.targets["legacy-extraction"]?.models.default?.model).toBe("my-model");
		expect(config.accounts["legacy-openrouter-2"]?.credentialRef).toBe("OPENROUTER_API_KEY");
		expect(config.targets["legacy-extraction-2"]).toMatchObject({
			account: "legacy-openrouter-2",
			models: { default: { model: "old-model" } },
		});
		expect(config.workloads?.memoryExtraction).toEqual({ target: "legacy-extraction-2/default" });
	});

	it("fills an empty inference section and keeps the notes in it", async () => {
		const after = await migrate(`inference:\n  # my notes\n${FLAT}`);
		expect(after).toContain("# my notes");
		expect(routing(after).targets["legacy-extraction"]?.models.default?.model).toBe("old-model");
	});

	it("leaves an inference section it cannot extend unchanged and says so", async () => {
		const block = `shared: &targets\n${MINE.replaceAll(/^ {2}/gm, "")}inference:\n  targets: *targets\n`;
		const after = await migrate(`${FLAT}${block}`);
		expect(routing(after)).toEqual(routing(block));
		expect(warnings.join("\n")).toContain("inference.workloads.memoryExtraction");
	});
});

const WORKING = `inference:\n  targets:\n${MINE}  policies:\n    normal:\n      mode: automatic\n      defaultTargets: [mine/default]\n  defaultPolicy: normal\n  workloads:\n    interactive:\n      target: mine/default\n`;

const OPERATOR = `policies:
  operator:
    allow: [mine/default]
    default_targets: [mine/default]
    task_targets: { memory_extraction: [mine/default] }
`;
const TOP_MINE = `targets:\n${MINE.replaceAll(/^ {2}/gm, "")}`;
const indent = (text: string): string => text.replaceAll(/^(?=.)/gm, "  ");
const SAVED = `saved: &saved
  targets:
${MINE}  accounts:
    own: { kind: api, providerFamily: openrouter, credentialRef: MY_KEY }
  workloads:
    interactive: { target: mine/default }
`;

const ROUTING_FILES: Readonly<Record<string, { readonly text: string; readonly takesLegacyRoute?: true }>> = {
	"no routing at all": { text: "custom: 1\n", takesLegacyRoute: true },
	"an agent roster at the top level": { text: "agents:\n  roster:\n    - name: ada\n", takesLegacyRoute: true },
	"plain targets": { text: `inference:\n  targets:\n${MINE}`, takesLegacyRoute: true },
	"a default workload": {
		text: `inference:\n  targets:\n${MINE}  workloads:\n    default: { target: mine/default }\n`,
		takesLegacyRoute: true,
	},
	"an account and another workload": {
		text: `inference:\n  accounts:\n    own: { kind: api, providerFamily: openrouter }\n  targets:\n${MINE}  workloads:\n    interactive: { target: mine/default }\n`,
		takesLegacyRoute: true,
	},
	"targets under providers": { text: `inference:\n  providers:\n${MINE}` },
	"a merged section": { text: `%YAML 1.1\n---\n${SAVED}inference: { <<: *saved }\n` },
	"merged targets": { text: `%YAML 1.1\n---\n${SAVED}inference:\n  <<: *saved\n  accounts: {}\n` },
	"an aliased section": { text: `${SAVED}inference: *saved\n` },
	"aliased targets": { text: `shared: &shared\n${MINE.replaceAll(/^ {2}/gm, "")}inference:\n  targets: *shared\n` },
	"top-level targets": { text: TOP_MINE },
	"a disabled top level": {
		text: `enabled: false\naccounts:\n  own: { kind: api, providerFamily: openrouter }\ntask_classes:\n  memory_extraction: { reasoning: high }\n`,
	},
	"only a top-level switch": { text: "enabled: false\n" },
	"disabled routing": { text: `inference:\n  enabled: false\n  targets:\n${MINE}` },
	"a policy": { text: `inference:\n  targets:\n${MINE}${indent(OPERATOR)}` },
	"a default policy": { text: `inference:\n  targets:\n${MINE}${indent(OPERATOR)}  default_policy: operator\n` },
	"a policy and a task class": {
		text: `inference:\n  targets:\n${MINE}${indent(OPERATOR)}  task_classes:\n    memory_extraction: { preferred_targets: [mine/default] }\n`,
	},
	"a task class": {
		text: `inference:\n  targets:\n${MINE}  taskClasses:\n    memory_extraction: { preferredTargets: [mine/default] }\n`,
	},
	"an agent entry": {
		text: `inference:\n  targets:\n${MINE}  agents:\n    ada: { pinned_targets: { default: mine/default } }\n`,
	},
	...Object.fromEntries(Object.entries(ROUTES).map(([name, text]) => [name, { text }])),
};

function withLegacyRoute(before: RoutingConfig): unknown {
	const ref = "legacy-extraction/default";
	const refs = [...Object.keys(before.targets).map((name) => `${name}/default`), ref];
	return {
		...before,
		enabled: true,
		defaultPolicy: "default",
		targets: {
			...before.targets,
			"legacy-extraction": expect.objectContaining({
				executor: "ollama",
				models: { default: expect.objectContaining({ model: "old-model" }) },
			}),
		},
		policies: { default: { mode: "automatic", defaultTargets: refs, fallbackTargets: refs } },
		workloads: { ...before.workloads, memoryExtraction: { target: ref } },
	};
}

describe("the router sees the same routing after the upgrade (#2669)", () => {
	for (const [name, { text, takesLegacyRoute }] of Object.entries(ROUTING_FILES)) {
		it(`with ${name}`, async () => {
			for (const legacy of ["", FLAT, FLAT.replace("ollama", "groq")]) {
				for (const version of [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
					warnings = [];
					const own = `${stamp(version)}${legacy}`;
					const before = text.includes("---\n") ? text.replace("---\n", `---\n${own}`) : `${own}${text}`;
					const after = routing(await migrate(before));
					const converts = legacy === FLAT && takesLegacyRoute === true && (version ?? 0) < 5;
					expect(after).toEqual(converts ? withLegacyRoute(routing(before)) : routing(before));
					const silent = legacy === "" || converts || routing(before).workloads?.memoryExtraction !== undefined;
					if (version === null || version < 9) expect(warnings).toHaveLength(silent ? 0 : 1);
					expect(warnings.join("\n")).not.toContain("groq");
				}
			}
		});
	}

	it("still picks the user's target where a policy decides", async () => {
		const { text } = ROUTING_FILES["a policy and a task class"];
		const config = routing(await migrate(`${stamp(4)}${FLAT}${text}`));
		for (const operation of ["memory_extraction", "interactive", "repair", "aggregate_recall"] as const) {
			const decision = resolveRoutingDecision(
				config,
				{ operation },
				{
					targets: {
						"mine/default": { available: true, health: "healthy", circuitOpen: false, accountState: "ready" },
					},
				},
			);
			expect(decision).toMatchObject({ ok: true, value: { targetRef: "mine/default" } });
		}
	});

	it("leaves routing alone when it cannot read it", async () => {
		const block = "inference:\n  targets: []\n";
		expect(inference(await migrate(`${stamp(4)}${FLAT}${block}`))).toEqual(inference(block));
		expect(warnings.join("\n")).toContain("existing routing is invalid");
	});
});

describe("retired session synthesis routing", () => {
	const synthesis = MINE.replace("mine", "legacy-synthesis");
	const pin = "    sessionSynthesis:\n      target: legacy-synthesis/default\n";

	it("goes when nothing else uses it", async () => {
		const after = await migrate(
			`${stamp(5)}inference:\n  targets:\n${MINE}${synthesis}  workloads:\n${pin}  taskClasses:\n    session_synthesis: { reasoning: low }\n`,
		);
		expect(inference(after)).toEqual({
			...Object(inference(`inference:\n  targets:\n${MINE}`)),
			workloads: {},
			taskClasses: {},
		});
		expect(warnings).toEqual([]);
	});

	for (const [name, block] of Object.entries({
		"a workload": `  targets:\n${MINE}${synthesis}  workloads:\n${pin}    memoryExtraction: { target: legacy-synthesis/default }\n`,
		"a policy": `  targets:\n${MINE}${synthesis}  policies:\n    operator: { defaultTargets: [legacy-synthesis/default] }\n  workloads:\n${pin}`,
		"an agent": `  targets:\n${MINE}${synthesis}  agents:\n    ada: { pinnedTargets: { default: legacy-synthesis/default } }\n`,
		"the task class of a workload": `  targets:\n${MINE}  taskClasses:\n    session_synthesis: { reasoning: high }\n  workloads:\n    interactive: { taskClass: session_synthesis }\n`,
		"no other target": `  targets:\n${synthesis}  workloads:\n${pin}`,
	})) {
		it(`stays when it is used by ${name}`, async () => {
			const before = `${stamp(5)}inference:\n${block}`;
			expect(routing(await migrate(before))).toEqual(routing(before));
			expect(inference(await migrate(before))).toEqual(inference(before));
			expect(warnings.join("\n")).toContain("session synthesis routing was left as it was");
		});
	}
});

describe("a legacy provider without a usable model (#2653)", () => {
	for (const legacy of [
		"extraction:\n      provider: ollama",
		"extraction:\n      provider: openrouter\n      model:",
		'extraction:\n      provider: anthropic\n      model: "  "',
		"extraction:\n      provider: claude-code",
		"extraction:\n      provider: acpx\n      model: gpt-5",
		"extraction:\n      endpoint: http://127.0.0.1:9999",
		"extractionProvider: ollama",
		"extractionProvider: ollama\n    extraction:\n      provider: openrouter\n      model: remote-model",
	]) {
		it(`creates nothing for ${JSON.stringify(legacy)} and names what to configure`, async () => {
			const after = await migrate(`memory:\n  pipelineV2:\n    ${legacy}\n${WORKING}`);
			expect(inference(after)).toEqual(inference(WORKING));
			expect(routing(after)).toEqual(routing(WORKING));
			expect(() => loadMemoryConfig(dir)).not.toThrow();
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("inference.targets");
			expect(warnings[0]).toContain("inference.workloads.memoryExtraction");
		});
	}

	it("uses the complete nested route when the flat keys only add an endpoint", async () => {
		const config = routing(
			await migrate(
				"memory:\n  pipelineV2:\n    extractionEndpoint: http://10.0.0.2:11434\n    extraction:\n      provider: ollama\n      model: qwen\n",
			),
		);
		expect(config.targets["legacy-extraction"]).toMatchObject({
			executor: "ollama",
			endpoint: "http://10.0.0.2:11434",
			models: { default: { model: "qwen" } },
		});
	});
});

const EMPTY = {
	ollama: "      executor: ollama\n",
	"ollama with an endpoint": "      executor: ollama\n      endpoint: http://127.0.0.1:11434\n",
	openrouter: "      executor: openrouter\n      account: legacy-openrouter\n",
	"claude-code": "      executor: acpx\n      acpx:\n        agent: claude\n",
	"claude-code from version 4": "      executor: claude-code\n",
	"an unknown provider from version 4": "      executor: groq\n",
	"an endpoint with spaces": '      executor: ollama\n      endpoint: " http://localhost:8000 "\n',
	"an empty endpoint from version 4": '      executor: ollama\n      endpoint: ""\n',
};
const EMPTY_MODEL = '      models:\n        default:\n          model: ""\n          reasoning: medium\n';
const PIN = "    memoryExtraction:\n      target: legacy-extraction/default\n";

function generated(target: string, pin = PIN, extra = ""): string {
	return `# my config\nagent:\n  name: Ada   # me\ninference:\n  # my targets\n  targets:\n${MINE}    legacy-extraction:\n${target}  accounts: {}\n${extra}  workloads:\n    interactive:\n      target: mine/default\n${pin}`;
}

describe("the empty target an earlier upgrade wrote (#2653)", () => {
	for (const [name, target] of Object.entries(EMPTY)) {
		it(`is removed with its route for ${name}`, async () => {
			for (const version of [5, 6, 7, 8, 9, 10]) {
				const after = await migrate(`${stamp(version)}${generated(`${target}${EMPTY_MODEL}`)}`);
				const config = routing(after);
				expect(Object.keys(config.targets)).toEqual(["mine"]);
				expect(config.workloads).toEqual({ interactive: { target: "mine/default" } });
				expect(after).toBe(
					`${stamp(CURRENT_CONFIG_VERSION)}# my config\nagent:\n  name: Ada # me\ninference:\n  # my targets\n  targets:\n${MINE}  accounts: {}\n  workloads:\n    interactive:\n      target: mine/default\n`,
				);
			}
			expect(warnings.join("\n")).toContain("Removed a generated memory extraction target");
		});
	}

	it("is removed when the model is only spaces", async () => {
		const after = await migrate(`${stamp(10)}${generated(`${EMPTY.ollama}${EMPTY_MODEL.replace('""', '"  "')}`)}`);
		expect(Object.keys(routing(after).targets)).toEqual(["mine"]);
	});

	it("is removed together with the empty synthesis target version 4 wrote", async () => {
		const pair = (name: string): string => `    ${name}:\n${EMPTY.ollama}${EMPTY_MODEL}`;
		const after = await migrate(
			`${stamp(4)}inference:\n  targets:\n${pair("legacy-extraction")}${pair("legacy-synthesis")}  workloads:\n${PIN}    sessionSynthesis:\n      target: legacy-synthesis/default\n`,
		);
		expect(routing(after).targets).toEqual({});
		expect(after).not.toContain("legacy-");
	});

	for (const [name, text] of Object.entries({
		"shared by an anchor": `shared: &shared\n  other: 1\n${generated(`${EMPTY.ollama}${EMPTY_MODEL}`).replace("  targets:", "  targets: &all")}other: *all\n`,
		"tagged by hand": generated(`${EMPTY.ollama.replace("ollama", "!!str ollama")}${EMPTY_MODEL}`),
		"inherited by a merge": `%YAML 1.1\n---\nsaved: &saved\n  legacy-extraction:\n${EMPTY.ollama}${EMPTY_MODEL}inference:\n  targets: { <<: *saved }\n  workloads:\n${PIN}`,
		"next to another invalid target": generated(`${EMPTY.ollama}${EMPTY_MODEL}`).replace(
			"model: my-model",
			'model: ""',
		),
	})) {
		it(`stays untouched and is reported when ${name}`, async () => {
			const before = text.includes("---\n") ? text.replace("---\n", "---\nconfigVersion: 10\n") : `${stamp(10)}${text}`;
			expect(await migrate(before)).toBe(
				before.replace("configVersion: 10", `configVersion: ${CURRENT_CONFIG_VERSION}`),
			);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("inference section is invalid");
		});
	}

	it("stops hiding targets under providers", async () => {
		const after = await migrate(
			`configVersion: 10\ninference:\n  providers:\n${MINE}  targets:\n    legacy-extraction:\n${EMPTY.ollama}${EMPTY_MODEL}  workloads:\n    memory_extraction:\n      target: mine/default\n${PIN}`,
		);
		expect(Object.keys(routing(after).targets)).toEqual(["mine"]);
		expect(routing(after).workloads?.memoryExtraction).toEqual({ target: "mine/default" });
	});

	const edited = {
		"a label": generated(`${EMPTY.ollama}      privacy: local_only\n${EMPTY_MODEL}`),
		"a comment": generated(`${EMPTY.ollama}      # pick a model\n${EMPTY_MODEL}`),
		"another reasoning depth": generated(`${EMPTY.ollama}${EMPTY_MODEL.replace("medium", "high")}`),
		"another account": generated(`      executor: openrouter\n      account: mine\n${EMPTY_MODEL}`),
		"a different route": generated(
			`${EMPTY.ollama}${EMPTY_MODEL}`,
			"    memoryExtraction:\n      target: mine/default\n",
		),
		"no route": generated(`${EMPTY.ollama}${EMPTY_MODEL}`, ""),
		"a route with a policy": generated(`${EMPTY.ollama}${EMPTY_MODEL}`, `${PIN}      policy: operator\n`),
		"another reference": generated(
			`${EMPTY.ollama}${EMPTY_MODEL}`,
			PIN,
			"  policies:\n    operator:\n      defaultTargets: [legacy-extraction/default]\n",
		),
	};
	for (const [name, text] of Object.entries(edited)) {
		it(`stays untouched and is reported with ${name}`, async () => {
			expect(await migrate(`configVersion: 10\n${text}`)).toBe(`${stamp(CURRENT_CONFIG_VERSION)}${text}`);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain("inference.targets.legacy-extraction");
		});
	}

	it("stays silent about a legacy target that works", async () => {
		const text = generated(`${EMPTY.ollama}${EMPTY_MODEL.replace('""', "qwen")}`);
		expect(await migrate(`configVersion: 10\n${text}`)).toBe(`${stamp(CURRENT_CONFIG_VERSION)}${text}`);
		expect(warnings).toEqual([]);
	});
});

describe("the whole version ladder", () => {
	const OLD = `# Signet configuration
agent:
  name: "Ada"  # quoted on purpose
harnesses:
- claude-code
- codex

# memory section
memory:
  pipelineV2:
    enabled: true
    # legacy routing
    extractionProvider: ollama
    extractionModel: old-model
    extraction:
      timeout: 90000            # tuning
    synthesis:
      provider: anthropic
      # model: unset
    # graph section
    graph: { enabled: true }
custom:
  untouched: 'yes'   # mine
`;
	const UNOWNED = [
		"# Signet configuration",
		'name: "Ada" # quoted on purpose',
		"# memory section",
		"timeout: 90000 # tuning",
		"# graph section",
		"untouched: 'yes' # mine",
	];

	for (const version of [null, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
		it(`keeps every route and comment from ${version ?? "an unversioned file"}`, async () => {
			const legacy =
				version === null || version < 9 ? OLD : OLD.replace(/ {4}# legacy routing[\s\S]*?(?= {4}# graph)/, "");
			for (const block of Object.values(ROUTES)) {
				const before = `${stamp(version)}${legacy}${block}`;
				const after = await migrate(before);
				expect(inference(after)).toEqual(inference(before));
				expect(parseRuntimeYaml(after)).toMatchObject({
					configVersion: CURRENT_CONFIG_VERSION,
					agent: { name: "Ada" },
					harnesses: ["claude-code", "codex"],
					custom: { untouched: "yes" },
				});
				for (const line of UNOWNED) {
					if (before.replaceAll(/ +/g, " ").includes(line)) expect(after.replaceAll(/ +/g, " ")).toContain(line);
				}
				expect(() => loadMemoryConfig(dir)).not.toThrow();
			}
		});
	}

	it("changes only the version when nothing else is outdated", async () => {
		const body = `harnesses:\r\n- codex\r\n\r\n\r\ncustom: {a: 1,   b: 2}     # spacing is mine\r\n`;
		expect(await migrate(`configVersion: 10   # stamp\r\n${body}`)).toBe(
			`configVersion: ${CURRENT_CONFIG_VERSION}   # stamp\r\n${body}`,
		);
	});
});

describe("legacy settings split over two places", () => {
	const split = (nested: string): string =>
		`configVersion: 3\nmemory:\n  pipelineV2:\n    extractionProvider: ollama\n    extraction:\n      provider: ${nested}\n      model: qwen3:8b\n      endpoint: http://gpu-box.lan:11434\n`;

	it("takes the model and endpoint from the other place when both name the same provider", async () => {
		const after = await migrate(split("ollama"));
		expect(inference(after)).toMatchObject({
			targets: {
				"legacy-extraction": {
					executor: "ollama",
					endpoint: "http://gpu-box.lan:11434",
					models: { default: { model: "qwen3:8b" } },
				},
			},
			workloads: { memoryExtraction: { target: "legacy-extraction/default" } },
		});
		expect(routing(after)).toBeDefined();
	});

	it("does not switch to a different provider, and says where the old settings are", async () => {
		const before = split("openrouter");
		expect(inference(await migrate(before))).toBeUndefined();
		expect(warnings.join("\n")).toContain("in the .bak copy beside this file");
		expect(readFileSync(join(dir, "agent.yaml.v3.bak"), "utf8")).toBe(before);
	});

	for (const [name, legacy, target] of [
		[
			"only the flat place names a provider",
			"extractionProvider: ollama\n    extraction: { model: operator-model, endpoint: http://gpu:1 }",
			{ executor: "ollama", endpoint: "http://gpu:1", model: "operator-model" },
		],
		[
			"the flat model and the nested endpoint complete each other",
			"extractionProvider: ollama\n    extractionModel: flat\n    extraction: { provider: ollama, base_url: http://gpu:1 }",
			{ executor: "ollama", endpoint: "http://gpu:1", model: "flat" },
		],
		[
			"the providers differ and the flat one has a model",
			"extractionProvider: ollama\n    extractionModel: flat\n    extraction: { provider: openrouter, model: x, endpoint: https://x }",
			{ executor: "ollama", endpoint: undefined, model: "flat" },
		],
		["no provider is named", "extractionModel: flat", { executor: "llama-cpp", endpoint: undefined, model: "flat" }],
		["the flat provider is unsupported", "extractionProvider: hunter2\n    extraction: { model: x }", null],
		[
			"the flat provider is unsupported and differs",
			"extractionProvider: hunter2\n    extractionModel: y\n    extraction: { provider: ollama, model: x }",
			null,
		],
	] as const) {
		it(`converts them as one route: ${name}`, async () => {
			const after = await migrate(`${stamp(4)}memory:\n  pipelineV2:\n    ${legacy}\n`);
			const written = routing(after).targets["legacy-extraction"];
			expect(
				written && { executor: written.executor, endpoint: written.endpoint, model: written.models.default?.model },
			).toEqual(target ?? undefined);
			expect(warnings).toHaveLength(target ? 0 : 1);
			expect(warnings.join("\n")).not.toContain("hunter2");
			expect(after).not.toContain("hunter2");
			expect(() => loadMemoryConfig(dir)).not.toThrow();
		});
	}
});

describe("a file that cannot be written back (#2689)", () => {
	for (const [name, text] of Object.entries({
		"a removed anchor": `${stamp(4)}memory:\n  pipelineV2:\n    extractionModel: &hunter2 operator-model\ninference:\n  targets:\n${MINE.replace("my-model", "*hunter2")}  workloads:\n    memoryExtraction: { target: mine/default }\n`,
		"a duplicate version": `configVersion: 4\nconfigVersion: &hunter2 5\nnote: *hunter2\n`,
	})) {
		it(`stays unchanged and unnamed with ${name}`, async () => {
			const file = join(dir, "agent.yaml");
			writeFileSync(file, text);
			await expect(migrateAgentConfig(dir)).rejects.toThrow(
				new Error(`${file}: the file could not be rewritten and was left unchanged`),
			);
			expect(readFileSync(file, "utf8")).toBe(text);
			expect(readdirSync(dir)).toEqual(["agent.yaml"]);
			expect(warnings).toEqual([]);
		});
	}
});

describe("unusual files (#2669, #2653)", () => {
	it("converts a YAML 1.1 file", async () => {
		const config = routing(await migrate(`%YAML 1.1\n---\n${stamp(4)}${FLAT}`));
		expect(config.targets["legacy-extraction"]?.models.default?.model).toBe("old-model");
		expect(config.workloads?.memoryExtraction).toEqual({ target: "legacy-extraction/default" });
	});

	it("keeps an account that shares its name with a workload", async () => {
		const accounts =
			"accounts:\n  memoryExtraction:\n    kind: api\n    providerFamily: openrouter\n    credentialRef: MY_KEY\n";
		const after = routing(await migrate(`${stamp(4)}${FLAT}${accounts}`));
		expect(after.accounts.memoryExtraction?.credentialRef).toBe("MY_KEY");
	});

	it("repairs the empty target although a model has the same name", async () => {
		const before = generated(`${EMPTY.ollama}${EMPTY_MODEL}`).replace("model: my-model", "model: legacy-extraction");
		const config = routing(await migrate(`${stamp(10)}${before}`));
		expect(Object.keys(config.targets)).toEqual(["mine"]);
		expect(config.targets.mine?.models.default?.model).toBe("legacy-extraction");
	});

	it("keeps a target that hides a shared one with the same name", async () => {
		const target = (model: string): string =>
			`legacy-synthesis:\n      executor: ollama\n      models:\n        default:\n          model: ${model}\n`;
		const shared = `shared: &shared\n    ${target("older-model")}`;
		const before = `%YAML 1.1\n---\n${stamp(5)}${shared}inference:\n  targets:\n    <<: *shared\n    ${target("selected-model")}  policies:\n    auto:\n      mode: automatic\n  defaultPolicy: auto\n`;
		expect(routing(before).targets["legacy-synthesis"]?.models.default?.model).toBe("selected-model");
		expect(routing(await migrate(before))).toEqual(routing(before));
	});

	it("removes what an earlier upgrade kept for an unsupported provider", async () => {
		for (const version of [9, 10]) {
			warnings = [];
			await migrate(
				`${stamp(version)}memory:\n  pipelineV2:\n    extraction:\n      provider: groq\n      model: kept\n`,
			);
			expect(() => loadMemoryConfig(dir)).not.toThrow();
			expect(warnings).toHaveLength(1);
			expect(warnings.join("\n")).toContain("in the .bak copy beside this file");
		}
	});

	it("does not print file content through the YAML library", async () => {
		const printed = [spyOn(console, "warn"), spyOn(process, "emitWarning")].map((spy) =>
			spy.mockImplementation(() => {}),
		);
		try {
			await migrate(`${stamp(4)}${FLAT}custom:\n  ? [private-text]\n  : harmless\n`);
			expect(JSON.stringify(printed.map((spy) => spy.mock.calls))).not.toContain("private-text");
			expect(printed.flatMap((spy) => spy.mock.calls)).toHaveLength(0);
		} finally {
			for (const spy of printed) spy.mockRestore();
		}
	});
});
