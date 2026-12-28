import type {
	DocumentLease,
	DocumentOutcome,
	DocumentStage,
	DomainCommand,
	DomainDocumentChunk,
	MemoryRevision,
	DomainWriteHeader,
} from "@signet/core-binding";
import { getDbOwnerForAccessor } from "../db/owner/runtime";

import { type ConcurrencyAdmission, createConcurrencyAdmission } from "../runtime/concurrency/admission";
import { normalizeAndHashContent } from "../recall/text/content-normalization";
import type { DbAccessor } from "../db/owner/accessor";
import type { DbOwnerMaintenance } from "../db/maintenance/maintenance";
import { ownerQueryOne } from "../db/maintenance/maintenance";
import type { EmbeddingFetchOptions } from "../inference/embeddings/fetch";
import { embeddingProfileFingerprint, type EmbeddingRole } from "../embeddings/index/profile";
import { logger } from "../runtime/logging/logger";
import type { EmbeddingConfig, PipelineV2Config } from "../config/memory-config";
import { isPipelineTimeout, recordPipelineError } from "../runtime/logging/pipeline-error";
import {
	normalizePipelineCause,
	type PipelineCauseFamily,
	recordPipelineOperation,
} from "../runtime/logging/pipeline-operation";
import { isSystemPressureHigh } from "../telemetry/pressure/system-pressure";
import { fetchUrlContent } from "../sources/providers/web/url-fetcher";

export interface DocumentWorkerHandle {
	stop(): Promise<void>;
	readonly running: boolean;
	readonly inFlight: number;
	readonly maxInFlight: number;
}
export const DOCUMENT_WORK_MAX_IN_FLIGHT = 2;

const sharedDocumentAdmission = createConcurrencyAdmission(DOCUMENT_WORK_MAX_IN_FLIGHT);

export interface DocumentWorkerDeps {
	readonly accessor: DbAccessor;
	readonly admission?: ConcurrencyAdmission;
	readonly embeddingCfg: EmbeddingConfig;
	readonly fetchEmbedding: (
		text: string,
		cfg: EmbeddingConfig,
		role?: EmbeddingRole,
		opts?: EmbeddingFetchOptions,
	) => Promise<number[] | null>;
	readonly pipelineCfg: PipelineV2Config;
	readonly ownerMaintenance?: DbOwnerMaintenance;
}

interface DocumentJobRow {
	readonly id: string;
	readonly document_id: string;
	readonly attempts: number;
	readonly max_attempts: number;
	readonly created_at: string;
	readonly grant: DocumentLease;
}

interface DocumentProcessResult {
	readonly accepted: number;
	readonly skipped: number;
	readonly failed: number;
	readonly causeFamily?: PipelineCauseFamily;
}

interface MutableDocumentOperation {
	accepted: number;
	skipped: number;
	failed: number;
	cancelled: boolean;
	operationClass: "indexing" | "extraction";
	causeFamily?: PipelineCauseFamily;
}

interface DocumentRow {
	readonly author_user_id: string | null;
	readonly compartment_id: number | null;
	readonly id: string;
	readonly source_url: string | null;
	readonly source_type: string;
	readonly content_type: string | null;
	readonly title: string | null;
	readonly raw_content: string | null;
	readonly status: string;
	readonly error: string | null;
	readonly agent_id: string;
	readonly project: string | null;
}

function chunkText(
	text: string,
	chunkSize: number,
	overlap: number,
): readonly Omit<DomainDocumentChunk, "ordinal" | "contentHash" | "embedding">[] {
	const chunks: Omit<DomainDocumentChunk, "ordinal" | "contentHash" | "embedding">[] = [];
	const splitsCharacter = (offset: number) => {
		const suffix = text.charCodeAt(offset);
		const prefix = text.charCodeAt(offset - 1);
		return suffix >= 0xdc00 && suffix <= 0xdfff && prefix >= 0xd800 && prefix <= 0xdbff;
	};
	for (let offset = 0; offset < text.length; offset += chunkSize - overlap) {
		const startOffset = offset + Number(splitsCharacter(offset));
		const end = Math.min(offset + chunkSize, text.length);
		const endOffset = end + Number(splitsCharacter(end));
		if (endOffset > startOffset) chunks.push({ startOffset, endOffset, content: text.slice(startOffset, endOffset) });
		if (endOffset === text.length) break;
	}
	return chunks;
}

async function leaseDocumentJob(deps: DocumentWorkerDeps): Promise<DocumentJobRow | null> {
	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const deadlineMs = 3_000;
	const token = crypto.randomUUID();
	const owner = deps.ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(deps.accessor));
	const granted = await owner.submit<DocumentLease | null>(
		{
			kind: "domain",
			ownerKind: "domain_job",
			command: {
				op: "job.leaseDocument",
				payload: {
					requestId: token,
					now,
					deadlineMs,
					actor: { kind: "scheduler" },
					target: { kind: "workspace" },
					input: { lease: { token, expiresAt: new Date(nowMs + 30 * 60_000).toISOString() } },
				},
			},
		},
		{ operation: "pipeline.document-worker.lease", lane: "write", deadlineMs, estimatedWorkUnits: 2 },
	).result;
	if (!granted) return null;
	return {
		id: granted.lease.jobId,
		document_id: granted.document.id,
		attempts: granted.attempts,
		max_attempts: granted.attemptCap,
		created_at: granted.createdAt ?? now,
		grant: granted,
	};
}

async function documentCommand<T = void>(
	deps: DocumentWorkerDeps,
	job: DocumentJobRow,
	command: (
		header: DomainWriteHeader,
	) => Extract<DomainCommand, { op: "job.advanceDocument" | "job.settleDocument" | "job.applyDocumentChunk" }>,
): Promise<T> {
	const owner = deps.ownerMaintenance?.owner ?? (await getDbOwnerForAccessor(deps.accessor));
	const deadlineMs = 3_000;
	const request = command({
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "continuation", continuation: { kind: "document", lease: job.grant.lease } },
		target: { kind: "agent", scope: job.grant.scope },
	});
	return await owner.submit<T>(
		{ kind: "domain", ownerKind: "domain_job", command: request },
		{ operation: request.op, lane: "write", deadlineMs, estimatedWorkUnits: 2 },
	).result;
}

function settleDocumentJob(deps: DocumentWorkerDeps, job: DocumentJobRow, outcome: DocumentOutcome): Promise<void> {
	return documentCommand(deps, job, (header) => ({
		op: "job.settleDocument",
		payload: { ...header, input: { outcome } },
	}));
}

function advanceDocumentJob(deps: DocumentWorkerDeps, job: DocumentJobRow, stage: DocumentStage): Promise<void> {
	return documentCommand(deps, job, (header) => ({
		op: "job.advanceDocument",
		payload: { ...header, input: { stage } },
	}));
}

function applyDocumentChunk(deps: DocumentWorkerDeps, job: DocumentJobRow, input: DomainDocumentChunk) {
	return documentCommand<MemoryRevision>(deps, job, (header) => ({
		op: "job.applyDocumentChunk",
		payload: { ...header, input: { input } },
	}));
}

async function processDocument(
	deps: DocumentWorkerDeps,
	job: DocumentJobRow,
	operation: MutableDocumentOperation,
): Promise<DocumentProcessResult> {
	const { accessor, embeddingCfg, fetchEmbedding, pipelineCfg } = deps;
	operation.operationClass = "indexing";
	const docId = job.document_id;
	if (!docId) {
		throw new Error("document_ingest job missing document_id");
	}

	const doc = deps.ownerMaintenance
		? await ownerQueryOne<DocumentRow>(
				deps.ownerMaintenance.owner,
				"pipeline.document-worker.document-read",
				"SELECT * FROM documents WHERE id = ?",
				[docId],
			)
		: await accessor.withReadDbAsync(
				async (db) => {
					return db.prepare("SELECT * FROM documents WHERE id = ?").get(docId) as DocumentRow | undefined;
				},
				{ siteToken: "db:pipeline.document-worker.site.236" },
			);

	if (!doc) {
		throw new Error(`Document ${docId} not found`);
	}

	if (doc.status === "done" || doc.status === "deleted") {
		operation.cancelled = true;
		operation.skipped++;
		return { accepted: 0, skipped: 1, failed: 0 };
	}
	await advanceDocumentJob(deps, job, { kind: doc.source_type === "url" ? "fetching" : "extracting" });

	let content: string;
	let fetchedTitle: string | undefined;

	try {
		if (doc.source_type === "url" && doc.source_url) {
			const result = await fetchUrlContent(doc.source_url, {
				maxBytes: pipelineCfg.documents.maxContentBytes,
			});
			content = result.content;
			if (result.title && !doc.title) fetchedTitle = result.title;
		} else {
			content = doc.raw_content ?? "";
		}
	} catch (err) {
		operation.operationClass = "extraction";
		recordPipelineError("extraction", isPipelineTimeout(err) ? "EXTRACTION_TIMEOUT" : "EXTRACTION_PARSE_FAIL");
		throw err;
	}

	if (content.length === 0) {
		operation.operationClass = "extraction";
		recordPipelineError("extraction", "EXTRACTION_PARSE_FAIL");
		await settleDocumentJob(deps, job, { kind: "failed", reason: "Empty content", permanent: false });
		if (job.attempts >= job.max_attempts) {
			operation.skipped++;
			operation.failed++;
			operation.causeFamily ??= "invalid_input";
		}
		return {
			accepted: 0,
			skipped: job.attempts >= job.max_attempts ? 1 : 0,
			failed: job.attempts >= job.max_attempts ? 1 : 0,
			causeFamily: "invalid_input",
		};
	}
	const chunks = chunkText(content, pipelineCfg.documents.chunkSize, pipelineCfg.documents.chunkOverlap);
	await advanceDocumentJob(deps, job, {
		kind: "indexing",
		rawContent: content,
		contentHash: normalizeAndHashContent(content).contentHash,
		chunkCount: chunks.length,
		fetchedTitle,
	});

	let memoriesCreated = 0;

	for (let i = 0; i < chunks.length; i++) {
		const chunk = chunks[i];
		if (!chunk || chunk.content.trim().length === 0) {
			operation.skipped++;
			continue;
		}
		const witness = {
			storeId: "embeddings",
			profileId: embeddingProfileFingerprint(embeddingCfg),
			model: embeddingCfg.model,
		};
		const vector = await fetchEmbedding(chunk.content, embeddingCfg, "document", {
			usage: { source: "artifact-index", agentId: job.grant.scope.agentId },
			onFailure: (causeFamily) => {
				operation.failed++;
				operation.causeFamily ??= causeFamily;
			},
		});
		const revision = await applyDocumentChunk(deps, job, {
			...chunk,
			ordinal: i,
			contentHash: normalizeAndHashContent(chunk.content).contentHash,
			embedding: vector === null ? null : { ...witness, vector },
		});
		if (revision.type === "document_chunk") {
			memoriesCreated++;
			operation.accepted++;
		} else {
			operation.skipped++;
		}
	}
	await settleDocumentJob(deps, job, { kind: "completed", chunkCount: chunks.length, memoryCount: memoriesCreated });

	logger.info("document-worker", "Document processed", {
		documentId: docId,
		chunks: chunks.length,
		memories: memoriesCreated,
		title: doc.title || fetchedTitle || "(untitled)",
	});
	return {
		accepted: operation.accepted,
		skipped: operation.skipped,
		failed: operation.failed,
		causeFamily: operation.causeFamily,
	};
}

export function startDocumentWorker(deps: DocumentWorkerDeps): DocumentWorkerHandle {
	let running = true;
	let timer: ReturnType<typeof setInterval> | null = null;
	const admission = deps.admission ?? sharedDocumentAdmission;
	const operations = new Map<
		string,
		{ readonly startedAtMs: number; readonly firstLeaseAtMs: number; readonly state: MutableDocumentOperation }
	>();

	async function terminalStatus(jobId: string): Promise<string | null> {
		if (deps.ownerMaintenance) {
			const row = await ownerQueryOne<{ status?: string }>(
				deps.ownerMaintenance.owner,
				"pipeline.document-worker.terminal-status",
				"SELECT status FROM memory_jobs WHERE id = ?",
				[jobId],
			);
			return row?.status ?? null;
		}
		return deps.accessor.withReadDbAsync(
			async (db) => {
				const row = db.prepare("SELECT status FROM memory_jobs WHERE id = ?").get(jobId) as
					| { status?: string }
					| undefined;
				return row?.status ?? null;
			},
			{ siteToken: "db:pipeline.document-worker.site.531" },
		);
	}

	async function emitOperation(
		job: DocumentJobRow,
		operation: {
			readonly startedAtMs: number;
			readonly firstLeaseAtMs: number;
			readonly state: MutableDocumentOperation;
		},
	): Promise<void> {
		const { state } = operation;
		if (job.document_id) {
			const durable = deps.ownerMaintenance
				? await ownerQueryOne<{ chunk_count?: number | null; memory_count?: number | null }>(
						deps.ownerMaintenance.owner,
						"pipeline.document-worker.document-progress",
						"SELECT chunk_count, memory_count FROM documents WHERE id = ?",
						[job.document_id],
					)
				: await deps.accessor.withReadDbAsync(
						async (db) =>
							db.prepare("SELECT chunk_count, memory_count FROM documents WHERE id = ?").get(job.document_id) as
								| { chunk_count?: number | null; memory_count?: number | null }
								| undefined,
						{ siteToken: "db:pipeline.document-worker.site.559" },
					);
			const durableLinks = deps.ownerMaintenance
				? await ownerQueryOne<{ count?: number | null }>(
						deps.ownerMaintenance.owner,
						"pipeline.document-worker.document-links",
						"SELECT COUNT(*) AS count FROM document_memories WHERE document_id = ?",
						[job.document_id],
					)
				: await deps.accessor.withReadDbAsync(
						async (db) =>
							db
								.prepare("SELECT COUNT(*) AS count FROM document_memories WHERE document_id = ?")
								.get(job.document_id) as { count?: number | null } | undefined,
						{ siteToken: "db:pipeline.document-worker.site.573" },
					);
			if (durable) {
				const accepted =
					typeof durableLinks?.count === "number"
						? durableLinks.count
						: typeof durable.memory_count === "number"
							? durable.memory_count
							: 0;
				const chunks = typeof durable.chunk_count === "number" ? durable.chunk_count : 0;
				state.accepted = Math.max(state.accepted, accepted);
				if (chunks > 0) state.skipped = Math.min(state.skipped, Math.max(0, chunks - accepted));
			}
		}
		const outcome = state.cancelled
			? "cancelled"
			: state.failed > 0
				? state.accepted > 0
					? "partial"
					: "failed"
				: state.skipped > 0 && state.accepted === 0
					? "skipped"
					: "completed";
		recordPipelineOperation({
			operationClass: state.operationClass,
			outcome,
			accepted: state.accepted,
			skipped: state.skipped,
			retried: Math.max(0, job.attempts - 1),
			failed: state.failed,
			durationMs: Date.now() - operation.startedAtMs,
			queueAgeMs: operation.firstLeaseAtMs - Date.parse(job.created_at),
			causeFamily: state.causeFamily,
		});
	}

	async function tick(): Promise<void> {
		if (!running) return;
		if (isSystemPressureHigh()) return;
		const release = admission.tryAcquire("document-worker");
		if (!release) return;

		try {
			const leasedAt = Date.now();
			const job = await leaseDocumentJob(deps);

			if (!job) return;
			const operation = operations.get(job.id) ?? {
				startedAtMs: leasedAt,
				firstLeaseAtMs: leasedAt,
				state: { accepted: 0, skipped: 0, failed: 0, cancelled: false, operationClass: "indexing" },
			};
			operations.set(job.id, operation);

			try {
				await processDocument(deps, job, operation.state);
				const status = await terminalStatus(job.id);
				if (status === "completed" || status === "dead") {
					await emitOperation(job, operation);
					operations.delete(job.id);
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				logger.warn("document-worker", "Job failed", {
					jobId: job.id,
					documentId: job.document_id,
					error: msg,
				});

				const prior = await terminalStatus(job.id);
				if (prior === "leased") {
					await settleDocumentJob(deps, job, {
						kind: "failed",
						reason: msg.slice(0, 1_000) || "Document failed",
						permanent: false,
					});
				} else if (prior === "completed") {
					operation.state.skipped++;
					operation.state.cancelled = true;
				}
				operation.state.causeFamily ??= normalizePipelineCause(err);
				const status = await terminalStatus(job.id);
				if (status === "dead") {
					operation.state.failed++;
				}
				if (status === "dead" || status === "completed") {
					await emitOperation(job, operation);
					operations.delete(job.id);
				}
			}
		} finally {
			release();
		}
	}

	timer = setInterval(() => {
		if (!running) return;
		tick().catch((e) => {
			logger.warn("document-worker", "Tick error", {
				error: String(e),
			});
		});
	}, deps.pipelineCfg.documents.workerIntervalMs);

	logger.info("document-worker", "Worker started", {
		intervalMs: deps.pipelineCfg.documents.workerIntervalMs,
		chunkSize: deps.pipelineCfg.documents.chunkSize,
	});

	return {
		async stop() {
			running = false;
			if (timer) clearInterval(timer);
			logger.info("document-worker", "Worker stopped");
		},
		get running() {
			return running;
		},
		get inFlight() {
			return admission.inFlight();
		},
		get maxInFlight() {
			return admission.maxInFlight;
		},
	};
}
