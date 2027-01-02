import { randomUUID } from "node:crypto";
import type { MemoryEmbeddingResult } from "@signet/core-binding";
import type { PipelineEmbeddingTrackerConfig, PipelineRepairConfig } from "@signet/core";
import type { DbAccessor } from "../../db/owner/accessor";
import { DbOwnerError } from "../../db/owner/errors";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { listStaleEmbeddingRows } from "./coverage";
import { embeddingProfileFingerprint } from "./profile";
import { isActiveEmbeddingConfig } from "./state";
import {
	acquireEmbeddingRepairLease,
	computeRetryBackoffMs,
	finishEmbeddingRepairLease,
	loadEmbeddingRepairFailures,
} from "./repair-state";
import { logger } from "../../runtime/logging/logger";
import type { EmbeddingConfig } from "../../config/memory-config";
import { isSystemPressureHigh } from "../../telemetry/pressure/system-pressure";
import { awaitEmbeddingProviderAvailable } from "../../inference/embeddings/circuit-breaker";

export interface EmbeddingTrackerStats {
	readonly running: boolean;
	readonly processed: number;
	readonly failed: number;
	readonly skippedCycles: number;
	readonly lastCycleAt: string | null;
	readonly queueDepth: number;
}

export interface EmbeddingTrackerHandle {
	stop(): Promise<void>;
	readonly running: boolean;
	getStats(): EmbeddingTrackerStats;
}

interface StaleRow {
	readonly id: string;
	readonly content: string;
	readonly contentHash: string;
	readonly currentModel: string | null;
}

interface FailureState {
	readonly count: number;
	readonly retryAt: number;
}

type FailureMap = Map<string, FailureState>;

interface CycleSuccess<Row extends StaleRow> {
	readonly row: Row;
	readonly vector: readonly number[];
	readonly contentHash: string;
}

interface CycleResult<Row extends StaleRow> {
	readonly queueDepth: number;
	readonly failed: number;
	readonly failedRows: readonly Row[];
	readonly results: readonly CycleSuccess<Row>[];
}

export function computeEmbeddingRetryBackoffMs(count: number, pollMs: number): number {
	return computeRetryBackoffMs(count, pollMs);
}

function failureKey(row: StaleRow, model: string): string {
	return `${row.id}:${row.contentHash}:${model}`;
}

function clearRowFailures(failures: FailureMap, row: StaleRow, model: string): void {
	const prefix = `${row.id}:`;
	for (const key of failures.keys()) {
		if (!key.startsWith(prefix)) continue;
		if (!key.endsWith(`:${model}`)) continue;
		failures.delete(key);
	}
}

export async function processEmbeddingCycle<Row extends StaleRow>(
	rows: readonly Row[],
	failures: FailureMap,
	embeddingCfg: EmbeddingConfig,
	pollMs: number,
	fetchEmbeddingFn: (text: string, cfg: EmbeddingConfig) => Promise<number[] | null>,
	now: number = Date.now(),
): Promise<CycleResult<Row>> {
	const readyRows = rows.filter((row) => {
		const state = failures.get(failureKey(row, embeddingCfg.model));
		if (!state) return true;
		return state.retryAt <= now;
	});

	const results: CycleSuccess<Row>[] = [];
	const failedRows: Row[] = [];
	let failed = 0;

	for (const row of readyRows) {
		const key = failureKey(row, embeddingCfg.model);
		let vec: number[] | null = null;
		try {
			vec = await fetchEmbeddingFn(row.content, embeddingCfg);
		} catch (error) {
			logger.warn("embedding-tracker", "Embedding refresh request failed", {
				memoryId: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		if (vec !== null) {
			clearRowFailures(failures, row, embeddingCfg.model);
			results.push({ row, vector: vec, contentHash: row.contentHash });
			continue;
		}

		failed++;
		failedRows.push(row);
		const next = (failures.get(key)?.count ?? 0) + 1;
		const wait = computeEmbeddingRetryBackoffMs(next, pollMs);
		failures.set(key, {
			count: next,
			retryAt: now + wait,
		});
		logger.warn("embedding-tracker", "Embedding refresh failed, suppressing retries", {
			memoryId: row.id,
			contentHash: row.contentHash,
			attempt: next,
			retryAfterMs: wait,
		});
	}

	return {
		queueDepth: readyRows.length,
		failed,
		failedRows,
		results,
	};
}

export function startEmbeddingTracker(
	accessor: DbAccessor,
	embeddingCfg: EmbeddingConfig,
	trackerCfg: PipelineEmbeddingTrackerConfig,
	repairCfg: PipelineRepairConfig,
	fetchEmbeddingFn: (text: string, cfg: EmbeddingConfig) => Promise<number[] | null>,
	checkProviderFn: (cfg: EmbeddingConfig) => Promise<{ available: boolean }>,
	agentId?: string,
): EmbeddingTrackerHandle {
	let running = true;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let inFlightPromise: Promise<void> | null = null;

	let processed = 0;
	let failed = 0;
	let skippedCycles = 0;
	let lastCycleAt: string | null = null;
	let lastQueueDepth = 0;
	const failures = new Map<string, FailureState>();

	async function tick(): Promise<boolean> {
		if (!running) return false;
		if (isSystemPressureHigh()) {
			skippedCycles++;
			return false;
		}

		try {
			const now = Date.now();
			const staleRows = await accessor.withReadDbAsync(
				(db: import("../../db/owner/accessor").ReadDb) =>
					listStaleEmbeddingRows(db, embeddingCfg.model, trackerCfg.batchSize, new Date(now).toISOString(), agentId),
				{ siteToken: "db:embedding-tracker.stale-rows.read" },
			);
			const persistedFailures = await loadEmbeddingRepairFailures(
				accessor,
				staleRows.map((row) => ({ id: row.id, contentHash: row.contentHash })),
				embeddingCfg.model,
			);
			for (const [key, state] of persistedFailures) {
				failures.set(key, { count: state.attempts, retryAt: state.retryAt });
			}
			const readyRows = staleRows.filter((row) => {
				const state = failures.get(failureKey(row, embeddingCfg.model));
				return state === undefined || state.retryAt <= now;
			});
			lastQueueDepth = readyRows.length;
			lastCycleAt = new Date(now).toISOString();
			if (readyRows.length === 0) return false;
			const firstEmbeddings = readyRows.filter((row) => row.currentModel == null);
			const budgeted = firstEmbeddings.length === 0;
			const batch = budgeted ? readyRows : firstEmbeddings;
			const gate = await awaitEmbeddingProviderAvailable(
				`${embeddingCfg.provider}:${embeddingCfg.model}:${embeddingCfg.base_url ?? ""}`,
				async () => (await checkProviderFn(embeddingCfg)).available,
				trackerCfg.pollMs,
				() => logger.warn("embedding", "Embedding provider unavailable; retrying tracker cycle"),
			);
			if (!gate.available) {
				skippedCycles++;
				return false;
			}
			const admission = await acquireEmbeddingRepairLease(
				accessor,
				budgeted ? repairCfg.reembedCooldownMs : 0,
				budgeted ? repairCfg.reembedHourlyBudget : Number.MAX_SAFE_INTEGER,
				now,
			);
			if (!admission.allowed || admission.lease === undefined) {
				skippedCycles++;
				return false;
			}

			const profileId = embeddingProfileFingerprint(embeddingCfg);
			const storeId = "embeddings";
			try {
				const cycle = await processEmbeddingCycle(
					batch,
					failures,
					{ ...embeddingCfg, profile: embeddingCfg.profile ?? "legacy-raw" },
					trackerCfg.pollMs,
					fetchEmbeddingFn,
					now,
				);
				failed += cycle.failed;
				if (isSystemPressureHigh()) {
					skippedCycles++;
					await finishEmbeddingRepairLease(accessor, admission.lease, {
						successful: [],
						failed: cycle.failedRows,
						agentId,
						model: embeddingCfg.model,
						pollMs: trackerCfg.pollMs,
						budgeted,
						eligibility: (db) => isActiveEmbeddingConfig(db, embeddingCfg),
						error: "system pressure became high before embedding persistence",
					});
					return false;
				}

				const successful: Array<{ id: string; contentHash: string }> = [];
				const failedRows = [...cycle.failedRows];
				let settlementError: string | undefined;
				if (cycle.results.length > 0) {
					const owner = await getDbOwnerForAccessor(accessor);
					const deadlineMs = 5_000;
					for (const { row, vector, contentHash } of cycle.results) {
						const invalidDimensions = vector.length !== embeddingCfg.dimensions;
						try {
							if (invalidDimensions) throw new Error("Unexpected embedding dimensions");
							const result = await owner.submit<MemoryEmbeddingResult>(
								{
									kind: "domain",
									ownerKind: "memory_write",
									command: {
										op: "memory.applyEmbedding",
										payload: {
											requestId: randomUUID(),
											now: new Date().toISOString(),
											deadlineMs,
											actor: { kind: "principal", principal: { kind: "local" } },
											target: {
												kind: "agent",
												scope: {
													agentId: row.agentId,
													project: row.project,
													compartmentId: row.compartmentId,
													sessionKey: null,
												},
											},
											input: {
												items: [
													{
														memory: { id: row.id, version: row.version },
														contentHash,
														storeId,
														profileId,
														model: embeddingCfg.model,
														vector: [...vector],
													},
												],
											},
										},
									},
								},
								{ lane: "write", operation: "memory.applyEmbedding", deadlineMs },
							).result;
							if (result.written !== 1) continue;
							successful.push({ id: row.id, contentHash });
							processed++;
						} catch (error) {
							const constraint =
								error instanceof DbOwnerError &&
								typeof error.code === "string" &&
								error.code.startsWith("SQLITE_CONSTRAINT") &&
								error.code !== "SQLITE_CONSTRAINT_COMMITHOOK";
							if (!invalidDimensions && !constraint) throw error;
							failed++;
							failedRows.push(row);
							settlementError = "embedding refresh could not be persisted";
							logger.warn("embedding-tracker", settlementError, {
								memoryId: row.id,
								agentId: row.agentId,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}
				}

				await finishEmbeddingRepairLease(accessor, admission.lease, {
					successful,
					failed: failedRows,
					agentId,
					model: embeddingCfg.model,
					pollMs: trackerCfg.pollMs,
					budgeted,
					eligibility: successful.length > 0 || ((db) => isActiveEmbeddingConfig(db, embeddingCfg)),
					...(settlementError !== undefined
						? { error: settlementError }
						: successful.length === cycle.results.length
							? {}
							: { error: "embedding witness changed before persistence" }),
				});
				logger.debug("embedding-tracker", `Refreshed ${successful.length} embeddings`);
				return successful.length > 0 && !budgeted && staleRows.length >= trackerCfg.batchSize;
			} catch (error) {
				await finishEmbeddingRepairLease(accessor, admission.lease, {
					successful: [],
					failed: [],
					agentId,
					model: embeddingCfg.model,
					pollMs: trackerCfg.pollMs,
					budgeted,
					eligibility: (db) => isActiveEmbeddingConfig(db, embeddingCfg),
					error: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
		} catch (err) {
			logger.warn("embedding-tracker", "Cycle error", err instanceof Error ? err : new Error(String(err)));
			return false;
		}
	}

	function schedule(delayMs: number): void {
		if (!running) return;
		timer = setTimeout(async () => {
			const p = tick();
			inFlightPromise = p.then(() => undefined);
			const drainMore = await p;
			inFlightPromise = null;
			schedule(drainMore ? 0 : trackerCfg.pollMs);
		}, delayMs);
	}
	schedule(trackerCfg.pollMs);

	logger.info("embedding-tracker", `Started (poll=${trackerCfg.pollMs}ms, batch=${trackerCfg.batchSize})`);

	return {
		get running() {
			return running;
		},
		getStats(): EmbeddingTrackerStats {
			return {
				running,
				processed,
				failed,
				skippedCycles,
				lastCycleAt,
				queueDepth: lastQueueDepth,
			};
		},
		async stop(): Promise<void> {
			running = false;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
			if (inFlightPromise) {
				await inFlightPromise;
			}
			logger.info("embedding-tracker", "Stopped");
		},
	};
}
