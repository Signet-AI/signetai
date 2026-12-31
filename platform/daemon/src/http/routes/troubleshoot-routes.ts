import { spawnHidden } from "@signet/core";
import type { Hono } from "hono";
import { logger } from "../../runtime/logging/logger.js";
import { OWN_PROCESS_GROUP, PROCESS_TERM_GRACE_MS, type ProcessTree, ownProcessTree } from "../../runtime/process/tree";
import { type DaemonLifecycleAction, requestDaemonLifecycle } from "../../runtime/shutdown/lifecycle";
import { openBoundedSse } from "../server/sse-stream.js";
import { which } from "../../runtime/service/which.js";
import { decodeBody } from "../server/request-body";

type TroubleshootCommand =
	| { readonly args: readonly string[]; readonly effect: "read" | "write" }
	| { readonly args: readonly string[]; readonly effect: "lifecycle"; readonly action: DaemonLifecycleAction };

const TROUBLESHOOT_COMMANDS: Readonly<Record<string, TroubleshootCommand>> = {
	status: { args: ["status"], effect: "read" },
	"daemon-status": { args: ["daemon", "status"], effect: "read" },
	"daemon-logs": { args: ["daemon", "logs", "--lines", "50"], effect: "read" },
	"embed-audit": { args: ["embed", "audit"], effect: "read" },
	"embed-backfill": { args: ["embed", "backfill"], effect: "write" },
	sync: { args: ["sync"], effect: "write" },
	"recall-test": { args: ["recall", "test query"], effect: "read" },
	"skill-list": { args: ["skill", "list"], effect: "read" },
	"secret-list": { args: ["secret", "list"], effect: "read" },
	"daemon-stop": { args: ["daemon", "stop"], effect: "lifecycle", action: "stop" },
	"daemon-restart": { args: ["daemon", "restart"], effect: "lifecycle", action: "restart" },
	update: { args: ["update", "install"], effect: "write" },
};

const TIME_LIMIT_MS = { read: 60_000, write: 20 * 60_000 } as const;

export interface TroubleshootRouteDeps {
	readonly resolveExecutable?: typeof which;
	readonly spawnCommand?: typeof spawnHidden;
}

export function registerTroubleshootRoutes(app: Hono, deps: TroubleshootRouteDeps = {}): void {
	const resolveExecutable = deps.resolveExecutable ?? which;
	const spawnCommand = deps.spawnCommand ?? spawnHidden;
	const runningWrites = new Map<string, ProcessTree>();

	app.get("/api/troubleshoot/commands", (c) => {
		return c.json({
			commands: Object.entries(TROUBLESHOOT_COMMANDS).map(([key, { args }]) => ({
				key,
				display: `signet ${args.join(" ")}`,
			})),
		});
	});

	app.post("/api/troubleshoot/exec", async (c) => {
		const { key } = await decodeBody(c, "TroubleshootExecBody");

		const command = TROUBLESHOOT_COMMANDS[key];
		if (!command) {
			return c.json({ error: `Unknown command: ${key}` }, 400);
		}
		const display = `signet ${command.args.join(" ")}`;

		if (command.effect === "lifecycle") {
			const { action } = command;
			const lifecycle = openBoundedSse({
				requestSignal: c.req.raw.signal,
				onStart(producer) {
					if (producer.signal.aborted) return;
					producer.write({ type: "started", key, command: display });
					void requestDaemonLifecycle(action, `troubleshoot:${action}`)
						.then(({ mode }) => {
							producer.write({ type: "accepted", action, mode, pid: process.pid });
							if (action === "stop")
								producer.write({
									type: "stdout",
									data: "Stop accepted. The daemon is shutting down and the dashboard will lose connection.\n",
								});
						})
						.catch((error: unknown) => {
							producer.write({ type: "error", message: error instanceof Error ? error.message : String(error) });
						})
						.finally(() => producer.close());
				},
			});

			return lifecycle.response;
		}

		const resolved = resolveExecutable("signet");
		if (!resolved) {
			return c.json({ error: "Binary not found: signet" }, 500);
		}

		const { CLAUDECODE: _cc, SIGNET_NO_HOOKS: _, ...baseEnv } = process.env;
		const { effect, args } = command;
		const timeLimitMs = TIME_LIMIT_MS[effect];
		if (runningWrites.has(key)) {
			return c.json({ error: `${display} is already running` }, 409);
		}

		const stream = openBoundedSse({
			requestSignal: c.req.raw.signal,
			highWaterMarkBytes: 512 * 1024,
			maxFrameBytes: 256 * 1024,
			onStart(producer) {
				if (producer.signal.aborted) return;
				const child = spawnCommand(resolved, [...args], {
					...OWN_PROCESS_GROUP,
					stdio: "pipe",
					env: { ...baseEnv, SIGNET_NO_HOOKS: "1", FORCE_COLOR: "0" },
				});
				const tree = ownProcessTree(child);
				if (effect === "write") runningWrites.set(key, tree);
				let timedOut = false;
				let childFinished = false;
				let outputPaused = false;
				let flushingOutput = false;
				let terminalEvent:
					| { readonly type: "exit"; readonly code: number }
					| { readonly type: "error"; readonly message: string }
					| undefined;
				const outputFrameChars = 32 * 1024;
				const outputPauseBytes = 128 * 1024;
				const outputResumeBytes = 64 * 1024;
				const pendingOutput: { readonly type: "stdout" | "stderr"; readonly data: string; offset: number }[] = [];

				const pauseOutput = (): void => {
					if (outputPaused || producer.isClosed) return;
					outputPaused = true;
					child.stdout?.pause();
					child.stderr?.pause();
				};
				const finishOutput = (): void => {
					if (
						!childFinished ||
						pendingOutput.length > 0 ||
						outputPaused ||
						terminalEvent === undefined ||
						producer.isClosed
					)
						return;
					producer.write(terminalEvent);
					producer.close();
				};
				const resumeOutput = (): void => {
					if (outputPaused || pendingOutput.length > 0 || producer.isClosed) return;
					child.stdout?.resume();
					child.stderr?.resume();
				};
				const flushOutput = (): void => {
					if (flushingOutput || outputPaused || producer.isClosed) return;
					flushingOutput = true;
					try {
						while (pendingOutput.length > 0 && !outputPaused && !producer.isClosed) {
							const next = pendingOutput[0];
							if (!next) break;
							if (next.offset >= next.data.length) {
								pendingOutput.shift();
								continue;
							}
							let end = Math.min(next.offset + outputFrameChars, next.data.length);
							if (end < next.data.length) {
								const before = next.data.charCodeAt(end - 1);
								const after = next.data.charCodeAt(end);
								if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1;
							}
							const status = producer.write({ type: next.type, data: next.data.slice(next.offset, end) });
							if (status === "closed" || status === "overflow") break;
							next.offset = end;
							if (next.offset >= next.data.length) pendingOutput.shift();
							if (producer.queuedBytes >= outputPauseBytes) pauseOutput();
						}
					} finally {
						flushingOutput = false;
					}
					finishOutput();
					resumeOutput();
				};
				producer.addDrainListener((queuedBytes) => {
					if (outputPaused && queuedBytes <= outputResumeBytes && !producer.isClosed) {
						outputPaused = false;
						flushOutput();
					}
				});

				const writeOutput = (type: "stdout" | "stderr", chunk: Buffer): void => {
					if (producer.isClosed) return;
					pendingOutput.push({ type, data: chunk.toString("utf-8"), offset: 0 });
					flushOutput();
				};

				child.stdout?.on("data", (chunk: Buffer) => writeOutput("stdout", chunk));
				child.stderr?.on("data", (chunk: Buffer) => writeOutput("stderr", chunk));

				const finishChild = (event: NonNullable<typeof terminalEvent>): void => {
					if (childFinished) return;
					childFinished = true;
					terminalEvent = event;
					flushOutput();
				};
				const stopChild = async (): Promise<void> => {
					while (!(await tree.end(PROCESS_TERM_GRACE_MS))) {
						if (childFinished) continue;
						logger.error("daemon", "Troubleshooting command could not be stopped", undefined, { key });
						finishChild({ type: "error", message: `${display} could not be stopped and may still be running` });
					}
					if (runningWrites.get(key) === tree) runningWrites.delete(key);
				};
				const limit = setTimeout(() => {
					timedOut = true;
					logger.warn("daemon", "Troubleshooting command exceeded its time limit", { key, timeLimitMs });
					void stopChild();
				}, timeLimitMs);
				limit.unref?.();

				producer.signal.addEventListener(
					"abort",
					() => {
						pendingOutput.length = 0;
						if (effect === "read") void stopChild();
						child.stdout?.resume();
						child.stderr?.resume();
					},
					{ once: true },
				);
				producer.write({ type: "started", key, command: display });

				const settle = async (event: NonNullable<typeof terminalEvent>): Promise<void> => {
					clearTimeout(limit);
					await stopChild();
					if (effect === "write" && producer.signal.aborted)
						logger.info("daemon", "Troubleshooting command ended after its client left", { key, ...event });
					finishChild(
						timedOut
							? {
									type: "error",
									message: `${display} exceeded its ${timeLimitMs / 1000} second limit and was stopped`,
								}
							: event,
					);
				};
				child.on("close", (code) => void settle({ type: "exit", code: code ?? 1 }));
				child.on("error", (error) => void settle({ type: "error", message: error.message }));
			},
		});

		return stream.response;
	});
}
