import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildAgentMemoryConfig, getAgentIdentityFiles, normalizeAgentRosterEntry, scaffoldAgent } from "../agents";
import {
	STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS,
	getMissingIdentityFiles,
	hasValidIdentity,
	loadIdentityMode,
	readStaticIdentity,
	resolvePromptSubmitTimeoutMs,
	resolveSessionStartTimeoutFromEnv,
	resolveSessionStartTimeoutMs,
	resolveStartupIdentityFiles,
	resolveSpecialIdentityFiles,
} from "../identity";
import { IDENTITY_PRESETS } from "../identity-spec";
import { editYamlConfigFile, parseRuntimeYaml, parseSimpleYaml, parseYamlDocument } from "../yaml";

const TMP = join(tmpdir(), `signet-identity-test-${Date.now()}`);
const ORIGINAL_HOME = process.env.HOME;
const ORIGINAL_HERMES_REPO = process.env.HERMES_REPO;
const ORIGINAL_HERMES_HOME = process.env.HERMES_HOME;
const ORIGINAL_KIMI_SHARE_DIR = process.env.KIMI_SHARE_DIR;
const ORIGINAL_KIMI_CODE_HOME = process.env.KIMI_CODE_HOME;

beforeEach(() => mkdirSync(TMP, { recursive: true }));
afterEach(() => {
	if (ORIGINAL_HOME === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = ORIGINAL_HOME;
	}
	if (ORIGINAL_HERMES_REPO === undefined) {
		delete process.env.HERMES_REPO;
	} else {
		process.env.HERMES_REPO = ORIGINAL_HERMES_REPO;
	}
	if (ORIGINAL_HERMES_HOME === undefined) {
		delete process.env.HERMES_HOME;
	} else {
		process.env.HERMES_HOME = ORIGINAL_HERMES_HOME;
	}
	if (ORIGINAL_KIMI_SHARE_DIR === undefined) {
		delete process.env.KIMI_SHARE_DIR;
	} else {
		process.env.KIMI_SHARE_DIR = ORIGINAL_KIMI_SHARE_DIR;
	}
	if (ORIGINAL_KIMI_CODE_HOME === undefined) {
		delete process.env.KIMI_CODE_HOME;
	} else {
		process.env.KIMI_CODE_HOME = ORIGINAL_KIMI_CODE_HOME;
	}
	rmSync(TMP, { recursive: true, force: true });
});

describe("readStaticIdentity", () => {
	test("returns null when dir does not exist", () => {
		expect(readStaticIdentity("/nonexistent/path")).toBeNull();
	});

	test("returns null when dir is empty", () => {
		expect(readStaticIdentity(TMP)).toBeNull();
	});

	test("reads available identity files with headers", () => {
		writeFileSync(join(TMP, "AGENTS.md"), "agent rules here");
		writeFileSync(join(TMP, "SOUL.md"), "soul content");

		const result = readStaticIdentity(TMP);
		expect(result).not.toBeNull();
		expect(result).toContain("[signet: daemon offline");
		expect(result).toContain("## Agent Instructions");
		expect(result).toContain("agent rules here");
		expect(result).toContain("## Soul");
		expect(result).toContain("soul content");
	});

	test("allows callers to override the degraded status line", () => {
		writeFileSync(join(TMP, "AGENTS.md"), "agent rules here");

		const result = readStaticIdentity(TMP, STATIC_IDENTITY_SESSION_START_TIMEOUT_STATUS);
		expect(result).not.toBeNull();
		expect(result).toContain("[signet: daemon session-start timed out");
		expect(result).not.toContain("[signet: daemon offline");
	});

	test("handles partial file availability", () => {
		writeFileSync(join(TMP, "USER.md"), "user prefs");

		const result = readStaticIdentity(TMP);
		expect(result).not.toBeNull();
		expect(result).toContain("## About Your User");
		expect(result).toContain("user prefs");
		expect(result).not.toContain("## Agent Instructions");
		expect(result).not.toContain("## Soul");
	});

	test("truncates files exceeding budget", () => {
		const large = "x".repeat(3000);
		writeFileSync(join(TMP, "IDENTITY.md"), large);

		const result = readStaticIdentity(TMP);
		expect(result).not.toBeNull();
		expect(result).toContain("[truncated]");
		expect(result).toContain("x".repeat(2000));
		expect(result).not.toContain("x".repeat(2001));
	});

	test("skips empty files", () => {
		writeFileSync(join(TMP, "AGENTS.md"), "real content");
		writeFileSync(join(TMP, "SOUL.md"), "   ");

		const result = readStaticIdentity(TMP);
		expect(result).not.toBeNull();
		expect(result).toContain("## Agent Instructions");
		expect(result).not.toContain("## Soul");
	});

	test("reads all five legacy identity files", () => {
		writeFileSync(join(TMP, "AGENTS.md"), "agents");
		writeFileSync(join(TMP, "SOUL.md"), "soul");
		writeFileSync(join(TMP, "IDENTITY.md"), "identity");
		writeFileSync(join(TMP, "USER.md"), "user");
		writeFileSync(join(TMP, "MEMORY.md"), "memory");

		const result = readStaticIdentity(TMP);
		expect(result).not.toBeNull();
		expect(result).toContain("## Agent Instructions");
		expect(result).toContain("## Soul");
		expect(result).toContain("## Identity");
		expect(result).toContain("## About Your User");
		expect(result).toContain("## Working Memory");
	});

	test("minimal preset ignores a retired dreaming special entry", () => {
		writeFileSync(
			join(TMP, "agent.yaml"),
			"identity:\n  preset: minimal\n  startup:\n    load:\n      - path: AGENTS.md\n        role: operating_instructions\n        budget: 12000\n  special:\n    - path: DREAMING.md\n      kind: dreaming\n      role: dreaming_prompt\n      budget: 4000\n",
		);
		writeFileSync(join(TMP, "AGENTS.md"), "agents");
		writeFileSync(join(TMP, "DREAMING.md"), "dreaming");
		writeFileSync(join(TMP, "SOUL.md"), "soul");

		expect(resolveStartupIdentityFiles(TMP).map((entry) => entry.path)).toEqual(["AGENTS.md"]);
		expect(resolveSpecialIdentityFiles(TMP, "dreaming" as never)).toEqual([]);
		const result = readStaticIdentity(TMP);
		expect(result).toContain("agents");
		expect(result).not.toContain("dreaming");
		expect(result).not.toContain("soul");
	});

	test("identity mode off disables startup identity fallback", () => {
		writeFileSync(
			join(TMP, "agent.yaml"),
			"capabilities:\n  identity:\n    mode: off\nidentity:\n  preset: minimal\n  startup:\n    load:\n      - path: AGENTS.md\n        role: operating_instructions\n",
		);
		writeFileSync(join(TMP, "AGENTS.md"), "agents");

		expect(loadIdentityMode(TMP)).toBe("off");
		expect(resolveStartupIdentityFiles(TMP)).toEqual([]);
		expect(readStaticIdentity(TMP)).toBeNull();
	});

	test("legacy passthrough mode reads existing startup identity without managing it", () => {
		writeFileSync(
			join(TMP, "agent.yaml"),
			"capabilities:\n  identity:\n    mode: passthrough\nidentity:\n  preset: minimal\n  startup:\n    load:\n      - path: AGENTS.md\n        role: operating_instructions\n",
		);
		writeFileSync(join(TMP, "AGENTS.md"), "agents");

		expect(loadIdentityMode(TMP)).toBe("passthrough");
		expect(resolveStartupIdentityFiles(TMP).map((entry) => entry.path)).toEqual(["AGENTS.md"]);
		expect(readStaticIdentity(TMP)).toContain("agents");
	});

	test("respects configured startup identity file order", () => {
		writeFileSync(
			join(TMP, "agent.yaml"),
			"identity:\n  preset: custom\n  startup:\n    load:\n      - path: USER.md\n        role: user_profile\n        budget: 6000\n      - path: AGENTS.md\n        role: operating_instructions\n        budget: 12000\n",
		);
		writeFileSync(join(TMP, "AGENTS.md"), "agents");
		writeFileSync(join(TMP, "USER.md"), "user");

		const result = readStaticIdentity(TMP) ?? "";
		expect(result.indexOf("## About Your User")).toBeLessThan(result.indexOf("## Agent Instructions"));
	});
});

test("presets have no dreaming special entry", () => {
	for (const preset of Object.values(IDENTITY_PRESETS)) {
		expect(preset.special.some((entry) => (entry.kind as string) === "dreaming")).toBe(false);
	}
});

describe("managed identity health", () => {
	test("minimal preset does not require identity files that setup intentionally omits", () => {
		writeFileSync(join(TMP, "agent.yaml"), "identity:\n  preset: minimal\n");
		writeFileSync(join(TMP, "AGENTS.md"), "agents");
		writeFileSync(join(TMP, "DREAMING.md"), "dreaming");

		expect(hasValidIdentity(TMP)).toBe(true);
		expect(getMissingIdentityFiles(TMP)).toEqual([]);
	});

	test("reports only configured startup files when managed identity is incomplete", () => {
		writeFileSync(
			join(TMP, "agent.yaml"),
			"identity:\n  preset: custom\n  startup:\n    load:\n      - path: AGENTS.md\n      - path: USER.md\n",
		);
		writeFileSync(join(TMP, "AGENTS.md"), "agents");

		expect(hasValidIdentity(TMP)).toBe(false);
		expect(getMissingIdentityFiles(TMP)).toEqual(["USER.md"]);
	});
});

describe("parseSimpleYaml", () => {
	test("degrades malformed YAML to an empty object", () => {
		expect(parseSimpleYaml("agent:\n  name: [unterminated")).toEqual({});
	});
});

describe("parseRuntimeYaml", () => {
	test("rejects malformed YAML and non-mapping documents", () => {
		expect(() => parseRuntimeYaml("agent: [unterminated")).toThrow("invalid YAML syntax");
		expect(() => parseRuntimeYaml("- value\n")).toThrow("top-level document must be a mapping");
	});

	test("names the kind and place of a YAML error without repeating the file (#2689)", () => {
		const file = join(TMP, "agent.yaml");
		for (const [text, problem] of [
			["agent: a\nhunter2: 1\r\nhunter2: 2\n", "duplicate key at line 3, column 1"],
			["agent:\n  key: *hunter2\n", "unresolved alias at line 2, column 8"],
			["agent:\n  key: @hunter2\n", "bad scalar start at line 2, column 8"],
			["agent:\n  key: hunter2: x\n", "block as implicit key at line 2, column 8"],
			['agent: "hunter2\n', "missing char at line 2, column 1"],
		] as const) {
			writeFileSync(file, text);
			const expected = `invalid YAML syntax: ${problem}`;
			expect(() => parseRuntimeYaml(text)).toThrow(new Error(expected));
			expect(() => parseYamlDocument(text)).toThrow(new Error(expected));
			expect(() => editYamlConfigFile(file, () => {})).toThrow(
				new Error(`${file} is not valid YAML (${expected}); fix it first`),
			);
			expect(readFileSync(file, "utf8")).toBe(text);
		}
	});

	test("rejects tagged values without emitting source content to stderr", () => {
		const yamlModule = new URL("../yaml.ts", import.meta.url).href;
		const secret = "config-redaction-sentinel";
		const result = spawnSync(
			process.execPath,
			[
				"-e",
				`import(${JSON.stringify(yamlModule)}).then(({ parseRuntimeYaml }) => {
					try {
						parseRuntimeYaml("auth:\\n  mode: !unexpected ${secret}\\n");
						process.exitCode = 2;
					} catch (error) {
						if (!(error instanceof Error) || error.message !== "invalid YAML syntax: tag resolve failed at line 2, column 9") process.exitCode = 3;
					}
				});`,
			],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stderr).not.toContain(secret);
	});
});

describe("agent roster helpers", () => {
	test("resolves agent-local identity files before root fallbacks", () => {
		mkdirSync(join(TMP, "agents", "dot"), { recursive: true });
		writeFileSync(join(TMP, "AGENTS.md"), "root agents");
		writeFileSync(join(TMP, "USER.md"), "root user");
		writeFileSync(join(TMP, "agents", "dot", "AGENTS.md"), "dot agents");
		writeFileSync(join(TMP, "agents", "dot", "IDENTITY.md"), "dot identity");

		expect(getAgentIdentityFiles("dot", TMP)).toMatchObject({
			"AGENTS.md": join(TMP, "agents", "dot", "AGENTS.md"),
			"IDENTITY.md": join(TMP, "agents", "dot", "IDENTITY.md"),
			"USER.md": join(TMP, "USER.md"),
		});
	});

	test("scaffolds only SOUL.md and IDENTITY.md for named agents", () => {
		scaffoldAgent("dot", TMP);
		const agentDir = join(TMP, "agents", "dot");

		expect(existsSync(join(agentDir, "SOUL.md"))).toBe(true);
		expect(existsSync(join(agentDir, "IDENTITY.md"))).toBe(true);
		expect(existsSync(join(agentDir, "AGENTS.md"))).toBe(false);
		expect(existsSync(join(agentDir, "MEMORY.md"))).toBe(false);
	});

	test("normalizes canonical nested memory policies", () => {
		expect(
			normalizeAgentRosterEntry({
				name: "writer",
				memory: { read_policy: { type: "group", group: "writers" } },
			}),
		).toEqual({
			name: "writer",
			readPolicy: "group",
			policyGroup: "writers",
		});
	});

	test("normalizes legacy flat roster policies for backward compatibility", () => {
		expect(normalizeAgentRosterEntry({ name: "writer", read_policy: "shared", policy_group: "ignored" })).toEqual({
			name: "writer",
			readPolicy: "shared",
			policyGroup: null,
		});
	});

	test("normalizes legacy flat roster group policies for backward compatibility", () => {
		expect(normalizeAgentRosterEntry({ name: "writer", read_policy: "group", policy_group: "writers" })).toEqual({
			name: "writer",
			readPolicy: "group",
			policyGroup: "writers",
		});
	});

	test("preserves legacy flat group policy inside a memory block", () => {
		expect(
			normalizeAgentRosterEntry({ name: "writer", memory: { read_policy: "group", policy_group: "writers" } }),
		).toEqual({
			name: "writer",
			readPolicy: "group",
			policyGroup: "writers",
		});
	});

	test("builds canonical nested memory config for group policies", () => {
		expect(buildAgentMemoryConfig("group", "writers")).toEqual({
			read_policy: { type: "group", group: "writers" },
		});
	});

	test("fails closed to isolated when group policy is missing its group", () => {
		expect(buildAgentMemoryConfig("group", null)).toEqual({
			read_policy: "isolated",
		});
	});
});

describe("resolveSessionStartTimeoutMs", () => {
	test("returns the default when unset or invalid", () => {
		expect(resolveSessionStartTimeoutMs()).toBe(15000);
		expect(resolveSessionStartTimeoutMs("oops")).toBe(15000);
		expect(resolveSessionStartTimeoutMs("250")).toBe(15000);
	});

	test("clamps high values and preserves valid ones", () => {
		expect(resolveSessionStartTimeoutMs("18000")).toBe(18000);
		expect(resolveSessionStartTimeoutMs("999999")).toBe(120000);
	});
});

describe("resolveSessionStartTimeoutFromEnv", () => {
	test("prefers SIGNET_SESSION_START_TIMEOUT over SIGNET_FETCH_TIMEOUT", () => {
		expect(
			resolveSessionStartTimeoutFromEnv({ SIGNET_SESSION_START_TIMEOUT: "20000", SIGNET_FETCH_TIMEOUT: "60000" }),
		).toBe(20000);
	});

	test("falls back to SIGNET_FETCH_TIMEOUT when the session-start value is unset or blank", () => {
		expect(resolveSessionStartTimeoutFromEnv({ SIGNET_FETCH_TIMEOUT: "60000" })).toBe(60000);
		expect(
			resolveSessionStartTimeoutFromEnv({ SIGNET_SESSION_START_TIMEOUT: "   ", SIGNET_FETCH_TIMEOUT: " 60000 " }),
		).toBe(60000);
	});

	test("returns the default when both are unset or blank", () => {
		expect(resolveSessionStartTimeoutFromEnv({})).toBe(15000);
		expect(resolveSessionStartTimeoutFromEnv({ SIGNET_SESSION_START_TIMEOUT: "", SIGNET_FETCH_TIMEOUT: " " })).toBe(
			15000,
		);
	});
});

describe("resolvePromptSubmitTimeoutMs", () => {
	test("returns the default when unset or invalid", () => {
		expect(resolvePromptSubmitTimeoutMs()).toBe(5000);
		expect(resolvePromptSubmitTimeoutMs("oops")).toBe(5000);
		expect(resolvePromptSubmitTimeoutMs("NaN")).toBe(5000);
		expect(resolvePromptSubmitTimeoutMs("0")).toBe(5000);
		expect(resolvePromptSubmitTimeoutMs("-100")).toBe(5000);
		expect(resolvePromptSubmitTimeoutMs("250")).toBe(5000);
	});

	test("clamps high values and preserves valid ones", () => {
		expect(resolvePromptSubmitTimeoutMs("6000")).toBe(6000);
		expect(resolvePromptSubmitTimeoutMs("999999")).toBe(120000);
		expect(resolvePromptSubmitTimeoutMs(String(Number.MAX_SAFE_INTEGER))).toBe(120000);
	});
});
