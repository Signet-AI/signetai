import { writeSync } from "node:fs";
import { devNull } from "node:os";
import { attempt, DAEMON_RUNTIME_ENV, execFileHidden } from "@signet/core";

const START_CHECK = "start-check";
const ANSWER = "signet-start-check:";
const START_CHECK_TIMEOUT_MS = 30_000;

export type DaemonCommand = readonly [string, ...string[]];

const REFUSED = "The running daemon was left alone, because a new one could not start:";

export type DaemonStartRefusal = string | null | undefined;

export function isDaemonStartCheck(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[DAEMON_RUNTIME_ENV] === START_CHECK;
}

export function answerDaemonStartCheck(refusal: string | null): never {
	writeSync(1, `\n${ANSWER}${JSON.stringify(refusal)}\n`);
	process.exit(0);
}

function readAnswer(stdout: string): DaemonStartRefusal {
	const line = stdout.split("\n").find((entry) => entry.startsWith(ANSWER));
	const answer: unknown = line === undefined ? undefined : attempt(() => JSON.parse(line.slice(ANSWER.length)));
	if (answer === null) return null;
	return typeof answer === "string" ? `${REFUSED} ${answer}` : undefined;
}

export function checkDaemonStart(
	[file, ...args]: DaemonCommand,
	env: NodeJS.ProcessEnv,
	timeoutMs = START_CHECK_TIMEOUT_MS,
): Promise<DaemonStartRefusal> {
	const checkEnv = {
		...env,
		SIGNET_DAEMON_ENTRYPOINT: "1",
		[DAEMON_RUNTIME_ENV]: START_CHECK,
		SIGNET_LOG_FILE: devNull,
		BUN_INSPECT: "",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
	};
	return new Promise((resolve) => {
		execFileHidden(
			file,
			args,
			{ encoding: "utf8", env: checkEnv, timeout: timeoutMs, killSignal: "SIGKILL" },
			(error, stdout) => {
				const spawnFailed = error !== null && "syscall" in error && String(error.syscall).startsWith("spawn");
				if (spawnFailed) return resolve(`${REFUSED} ${error.message}`);
				const answer = readAnswer(stdout);
				const timedOut = answer === undefined && error !== null && "killed" in error && error.killed === true;
				resolve(timedOut ? `${REFUSED} it did not answer within ${timeoutMs / 1000} seconds` : answer);
			},
		);
	});
}
