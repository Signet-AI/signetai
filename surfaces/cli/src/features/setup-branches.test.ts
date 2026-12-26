import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	SUPPORTED_HARNESSES,
	type HarnessId,
	detectHarnesses,
} from "../../../../platform/daemon/src/harness/install/registry.js";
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
	const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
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
		isDaemonRunning: async () => false,
		isGitRepo,
		launchDashboard: async () => {},
		normalizeAgentPath: (path) => path,
		normalizeChoice: (value, allowed) => allowed.find((choice) => choice === text(value)) ?? null,
		normalizeStringValue: text,
		parseIntegerValue: () => null,
		parseSearchBalanceValue: () => null,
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
				syncWorkspaceSourceRepo: async () => ({ status: "skipped", path: "", message: "" }),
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
