import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	statSync,
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as prompts from "@inquirer/prompts";
import { connectedHarnesses } from "@signet/connector-base";
import { Command } from "commander";
import { formatYaml, parseSimpleYaml, resolveWorkspaceLayout } from "@signet/core";
import {
	SUPPORTED_HARNESSES,
	type HarnessId,
	createHarnessConnector,
	detectHarnesses,
} from "../../../../platform/daemon/src/harness/install/registry.js";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock.js";
import { registerAppCommands } from "../commands/app.js";
import { gitAddAndCommit, gitInit, isGitRepo } from "../lib/git.js";
import * as openUrl from "../lib/open-url.js";
import { registerOrganizationTarget } from "../lib/organization-target.js";
import { detectExistingSetup } from "../lib/setup-detection.js";
import { runDashboardSetupBootstrap } from "./setup-fresh.js";
import type { SetupDeps, SetupWizardOptions } from "./setup-types.js";
import { setupWizard } from "./setup.js";
import { syncTemplates } from "./sync.js";

const originalEnv = { ...process.env };
const gitPath = Bun.which("git") ?? "git";
let root = "";
let workspace = "";
let connected: string[] = [];
let started: string[] = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "setup-branches-"));
	workspace = join(root, "workspace");
	mkdirSync(workspace);
	mkdirSync(join(root, "bin"));
	symlinkSync(gitPath, join(root, "bin", "git"));
	connected = [];
	started = [];
	for (const key of ["SIGNET_DAEMON_URL", "SIGNET_PATH", "HERMES_REPO", "OPENCLAW_CONFIG_PATH", "KIMI_SHARE_DIR"])
		delete process.env[key];
	Object.assign(process.env, {
		HOME: root,
		XDG_CONFIG_HOME: join(root, ".config"),
		HERMES_HOME: join(root, ".hermes"),
		GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1",
		SIGNET_TELEMETRY_OPTOUT: "1",
		PATH: join(root, "bin"),
	});
	writeFileSync(join(root, "gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n");
	for (const method of ["log", "warn", "error"] as const) spyOn(console, method).mockImplementation(() => {});
	spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`exit ${code ?? 0}`);
	});
});

afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
	Object.assign(process.env, originalEnv);
	for (const method of ["log", "warn", "error"] as const) spyOn(console, method).mockRestore();
	spyOn(process, "exit").mockRestore();
	rmSync(root, { recursive: true, force: true });
});

function deps(overrides: Partial<SetupDeps> = {}): SetupDeps {
	return {
		AGENTS_DIR: workspace,
		DEFAULT_PORT: 4100,
		configureHarnessHooks: async (harness) => {
			connected.push(harness);
		},
		connectedHarnesses: () => connectedHarnesses(SUPPORTED_HARNESSES, (id) => createHarnessConnector(id, {})),
		copyDirRecursive: () => {},
		detectedHarnesses: detectHarnesses,
		detectExistingSetup,
		getSkillsSourceDir: () => join(root, "no-skills"),
		getTemplatesDir: () => join(import.meta.dir, "../../templates"),
		gitAddAndCommit,
		gitInit,
		isGitRepo,
		normalizeAgentPath: (path) => path,
		signetLogo: () => "",
		signetBanner: () => "",
		startDaemon: async (path = "") => {
			started.push(path);
			return true;
		},
		syncBuiltinSkills: () => ({ installed: [], updated: [], skipped: [] }),
		syncNativeEmbeddingModel: async () => ({ status: "current", message: "ready" }),
		...overrides,
	};
}

async function interactive(run: () => Promise<void>): Promise<void> {
	const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	try {
		await run();
	} finally {
		if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
		else Reflect.deleteProperty(process.stdin, "isTTY");
	}
}

const NO_PROVIDERS = { embeddingProvider: "none", extractionProvider: "none" };

function headless(options: SetupWizardOptions = {}, overrides?: Partial<SetupDeps>): Promise<void> {
	return setupWizard({ path: workspace, nonInteractive: true, ...options }, deps(overrides));
}

async function planJson(options: SetupWizardOptions = {}): Promise<string> {
	const log = spyOn(console, "log");
	const before = log.mock.calls.length;
	await setupWizard({ path: join(root, "elsewhere"), nonInteractive: true, dryRun: true, ...options }, deps());
	return String(log.mock.calls[before]?.[0]);
}

describe("a .gitignore the user already has", () => {
	const routes: Record<string, () => Promise<void>> = {
		"flags on a new workspace": () => headless(NO_PROVIDERS),
		"a plan on a new workspace": async () =>
			setupWizard({ path: workspace, json: await planJson(NO_PROVIDERS) }, deps()),
		"dashboard bootstrap": () =>
			runDashboardSetupBootstrap(workspace, { allowUnprotectedWorkspace: false, createLocalBackup: false }, deps()),
		"adopting identity files": () => {
			writeFileSync(join(workspace, "AGENTS.md"), "# Mine\n");
			return headless(NO_PROVIDERS);
		},
		sync: () =>
			syncTemplates({
				...deps(),
				agentsDir: workspace,
				connectedHarnesses: async () => [],
				detectedHarnesses: async () => [],
				syncWorkspaceSourceRepo: async () => ({
					status: "skipped",
					path: "",
					message: "",
					branch: "main",
					defaultBranch: "main",
				}),
			}),
	};
	const ignore = () => join(workspace, ".gitignore");

	for (const [name, run] of Object.entries(routes)) {
		it(`stays as it is after ${name}`, async () => {
			writeFileSync(ignore(), "secret.txt\n");
			await run();
			expect(readFileSync(ignore(), "utf8")).toBe("secret.txt\n");
		});
		it(`is not written through a dangling link by ${name}`, async () => {
			symlinkSync(join(root, "outside"), ignore());
			await run();
			expect(readlinkSync(ignore())).toBe(join(root, "outside"));
			expect(existsSync(join(root, "outside"))).toBe(false);
		});
		it(`is created when missing by ${name}`, async () => {
			await run();
			expect(lstatSync(ignore()).isFile()).toBe(true);
			expect(readFileSync(ignore(), "utf8")).toContain("# Signet workspace Git policy");
		});
	}
});

const homes: Record<HarnessId, string> = {
	"claude-code": ".claude/settings.json",
	codex: ".codex/config.toml",
	"hermes-agent": ".hermes/config.yaml",
	opencode: ".config/opencode/opencode.json",
	openclaw: ".openclaw/openclaw.json",
	gemini: ".gemini/settings.json",
	pi: ".pi/agent/settings.json",
	"oh-my-pi": ".omp/agent/settings.json",
	kimi: ".kimi/config.toml",
	"muse-code": ".config/muse/settings.json",
	forge: ".forge/.mcp.json",
};
function install(harness: HarnessId): void {
	const path = join(root, homes[harness]);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "{}\n");
}

describe("harnesses found while adopting a workspace", () => {
	const shown = (): string =>
		spyOn(console, "log")
			.mock.calls.flat()
			.map(String)
			.filter((line) => line.includes("Harnesses:"))
			.join("\n");

	for (const harness of SUPPORTED_HARNESSES) {
		it(`shows, connects and records ${harness}`, async () => {
			writeFileSync(join(workspace, "AGENTS.md"), "# Mine\n");
			install(harness);
			await headless(NO_PROVIDERS);
			expect(connected).toEqual([harness]);
			expect(shown()).toContain(`Harnesses: ${harness}`);
			expect(readFileSync(join(workspace, "agent.yaml"), "utf8")).toContain(`harnesses:\n  - ${harness}\n`);
		});
	}

	it("also connects the ones the manifest already lists", async () => {
		writeFileSync(join(workspace, "agent.yaml"), "harnesses:\n  - pi\n");
		install("kimi");
		await headless();
		expect(connected).toEqual(["kimi", "pi"]);
	});
});

const IDENTITY = "# Bob\n";
const MANIFEST = [
	"name: Original",
	"network:",
	"  mode: tailscale",
	"capabilities:",
	"  memory:",
	"    autoInject: false",
	"  secrets:",
	"    enabled: true",
	"  identity:",
	"    mode: managed",
	"embedding:",
	"  provider: native",
	"memory:",
	"  pipelineV2:",
	"    enabled: false",
	"",
].join("\n");

const branches = {
	fresh: () => {},
	adopt: () => writeFileSync(join(workspace, "IDENTITY.md"), IDENTITY),
	installed: () => {
		writeFileSync(join(workspace, "agent.yaml"), MANIFEST);
		mkdirSync(join(workspace, "memory"));
		writeFileSync(join(workspace, "memory", "memories.db"), "");
	},
} satisfies Record<string, () => void>;
type Branch = keyof typeof branches;

function files(): Record<string, string> {
	const found: Record<string, string> = {};
	for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
		if (entry.isFile())
			found[join(entry.parentPath, entry.name)] = readFileSync(join(entry.parentPath, entry.name), "utf8");
	return found;
}
const manifest = (): Record<string, unknown> => parseSimpleYaml(readFileSync(join(workspace, "agent.yaml"), "utf8"));
const shownErrors = (): string => spyOn(console, "error").mock.calls.flat().map(String).join("\n");

async function refusal(run: () => Promise<void>): Promise<string> {
	const before = files();
	const error = await run().then(
		() => "",
		(reason: unknown) => String(reason),
	);
	expect(error).not.toBe("");
	expect(files()).toEqual(before);
	expect({ connected, started }).toEqual({ connected: [], started: [] });
	return `${error}\n${shownErrors()}`;
}

describe("one plan for every branch", () => {
	const everywhere: readonly Branch[] = ["fresh", "adopt", "installed"];
	const cases: readonly {
		readonly options: () => SetupWizardOptions;
		readonly flag: string;
		readonly on: readonly Branch[];
		readonly applied: () => void;
	}[] = [
		{
			options: () => ({ name: "Changed" }),
			flag: "--name",
			on: ["fresh", "adopt"],
			applied: () => expect(manifest().agent).toMatchObject({ name: "Changed" }),
		},
		{
			options: () => ({ description: "Changed" }),
			flag: "--description",
			on: ["fresh", "adopt"],
			applied: () => expect(manifest().agent).toMatchObject({ description: "Changed" }),
		},
		{
			options: () => ({ networkMode: "tailscale" }),
			flag: "--network-mode",
			on: ["fresh", "adopt"],
			applied: () => expect(manifest().network).toEqual({ mode: "tailscale" }),
		},
		{
			options: () => ({ remoteUrl: "https://signet.example.com" }),
			flag: "--remote-url",
			on: ["fresh", "adopt"],
			applied: () => {
				expect(manifest().daemon).toEqual({ url: "https://signet.example.com" });
				expect(started).toEqual([]);
			},
		},
		{
			options: () => ({ harness: ["codex, pi"] }),
			flag: "--harness",
			on: everywhere,
			applied: () => expect(connected).toEqual(["codex", "pi"]),
		},
		{
			options: () => ({ embeddingProvider: "openai", embeddingModel: "text-embedding-3-large" }),
			flag: "--embedding-provider, --embedding-model",
			on: ["fresh", "adopt"],
			applied: () =>
				expect(manifest().embedding).toEqual({
					provider: "openai",
					model: "text-embedding-3-large",
					dimensions: 3072,
				}),
		},
		{
			options: () => ({
				extractionProvider: "openai-compatible",
				extractionModel: "local-model",
				extractionEndpoint: "http://127.0.0.1:9/v1",
			}),
			flag: "--extraction-provider, --extraction-model, --extraction-endpoint",
			on: ["fresh", "adopt"],
			applied: () =>
				expect(manifest().inference).toMatchObject({
					targets: {
						background: { endpoint: "http://127.0.0.1:9/v1", models: { default: { model: "local-model" } } },
					},
				}),
		},
		{
			options: () => ({
				extractionProvider: "ollama",
				aggregateRecallProvider: "openai-compatible",
				aggregateRecallModel: "recall-model",
				aggregateRecallEndpoint: "http://127.0.0.1:9/v1",
			}),
			flag: "--aggregate-recall-provider, --aggregate-recall-model, --aggregate-recall-endpoint",
			on: ["fresh"],
			applied: () =>
				expect(manifest().inference).toMatchObject({
					targets: {
						aggregation: { endpoint: "http://127.0.0.1:9/v1", models: { default: { model: "recall-model" } } },
					},
				}),
		},
		{
			options: () => ({ identityMode: "off" }),
			flag: "--identity-mode",
			on: everywhere,
			applied: () => expect(manifest().capabilities).toMatchObject({ identity: { mode: "off" } }),
		},
		{
			options: () => ({ identityPreset: "hermes" }),
			flag: "--identity-preset",
			on: ["fresh", "adopt"],
			applied: () => expect(manifest().identity).toMatchObject({ preset: "hermes" }),
		},
		{
			options: () => ({ disableSignetSecrets: true }),
			flag: "--disable-signet-secrets",
			on: everywhere,
			applied: () => expect(manifest().capabilities).toMatchObject({ secrets: { enabled: false } }),
		},
		{
			options: () => ({ enableDreaming: true }),
			flag: "--enable-dreaming",
			on: everywhere,
			applied: () =>
				expect(manifest().memory).toMatchObject({ dreaming: { enabled: true }, pipelineV2: { enabled: true } }),
		},
		{
			options: () => ({ agent: ["researcher:group:docs"] }),
			flag: "--agent",
			on: ["fresh"],
			applied: () => expect(readFileSync(join(workspace, "agent.yaml"), "utf8")).toContain("name: researcher"),
		},
		{
			options: () => ({ obsidianSource: [`${root}::vault`] }),
			flag: "--obsidian-source",
			on: ["fresh"],
			applied: () => expect(readFileSync(join(workspace, "sources.json"), "utf8")).toContain(root),
		},
		{
			options: () => ({ harness: ["openclaw"], openclawRuntimePath: "legacy" }),
			flag: "--openclaw-runtime-path",
			on: ["fresh"],
			applied: () => expect(connected).toEqual(["openclaw"]),
		},
		{
			options: () => ({ deploymentType: "vps" }),
			flag: "--deployment-type",
			on: ["fresh", "adopt"],
			applied: () => expect(existsSync(join(workspace, "agent.yaml"))).toBe(true),
		},
		{
			options: () => ({ publicUrl: "https://signet.example.com" }),
			flag: "--public-url",
			on: [],
			applied: () => {},
		},
	];

	for (const branch of everywhere) {
		for (const { options, flag, on, applied } of cases) {
			const accepted = on.includes(branch);
			it(`${branch}: ${accepted ? "applies" : "refuses"} ${flag}`, async () => {
				branches[branch]();
				const defaults = branch === "installed" ? {} : NO_PROVIDERS;
				const run = () => headless({ ...defaults, ...options() });
				if (!accepted) {
					expect(await refusal(run)).toContain(`${flag}.`);
					return;
				}
				await run();
				applied();
			});
		}
	}

	const invalid: Readonly<Record<string, SetupWizardOptions>> = {
		"--path": { path: " " },
		"--name": { name: "" },
		"--description": { description: " " },
		"--deployment-type": { deploymentType: "cloud" },
		"--network-mode": { networkMode: "bogus" },
		"--remote-url": { remoteUrl: "" },
		"--harness": { harness: ["ghost"] },
		"--openclaw-runtime-path": { harness: ["openclaw"], openclawRuntimePath: "bogus" },
		"--configure-openclaw-workspace": { configureOpenclawWorkspace: true },
		"--embedding-provider": { embeddingProvider: "bogus" },
		"--embedding-model": { embeddingProvider: "openai", embeddingModel: "" },
		"--extraction-provider": { extractionProvider: "bogus" },
		"--extraction-model": { extractionModel: "" },
		"--extraction-endpoint": { extractionProvider: "openai-compatible", extractionEndpoint: "ftp://bogus" },
		"--aggregate-recall-provider": { aggregateRecallProvider: "bogus" },
		"--aggregate-recall-model": { aggregateRecallProvider: "ollama", aggregateRecallModel: "" },
		"--aggregate-recall-endpoint": {
			aggregateRecallProvider: "openai-compatible",
			aggregateRecallModel: "m",
			aggregateRecallEndpoint: "bogus",
		},
		"--identity-mode": { identityMode: "bogus" },
		"--identity-preset": { identityPreset: "bogus" },
		"--agent": { agent: ["researcher:bogus"] },
		"--obsidian-source": { obsidianSource: ["/no/such/vault"] },
		"--with-graphiq": { withGraphiq: true, disableGraphiq: true },
	};
	for (const branch of everywhere) {
		for (const [flag, options] of Object.entries(invalid)) {
			it(`${branch}: names an invalid ${flag} before writing`, async () => {
				branches[branch]();
				expect(await refusal(() => headless(options))).toContain(flag);
			});
		}
	}

	it.each([
		["a model without embeddings", { embeddingProvider: "none", embeddingModel: "custom-x" }, "--embedding-model"],
		[
			"a custom OpenAI embedding model",
			{ embeddingProvider: "openai", embeddingModel: "custom-x" },
			"text-embedding-3-large",
		],
		["a model for the built-in embeddings", { embeddingModel: "custom-x" }, "nomic-embed-text-v1.5"],
		["a model without an extraction provider", { extractionModel: "custom-x" }, "--extraction-provider"],
		[
			"an endpoint the provider ignores",
			{ extractionProvider: "ollama", extractionEndpoint: "http://a.test" },
			"openai-compatible",
		],
	])("refuses %s on a new and an adopted workspace, dry or real", async (_name, options, hint) => {
		const base = { embeddingProvider: "native", extractionProvider: "none" };
		expect(await refusal(() => headless({ ...base, ...options }))).toContain(hint);
		expect(await refusal(() => headless({ ...base, ...options, dryRun: true }))).toContain(hint);
		branches.adopt();
		for (const dryRun of [false, true])
			expect(await refusal(() => headless({ ...base, ...options, dryRun }))).toContain(hint);
	});

	it("reports every problem at once", async () => {
		const shown = await refusal(() => headless({ name: "", networkMode: "bogus", harness: ["ghost"] }));
		for (const flag of ["--name", "--network-mode", "--harness"]) expect(shown).toContain(flag);
	});

	it("applies exactly the plan a dry run prints", async () => {
		const options = { ...NO_PROVIDERS, name: "Agreed", harness: ["pi"], networkMode: "tailscale", skipGit: true };
		const before = files();
		const plan = JSON.parse(await planJson({ path: workspace, ...options }));
		expect(files()).toEqual(before);
		await headless(options);
		expect(connected).toEqual(plan.harnesses);
		expect(manifest()).toMatchObject({
			agent: { name: plan.agentName, description: plan.agentDescription },
			network: { mode: plan.networkMode },
			embedding: { provider: plan.embeddingProvider },
			capabilities: { identity: { mode: plan.identityMode }, secrets: { enabled: plan.signetSecretsEnabled } },
		});
	});

	it("refuses a dry run for an adopted directory and changes nothing", async () => {
		branches.adopt();
		const before = files();
		expect(await refusal(() => headless({ embeddingModel: "replacement", dryRun: true }))).toContain("--dry-run");
		expect(files()).toEqual(before);
	});

	it("a dry run finds providers without running them", async () => {
		symlinkSync(Bun.which("which", { PATH: originalEnv.PATH }) ?? "which", join(root, "bin", "which"));
		for (const name of ["claude", "bunx"])
			writeFileSync(join(root, "bin", name), '#!/bin/sh\necho ran > "$HOME/probed"\n', { mode: 0o755 });
		const before = files();
		expect(await planJson({ path: workspace, embeddingProvider: "none", harness: ["claude-code"] })).toContain("acpx");
		expect(files()).toEqual(before);
	});

	it("points a readable OpenClaw config at the workspace", async () => {
		process.env.TMPDIR = join(root, "tmp");
		mkdirSync(process.env.TMPDIR);
		install("openclaw");
		const options = { ...NO_PROVIDERS, harness: ["openclaw"], configureOpenclawWorkspace: true };
		await headless({ ...options, allowUnprotectedWorkspace: true });
		expect(JSON.parse(readFileSync(join(root, homes.openclaw), "utf8"))).toEqual({
			agents: { defaults: { workspace } },
		});
	});

	it("refuses flags beside a plan and names them", async () => {
		const json = await planJson(NO_PROVIDERS);
		for (const dryRun of [false, true])
			expect(await refusal(() => setupWizard({ path: workspace, json, name: "Changed", dryRun }, deps()))).toContain(
				"--name",
			);
	});

	it("refuses personal flags on an organization host", async () => {
		const before = files();
		await expect(
			setupWizard({ host: true, path: workspace, name: "Changed", obsidianSource: [root] }, deps()),
		).rejects.toMatchObject({
			code: "invalid_host_options",
			message: expect.stringContaining("--name, --obsidian-source"),
		});
		expect(files()).toEqual(before);
	});
});

describe("a dry run and a real run refuse the same workspace", () => {
	const configureOpenclaw = { ...NO_PROVIDERS, harness: ["openclaw"], configureOpenclawWorkspace: true };
	const openclaw = (): void => {
		install("openclaw");
		writeFileSync(join(root, homes.openclaw), JSON.stringify({ agents: { defaults: { workspace, model: "test" } } }));
	};
	const cases: readonly [string, () => void, () => Promise<SetupWizardOptions>, string][] = [
		[
			"a plan on an installed workspace",
			branches.installed,
			async () => ({ json: await planJson(NO_PROVIDERS) }),
			"existing Signet installation",
		],
		["an organization on a personal workspace", branches.installed, async () => ({ host: true }), "org convert"],
		["flags on an unprotected OpenClaw workspace", openclaw, async () => NO_PROVIDERS, "--create-local-backup"],
		[
			"a plan on an unprotected OpenClaw workspace",
			openclaw,
			async () => ({ json: await planJson(NO_PROVIDERS) }),
			"--create-local-backup",
		],
		[
			"an OpenClaw change without an OpenClaw config",
			() => {},
			async () => configureOpenclaw,
			"--configure-openclaw-workspace",
		],
		[
			"an OpenClaw change with a config that cannot be read",
			() => {
				install("openclaw");
				writeFileSync(join(root, homes.openclaw), "{ not json");
			},
			async () => ({ ...configureOpenclaw, allowUnprotectedWorkspace: true }),
			"--configure-openclaw-workspace",
		],
		[
			"an OpenClaw change to a temporary directory",
			openclaw,
			async () => ({ ...configureOpenclaw, allowUnprotectedWorkspace: true }),
			"temp directory",
		],
	];
	for (const [name, prepare, options, message] of cases) {
		it(name, async () => {
			prepare();
			const given = await options();
			for (const dryRun of [true, false])
				expect(
					await refusal(() => setupWizard({ path: workspace, nonInteractive: true, ...given, dryRun }, deps())),
				).toContain(message);
		});
	}
});

describe("setup that uses no daemon target", () => {
	function run(...args: string[]): Promise<unknown> {
		const program = new Command().exitOverride();
		registerOrganizationTarget(program, {
			env: { HOME: root, SIGNET_DAEMON_URL: "https://acme.example", SIGNET_API_KEY_FILE: join(root, "missing-key") },
		});
		const unused = async (): Promise<void> => {};
		registerAppCommands(program, {
			configureAgent: unused,
			installNative: unused,
			launchDashboard: unused,
			migrateSchema: unused,
			setupWizard: (options) => setupWizard(options, deps()),
			showDoctor: unused,
			showStatus: unused,
			syncTemplates: unused,
		});
		return program.parseAsync(["setup", ...args], { from: "user" });
	}

	for (const args of [["--schema"], ["--host", "--dry-run"]]) {
		it(`${args.join(" ")} runs without the configured credential`, async () => {
			const before = files();
			await run(...args);
			expect(files()).toEqual(before);
		});
	}

	it.each([
		[["--join", "https://acme.example", "--non-interactive", "--dry-run"], "--dry-run"],
		[["--schema", "--network-mode", "bogus"], "--network-mode"],
		[["--schema", "--url", "https://acme.example"], "--url"],
		[["--host", "--org"], "--org"],
	])("%p is refused by name", async (args, flag) => {
		expect(await refusal(async () => void (await run(...args)))).toContain(`: ${flag}.`);
	});
});

describe("interactive setup for a remote daemon", () => {
	for (const openDashboard of [false, true]) {
		it(`finishes ${openDashboard ? "and opens the remote dashboard" : "without a daemon or a dashboard"}`, async () => {
			const open = spyOn(openUrl, "openUrlWithFallback").mockResolvedValue(undefined);
			try {
				await interactive(() =>
					setupWizard({ path: workspace, remoteUrl: "http://127.0.0.1:1", ...NO_PROVIDERS, openDashboard }, deps()),
				);
				expect(manifest().daemon).toEqual({ url: "http://127.0.0.1:1" });
				expect(started).toEqual([]);
				const opened: [string][] = openDashboard ? [["http://127.0.0.1:1/#setup/personal"]] : [];
				expect(open.mock.calls).toEqual(opened);
			} finally {
				open.mockRestore();
			}
		});
	}
});

describe("--identity-mode off on an installed workspace", () => {
	it("leaves a harness alone that was never connected", async () => {
		branches.installed();
		install("opencode");
		const before = files();
		await headless({ identityMode: "off" });
		expect(connected).toEqual([]);
		const opencode = (all: Record<string, string>) => Object.entries(all).filter(([path]) => path.includes("opencode"));
		expect(opencode(files())).toEqual(opencode(before));
	});

	it("refreshes connected and configured harnesses", async () => {
		branches.installed();
		writeFileSync(join(workspace, "agent.yaml"), `${MANIFEST}harnesses:\n  - pi\n`);
		await headless({ identityMode: "off" }, { connectedHarnesses: async () => ["codex"] });
		expect(connected).toEqual(["codex", "pi"]);
	});
});

describe("settings that were not given", () => {
	const EMBEDDING = { provider: "ollama", model: "bge-m3", dimensions: 1024, base_url: "http://box.test:11434" };
	const refused: readonly [string, SetupWizardOptions][] = [
		["--extraction-provider, --extraction-model", { extractionProvider: "ollama", extractionModel: "other" }],
		["--extraction-provider", { extractionProvider: "none" }],
		["--embedding-provider", { embeddingProvider: "openai" }],
		["--embedding-model", { embeddingModel: "replacement" }],
		["--name, --description", { name: "Other", description: "Other" }],
	];
	for (const [flag, options] of refused) {
		it(`refuses ${flag} for a manifest without a database`, async () => {
			const original = formatYaml({
				embedding: EMBEDDING,
				inference: {
					defaultPolicy: "mine",
					accounts: { key: { kind: "api", providerFamily: "openrouter", credentialRef: "KEY" } },
					targets: {
						mine: { executor: "ollama", models: { default: { model: "m" } } },
						other: { executor: "openrouter", account: "key", models: { default: { model: "n" } } },
					},
					policies: { mine: { mode: "automatic", defaultTargets: ["mine/default"] } },
					workloads: { memoryExtraction: { target: "other/default" } },
					agents: { helper: { defaultPolicy: "mine" } },
				},
			});
			writeFileSync(join(workspace, "agent.yaml"), original);
			expect(await refusal(() => headless(options))).toContain(`not supported on an existing workspace: ${flag}.`);
			expect(readFileSync(join(workspace, "agent.yaml"), "utf8")).toBe(original);
			expect(readdirSync(workspace)).toEqual(["agent.yaml"]);
			expect(started).toEqual([]);
		});
	}

	it("stay byte for byte on an installed workspace", async () => {
		branches.installed();
		await headless({ harness: ["pi"] });
		expect(readFileSync(join(workspace, "agent.yaml"), "utf8")).toBe(MANIFEST);
	});

	it("stay when a manifest without a database is adopted", async () => {
		const inference = {
			defaultPolicy: "mine",
			targets: { mine: { executor: "ollama", models: { default: { model: "m" } } } },
			policies: { mine: { mode: "automatic", defaultTargets: ["mine/default"] } },
		};
		const original = {
			name: "Original",
			harnesses: ["pi"],
			network: { mode: "tailscale" },
			daemon: { url: "https://signet.example.com" },
			embedding: { provider: "ollama", model: "bge-m3", dimensions: 1024, base_url: "http://box.test:11434" },
			capabilities: { memory: { autoInject: false }, secrets: { enabled: false }, identity: { mode: "passthrough" } },
			inference,
		};
		writeFileSync(join(workspace, "agent.yaml"), formatYaml(original));
		await headless();
		expect(manifest()).toMatchObject(original);
		expect(started).toEqual([]);
	});

	const written = [
		"# why this workspace exists",
		"name: Original # keep the name",
		"x-mine:",
		"  # nothing in Signet reads this",
		"  note: a long value that a printer would fold onto a second line if it were allowed to wrap at eighty columns",
		"harnesses:",
		"  - pi",
		"capabilities:",
		"  identity:",
		"    mode: managed",
		"memory:",
		"  # tuned by hand",
		"  session_budget: 10",
		"",
	].join("\r\n");
	const own = () => readdirSync(workspace).filter((entry) => entry.startsWith("agent.yaml"));
	const edits: readonly [string, Branch, SetupWizardOptions][] = [
		["installed", "installed", { enableDreaming: true, harness: ["codex"] }],
		["adopted", "fresh", { harness: ["codex"] }],
	];
	for (const [name, branch, options] of edits) {
		const prepare = () => {
			branches[branch]();
			writeFileSync(join(workspace, "agent.yaml"), written);
		};

		it(`keeps comments, order, unknown keys and line endings in an ${name} manifest`, async () => {
			prepare();
			chmodSync(join(workspace, "agent.yaml"), 0o660);
			await headless(options);
			const text = readFileSync(join(workspace, "agent.yaml"), "utf8");
			const added = new Set(written.split("\r\n"));
			expect(text.split("\r\n").filter((line) => added.has(line))).toEqual(written.split("\r\n"));
			expect(text.replaceAll("\r\n", "")).not.toContain("\n");
			expect(manifest().harnesses).toEqual(name === "adopted" ? ["pi", "codex"] : ["pi"]);
			if (name === "installed") expect(manifest().memory).toMatchObject({ dreaming: { enabled: true } });
			expect(statSync(join(workspace, "agent.yaml")).mode & 0o777).toBe(0o660);
			expect(own()).toEqual(["agent.yaml"]);
		});

		it.skipIf(process.getuid?.() === 0)(`leaves a read-only ${name} manifest alone`, async () => {
			prepare();
			chmodSync(join(workspace, "agent.yaml"), 0o400);
			await headless(options).then(
				() => {
					throw new Error("setup did not refuse the write");
				},
				() => {},
			);
			expect(readFileSync(join(workspace, "agent.yaml"), "utf8")).toBe(written);
			expect(own()).toEqual(["agent.yaml"]);
			expect(started).toEqual([]);
		});
	}

	it("keeps an inherited merge value and says comments were lost", async () => {
		branches.fresh();
		writeFileSync(
			join(workspace, "agent.yaml"),
			"%YAML 1.1\n---\n# note\ndefaults: &d {dreaming: {enabled: false, interval: 91}}\nmemory: {<<: *d}\n",
		);
		const printed = spyOn(console, "log");
		try {
			await headless({ enableDreaming: true });
			expect(
				printed.mock.calls
					.flat()
					.join("\n")
					.match(/Some comments in agent.yaml could not be kept/g),
			).toHaveLength(1);
		} finally {
			printed.mockRestore();
		}
		expect(manifest().memory).toMatchObject({ dreaming: { enabled: true, interval: 91 } });
	});

	it("are not guessed from a manifest that cannot be read", async () => {
		writeFileSync(join(workspace, "agent.yaml"), "name: [broken\n");
		expect(await refusal(() => headless({ harness: ["pi"] }))).toContain("agent.yaml");
	});
});

it("reports Ctrl-C after a refused origin as canceled, not as a failed setup", async () => {
	branches.adopt();
	mkdirSync(join(root, ".openclaw"), { recursive: true });
	writeFileSync(join(root, homes.openclaw), JSON.stringify({ agents: { defaults: { workspace } } }));
	const canceled = new Error("User force closed the prompt with SIGINT");
	canceled.name = "ExitPromptError";
	const action = spyOn(prompts, "select")
		.mockResolvedValueOnce("remote")
		.mockImplementation(() => Object.assign(Promise.reject(canceled), { cancel: () => {} }));
	const url = spyOn(prompts, "input").mockResolvedValue("--refused");
	try {
		const outcome = await interactive(() => setupWizard({ path: workspace }, deps())).then(
			() => "finished",
			(error: unknown) => error,
		);
		expect(outcome).toMatchObject({ code: "canceled" });
		expect(action).toHaveBeenCalledTimes(2);
		expect(shownErrors()).not.toContain("force closed");
	} finally {
		action.mockRestore();
		url.mockRestore();
	}
});

it("applies the protection answer and treats Ctrl-C at the dashboard question as not opening it", async () => {
	branches.adopt();
	mkdirSync(join(root, ".openclaw"), { recursive: true });
	writeFileSync(join(root, homes.openclaw), JSON.stringify({ agents: { defaults: { workspace } } }));
	const canceled = new Error("User force closed the prompt with SIGINT");
	canceled.name = "ExitPromptError";
	const action = spyOn(prompts, "select").mockResolvedValue("bypass");
	const confirm = spyOn(prompts, "confirm").mockImplementation((question) =>
		Object.assign(question.message === "Open the dashboard?" ? Promise.reject(canceled) : Promise.resolve(true), {
			cancel: () => {},
		}),
	);
	const printed = spyOn(console, "log");
	try {
		await interactive(() => setupWizard({ path: workspace }, deps()));
		const text = printed.mock.calls.flat().join("\n");
		expect(text).toContain("Setup is complete. The dashboard was not opened.");
		expect(text).toContain("Workspace protection bypassed");
		expect(action).toHaveBeenCalledTimes(1);
		expect(started).toEqual([workspace]);
	} finally {
		action.mockRestore();
		confirm.mockRestore();
		printed.mockRestore();
	}
});

it("recreates a missing manifest around an existing database without prompts", async () => {
	mkdirSync(join(workspace, "memory"));
	writeFileSync(join(workspace, "memory", "memories.db"), "");
	await headless({ ...NO_PROVIDERS, name: "Recovered" });
	expect(manifest()).toMatchObject({ agent: { name: "Recovered" }, memory: { database: "memory/memories.db" } });
});

describe("--skip-git", () => {
	const git = (...args: string[]): string =>
		execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
	const runs: Readonly<Record<string, (skipGit: boolean) => Promise<void>>> = {
		fresh: (skipGit) => headless({ ...NO_PROVIDERS, skipGit }),
		plan: async (skipGit) => setupWizard({ path: workspace, json: await planJson(NO_PROVIDERS), skipGit }, deps()),
		adopt: (skipGit) => {
			branches.adopt();
			return headless({ ...NO_PROVIDERS, skipGit });
		},
		installed: (skipGit) => {
			branches.installed();
			return headless({ harness: ["pi"], skipGit });
		},
	};
	for (const [name, run] of Object.entries(runs)) {
		it(`${name}: makes no repository and no commit`, async () => {
			await run(true);
			expect(existsSync(join(workspace, ".git"))).toBe(false);
			expect(existsSync(join(workspace, "skills", ".git"))).toBe(false);
		});
		it(`${name}: leaves an existing repository alone`, async () => {
			writeFileSync(join(workspace, "notes.md"), "mine\n");
			git("init", "-q");
			git("add", "notes.md");
			git("commit", "-qm", "mine");
			const head = git("rev-parse", "HEAD");
			await run(true);
			expect(git("rev-parse", "HEAD")).toBe(head);
			expect(git("diff", "--cached", "--name-only")).toBe("");
		});
	}
	for (const name of ["fresh", "plan", "adopt"])
		it(`${name}: commits without it`, async () => {
			await runs[name](false);
			expect(Number(git("rev-list", "--count", "HEAD"))).toBeGreaterThan(0);
		});
});

describe("a daemon on the workspace being adopted", () => {
	function holdLock(path: string): () => void {
		const lock = acquireSingleInstanceLock(join(resolveWorkspaceLayout(path).runtime, "daemon.lock"));
		if (!lock) throw new Error("could not take the daemon lock");
		return () => releaseSingleInstanceLock(lock);
	}
	const states: Readonly<Record<string, () => void>> = {
		"identity files": branches.adopt,
		"agent.yaml only": () => writeFileSync(join(workspace, "agent.yaml"), MANIFEST),
		"a database only": () => {
			mkdirSync(join(workspace, "memory"));
			writeFileSync(join(workspace, "memory", "memories.db"), "");
		},
	};
	for (const [name, prepare] of Object.entries(states)) {
		it(`stops setup before it changes ${name}`, async () => {
			prepare();
			execFileSync("git", ["init", "-q", workspace]);
			const options = name === "agent.yaml only" ? {} : NO_PROVIDERS;
			const release = holdLock(workspace);
			try {
				expect(await refusal(() => headless(options))).toContain("signet daemon stop");
			} finally {
				release();
			}
			await headless(options);
			expect(started).toEqual([workspace]);
		});
	}

	it("stops interactive setup too", async () => {
		states["a database only"]();
		const release = holdLock(workspace);
		try {
			expect(await refusal(() => interactive(() => setupWizard({ path: workspace }, deps())))).toContain(
				"signet daemon stop",
			);
		} finally {
			release();
		}
	});

	it("is found before setup runs any other program", async () => {
		branches.adopt();
		for (const name of ["claude", "codex", "opencode", "ollama", "bunx"])
			writeFileSync(join(root, "bin", name), '#!/bin/sh\necho ran > "$HOME/probed"\n', { mode: 0o755 });
		const release = holdLock(workspace);
		try {
			expect(await refusal(() => headless())).toContain("signet daemon stop");
		} finally {
			release();
		}
	});

	it("does not stop setup when it serves another workspace", async () => {
		const other = join(root, "other");
		mkdirSync(other);
		branches.adopt();
		const release = holdLock(other);
		try {
			await headless(NO_PROVIDERS);
			expect(started).toEqual([workspace]);
		} finally {
			release();
		}
	});
});

describe("a daemon that does not start", () => {
	const failing = { startDaemon: async () => false };
	const runs: Readonly<Record<string, () => Promise<void>>> = {
		fresh: () => headless({ ...NO_PROVIDERS, harness: ["pi"] }, failing),
		adopt: () => {
			branches.adopt();
			return headless({ ...NO_PROVIDERS, harness: ["pi"] }, failing);
		},
		installed: () => {
			branches.installed();
			return headless({ harness: ["pi"] }, failing);
		},
	};
	for (const [name, run] of Object.entries(runs)) {
		it(`${name}: fails and says what is set up and what is not`, async () => {
			const error = await run().then(
				() => "",
				(reason: unknown) => String(reason),
			);
			expect(`${error}\n${shownErrors()}`).toContain(
				`The workspace at ${workspace} is set up and connected to pi, but its daemon is not running.`,
			);
			expect(existsSync(join(workspace, "agent.yaml"))).toBe(true);
		});
	}
});
