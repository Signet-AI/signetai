import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { type ChildProcess, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const GROUPED = process.platform !== "win32";
export const CLEARED_ENV_KEYS = [
	"SIGNET_PATH",
	"SIGNET_WORKSPACE",
	"SIGNET_DAEMON_URL",
	"SIGNET_AGENT_WORKSPACE",
	"SIGNET_AGENT_ID",
	"SIGNET_HOST",
	"SIGNET_PORT",
	"SIGNET_API_KEY",
	"SIGNET_HOOK_COMMAND",
	"SIGNET_CLI_PATH",
	"SIGNET_TOKEN",
	"SIGNET_TRUSTED_DAEMON_ORIGINS",
	"AGENTS_DIR",
	"SIGNET_AGENTS_DIR",
	"CODEX_HOME",
	"HERMES_HOME",
	"HERMES_REPO",
	"FORGE_CONFIG",
	"OPENCLAW_CONFIG_PATH",
	"CLAWDBOT_CONFIG_PATH",
	"OPENCLAW_STATE_DIR",
	"CLAWDBOT_STATE_DIR",
	"OPENCLAW_STATE_HOME",
	"OPENCLAW_HOME",
	"CLAWDBOT_HOME",
	"MOLDBOT_HOME",
	"MOLTBOT_HOME",
	"PI_CODING_AGENT_DIR",
	"SIGNET_DREAMING_AGENT_ID",
	"SIGNET_NO_HOOKS",
	"SIGNET_ENABLED",
	"SIGNET_BYPASS",
	"SIGNET_CONNECTOR_ASSETS_DIR",
	"SIGNET_DIR",
	"SIGNET_TEMPLATES_DIR",
	"SIGNET_SKILLS_SOURCE",
	"SIGNET_DATABASE_INTEGRITY_DB_PATH",
	"SIGNET_AGENT_READ_POLICY",
	"SIGNET_AGENT_MEMORY_POLICY",
	"SIGNET_AGENT_POLICY_GROUP",
	"SIGNET_SKIP_AGENT_REGISTER",
	"SIGNET_RUNTIME_PATH",
	"SIGNET_DASHBOARD_DIR",
	"SIGNET_WRAPPER_DIR",
	"SIGNET_BASE_URL",
	"SIGNET_ACP_ALLOWED_ORIGINS",
	"SIGNET_TELEMETRY_OPTOUT",
	"SIGNET_TELEMETRY_ENV",
	"SIGNET_TELEMETRY_DEPLOYMENT_ROLE",
	"SIGNET_TELEMETRY_INSTALL_CHANNEL",
] as const;

type HermeticEnvironment = NodeJS.ProcessEnv;

const UNREACHABLE_MODEL_HOST = "http://127.0.0.1:1";
export const HERMETIC_TEST_GUARD = join(import.meta.dir, "hermetic-test-guard.ts");
export const DASHBOARD_BROWSER_MODULES = join(
	import.meta.dir,
	"..",
	"surfaces",
	"dashboard",
	"src",
	"test",
	"browser-modules.ts",
);

function createHermeticRoot(): string {
	const candidates = [tmpdir(), import.meta.dir];
	for (const candidate of candidates) {
		try {
			return mkdtempSync(join(candidate, "signet-test-run-"));
		} catch {}
	}
	throw new Error("Unable to create a temporary hermetic test root");
}

export function buildHermeticEnvironment(
	baseEnv: NodeJS.ProcessEnv = process.env,
	root: string = createHermeticRoot(),
): HermeticEnvironment {
	const home = join(root, "home");
	const config = join(root, "xdg-config");
	const data = join(root, "xdg-data");
	const cache = join(root, "xdg-cache");
	const state = join(root, "xdg-state");
	const runtime = join(root, "xdg-runtime");
	const temporary = join(root, "tmp");
	for (const directory of [home, config, data, cache, state, runtime, temporary]) {
		mkdirSync(directory, { recursive: true });
	}

	const env: HermeticEnvironment = { ...baseEnv };
	for (const key of CLEARED_ENV_KEYS) delete env[key];
	const toolHome = baseEnv.HOME ?? baseEnv.USERPROFILE;
	if (toolHome) {
		env.RUSTUP_HOME = baseEnv.RUSTUP_HOME ?? join(toolHome, ".rustup");
		env.CARGO_HOME = baseEnv.CARGO_HOME ?? join(toolHome, ".cargo");
	}
	env.HOME = home;
	env.TMPDIR = temporary;
	env.TMP = temporary;
	env.TEMP = temporary;
	env.USERPROFILE = home;
	env.HOMEDRIVE = home;
	env.HOMEPATH = home;
	env.XDG_CONFIG_HOME = config;
	env.XDG_DATA_HOME = data;
	env.XDG_CACHE_HOME = cache;
	env.XDG_STATE_HOME = state;
	env.XDG_RUNTIME_DIR = runtime;
	env.SIGNET_EMBEDDING_REMOTE_HOST = UNREACHABLE_MODEL_HOST;
	return env;
}

export function unsupportedBun(version: string, executable: string, packageManager: unknown): string | null {
	const pinned =
		typeof packageManager === "string" && packageManager.startsWith("bun@") ? packageManager.slice(4) : null;
	if (!pinned) return "package.json packageManager must pin bun@<version>";
	if (Bun.semver.order(version, pinned) >= 0) return null;
	return `Tests need Bun ${pinned} or newer from package.json packageManager, but ${executable} is Bun ${version}. Under bun run, a node_modules/.bin/bun in a parent directory of the repository comes before the Bun on PATH.`;
}

function packageManager(): unknown {
	const manifest: unknown = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
	return typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "packageManager") : undefined;
}

function reap(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) return;
	try {
		if (GROUPED) process.kill(-child.pid, signal);
		else if (child.exitCode === null) child.kill(signal);
	} catch (error) {
		if (!(error instanceof Error) || Reflect.get(error, "code") !== "ESRCH") throw error;
	}
}

async function run(): Promise<number> {
	const unsupported = unsupportedBun(Bun.version, process.execPath, packageManager());
	if (unsupported) {
		console.error(unsupported);
		return 1;
	}
	const root = createHermeticRoot();
	const child = spawn(
		process.execPath,
		[
			"test",
			"--isolate=modules",
			"--preload",
			HERMETIC_TEST_GUARD,
			"--preload",
			DASHBOARD_BROWSER_MODULES,
			...process.argv.slice(2),
		],
		{
			cwd: join(import.meta.dir, ".."),
			env: buildHermeticEnvironment(process.env, root),
			stdio: "inherit",
			detached: GROUPED,
		},
	);
	const forward = (signal: NodeJS.Signals) => reap(child, signal);
	for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
	try {
		return await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => resolve(code ?? 1));
		});
	} finally {
		for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
		reap(child, "SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}

if (import.meta.main) process.exitCode = await run();
