import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import {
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
import { formatYaml, parseSimpleYaml, resolveWorkspaceLayout } from "@signet/core";
import {
	SUPPORTED_HARNESSES,
	type HarnessId,
	detectHarnesses,
} from "../../../../platform/daemon/src/harness/install/registry.js";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock.js";
import { gitAddAndCommit, gitInit, isGitRepo } from "../lib/git.js";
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
		copyDirRecursive: () => {},
		detectedHarnesses: detectHarnesses,
		detectExistingSetup,
		getSkillsSourceDir: () => join(root, "no-skills"),
		getTemplatesDir: () => join(import.meta.dir, "../../templates"),
		gitAddAndCommit,
		gitInit,
		importFromGitHub: async () => {},
		isGitRepo,
		launchDashboard: async () => {},
		normalizeAgentPath: (path) => path,
		showStatus: async () => {},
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

const NO_PROVIDERS = { embeddingProvider: "none", extractionProvider: "none" };

function headless(options: SetupWizardOptions = {}, overrides?: Partial<SetupDeps>): Promise<void> {
	return setupWizard({ path: workspace, nonInteractive: true, ...options }, deps(overrides));
}

async function planJson(options: SetupWizardOptions = {}): Promise<string> {
	const write = spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		await setupWizard({ path: join(root, "elsewhere"), nonInteractive: true, dryRun: true, ...options }, deps());
		return String(write.mock.calls[0]?.[0]);
	} finally {
		write.mockRestore();
	}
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

describe("harnesses found while adopting a workspace", () => {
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
		await headless(NO_PROVIDERS);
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
	await expect(run()).rejects.toThrow("exit 1");
	expect(files()).toEqual(before);
	expect({ connected, started }).toEqual({ connected: [], started: [] });
	return shownErrors();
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
		expect(await refusal(() => headless({ ...base, ...options }))).toContain(hint);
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

describe("settings that were not given", () => {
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
		await headless({ description: "New" });
		expect(manifest()).toMatchObject({ ...original, agent: { description: "New" } });
		expect(started).toEqual([]);
	});

	it("are not guessed from a manifest that cannot be read", async () => {
		writeFileSync(join(workspace, "agent.yaml"), "name: [broken\n");
		expect(await refusal(() => headless({ harness: ["pi"] }))).toContain("agent.yaml");
	});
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
			const release = holdLock(workspace);
			try {
				expect(await refusal(() => headless(NO_PROVIDERS))).toContain("signet daemon stop");
			} finally {
				release();
			}
			await headless(NO_PROVIDERS);
			expect(started).toEqual([workspace]);
		});
	}

	it("stops interactive setup too", async () => {
		states["a database only"]();
		const release = holdLock(workspace);
		const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		try {
			expect(await refusal(() => setupWizard({ path: workspace }, deps()))).toContain("signet daemon stop");
		} finally {
			release();
			if (tty) Object.defineProperty(process.stdin, "isTTY", tty);
			else Reflect.deleteProperty(process.stdin, "isTTY");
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
