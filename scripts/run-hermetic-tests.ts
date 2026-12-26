import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { type ChildProcess, spawn } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import recordedSeconds from "./test-timings.json";

export const CLEARED_ENV_KEYS = [
	"DBUS_SESSION_BUS_ADDRESS",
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
	"CLAUDE_CONFIG_DIR",
	"KIMI_SHARE_DIR",
	"KIMI_CODE_HOME",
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

const ROOT = join(import.meta.dir, "..");
const TEST_FILES = "**/*[._]{[tT][eE][sS][tT],[sS][pP][eE][cC]}.*";
const TEST_NAME = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const SKIPPED_DIRECTORY = /(?:^|[\\/])(?:node_modules|\.[^\\/]*)[\\/]/;
const UNRECORDED_SECONDS = 2;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const STOP_GRACE_MS = 5_000;
const GROUPED = process.platform !== "win32";

interface FileResult {
	readonly file: string;
	readonly passed: boolean;
	readonly tests: number;
	readonly failures: number;
	readonly skipped: number;
	readonly seconds: number;
	readonly output: string;
}

const recorded = new Map<string, number>(Object.entries(recordedSeconds));
const seconds = (file: string): number => recorded.get(file) ?? UNRECORDED_SECONDS;

export function discoverTests(patterns: readonly string[], root: string = ROOT): readonly string[] {
	const scan = (cwd: string) =>
		[...new Bun.Glob(TEST_FILES).scanSync({ cwd, dot: true })]
			.filter((path) => TEST_NAME.test(path) && !SKIPPED_DIRECTORY.test(path))
			.map((path) => join(cwd, path));
	const files = patterns.flatMap((pattern) => {
		const path = resolve(root, pattern);
		if (existsSync(path)) return statSync(path).isDirectory() ? scan(path) : [path];
		const matches = scan(root).filter((file) => file.includes(pattern));
		if (matches.length === 0) throw new Error(`No test files match ${pattern}`);
		return matches;
	});
	if (files.length === 0) throw new Error(`No test files in ${patterns.join(" ")}`);
	return [...new Set(files.map((file) => relative(root, file).replaceAll("\\", "/")))].sort();
}

export function shardTests(
	files: readonly string[],
	shard: string,
	cost: (file: string) => number = seconds,
): readonly string[] {
	const [index = 0, count = 0] = shard.split("/").map(Number);
	if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count)
		throw new Error(`Invalid shard ${shard}; expected <index>/<count>`);
	const shards: { total: number; files: string[] }[] = Array.from({ length: count }, () => ({ total: 0, files: [] }));
	for (const file of slowestFirst(files, cost)) {
		const target = shards.reduce((least, candidate) => (candidate.total < least.total ? candidate : least));
		target.files.push(file);
		target.total += cost(file);
	}
	return shards[index - 1]?.files ?? [];
}

function slowestFirst(files: readonly string[], cost: (file: string) => number): readonly string[] {
	return [...files].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b));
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

async function runFile(
	file: string,
	flags: readonly string[],
	live: boolean,
	stopped: AbortSignal,
): Promise<FileResult> {
	const root = createHermeticRoot();
	const log = join(root, "output.log");
	const report = join(root, "report.xml");
	const output = live ? "inherit" : openSync(log, "w");
	const started = performance.now();
	const reporting = ["--reporter=junit", `--reporter-outfile=${report}`];
	const child = spawn(
		process.execPath,
		[
			"test",
			"--isolate=modules",
			"--preload",
			HERMETIC_TEST_GUARD,
			"--preload",
			DASHBOARD_BROWSER_MODULES,
			...reporting,
			...flags,
			resolve(ROOT, file),
		],
		{
			cwd: ROOT,
			env: buildHermeticEnvironment(process.env, root),
			stdio: [live ? "inherit" : "ignore", output, output],
			detached: GROUPED,
		},
	);
	let escalation: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		reap(child, STOP_SIGNALS.find((signal) => signal === stopped.reason) ?? "SIGTERM");
		escalation = setTimeout(() => reap(child, "SIGKILL"), STOP_GRACE_MS);
	};
	stopped.addEventListener("abort", stop, { once: true });
	try {
		const status = await new Promise<number>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code) => resolve(code ?? 1));
		});
		const summary = existsSync(report) ? readFileSync(report, "utf8").match(/<testsuites [^>]*>/)?.[0] : undefined;
		const count = (name: string) => Number(summary?.match(new RegExp(` ${name}="(\\d+)"`))?.[1] ?? 0);
		return {
			file,
			passed: status === 0 && summary !== undefined && !stopped.aborted,
			tests: count("tests"),
			failures: count("failures"),
			skipped: count("skipped"),
			seconds: (performance.now() - started) / 1000,
			output: live ? "" : readFileSync(log, "utf8"),
		};
	} finally {
		stopped.removeEventListener("abort", stop);
		clearTimeout(escalation);
		reap(child, "SIGKILL");
		if (typeof output === "number") closeSync(output);
		rmSync(root, { recursive: true, force: true });
	}
}

async function runFiles(
	files: readonly string[],
	flags: readonly string[],
	jobs: number,
	stopped: AbortSignal,
): Promise<FileResult[]> {
	const pending = [...slowestFirst(files, seconds)];
	const results: FileResult[] = [];
	const worker = async () => {
		for (let file = pending.shift(); file !== undefined && !stopped.aborted; file = pending.shift()) {
			const result = await runFile(file, flags, false, stopped);
			results.push(result);
			const title = `${result.passed ? "ok" : "FAILED"} ${file} [${result.seconds.toFixed(1)}s]`;
			const grouped = result.passed && process.env.GITHUB_ACTIONS === "true";
			console.log(grouped ? `::group::${title}\n${result.output}\n::endgroup::` : `${title}\n${result.output}`);
		}
	};
	await Promise.all(Array.from({ length: jobs }, worker));
	return results;
}

async function run(): Promise<number> {
	const unsupported = unsupportedBun(Bun.version, process.execPath, packageManager());
	if (unsupported) {
		console.error(unsupported);
		return 1;
	}
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			shard: { type: "string", default: "1/1" },
			jobs: { type: "string", default: String(Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))) },
			"timings-out": { type: "string" },
			timeout: { type: "string" },
			"test-name-pattern": { type: "string", short: "t" },
		},
	});
	const jobs = Number(values.jobs);
	if (!Number.isInteger(jobs) || jobs < 1) throw new Error(`Invalid --jobs ${values.jobs}`);
	const pattern = values["test-name-pattern"];
	const flags = [
		...(values.timeout === undefined ? [] : ["--timeout", values.timeout]),
		...(pattern === undefined ? [] : ["-t", pattern]),
	];
	const stopping = new AbortController();
	for (const signal of STOP_SIGNALS) process.on(signal, () => stopping.abort(signal));
	const files = shardTests(discoverTests(positionals), values.shard);
	const [only] = files;
	if (only !== undefined && files.length === 1 && values["timings-out"] === undefined) {
		const { passed } = await runFile(only, flags, true, stopping.signal);
		if (!passed) console.error(`FAILED ${only}`);
		return passed ? 0 : 1;
	}
	const results = await runFiles(files, [...flags, "--pass-with-no-tests"], jobs, stopping.signal);
	const timingsOut = values["timings-out"];
	if (timingsOut !== undefined)
		writeFileSync(
			timingsOut,
			JSON.stringify(Object.fromEntries(results.map((result) => [result.file, Math.round(result.seconds)]))),
		);
	const failed = results.filter((result) => !result.passed).map((result) => result.file);
	const sum = (kind: "tests" | "failures" | "skipped") => results.reduce((total, result) => total + result[kind], 0);
	const passes = sum("tests") - sum("failures") - sum("skipped");
	console.error(` ${passes} pass\n ${sum("skipped")} skip\n ${sum("failures")} fail`);
	console.error(`Ran ${results.length} of ${files.length} test files, ${failed.length} failed`);
	for (const file of failed) console.error(`FAILED ${file}`);
	if (pattern !== undefined && sum("tests") === sum("skipped")) {
		console.error(`No test ran for ${pattern}`);
		return 1;
	}
	return failed.length === 0 && results.length === files.length ? 0 : 1;
}

if (import.meta.main) process.exitCode = await run();
