import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const sourceRoot = resolve(import.meta.dir, "..");
const questionTypes = ["multi-session", "temporal-reasoning"];
const questionIds = ["q1", "q2", "q3", "q4", "q5", "q6"];

let root = "";
let repo = "";
let pod = "";

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bench-launch-"));
	repo = join(root, "repo");
	pod = join(root, "pod");
	for (const path of [
		"package.json",
		"platform/core/src/routing.ts",
		"scripts/bench-memory.ts",
		"scripts/autoresearch-memorybench.ts",
		"memorybench/src",
		"memorybench/config",
		"memorybench/package.json",
		"memorybench/tsconfig.json",
	]) {
		cpSync(join(sourceRoot, path), join(repo, path), { recursive: true });
	}
	for (const path of ["node_modules", "memorybench/node_modules"]) {
		if (existsSync(join(sourceRoot, path))) symlinkSync(join(sourceRoot, path), join(repo, path));
	}
	write(
		join(repo, "memorybench/data/benchmarks/longmemeval/datasets/longmemeval_s_cleaned.json"),
		JSON.stringify(
			questionIds.map((id, index) => ({
				question_id: id,
				question_type: questionTypes[index % questionTypes.length],
				question: "?",
				answer: "!",
				question_date: "2023/01/01 (Sun) 10:00",
				haystack_dates: [],
				haystack_session_ids: [],
				haystack_sessions: [],
				answer_session_ids: [],
			})),
		),
	);
	for (const script of ["start_run.sh", "collect.sh", "watchdog.sh"]) {
		const source = readFileSync(join(sourceRoot, "scripts/bench-runpod/pod", script), "utf8");
		write(join(pod, "kit/pod", script), source.replaceAll("/workspace", pod));
	}
	write(
		join(pod, "kit/pod/env.sh"),
		`export SIGNET_DIR=${repo} WS_ROOT=${pod}/runs SERVED_NAME=served-model SIGNET_REF=main COST_PER_HR=0
export PORT_VLLM=8000 PORT_SIGNET_DREAM=8091 PORT_SIGNET_QA=8092 DREAM_CONC=2 DREAM_THINK=100 QA_THINK=100 DREAM_TIMEOUT_MS=30000
export GRACE_MIN=999 HOLD_AFTER_PULL_MIN=999 IDLE_MAX_MIN=999 WS_NETWORK=0
export PATH=${root}/bin:$PATH
`,
	);
	for (const [name, body] of Object.entries({
		curl: "exit 0",
		pgrep: "exit 1",
		setsid: "exit 0",
		sleep: `[ -n "\${ONE_PASS:-}" ] && [ "$1" = 60 ] && kill $PPID\nexit 0`,
		git: "echo abc123",
		"nvidia-smi": "echo gpu",
		bun: `if [ -n "\${RECORD:-}" ]; then printf '%s\\n' "$@" > "$RECORD.args"; env > "$RECORD.env"; exit 0; fi\nexec ${process.execPath} "$@"`,
	})) {
		write(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
		chmodSync(join(root, "bin", name), 0o755);
	}
	for (const path of ["tmp", "home", "pod/runs", "pod/kit/state", "pod/evidence", "pod/usage", "pod/logs"]) {
		mkdirSync(join(root, path), { recursive: true });
	}
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

interface Result {
	readonly status: number | null;
	readonly output: string;
}

function exec(command: string, args: string[], env: Record<string, string> = {}, cwd = repo): Result {
	const result = spawnSync(command, args, {
		cwd,
		env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), TMPDIR: join(root, "tmp"), ...env },
		encoding: "utf8",
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function wrapper(args: string[], env: Record<string, string> = {}): Result {
	return exec(process.execPath, ["scripts/bench-memory.ts", ...args], env);
}

function plans(output: string): Array<Record<string, unknown>> {
	return output
		.split("\n")
		.filter((line) => line.startsWith("Run plan: "))
		.map((line) => JSON.parse(line.slice("Run plan: ".length)));
}

function startRun(run: string, args: string[], env: Record<string, string> = {}): Record<string, unknown> {
	const result = exec("bash", [join(pod, "kit/pod/start_run.sh"), run, ...args], env);
	const meta = join(pod, "runs", `${run}.meta`);
	if (!existsSync(meta)) throw new Error(result.output);
	return JSON.parse(readFileSync(meta, "utf8").split("\n")[0] ?? "");
}

function launched(run: string, env: Record<string, string> = {}): { args: string[]; env: Record<string, string> } {
	const record = join(root, `${run}.record`);
	const result = exec("bash", [join(pod, "runs", `${run}.cmd.sh`)], { ...env, RECORD: record });
	if (!existsSync(`${record}.args`)) throw new Error(result.output);
	const exported = readFileSync(`${record}.env`, "utf8")
		.split("\n")
		.filter((line) => /^(SIGNET_BENCH|MEMORYBENCH|LOCAL_LLM)/.test(line))
		.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]);
	return {
		args: readFileSync(`${record}.args`, "utf8").trim().split("\n"),
		env: Object.fromEntries(exported),
	};
}

function checkpoint(
	run: string,
	targetQuestionIds: string[],
	judge = "local:served-model",
	answeringModel = judge,
): void {
	write(
		join(repo, "memorybench/data/runs", run, "checkpoint.json"),
		JSON.stringify({
			runId: run,
			provider: "signet-dreaming",
			benchmark: "longmemeval",
			judge,
			answeringModel,
			targetQuestionIds,
			questions: {},
		}),
	);
}

function benchData(): string[] {
	return readdirSync(join(repo, "memorybench/data"), { recursive: true, encoding: "utf8" }).sort();
}

describe("benchmark launchers", () => {
	test.each([
		["default", [], "sample", 2],
		["full", ["--full"], "full", 6],
		["limit", ["--limit", "3"], "limit", 3],
		["sample", ["--sample", "2"], "sample", 4],
		["ids", ["--ids"], "ids", 2],
		["resume", ["--resume"], "resume", 3],
	])(
		"a pod %s run records the plan its wrapper resolves",
		(name, selection, mode, count) => {
			const run = `pod-${name}`;
			if (name === "ids") write(join(root, "ids.txt"), "q2\nq5\n");
			if (name === "resume") {
				mkdirSync(join(pod, "runs", `${run}-ws`), { recursive: true });
				checkpoint(run, ["q1", "q2", "q3"]);
			}

			const meta = startRun(run, name === "ids" ? [...selection, join(root, "ids.txt")] : selection);
			const command = launched(run);
			const actual = plans(exec(process.execPath, [...command.args, "--dry-run"], command.env).output)[0];

			if (name === "full") expect(command.args).toContain("--full");
			expect(meta.questions).toBe(count);
			expect(meta.plan).toEqual(actual);
			expect(actual).toMatchObject({ profile: "dreaming", questions: { mode, count }, policies: "default" });
			expect(existsSync(join(pod, "runs", `${run}-ws`))).toBe(name === "resume");
		},
		60_000,
	);

	test.each([
		["default", [], "sample", 2],
		["full", ["--full"], "full", 6],
		["limit", ["--limit", "3"], "limit", 3],
		["sample", ["--sample", "2"], "sample", 4],
		["ids", ["--question-id", "q2,q5"], "ids", 2],
		["resume", ["--resume", "run", "-r", "direct-resume"], "resume", 3],
		["repeated ids", ["--question-id", "q2,q5", "--question-id", "q2"], "ids", 2],
		["repeated stored ids", ["--resume", "run", "-r", "direct-repeated"], "resume", 2],
	])(
		"a direct %s run prints the arguments it would execute",
		(name, args, mode, count) => {
			checkpoint("direct-resume", ["q1", "q2", "q3"]);
			checkpoint("direct-repeated", ["q1", "q2", "q1"]);

			const before = benchData();

			const result = wrapper([...args, "--dry-run"], { ZAI_API_KEY: "test" });
			const [plan] = plans(result.output);

			expect(benchData()).toEqual(before);

			expect(plan).toMatchObject({ questions: { mode, count } });
			const line = result.output.split("\n").find((text) => text.startsWith("MemoryBench command: bun src/index.ts "));
			expect(line?.split(" ").slice(4)).toEqual(plan?.command);
		},
		60_000,
	);

	test("a dry run leaves an empty question cache empty and reports no count without a source", () => {
		const datasets = join(repo, "memorybench/data/benchmarks/longmemeval/datasets");
		mkdirSync(join(datasets, "questions"));
		const count = (): unknown => plans(wrapper(["--full", "--dry-run"], { ZAI_API_KEY: "test" }).output)[0]?.questions;

		expect(count()).toEqual({ mode: "full", count: 6 });
		expect(readdirSync(join(datasets, "questions"))).toEqual([]);

		rmSync(join(datasets, "longmemeval_s_cleaned.json"));
		expect(count()).toEqual({ mode: "full", count: null });
		expect(readdirSync(datasets)).toEqual(["questions"]);
	}, 60_000);

	test("a pod run without --policies ignores inherited policy files", () => {
		const stray = join(root, "stray.json");
		write(stray, JSON.stringify({ content: "File decisions only." }));
		write(join(repo, "memorybench/.env"), `SIGNET_BENCH_DREAMING_POLICIES_FILE=${stray}\n`);
		const inherited = { SIGNET_BENCH_DREAMING_POLICIES_FILE: stray };

		const meta = startRun("unpoliced", [], inherited);
		const command = launched("unpoliced", inherited);

		expect(command.env.SIGNET_BENCH_DREAMING_POLICIES_FILE).toBe("");
		expect(meta).toMatchObject({ policies: "default", plan: { policies: "default" } });
	}, 60_000);

	test("the evidence bundle holds the policies a pod run used", () => {
		const file = join(root, "policies.json");
		write(file, JSON.stringify({ content: "Keep decisions." }));
		const sha = createHash("sha256").update(readFileSync(file, "utf8")).digest("hex");
		const meta = startRun("policed", ["--policies", file]);

		const data = join(pod, "runs/policed-ws/agents/data");
		mkdirSync(data, { recursive: true });
		const db = new Database(join(data, "signet.db"));
		db.run("create table dreaming_policies (hash text, content text)");
		db.run("insert into dreaming_policies values ('h', 'Keep decisions.')");
		db.close();
		const collected = exec("bash", [join(pod, "kit/pod/collect.sh"), "policed"]);

		const bundle = join(pod, "evidence/policed");
		expect(existsSync(join(bundle, "policed.policies.json")), collected.output).toBe(true);
		const snapshot = new Database(join(bundle, "db_snapshot.db"), { readonly: true });
		expect(snapshot.query("select content from dreaming_policies").all()).toEqual([{ content: "Keep decisions." }]);
		snapshot.close();
		expect(meta).toMatchObject({ policies: sha.slice(0, 12), plan: { policies: { sha256: sha } } });
	}, 60_000);

	test("a resumed pod run records and bundles the policies its workspace holds", () => {
		const workspace = join(pod, "runs/kept-ws");
		write(join(workspace, "agents/data/signet.db"), "");
		write(
			join(workspace, "agents/agent.yaml"),
			`memory:
  dreaming:
    policies:
      content: Keep decisions.
inference:
  targets:
    background:
      executor: openai-compatible
      endpoint: http://127.0.0.1:8091/v1
      models:
        default:
          model: served-model
`,
		);
		checkpoint("kept", ["q1"]);
		const content = JSON.stringify({ content: "Keep decisions." });

		const meta = startRun("kept", ["--resume"]);
		exec("bash", [join(pod, "kit/pod/collect.sh"), "kept"]);

		expect(meta.policies).toBe(createHash("sha256").update(content).digest("hex").slice(0, 12));
		expect(readFileSync(join(pod, "evidence/kept/kept.policies.json"), "utf8")).toBe(content);
	}, 60_000);

	test.each([
		["missing", (path: string) => rmSync(path)],
		["not the one the run used", (path: string) => writeFileSync(path, "{}")],
	])(
		"collection fails when the policy file is %s",
		(_name, damage) => {
			const file = join(root, "policies.json");
			write(file, JSON.stringify({ content: "Keep decisions." }));
			startRun("damaged", ["--policies", file]);
			writeFileSync(join(pod, "runs/damaged.exit"), "0\n");
			damage(join(pod, "runs/damaged.policies.json"));

			const collected = exec("bash", [join(pod, "kit/pod/collect.sh"), "damaged"]);

			expect(collected.status, collected.output).not.toBe(0);
			expect(collected.output).toContain("policies of damaged");
			expect(readFileSync(join(pod, "evidence/damaged.kind"), "utf8")).toBe("partial\n");
			expect(existsSync(join(pod, "runs/damaged.collected"))).toBe(false);
		},
		60_000,
	);

	const collectedThenRecollected = (damage: () => void): void => {
		const file = join(root, "policies.json");
		write(file, JSON.stringify({ content: "Keep decisions." }));
		startRun("again", ["--policies", file]);
		writeFileSync(join(pod, "runs/again.exit"), "0\n");
		expect(exec("bash", [join(pod, "kit/pod/collect.sh"), "again"]).status).toBe(0);
		damage();
		expect(exec("bash", [join(pod, "kit/pod/collect.sh"), "again"]).status).not.toBe(0);
		expect(existsSync(join(pod, "runs/again.collected"))).toBe(false);
	};

	test("the watchdog retries a run whose recollection failed", () => {
		collectedThenRecollected(() => rmSync(join(pod, "runs/again.policies.json")));
		rmSync(join(pod, "logs/collect_again.log"), { force: true });

		exec("bash", [join(pod, "kit/pod/watchdog.sh")], { ONE_PASS: "1" });

		expect(readFileSync(join(pod, "logs/collect_again.log"), "utf8")).toContain("policies of again");
	}, 60_000);

	test("a collection that dies midway leaves no mark of the earlier one", () => {
		collectedThenRecollected(() => write(join(root, "bin/nvidia-smi"), "#!/usr/bin/env bash\nkill -KILL $PPID\n"));

		expect(existsSync(join(pod, "evidence/again.kind"))).toBe(false);
	}, 60_000);

	test("a refused resume keeps the command of the earlier attempt", () => {
		write(join(pod, "runs/kept-ws/agents/data/signet.db"), "");
		write(join(pod, "runs/kept-ws/agents/agent.yaml"), "inference:\n  targets: {}\n");
		write(join(pod, "runs/kept.cmd.sh"), "echo earlier\n");
		checkpoint("kept", ["q1"]);

		const result = exec("bash", [join(pod, "kit/pod/start_run.sh"), "kept", "--resume"]);

		expect(result.status).not.toBe(0);
		expect(result.output).toContain("could not resolve the run plan for kept");
		expect(readFileSync(join(pod, "runs/kept.cmd.sh"), "utf8")).toBe("echo earlier\n");
		expect(readdirSync(join(pod, "runs")).sort()).toEqual(["kept-ws", "kept.cmd.sh"]);
	}, 60_000);

	test("an interrupted resume does not pair its command with the earlier exit", () => {
		mkdirSync(join(pod, "runs/cut-ws"), { recursive: true });
		write(join(pod, "runs/cut.cmd.sh"), "echo earlier\n");
		write(join(pod, "runs/cut.exit"), "0\n");
		checkpoint("cut", ["q1"]);
		write(
			join(root, "bin/mv"),
			'#!/usr/bin/env bash\nPATH=/usr/bin:/bin mv "$@"\n[[ $1 == *.cmd.sh.new ]] && kill -KILL $PPID\n',
		);
		chmodSync(join(root, "bin/mv"), 0o755);

		const result = exec("bash", [join(pod, "kit/pod/start_run.sh"), "cut", "--resume"]);

		expect(result.status, result.output).toBeNull();
		expect(readFileSync(join(pod, "runs/cut.cmd.sh"), "utf8")).toContain("bench-memory.ts");
		expect(existsSync(join(pod, "runs/cut.exit"))).toBe(false);
	}, 60_000);

	test("a pod checkout older than the kit is refused with how to update it", () => {
		rmSync(join(repo, "memorybench/src/cli/commands/plan.ts"));

		const result = exec("bash", [join(pod, "kit/pod/start_run.sh"), "stale"]);

		expect(result.status).not.toBe(0);
		expect(result.output).toContain("older than this kit");
		expect(result.output).toContain("lme push");
		expect(result.output).toContain("bootstrap.sh");
		expect(readdirSync(join(pod, "runs"))).toEqual([]);
	});

	const canary = (args: string[] = [], env: Record<string, string> = {}): Result =>
		exec(
			process.execPath,
			[
				"scripts/autoresearch-memorybench.ts",
				"run-canary",
				"--run-id",
				"canary",
				"--workspace",
				join(root, "canary"),
				...args,
			],
			env,
		);

	test("the local canary plans only local models", () => {
		const result = canary();
		expect(result.status, result.output).toBe(0);
		const [ingest, evaluate] = plans(result.output);

		const local = { endpoint: "http://127.0.0.1:8000/v1" };
		expect(ingest).toMatchObject({
			profile: "rules",
			questions: { mode: "ids", count: 12 },
			dreaming: [local],
			extraction: local,
			embeddings: { provider: "native" },
		});
		expect(evaluate).toMatchObject({ profile: "rules", dreaming: [local], answering: local, judge: local });
		expect(result.output).not.toContain("SIGNET_BENCH_EMBEDDING");
		expect(existsSync(join(root, "canary"))).toBe(false);
	}, 60_000);

	test.each([["--base-url"], ["--answer-base-url"]])(
		"the local canary refuses a remote %s",
		(flag) => {
			const result = canary([flag, "https://models.example.com/v1"], { ZAI_API_KEY: "test" });

			expect(result.status).not.toBe(0);
			expect(result.output).toContain("--local-only refuses a remote model");
		},
		60_000,
	);

	test("the local canary refuses a reused workspace configured for a remote model", () => {
		write(join(root, "canary/agents/data/signet.db"), "");
		write(
			join(root, "canary/agents/agent.yaml"),
			"inference:\n  targets:\n    background:\n      executor: zai-coding-cn\n      models:\n        default:\n          model: glm-5.3-flash\n",
		);

		const result = canary();

		expect(result.status).not.toBe(0);
		expect(result.output).toContain("--local-only refuses a remote model: dreaming background/default glm-5.3-flash");
	}, 60_000);

	function localWorkspace(embedding: string, extraTarget = ""): string {
		write(join(root, "local/agents/data/signet.db"), "");
		write(
			join(root, "local/agents/agent.yaml"),
			`${embedding}inference:
  targets:
    background:
      executor: openai-compatible
      endpoint: http://127.0.0.1:8000/v1
      models:
        default:
          model: local-model
${extraTarget}`,
		);
		return join(root, "local");
	}

	const localOnly = (
		workspace: string,
		args: string[] = [],
		profile = "rules",
		env: Record<string, string> = {},
	): Result =>
		wrapper(["ingest", "--local-only", "--dry-run", "--profile", profile, "--workspace", workspace, ...args], {
			OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
			...env,
		});

	const target = (name: string, fields: string): string =>
		`    ${name}:\n${fields}      models:\n        default:\n          model: ${name}-model\n`;

	test("a reused workspace plans every model it may use", () => {
		const acpx = "      executor: acpx\n      acpx:\n        agent: codex\n        bin: /usr/bin/acpx\n";
		const ollama = "      executor: ollama\n      endpoint: http://127.0.0.1:11434/v1\n";
		const pin = "  agents:\n    memorybench:\n      pinnedTargets:\n        memory_extraction: agent/default\n";
		const proxied = "      executor: anthropic\n      endpoint: https://proxy.example.com/team?key=sentinel\n";
		const others = `${target("agent", acpx)}${target("small", ollama)}${target("proxied", proxied)}`;
		const workspace = localWorkspace("", `${others}${pin}`);

		const result = wrapper(["ingest", "--dry-run", "--workspace", workspace], {
			OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
		});

		expect(result.status, result.output).toBe(0);
		expect(plans(result.output)[0]?.dreaming).toEqual([
			{
				target: "background/default",
				model: "local-model",
				provider: "openai-compatible",
				endpoint: "http://127.0.0.1:8000/v1",
			},
			{ target: "agent/default", model: "agent-model", provider: "acpx", endpoint: null },
			{ target: "small/default", model: "small-model", provider: "ollama", endpoint: "http://127.0.0.1:11434/v1" },
			{
				target: "proxied/default",
				model: "proxied-model",
				provider: "anthropic",
				endpoint: "https://proxy.example.com/team",
			},
		]);
		expect(result.output).not.toContain("Workspace setup:");
		expect(localOnly(workspace).output).toContain(
			"--local-only refuses a remote model: dreaming agent/default agent-model (acpx default endpoint)",
		);
	}, 60_000);

	test("a new Ollama workspace plans the default endpoint setup leaves it with", () => {
		const env = {
			SIGNET_BENCH_DREAMING_PROVIDER_FAMILY: "ollama",
			SIGNET_BENCH_DREAMING_ENDPOINT: "http://127.0.0.1:9999/v1",
			OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
		};

		const result = wrapper(["ingest", "--dry-run"], env);

		expect(result.status, result.output).toBe(0);
		expect(plans(result.output)[0]).toMatchObject({ dreaming: [{ provider: "ollama", endpoint: null }] });
		expect(wrapper(["ingest", "--dry-run", "--local-only"], env).output).toContain("--local-only refuses");
	}, 60_000);

	test("a reused workspace with inference turned off plans no Dreaming model", () => {
		const result = wrapper(["ingest", "--dry-run", "--workspace", localWorkspace("", "  enabled: false\n")], {
			OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
		});

		expect(result.status, result.output).toBe(0);
		expect(plans(result.output)[0]?.dreaming).toEqual([]);
	}, 60_000);

	test.each([
		["  enabled: false\n  targets: {}\n", true],
		["  enabled: true\n  targets: {}\n", false],
		["  targets: {}\n", false],
		['  enabled: "true"\n  targets: {}\n', false],
		['  enabled: "false"\n  targets: {}\n', false],
		["  enabled: null\n  targets: {}\n", false],
	])(
		"a reused workspace without targets and %j: accepted %p",
		(inference, accepted) => {
			const workspace = join(root, "empty");
			write(join(workspace, "agents/data/signet.db"), "");
			write(join(workspace, "agents/agent.yaml"), `inference:\n${inference}`);

			const result = wrapper(["ingest", "--dry-run", "--workspace", workspace]);

			expect(result.status === 0, result.output).toBe(accepted);
			if (accepted) expect(plans(result.output)[0]?.dreaming).toEqual([]);
			else expect(result.output).toContain("The workspace has no inference target with a model");
		},
		60_000,
	);

	test.each([
		["status", "-r", "earlier"],
		["list-questions", "-b", "dreaming-scenarios"],
		["help", "benchmarks"],
	])(
		"a preview of %s needs no inference target",
		(...command) => {
			const workspace = join(root, "empty");
			write(join(workspace, "agents/data/signet.db"), "");
			write(join(workspace, "agents/agent.yaml"), "inference:\n  targets: {}\n");

			const result = wrapper([...command, "--dry-run", "--workspace", workspace]);

			expect(result.status, result.output).toBe(0);
		},
		60_000,
	);

	test("a preview of list-questions needs no inference key", () => {
		const result = wrapper(["list-questions", "-b", "dreaming-scenarios", "--dry-run"]);

		expect(result.status, result.output).toBe(0);
		expect(result.output).toContain("MemoryBench command: bun src/index.ts list-questions");
	}, 60_000);

	test("a reused Ollama workspace on its default endpoint needs no key", () => {
		const account =
			"  accounts:\n    memorybench:\n      kind: api\n      providerFamily: ollama\n      credentialRef: SIGNET_BENCH_DREAMING_API_KEY\n";
		const ollama = target("small", "      executor: ollama\n      account: memorybench\n");

		const result = wrapper(["ingest", "--dry-run", "--workspace", localWorkspace("", `${ollama}${account}`)], {
			OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
		});

		expect(result.status, result.output).toBe(0);
	}, 60_000);

	test.each([
		["anthropic", "http://127.0.0.1:8000", false],
		["ollama", "http://127.0.0.1:11434", true],
		["llama-cpp", "http://localhost:8080/v1", true],
		["ollama", "https://models.example.com", false],
		["acpx", "http://127.0.0.1:8000/v1", false],
	])(
		"--local-only with a second %s target at %s: accepted %p",
		(executor, endpoint, accepted) => {
			const acpx = executor === "acpx" ? "      acpx:\n        agent: codex\n        bin: /usr/bin/acpx\n" : "";
			const fields = `      executor: ${executor}\n      endpoint: ${endpoint}\n${acpx}`;

			const result = localOnly(localWorkspace("", target("second", fields)));

			expect(result.status === 0, result.output).toBe(accepted);
		},
		60_000,
	);

	test.each([
		["memorybench", "SIGNET_BENCH_DREAMING_API_KEY", "", false],
		["memorybench", "SIGNET_BENCH_DREAMING_API_KEY", "test", true],
		["team", "SIGNET_BENCH_DREAMING_API_KEY", "", false],
		["team", "SIGNET_BENCH_DREAMING_API_KEY", "test", true],
		["memorybench", "TEAM_OPENROUTER_KEY", "", true],
	])(
		"a reused workspace whose %s account reads its key from %s with OPENROUTER_API_KEY=%j: accepted %p",
		(name, credentialRef, OPENROUTER_API_KEY, accepted) => {
			const account = `  accounts:\n    ${name}:\n      kind: api\n      providerFamily: openrouter\n      credentialRef: ${credentialRef}\n`;
			const local = "      executor: ollama\n      endpoint: http://127.0.0.1:11434\n      account: other\n";
			const other = `    other:\n      kind: api\n      providerFamily: zai-coding-cn\n      credentialRef: ${credentialRef}\n`;
			const routed = `${target("first", local)}${target("routed", `      executor: openrouter\n      account: ${name}\n`)}`;

			const result = wrapper(
				["ingest", "--dry-run", "--workspace", localWorkspace("", `${routed}${account}${other}`)],
				{
					OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
					OPENROUTER_API_KEY,
				},
			);

			expect(result.status === 0, result.output).toBe(accepted);
			if (!accepted) {
				expect(result.output).toContain("needs an API key for openrouter");
				expect(result.output).toContain("or OPENROUTER_API_KEY");
			}
		},
		60_000,
	);

	test.each([
		["https://embed.example.com", false],
		["http://127.0.0.1:11434", true],
		["0.0.0.0:11434", true],
	])(
		"--local-only with OLLAMA_HOST=%s: accepted %p",
		(host, accepted) => {
			const result = localOnly(localWorkspace("embedding:\n  provider: native\n"), [], "rules", { OLLAMA_HOST: host });

			expect(result.status === 0, result.output).toBe(accepted);
			if (!accepted) expect(result.output).toContain("OLLAMA_HOST https://embed.example.com");
		},
		60_000,
	);

	test.each(["endpoint", "baseUrl", "base_url"])(
		"a reused workspace may name its loopback endpoint %s",
		(key) => {
			const workspace = localWorkspace("");
			const path = join(workspace, "agents/agent.yaml");
			write(path, readFileSync(path, "utf8").replace("endpoint:", `${key}:`));

			const result = localOnly(workspace);

			expect(result.status, result.output).toBe(0);
			expect(plans(result.output)[0]).toMatchObject({ dreaming: [{ endpoint: "http://127.0.0.1:8000/v1" }] });
		},
		60_000,
	);

	test.each([
		["embedding:\n  provider: openai\n", "", [], "embedding provider openai (default endpoint)"],
		["embedding:\n  provider: ollama\n  base_url: https://embed.example.com\n", "", [], "embedding provider ollama"],
		["embedding:\n  provider: native\n  base_url: https://embed.example.com\n", "", [], "embedding provider native"],
		[
			"",
			"    extra:\n      executor: anthropic\n      models:\n        default:\n          model: remote\n",
			[],
			"dreaming extra/default remote",
		],
		["", "", ["-p", "rag"], "MemoryBench provider rag"],
	])(
		"--local-only refuses %j %j %j",
		(embedding, target, args, reason) => {
			const result = localOnly(localWorkspace(embedding, target), args);

			expect(result.status).not.toBe(0);
			expect(result.output).toContain(reason);
		},
		60_000,
	);

	test.each([
		["embedding:\n  provider: none\n"],
		['embedding:\n  provider: native\n  base_url: "   "\n'],
		["embedding:\n  provider: ollama\n  base_url: http://127.0.0.1:11434\n"],
		["embedding:\n  provider: ollama\n"],
		["embedding:\n  provider: llama-cpp\n"],
	])(
		"--local-only accepts %j",
		(embedding) => {
			const result = localOnly(localWorkspace(embedding));

			expect(result.status, result.output).toBe(0);
		},
		60_000,
	);

	test.each(["rules", "dreaming", "supermemory-parity"])(
		"--local-only accepts the %s profile",
		(profile) => {
			const result = localOnly(localWorkspace("embedding:\n  provider: none\n"), [], profile);

			expect(result.status, result.output).toBe(0);
		},
		60_000,
	);

	test("the OpenRouter snapshot covers the models a resumed reused workspace runs", () => {
		write(join(repo, "surfaces/dashboard/build/index.html"), "");
		write(join(root, "router/agents/data/signet.db"), "");
		write(
			join(root, "router/agents/agent.yaml"),
			"inference:\n  targets:\n    background:\n      executor: openrouter\n      models:\n        default:\n          model: vendor/dreaming\n",
		);
		checkpoint("routed", ["q1"], "openrouter:vendor/judge", "openrouter:vendor/answering");

		const result = wrapper(["--resume", "run", "-r", "routed", "--no-build", "--workspace", join(root, "router")], {
			OPENROUTER_API_KEY: "test",
			SIGNET_BENCH_OPENROUTER_BASE_URL: "http://127.0.0.1:9",
			SIGNET_BENCH_DREAMING_CONCURRENCY: "0",
		});

		const start = join(repo, "memorybench/data/openrouter-snapshots/routed/start.json");
		expect(existsSync(start), result.output).toBe(true);
		expect(Object.keys(JSON.parse(readFileSync(start, "utf8")).endpoints).sort()).toEqual([
			"vendor/answering",
			"vendor/dreaming",
			"vendor/judge",
		]);
	}, 60_000);

	test.each([[["--dry-run"]], [["--no-build"]]])(
		"no key in an endpoint URL is printed %p",
		(args) => {
			write(join(repo, "surfaces/dashboard/build/index.html"), "");
			const secret = (path: string): string => `http://user:sentinel-pw@127.0.0.1:8000/${path}?key=sentinel-query`;

			const result = wrapper(["run", "--profile", "rules", "-j", "local:m", "-m", "local:m", ...args], {
				SIGNET_BENCH_DREAMING_PROVIDER_FAMILY: "openai-compatible",
				SIGNET_BENCH_DREAMING_ENDPOINT: secret("dreaming"),
				LOCAL_LLM_BASE_URL: secret("local"),
				OPENAI_BASE_URL: secret("openai"),
			});

			expect(plans(result.output)[0]).toMatchObject({
				dreaming: [{ endpoint: "http://127.0.0.1:8000/dreaming" }],
				judge: { endpoint: "http://127.0.0.1:8000/local" },
				extraction: { endpoint: "http://127.0.0.1:8000/openai" },
			});
			expect(result.output).not.toContain("sentinel");
		},
		60_000,
	);

	test("the canary hides keys in its printed commands and still passes them on", () => {
		write(
			join(repo, "scripts/bench-memory.ts"),
			`console.log("received", process.env.OPENAI_API_KEY === "sk-sentinel");`,
		);

		const result = canary([], { OPENAI_API_KEY: "sk-sentinel" });

		expect(result.output).toContain("received true");
		expect(result.output).toContain("OPENAI_API_KEY=");
		expect(result.output).not.toContain("sk-sentinel");
	}, 60_000);

	test.each([[["--dry-run"]], [[]]])(
		"a missing credential leaves no scratch directory %p",
		(args) => {
			const result = wrapper([...args]);

			expect(result.output).toContain("needs an API key");
			expect(readdirSync(join(root, "tmp")).filter((name) => name.startsWith("signet-memorybench-"))).toEqual([]);
		},
		60_000,
	);

	test("a failed setup removes the scratch directory", () => {
		write(join(repo, "surfaces/dashboard/build/index.html"), "");

		const result = wrapper(["--no-build"], { ZAI_API_KEY: "test" });

		expect(result.output).toContain("setup");
		expect(result.status).not.toBe(0);
		expect(readdirSync(join(root, "tmp")).filter((name) => name.startsWith("signet-memorybench-"))).toEqual([]);
	}, 60_000);

	test("the RunPod entry points are executable", () => {
		const scripts = ["lme", "rpx.sh", "pod.sh"].map((name) => `scripts/bench-runpod/${name}`);
		const tracked = spawnSync("git", ["ls-files", "-s", ...scripts], { cwd: sourceRoot, encoding: "utf8" }).stdout;

		expect(
			tracked
				.trim()
				.split("\n")
				.map((line) => line.slice(0, 6)),
		).toEqual(["100755", "100755", "100755"]);
	});
});
