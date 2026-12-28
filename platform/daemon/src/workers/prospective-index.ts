import type { DomainCommand, DomainProgress, DomainWriteHeader, HintLease } from "@signet/core-binding";
import { attempt, type LlmProvider, type PipelineHintsConfig, redactCredentials } from "@signet/core";
import { DbWriteQueueFullError, type DbAccessor, type WriteDb } from "../db/owner/accessor";
import { getDbOwnerForAccessor } from "../db/owner/runtime";
import { type DbOwnerClient, isDbOwnerUnavailable } from "../db/owner/client";
import { logger } from "../runtime/logging/logger";
import type { PipelineV2Config } from "../config/memory-config";
import { isSystemPressureHigh } from "../telemetry/pressure/system-pressure";
export const HINTS_WORKER_STOP_GRACE_MS = 250;

export interface HintsWorkerHandle {
	stop(): Promise<void>;
	readonly running: boolean;
}

interface HintPayload {
	readonly memoryId: string;
	readonly content: string;
}

function buildPrompt(content: string, max: number): string {
	return [
		"Given this fact stored in a personal memory system:",
		`"${content}"`,
		"",
		`Generate ${max} diverse questions or cues a user might use in the future when this fact would be helpful. Include:`,
		`- Direct questions ("Where does X live?")`,
		`- Temporal questions ("When did X happen?")`,
		`- Relational questions ("Who is X's partner?")`,
		`- Indirect/conversational cues ("Tell me about X's move")`,
		"",
		"Return ONLY the questions, one per line. No numbering, no bullets.",
	].join("\n");
}

const PROMPT_RESIDUE_PATTERNS = [
	/\bhowever\b/i,
	/\bbut note\b/i,
	/\balternatively\b/i,
	/\bthe problem says\b/i,
	/\bthe fact says\b/i,
	/\bdiverse questions?\b/i,
	/\bdiverse cues?\b/i,
	/\bwe need to\b/i,
	/\blet'?s\b/i,
	/\bmake sure\b/i,
];

const GENERIC_LABEL_CUE_PATTERNS = [
	/^(who requested|when|current status|what is the current status)\s*:/i,
	/^(direct|temporal|relational|indirect|conversational)\s*:/i,
];
function isHintLine(line: string): boolean {
	if (PROMPT_RESIDUE_PATTERNS.some((pattern) => pattern.test(line))) return false;
	if (GENERIC_LABEL_CUE_PATTERNS.some((pattern) => pattern.test(line))) return false;
	if (line.endsWith("?")) return true;
	if (
		/^(tell|describe|explain|show|what|who|where|when|why|how|which|does|did|is|are|can|could|has|have|will|would)/i.test(
			line,
		)
	)
		return true;
	return false;
}

export async function generateHints(
	provider: LlmProvider,
	content: string,
	cfg: PipelineHintsConfig,
): Promise<readonly string[]> {
	const prompt = buildPrompt(redactCredentials(content), cfg.max);
	const raw = await provider.generate(prompt, {
		timeoutMs: cfg.timeout,
		maxTokens: cfg.maxTokens,
	});
	const stripped = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
	const lines = stripped
		.split("\n")
		.map((l) =>
			l
				.replace(/^\d+[.)]\s*/, "")
				.replace(/^[-*]\s*/, "")
				.trim(),
		)
		.filter((l) => l.length > 10 && l.length < 300 && isHintLine(l));
	logger.debug("pipeline", "Hints generated", {
		rawLen: raw.length,
		parsed: lines.length,
	});
	return lines;
}

type HintCommand = Extract<
	DomainCommand,
	{ op: `job.${"lease" | "recover" | "renew" | "release" | "fail" | "settle"}Hints` }
>;

const HINT_LEASE_MS = 30_000;
const HINT_OWNER_DEADLINE_MS = 3_000;

function hintHeader(job?: HintLease): DomainWriteHeader {
	return {
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		deadlineMs: HINT_OWNER_DEADLINE_MS,
		actor: job ? { kind: "continuation", continuation: { kind: "hints", lease: job.lease } } : { kind: "scheduler" },
		target: job ? { kind: "agent", scope: job.scope } : { kind: "workspace" },
	};
}

function staleHintLease(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.message.startsWith("AUTHORITY_CHANGED:") || ("code" in error && error.code === "AUTHORITY_CHANGED"))
	);
}

function isRetryableWriteAdmissionError(error: unknown): boolean {
	return error instanceof DbWriteQueueFullError || isDbOwnerUnavailable(error);
}

export function startHintsWorker(deps: {
	readonly accessor: DbAccessor;
	readonly provider: LlmProvider;
	readonly pipelineCfg: PipelineV2Config;
	readonly recoverLeasesOnStart?: boolean;
	readonly owner?: Pick<DbOwnerClient, "submit">;
}): HintsWorkerHandle {
	const { accessor, provider, pipelineCfg } = deps;
	const rawCfg = pipelineCfg.hints;
	if (!rawCfg?.enabled) {
		return { stop: async () => {}, running: false };
	}
	const cfg = rawCfg;
	const recoverLeasesOnStart = deps.recoverLeasesOnStart === true;
	async function submit<T>(command: HintCommand, operation: string = command.op): Promise<T> {
		const owner = deps.owner ?? (await getDbOwnerForAccessor(accessor));
		return owner.submit<T>(
			{ kind: "domain", ownerKind: "domain_job", command },
			{
				operation: `pipeline.prospective-index.${operation}`,
				lane: "write",
				deadlineMs: HINT_OWNER_DEADLINE_MS,
				estimatedWorkUnits: command.op === "job.recoverHints" ? command.payload.input.page.limit : 1,
			},
		).result;
	}
	async function recoverHints(): Promise<void> {
		const result = await submit<DomainProgress>({
			op: "job.recoverHints",
			payload: { ...hintHeader(), input: { page: { limit: 32, cursor: null } } },
		});
		if (result.changed > 0)
			logger.info("pipeline", "Recovered expired prospective index leases", { count: result.changed });
	}

	let running = true;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let tickPromise: Promise<void> | null = null;
	let stopPromise: Promise<void> | null = null;
	type PendingWrite = {
		readonly kind: "completion" | "failure" | "recovery";
		readonly job: HintLease;
		readonly run: () => Promise<void>;
		readonly retryAt: number;
	};
	let pendingWrite: PendingWrite | null = null;

	function failureWrite(job: HintLease, error: string, recovery = false): PendingWrite {
		const reason = error.slice(0, 1000).trim() || "Hint job failed";
		const command = { op: "job.failHints", payload: { ...hintHeader(job), input: { reason } } } as const;
		return {
			kind: recovery ? "recovery" : "failure",
			job,
			retryAt: 0,
			run: async () => {
				await submit(command, recovery ? "recover" : "fail");
			},
		};
	}

	async function executePendingWrite(write: PendingWrite, ignoreRetryAt = false): Promise<boolean> {
		if (!ignoreRetryAt && write.retryAt > Date.now()) return false;
		try {
			await write.run();
			if (pendingWrite === write) pendingWrite = null;
			return true;
		} catch (error) {
			if (staleHintLease(error)) {
				if (pendingWrite === write) pendingWrite = null;
				return false;
			}
			const retryable = isRetryableWriteAdmissionError(error);
			if (retryable) {
				if (pendingWrite === write) {
					pendingWrite = { ...write, retryAt: Date.now() + Math.max(cfg.poll, 25) };
				}
				logger.warn("pipeline", "Hints worker write admission deferred", {
					jobId: write.job.lease.jobId,
					memoryId: write.job.memory.id,
					kind: write.kind,
					retryable: true,
					error: error instanceof Error ? error.message : String(error),
				});
				return false;
			}
			if (write.kind === "completion") {
				const message = error instanceof Error ? error.message : String(error);
				const failure = failureWrite(write.job, message);
				pendingWrite = failure;
				await executePendingWrite(failure);
				return false;
			}
			if (write.kind === "failure") {
				const message = error instanceof Error ? error.message : String(error);
				const recovery = failureWrite(write.job, message, true);
				pendingWrite = recovery;
				return executePendingWrite(recovery);
			}
			if (write.kind === "recovery") {
				if (pendingWrite === write) {
					pendingWrite = { ...write, retryAt: Date.now() + Math.max(cfg.poll, 25) };
				}
				logger.warn("pipeline", "Hints worker lease recovery deferred", {
					jobId: write.job.lease.jobId,
					memoryId: write.job.memory.id,
					retryable: false,
					error: error instanceof Error ? error.message : String(error),
				});
				return false;
			}
			if (pendingWrite === write) pendingWrite = null;
			logger.warn("pipeline", "Hints worker write admission failed", {
				jobId: write.job.lease.jobId,
				memoryId: write.job.memory.id,
				kind: write.kind,
				retryable: false,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	async function apply(write: PendingWrite): Promise<boolean> {
		pendingWrite = write;
		return executePendingWrite(write);
	}

	async function release(job: HintLease): Promise<void> {
		const command = {
			op: "job.releaseHints",
			payload: { ...hintHeader(job), input: { reason: "Hints worker stopped" } },
		} as const;
		await apply({
			kind: "recovery",
			job,
			retryAt: 0,
			run: async () => {
				await submit(command);
			},
		});
	}

	async function generate(job: HintLease): Promise<readonly string[]> {
		const renew = setInterval(() => {
			if (!running) return;
			const header = hintHeader(job);
			void submit({
				op: "job.renewHints",
				payload: { ...header, input: { expiresAt: new Date(Date.now() + HINT_LEASE_MS).toISOString() } },
			}).catch((error) => {
				nextRecoveryAt = Date.now();
				logger.warn("pipeline", "Hints lease renewal failed", { jobId: job.lease.jobId, error: String(error) });
			});
		}, HINT_LEASE_MS / 3);
		try {
			return await generateHints(provider, job.content, cfg);
		} finally {
			clearInterval(renew);
		}
	}

	let nextRecoveryAt = Date.now() + HINT_LEASE_MS;
	let requestedLease: { command: Extract<DomainCommand, { op: "job.leaseHints" }>; expiry: number } | null = null;
	async function lease(): Promise<HintLease | null> {
		const now = Date.now();
		if (!requestedLease || requestedLease.expiry <= now) {
			const header = hintHeader();
			const expiry = now + HINT_LEASE_MS;
			requestedLease = {
				expiry,
				command: {
					op: "job.leaseHints",
					payload: {
						...header,
						input: { lease: { token: header.requestId, expiresAt: new Date(expiry).toISOString() } },
					},
				},
			};
		}
		try {
			const result = await submit<HintLease | null>(requestedLease.command);
			requestedLease = null;
			return result;
		} catch (error) {
			if (!isRetryableWriteAdmissionError(error)) requestedLease = null;
			throw error;
		}
	}

	async function tick(): Promise<void> {
		if (!running) return;
		let delay = cfg.poll;
		try {
			if (isSystemPressureHigh()) return;
			if (pendingWrite) {
				await executePendingWrite(pendingWrite);
				return;
			}
			if (Date.now() >= nextRecoveryAt) {
				nextRecoveryAt = Date.now() + HINT_LEASE_MS;
				await recoverHints();
			}
			const job = await lease();
			if (!job) return;
			if (!running) {
				await release(job);
				return;
			}
			const hints = await (async () => {
				try {
					const payload: unknown = attempt(() => JSON.parse(job.payload ?? "null"));
					if (
						!payload ||
						typeof payload !== "object" ||
						!("memoryId" in payload) ||
						payload.memoryId !== job.memory.id
					) {
						throw new Error("invalid payload");
					}
					return await generate(job);
				} catch (error) {
					if (!running) await release(job);
					else await apply(failureWrite(job, error instanceof Error ? error.message : String(error)));
					return undefined;
				}
			})();
			if (!hints) return;
			if (!running) {
				await release(job);
				return;
			}
			const command: HintCommand = {
				op: "job.settleHints",
				payload: { ...hintHeader(job), input: { hints: [...hints] } },
			};
			if (
				await apply({
					kind: "completion",
					job,
					retryAt: 0,
					run: async () => {
						await submit(command);
					},
				})
			) {
				logger.debug("pipeline", "Prospective hint job settled", { memoryId: job.memory.id, hints: hints.length });
			}
		} catch (error) {
			delay = Math.max(cfg.poll, 100);
			logger.warn("pipeline", "Hints worker tick failed", { error: String(error) });
		} finally {
			if (running) schedule(delay);
			else if (pendingWrite) startDeferredDrain();
		}
	}

	function schedule(delay = cfg.poll): void {
		if (!running) return;
		timer = setTimeout(() => {
			const current = tick();
			tickPromise = current;
			void current.then(
				() => {
					if (tickPromise === current) tickPromise = null;
				},
				() => {
					if (tickPromise === current) tickPromise = null;
				},
			);
		}, delay);
	}

	async function drainPendingWrite(deadlineAt: number, logExpired = true): Promise<void> {
		while (pendingWrite && Date.now() < deadlineAt) {
			const write = pendingWrite;
			const waitMs = Math.min(Math.max(0, write.retryAt - Date.now()), 25, Math.max(0, deadlineAt - Date.now()));
			if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
			if (pendingWrite !== write) continue;
			if (Date.now() >= deadlineAt) break;
			if (!(await waitForPromiseOrDeadline(executePendingWrite(write, true), deadlineAt))) break;
		}
		if (pendingWrite && logExpired) {
			logger.warn("pipeline", "Hints worker shutdown drain expired", {
				jobId: pendingWrite.job.lease.jobId,
				memoryId: pendingWrite.job.memory.id,
				kind: pendingWrite.kind,
				retryable: false,
			});
		}
	}

	function startDeferredDrain(): void {
		void drainPendingWrite(Date.now() + HINTS_WORKER_STOP_GRACE_MS, false).catch((error) => {
			logger.warn("pipeline", "Hints worker post-stop recovery drain failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async function waitForPromiseOrDeadline(promise: Promise<unknown>, deadlineAt: number): Promise<boolean> {
		let settled = false;
		const completion = promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		const remainingMs = Math.max(0, deadlineAt - Date.now());
		if (remainingMs > 0) {
			let timeout: ReturnType<typeof setTimeout> | null = null;
			const deadline = new Promise<void>((resolve) => {
				timeout = setTimeout(resolve, remainingMs);
			});
			await Promise.race([completion, deadline]);
			if (timeout !== null) clearTimeout(timeout);
		}
		return settled;
	}
	if (recoverLeasesOnStart) {
		void recoverHints()
			.catch((error) => {
				logger.warn("pipeline", "Prospective index lease recovery before worker start failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => {
				if (running) schedule();
			});
	} else {
		schedule();
	}

	return {
		async stop() {
			if (stopPromise) return stopPromise;
			stopPromise = (async () => {
				running = false;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				const deadlineAt = Date.now() + HINTS_WORKER_STOP_GRACE_MS;
				const tickAtStop = tickPromise;
				if (tickAtStop && !(await waitForPromiseOrDeadline(tickAtStop, deadlineAt))) {
					logger.warn("pipeline", "Hints worker shutdown tick still in flight", {
						graceMs: HINTS_WORKER_STOP_GRACE_MS,
						pendingWrite: pendingWrite?.kind ?? null,
					});
					return;
				}
				await drainPendingWrite(deadlineAt);
				if (pendingWrite?.retryAt && pendingWrite.retryAt > Date.now()) startDeferredDrain();
			})();
			return stopPromise;
		},
		get running() {
			return running;
		},
	};
}

export function enqueueHintsJob(db: WriteDb, memoryId: string, content: string): boolean {
	const id = crypto.randomUUID();
	const now = new Date().toISOString();
	const payload = JSON.stringify({ memoryId, content } satisfies HintPayload);
	const result = db
		.prepare(
			`INSERT INTO memory_jobs
			 (id, memory_id, job_type, status, payload, attempts, max_attempts, created_at, updated_at)
			 SELECT ?, ?, 'prospective_index', 'pending', ?, 0, 3, ?, ?
			 WHERE NOT EXISTS (
			   SELECT 1 FROM memory_jobs
			    WHERE memory_id = ? AND job_type = 'prospective_index' AND status IN ('pending', 'leased')
			 )`,
		)
		.run(id, memoryId, payload, now, now, memoryId);
	return result.changes > 0;
}
