import { randomUUID } from "node:crypto";
import type { PipelineEmbeddingTrackerConfig, PipelineRepairConfig } from "@signet/core";
import type { DbAccessor } from "../../db/owner/accessor";
import {
	evidenceCompartmentInTx,
	syncVecDeleteBySourceExceptHash,
	syncVecInsert,
	vectorToBlob,
} from "../../db/owner/helpers";
import { listStaleEmbeddingRows } from "./coverage";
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
	/** Owning agent of the memory; persisted embeddings are scoped to it. */
	readonly agentId?: string | null;
	readonly currentModel: string | null;
}

interface FailureState {
	readonly count: number;
	readonly retryAt: number;
}

type FailureMap = Map<string, FailureState>;

interface CycleSuccess {
	readonly row: StaleRow;
	readonly vector: readonly number[];
	readonly contentHash: string;
}

interface CycleResult {
	readonly queueDepth: number;
	readonly failed: number;
	readonly failedRows: readonly StaleRow[];
	readonly results: readonly CycleSuccess[];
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

function recordRowFailure(
	failures: FailureMap,
	row: StaleRow,
	model: string,
	pollMs: number,
	now: number,
): { readonly attempt: number; readonly retryAfterMs: number } {
	const key = failureKey(row, model);
	const attempt = (failures.get(key)?.count ?? 0) + 1;
	const retryAfterMs = computeEmbeddingRetryBackoffMs(attempt, pollMs);
	failures.set(key, { count: attempt, retryAt: now + retryAfterMs });
	return { attempt, retryAfterMs };
}

export async function processEmbeddingCycle(
	rows: readonly StaleRow[],
	failures: FailureMap,
	embeddingCfg: EmbeddingConfig,
	pollMs: number,
	fetchEmbeddingFn: (text: string, cfg: EmbeddingConfig) => Promise<number[] | null>,
	now: number = Date.now(),
): Promise<CycleResult> {
	const readyRows = rows.filter((row) => {
		const state = failures.get(failureKey(row, embeddingCfg.model));
		if (!state) return true;
		return state.retryAt <= now;
	});

	const results: CycleSuccess[] = [];
	const failedRows: StaleRow[] = [];
	let failed = 0;

	for (const row of readyRows) {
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
		const { attempt, retryAfterMs } = recordRowFailure(failures, row, embeddingCfg.model, pollMs, now);
		logger.warn("embedding-tracker", "Embedding refresh failed, suppressing retries", {
			memoryId: row.id,
			contentHash: row.contentHash,
			attempt,
			retryAfterMs,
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
	agentId = "default",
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
			const staleRows: StaleRow[] = await accessor.withReadDbAsync(
				(db: import("../../db/owner/accessor").ReadDb) => {
					return listStaleEmbeddingRows(
						db,
						embeddingCfg.model,
						trackerCfg.batchSize,
						new Date(now).toISOString(),
					) as StaleRow[];
				},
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

			let attempted: CycleResult | undefined;
			try {
				const cycle = await processEmbeddingCycle(
					batch,
					failures,
					embeddingCfg,
					trackerCfg.pollMs,
					fetchEmbeddingFn,
					now,
				);
				attempted = cycle;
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

				let applied = false;
				if (cycle.results.length > 0) {
					applied = await accessor.withWriteTxAsync(
						(db: import("../../db/owner/accessor").WriteDb) => {
							if (!isActiveEmbeddingConfig(db, embeddingCfg)) return false;
							for (const { row, vector, contentHash } of cycle.results) {
								// Stale rows span every agent; scope each embedding to its memory's owner.
								const ownerId = row.agentId ?? agentId;
								syncVecDeleteBySourceExceptHash(db, "memory", row.id, contentHash);
								const compartment = evidenceCompartmentInTx(db, ownerId, [{ kind: "memory", id: row.id }]);
								const previous = db
									.prepare(
										"SELECT id FROM embeddings WHERE content_hash=? AND source_type='memory' AND source_id=? AND agent_id=? AND compartment_id IS ?",
									)
									.get(contentHash, row.id, ownerId, compartment);
								const embId = typeof previous?.id === "string" ? previous.id : randomUUID();
								db.prepare(
									`INSERT INTO embeddings
								   (id, source_type, source_id, content_hash, vector, dimensions, chunk_text, created_at, agent_id, compartment_id)
								 VALUES (?, 'memory', ?, ?, ?, ?, ?, datetime('now'), ?, ?)
								 ON CONFLICT(id) DO UPDATE SET
								   vector = excluded.vector,
								   dimensions = excluded.dimensions,
								   chunk_text = excluded.chunk_text,
								   created_at = excluded.created_at,
								   compartment_id = excluded.compartment_id`,
								).run(
									embId,
									row.id,
									contentHash,
									vectorToBlob(vector),
									vector.length,
									row.content,
									ownerId,
									compartment,
								);
								syncVecInsert(db, embId, vector);
								db.prepare("UPDATE memories SET embedding_model = ? WHERE id = ?").run(embeddingCfg.model, row.id);
								processed++;
							}
							return true;
						},
						{ siteToken: "db:embedding-tracker.persist.write" },
					);
				}

				await finishEmbeddingRepairLease(accessor, admission.lease, {
					successful: applied ? cycle.results.map(({ row }) => ({ id: row.id, contentHash: row.contentHash })) : [],
					failed: cycle.failedRows.map((row) => ({ id: row.id, contentHash: row.contentHash })),
					agentId,
					model: embeddingCfg.model,
					pollMs: trackerCfg.pollMs,
					budgeted,
					eligibility: applied || ((db) => isActiveEmbeddingConfig(db, embeddingCfg)),
					...(applied || cycle.results.length === 0 ? {} : { error: "embedding profile changed before persistence" }),
				});
				logger.debug("embedding-tracker", `Refreshed ${applied ? cycle.results.length : 0} embeddings`);
				return applied && !budgeted && staleRows.length >= trackerCfg.batchSize;
			} catch (error) {
				// Back off rows that were embedded but not persisted, so a persistent
				// persistence error cannot re-embed the same batch every poll.
				const unpersisted = attempted?.results.map(({ row }) => row) ?? [];
				for (const row of unpersisted) recordRowFailure(failures, row, embeddingCfg.model, trackerCfg.pollMs, now);
				await finishEmbeddingRepairLease(accessor, admission.lease, {
					successful: [],
					failed: [...(attempted?.failedRows ?? []), ...unpersisted].map((row) => ({
						id: row.id,
						contentHash: row.contentHash,
					})),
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
