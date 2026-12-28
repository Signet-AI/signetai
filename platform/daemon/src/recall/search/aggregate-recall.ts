import { recallAgentId } from "./filters";
import { createHash, randomUUID } from "node:crypto";
import {
	type LlmUsage,
	type ReadScope,
	type RouteRequest,
	type RouterResult,
	readScopeSql,
	redactCredentials,
	requireReadScope,
	summarizeAccountingProvenance,
} from "@signet/core";
import { requireWriteAuthor, type WriteAuthor } from "../../auth/audit-owner";
import { normalizeAndHashContent } from "../text/content-normalization";
import { getDbAccessor, prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
import { syncVecDeleteBySourceId, syncVecInsert, vectorToBlob } from "../../db/owner/helpers";
import { memoryWriteDedupeSql, evidenceCompartmentInTx } from "../../db/owner/helpers";
import { citationKind, linkDerivedMemorySourcesInTx } from "../../memory/derived-memory-provenance";
import { isActiveEmbeddingConfig, resolveActiveEmbeddingConfig } from "../../embeddings/index/state";
import { settleStoredModel } from "../../embeddings/index/model-owner";
import { logger } from "../../runtime/logging/logger";
import type { EmbeddingConfig, ResolvedMemoryConfig } from "../../config/memory-config";
import {
	type AggregateRecallUsage,
	type AggregateRecallUsageStage,
	type EmbedFn,
	hybridRecall,
	type RecallParams,
	type RecallResponse,
	type RecallResult,
	type RecallTimings,
} from "./memory-search";
import { type IngestEnvelope, insertHistoryEvent, txIngestEnvelope } from "../../memory/transactions";
import { scopeReader } from "../scope/read-scope";
import type { WriteProject } from "../../memory/write-project";

export type AggregateRecallBudget = "small" | "medium" | "large";
export type AggregateRecallStoppedReason = "complete" | "no_evidence" | "router_unavailable" | "synthesis_failed";

interface AggregateInferenceResult {
	readonly text: string;
	readonly usage?: LlmUsage | null;
	readonly attempts?: readonly AggregateInferenceAttempt[];
}

interface AggregateInferenceAttempt {
	readonly targetRef: string;
	readonly ok: boolean;
	readonly durationMs: number;
	readonly usage?: LlmUsage | null;
}

export interface AggregateInferenceRouter {
	execute(
		request: RouteRequest,
		prompt: string,
		opts?: {
			readonly timeoutMs?: number;
			readonly maxTokens?: number;
			readonly refresh?: boolean;
			readonly acpxHooks?: "disabled" | "inherit";
		},
	): Promise<RouterResult<AggregateInferenceResult>>;
}

interface AggregateRecallDeps {
	readonly author: WriteAuthor;
	readonly writeProject: WriteProject | null;
	readonly hybridRecall?: typeof hybridRecall;
	readonly router: AggregateInferenceRouter | null;
	readonly embedFn: EmbedFn;
	readonly now?: () => Date;
	readonly idFactory?: () => string;
	readonly logger?: AggregateRecallLogger;
	readonly ingestEnvelope?: (db: WriteDb, mem: IngestEnvelope) => string;
}

interface AggregateRecallLogger {
	readonly warn: (category: "memory", message: string, data?: Record<string, unknown>) => void;
}

interface AggregateMemoryRow {
	readonly id: string;
	readonly content: string;
	readonly source_type?: string | null;
	readonly source_id: string | null;
	readonly type: string;
	readonly tags: string | null;
	readonly pinned: number;
	readonly importance: number;
	readonly who: string | null;
	readonly project: string | null;
	readonly visibility?: string | null;
	readonly created_at: string;
	readonly stale_at?: string | null;
}

interface ContentHashMatch {
	readonly row: RecallResult;
	readonly projectMatches: boolean;
	readonly aggregateRecallMemory: boolean;
}

interface AggregateDuplicateResolution {
	readonly row: RecallResult;
	readonly saved: boolean;
	readonly refreshed?: boolean;
}

const BUDGET_QUERY_LIMITS: Record<AggregateRecallBudget, number> = {
	small: 3,
	medium: 5,
	large: 8,
};
const AGGREGATE_RECALL_TIMING_LOG_THRESHOLD_MS = 1000;

function roundAggregateDuration(ms: number): number {
	return Math.round(ms * 100) / 100;
}

function addNullableNumbers(left: number | null, right: number | null): number | null {
	if (left === null && right === null) return null;
	return (left ?? 0) + (right ?? 0);
}

function sumUsage(stages: readonly AggregateRecallUsageStage[]): Omit<AggregateRecallUsage, "stages"> {
	return stages.reduce<Omit<AggregateRecallUsage, "stages">>(
		(total, stage) => ({
			inputTokens: addNullableNumbers(total.inputTokens, stage.inputTokens),
			outputTokens: addNullableNumbers(total.outputTokens, stage.outputTokens),
			cacheReadTokens: addNullableNumbers(total.cacheReadTokens, stage.cacheReadTokens),
			cacheCreationTokens: addNullableNumbers(total.cacheCreationTokens, stage.cacheCreationTokens),
			totalTokens: addNullableNumbers(total.totalTokens, stage.totalTokens),
			totalCost: addNullableNumbers(total.totalCost, stage.totalCost),
			totalDurationMs: addNullableNumbers(total.totalDurationMs, stage.totalDurationMs),
			accountingProvenance: summarizeAccountingProvenance(stages.map((item) => item.accountingProvenance)),
		}),
		{
			inputTokens: null,
			outputTokens: null,
			cacheReadTokens: null,
			cacheCreationTokens: null,
			totalTokens: null,
			totalCost: null,
			totalDurationMs: null,
			accountingProvenance: "unavailable" as const,
		},
	);
}

function usageStage(
	name: AggregateRecallUsageStage["name"],
	result: AggregateInferenceResult,
): AggregateRecallUsageStage {
	const okAttempt = result.attempts?.find((attempt) => attempt.ok) ?? null;
	const usage = result.usage ?? okAttempt?.usage ?? null;
	return {
		name,
		targetRef: okAttempt?.targetRef ?? null,
		attemptCount: result.attempts?.length ?? 1,
		fallbackCount: result.attempts?.filter((attempt) => !attempt.ok).length ?? 0,
		inputTokens: usage?.inputTokens ?? null,
		outputTokens: usage?.outputTokens ?? null,
		cacheReadTokens: usage?.cacheReadTokens ?? null,
		cacheCreationTokens: usage?.cacheCreationTokens ?? null,
		totalTokens: usage?.totalTokens ?? null,
		totalCost: usage?.totalCost ?? null,
		totalDurationMs: usage?.totalDurationMs ?? okAttempt?.durationMs ?? null,
		accountingProvenance: usage?.accountingProvenance ?? "unavailable",
	};
}

function buildAggregateUsage(stages: readonly AggregateRecallUsageStage[]): AggregateRecallUsage | undefined {
	if (stages.length === 0) return undefined;
	return {
		...sumUsage(stages),
		stages,
	};
}

function createAggregateTimingCollector(): {
	readonly time: <T>(name: string, fn: () => T) => T;
	readonly timeAsync: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
	readonly finish: () => RecallTimings;
} {
	const start = performance.now();
	const stages: RecallTimings["stages"] = [];
	const record = (name: string, stageStart: number): void => {
		stages.push({ name, durationMs: roundAggregateDuration(performance.now() - stageStart) });
	};
	return {
		time<T>(name: string, fn: () => T): T {
			const stageStart = performance.now();
			try {
				return fn();
			} finally {
				record(name, stageStart);
			}
		},
		async timeAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
			const stageStart = performance.now();
			try {
				return await fn();
			} finally {
				record(name, stageStart);
			}
		},
		finish(): RecallTimings {
			return {
				totalMs: roundAggregateDuration(performance.now() - start),
				stages: [...stages],
			};
		},
	};
}

export class InvalidAggregateRecallBudgetError extends Error {
	constructor() {
		super("Invalid aggregateBudget. Expected one of: small, medium, large.");
		this.name = "InvalidAggregateRecallBudgetError";
	}
}

export function parseAggregateRecallBudget(raw: unknown): AggregateRecallBudget | null {
	if (raw === undefined) return "small";
	if (raw === "small" || raw === "medium" || raw === "large") return raw;
	return null;
}

export function readAggregateRecallBudgetInput(input: {
	readonly aggregateBudget?: unknown;
	readonly aggregate_budget?: unknown;
}): unknown {
	if (Object.hasOwn(input, "aggregateBudget")) return input.aggregateBudget;
	if (Object.hasOwn(input, "aggregate_budget")) return input.aggregate_budget;
	return undefined;
}

function normalizeBudget(raw: unknown): AggregateRecallBudget {
	const budget = parseAggregateRecallBudget(raw);
	if (!budget) throw new InvalidAggregateRecallBudgetError();
	return budget;
}

function emptyAggregateResponse(
	params: RecallParams,
	budget: AggregateRecallBudget,
	queries: readonly string[],
	sourceMemoryIds: readonly string[],
	stoppedReason: AggregateRecallStoppedReason,
	partial: boolean,
): RecallResponse {
	return {
		results: [],
		query: params.query,
		method: "hybrid",
		meta: {
			totalReturned: 0,
			hasSupplementary: false,
			noHits: true,
			...(partial ? { partial: true } : {}),
			timings: { totalMs: 0, stages: [] },
		},
		aggregate: {
			savedMemoryId: null,
			saved: false,
			deduped: false,
			budget,
			queries,
			sourceMemoryIds,
			stoppedReason,
		},
	};
}

function degradedAggregateResponse(
	params: RecallParams,
	budget: AggregateRecallBudget,
	queries: readonly string[],
	evidence: readonly RecallResult[],
	sourceMemoryIds: readonly string[],
	stoppedReason: "router_unavailable" | "synthesis_failed",
	partial: boolean,
): RecallResponse {
	const message =
		stoppedReason === "router_unavailable"
			? "Aggregate recall could not synthesize because the inference router is unavailable; returning retrieved evidence."
			: "Aggregate recall synthesis failed; returning retrieved evidence.";
	return {
		results: [...evidence],
		query: params.query,
		method: "hybrid",
		meta: {
			totalReturned: evidence.length,
			hasSupplementary: evidence.some((row) => row.supplementary === true),
			noHits: evidence.length === 0,
			...(partial ? { partial: true } : {}),
			timings: { totalMs: 0, stages: [] },
		},
		aggregate: {
			savedMemoryId: null,
			saved: false,
			deduped: false,
			budget,
			queries,
			sourceMemoryIds,
			stoppedReason,
			partial: true,
			message,
		},
	};
}

function normalizeQuery(value: string): string {
	return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function uniqueQueries(query: string, candidates: readonly string[], max: number): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const candidate of [query, ...candidates]) {
		const trimmed = candidate.trim();
		const key = normalizeQuery(trimmed);
		if (!trimmed || seen.has(key)) continue;
		seen.add(key);
		result.push(trimmed);
		if (result.length >= max) break;
	}
	return result;
}

function parsePlannerQueries(raw: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is string => typeof item === "string");
		}
		if (typeof parsed === "object" && parsed !== null) {
			const value = (parsed as { readonly queries?: unknown }).queries;
			if (Array.isArray(value)) {
				return value.filter((item): item is string => typeof item === "string");
			}
		}
	} catch {}
	return trimmed
		.split(/\r?\n/)
		.map((line) => line.replace(/^[-*\d.\s]+/, "").trim())
		.filter((line) => line.length > 0);
}

function isAggregateRecallRow(row: RecallResult): boolean {
	return row.source === "aggregate-recall" || row.source_id?.startsWith("aggregate-recall:") === true;
}

function isOntologyClaimRow(row: RecallResult): boolean {
	return row.source === "ontology_claim" || row.id.startsWith("ontology-claim:");
}

function isLinkableSourceMemoryRow(row: RecallResult): boolean {
	return (
		row.source !== "llm_summary" &&
		!isAggregateRecallRow(row) &&
		!isOntologyClaimRow(row) &&
		!row.id.startsWith("constructed:") &&
		!row.id.startsWith("summary:") &&
		!row.id.startsWith("source-chunk:") &&
		!row.id.startsWith("native-artifact:")
	);
}

function isAggregateEvidenceRow(row: RecallResult): boolean {
	return isOntologyClaimRow(row) || isLinkableSourceMemoryRow(row);
}

function uniqueEvidence(rows: readonly RecallResult[]): RecallResult[] {
	const seen = new Set<string>();
	const result: RecallResult[] = [];
	for (const row of rows) {
		if (!isAggregateEvidenceRow(row) || seen.has(row.id)) continue;
		seen.add(row.id);
		result.push(row);
	}
	return result;
}

function linkableSourceMemoryIds(rows: readonly RecallResult[]): string[] {
	return rows.filter(isLinkableSourceMemoryRow).map((row) => row.id);
}

interface AggregateEvidenceSource {
	readonly sourceKind: string;
	readonly sourceId: string;
	readonly sourcePath: string | null;
}

function aggregateEvidenceSources(rows: readonly RecallResult[]): AggregateEvidenceSource[] {
	return rows.flatMap((row): AggregateEvidenceSource[] => {
		if (isOntologyClaimRow(row)) {
			const sourceId = row.source_id ?? row.id.replace(/^ontology-claim:/, "");
			return [{ sourceKind: "ontology_claim", sourceId, sourcePath: row.source_path ?? null }];
		}
		if (isLinkableSourceMemoryRow(row)) {
			return [{ sourceKind: "memory", sourceId: row.id, sourcePath: row.source_path ?? null }];
		}
		return [];
	});
}

function evidenceCanSaveAsAggregate(rows: readonly RecallResult[]): boolean {
	return (
		rows.length > 0 &&
		rows.every(
			(row) =>
				isOntologyClaimRow(row) ||
				(isLinkableSourceMemoryRow(row) && row.visibility === "global" && row.scope === null),
		)
	);
}

function evidenceWithinWriteProject(rows: readonly RecallResult[], project: string | null): boolean {
	return project === null || rows.every((row) => row.project === project);
}

function aggregateVisibilityForEvidence(rows: readonly RecallResult[]): "global" | "private" {
	return rows.some(isOntologyClaimRow) ? "private" : "global";
}

function isInsufficientAggregateAnswer(text: string): boolean {
	const normalized = normalizeQuery(text);
	return (
		normalized === "insufficient_evidence" ||
		/^(there (isn't|is not) enough|not enough|insufficient|no useful)\b.{0,80}\bevidence\b/.test(normalized) ||
		/^(can't|cannot|could not|unable to)\b.{0,80}\b(determine|answer|infer)\b/.test(normalized)
	);
}

function isConversationalAggregateAnswer(text: string): boolean {
	const normalized = normalizeQuery(text);
	return (
		/^(yes|no|probably|maybe)\b[.!?,:;-]?/.test(normalized) ||
		/\b(based on (the )?evidence|from the evidence|the evidence (says|shows|suggests)|the read is|so the read is)\b/.test(
			normalized,
		) ||
		/^(answer|response):/.test(normalized)
	);
}

function aggregateAnswerCanBeSaved(text: string): boolean {
	const trimmed = text.trim();
	return trimmed.length >= 12 && !isInsufficientAggregateAnswer(trimmed) && !isConversationalAggregateAnswer(trimmed);
}

function aggregateKey(input: {
	readonly agentId: string;
	readonly project: string | null;
	readonly query: string;
	readonly budget: AggregateRecallBudget;
	readonly sourceMemoryIds: readonly string[];
}): string {
	const hash = createHash("sha256")
		.update(input.agentId)
		.update("\0")
		.update(input.project ?? "")
		.update("\0")
		.update(normalizeQuery(input.query))
		.update("\0")
		.update(input.budget)
		.update("\0")
		.update([...input.sourceMemoryIds].sort().join("\0"))
		.digest("hex");
	return `aggregate-recall:${hash}`;
}

function sourceProject(params: RecallParams): string | null {
	return typeof params.project === "string" && params.project.trim().length > 0 ? params.project : null;
}

function rowToRecallResult(row: AggregateMemoryRow): RecallResult {
	const content = row.content;
	return {
		id: row.id,
		content,
		content_length: content.length,
		truncated: false,
		score: 1,
		source: "aggregate-recall",
		source_id: row.source_id ?? undefined,
		type: row.type,
		tags: row.tags,
		pinned: row.pinned === 1,
		importance: row.importance,
		who: row.who ?? "",
		project: row.project,
		created_at: row.created_at,
		visibility: row.visibility ?? null,
	};
}

interface AggregateLookup {
	readonly agentId: string;
	readonly project: string | null;
	readonly readScope: ReadScope;
}

function scopeClause(scope: ReadScope): { readonly sql: string; readonly args: unknown[] } {
	return readScopeSql("", scope);
}

function loadAggregateMemory(db: WriteDb, id: string): RecallResult | null {
	const row = db
		.prepare(
			`SELECT id, content, source_id, type, tags, pinned, importance, who, project, visibility, created_at
			 FROM memories
			 WHERE id = ? AND is_deleted = 0`,
		)
		.get(id) as AggregateMemoryRow | undefined;
	return row ? rowToRecallResult(row) : null;
}

function loadAggregateByKey(
	db: WriteDb,
	key: string,
	input: AggregateLookup & { readonly visibility: "global" | "private" },
	boundary: ReturnType<typeof memoryWriteDedupeSql>,
): RecallResult | null {
	const scope = scopeClause(input.readScope);
	const row = db
		.prepare(
			`SELECT id, content, source_id, type, tags, pinned, importance, who, project, visibility, created_at, stale_at
			 FROM memories
			 WHERE idempotency_key = ?
			   AND agent_id = ?
			   AND project IS ?
			   AND source_type = 'aggregate-recall'
			   AND visibility = ?
			   AND scope IS NULL
			   AND is_deleted = 0 ${boundary.sql}${scope.sql}
			 LIMIT 1`,
		)
		.get(key, input.agentId, input.project, input.visibility, ...boundary.params, ...scope.args) as
		| AggregateMemoryRow
		| undefined;
	if (!row || row.stale_at !== null) return null;
	if (input.project !== null && row.project !== input.project) return null;
	return rowToRecallResult(row);
}

function loadStaleAggregateByKey(
	db: WriteDb,
	key: string,
	input: AggregateLookup & { readonly visibility: "global" | "private" },
	boundary: ReturnType<typeof memoryWriteDedupeSql>,
): AggregateMemoryRow | null {
	const scope = scopeClause(input.readScope);
	const row = db
		.prepare(
			`SELECT id, content, source_id, type, tags, pinned, importance, who, project, visibility, created_at, stale_at
			 FROM memories
			 WHERE idempotency_key = ?
			   AND agent_id = ?
			   AND project IS ?
			   AND source_type = 'aggregate-recall'
			   AND visibility = ?
			   AND scope IS NULL
			   AND is_deleted = 0 ${boundary.sql}${scope.sql}
			   AND stale_at IS NOT NULL
			 LIMIT 1`,
		)
		.get(key, input.agentId, input.project, input.visibility, ...boundary.params, ...scope.args) as
		| AggregateMemoryRow
		| undefined;
	if (!row) return null;
	if (input.project !== null && row.project !== input.project) return null;
	return row;
}

function loadMemoryByDedupeKey(
	db: WriteDb,
	column: "content_hash" | "idempotency_key",
	value: string,
	input: AggregateLookup & { readonly visibility: "global" | "private" },
	boundary: ReturnType<typeof memoryWriteDedupeSql>,
): ContentHashMatch | null {
	const scope = scopeClause(input.readScope);
	const row = db
		.prepare(
			`SELECT id, content, source_type, source_id, type, tags, pinned, importance, who, project, visibility, created_at
			 FROM memories
			 WHERE ${column} = ?
			   AND agent_id = ?
			   AND project IS ? AND visibility=?
			   AND scope IS NULL
			   AND is_deleted = 0 ${boundary.sql}${scope.sql}
			 LIMIT 1`,
		)
		.get(value, input.agentId, input.project, input.visibility, ...boundary.params, ...scope.args) as
		| AggregateMemoryRow
		| undefined;
	if (!row) return null;
	return {
		row: rowToRecallResult(row),
		projectMatches: input.project === null || row.project === input.project,
		aggregateRecallMemory: row.source_type === "aggregate-recall",
	};
}

function linkAggregateEvidenceSources(
	db: WriteDb,
	aggregateMemoryId: string,
	evidenceSources: readonly AggregateEvidenceSource[],
	agentId: string,
	now: string,
): void {
	linkDerivedMemorySourcesInTx(db, {
		derivedMemoryId: aggregateMemoryId,
		agentId,
		sources: evidenceSources,
		createdAt: now,
	});
}

interface AggregateModelTarget {
	readonly id: string;
	readonly project: string | null;
	readonly compartment_id: number | null;
	readonly version: number;
}

function refreshStaleAggregateMemory(
	db: WriteDb,
	input: {
		readonly existing: AggregateMemoryRow;
		readonly agentId: string;
		readonly content: string;
		readonly normalizedContent: string;
		readonly contentHash: string;
		readonly evidenceSources: readonly AggregateEvidenceSource[];
		readonly now: string;
	},
): RecallResult {
	const priorSources = db
		.prepare(
			`SELECT source_kind, source_id, source_path
			 FROM derived_memory_sources
			 WHERE derived_memory_id = ? AND agent_id = ?
			 ORDER BY source_kind, source_id`,
		)
		.all(input.existing.id, input.agentId);
	const memory = prepareTypedStatement<AggregateModelTarget>(
		db,
		`UPDATE memories
		 SET content = ?, normalized_content = ?, content_hash = ?, stale_at = NULL,
		     updated_at = ?, updated_by = 'signet',
		     update_count = COALESCE(update_count, 0) + 1, version = version + 1
		 WHERE id = ? AND agent_id = ? AND stale_at IS NOT NULL
		 RETURNING id,project,compartment_id,version`,
	).get(input.content, input.normalizedContent, input.contentHash, input.now, input.existing.id, input.agentId);
	if (!memory) throw new Error("Aggregate memory target changed");
	settleStoredModel(db, input.agentId, memory, null);
	linkAggregateEvidenceSources(db, input.existing.id, input.evidenceSources, input.agentId, input.now);
	insertHistoryEvent(db, {
		memoryId: input.existing.id,
		event: "rederived",
		oldContent: input.existing.content,
		newContent: input.content,
		changedBy: "signet",
		reason: "Aggregate evidence changed",
		metadata: JSON.stringify({ priorSources, sources: input.evidenceSources }),
		createdAt: input.now,
	});
	syncVecDeleteBySourceId(db, "memory", input.existing.id);
	db.prepare("DELETE FROM embeddings WHERE source_type = 'memory' AND source_id = ?").run(input.existing.id);
	const refreshed = loadAggregateMemory(db, input.existing.id);
	if (!refreshed) throw new Error("Unable to reload refreshed aggregate memory");
	return refreshed;
}

function linkAggregateQueryHint(
	db: WriteDb,
	aggregateMemoryId: string,
	agentId: string,
	query: string,
	now: string,
): void {
	const hint = query.trim();
	if (hint.length === 0) return;
	db.prepare(
		`INSERT OR IGNORE INTO memory_hints (id, memory_id, agent_id, hint, created_at, compartment_id)
		 SELECT ?, id, agent_id, ?, ?, compartment_id FROM memories WHERE id=? AND agent_id=?`,
	).run(randomUUID(), hint, now, aggregateMemoryId, agentId);
}

function resolveAggregateDuplicate(
	db: WriteDb,
	input: {
		readonly key: string;
		readonly author: WriteAuthor;
		readonly sessionKey?: string;
		readonly agentId: string;
		readonly project: string | null;
		readonly query: string;
		readonly contentHash: string;
		readonly normalizedContent: string;
		readonly storageContent: string;
		readonly answer: string;
		readonly evidenceSources: readonly AggregateEvidenceSource[];
		readonly parentCompartment: number | null;
		readonly saveVisibility: "global" | "private";
		readonly now: string;
		readonly readScope: ReadScope;
	},
): AggregateDuplicateResolution | null {
	const boundary = memoryWriteDedupeSql(db, {
		author: input.author,
		writeScope: {
			agentId: input.agentId,
			sessionKey: input.sessionKey,
			sourceId: input.key,
			parentCompartment: input.parentCompartment,
		},
	});
	const existing = loadAggregateByKey(
		db,
		input.key,
		{
			agentId: input.agentId,
			project: input.project,
			visibility: input.saveVisibility,
			readScope: input.readScope,
		},
		boundary,
	);
	if (existing) {
		linkAggregateEvidenceSources(db, existing.id, input.evidenceSources, input.agentId, input.now);
		linkAggregateQueryHint(db, existing.id, input.agentId, input.query, input.now);
		return { row: existing, saved: true };
	}
	const stale = loadStaleAggregateByKey(
		db,
		input.key,
		{
			agentId: input.agentId,
			project: input.project,
			visibility: input.saveVisibility,
			readScope: input.readScope,
		},
		boundary,
	);
	if (stale) {
		return {
			row: refreshStaleAggregateMemory(db, {
				existing: stale,
				agentId: input.agentId,
				content: input.storageContent,
				normalizedContent: input.normalizedContent,
				contentHash: input.contentHash,
				evidenceSources: input.evidenceSources,
				now: input.now,
			}),
			saved: true,
			refreshed: true,
		};
	}
	const duplicateScope = {
		agentId: input.agentId,
		project: input.project,
		visibility: input.saveVisibility,
		readScope: input.readScope,
	};
	const duplicateContent =
		loadMemoryByDedupeKey(db, "content_hash", input.contentHash, duplicateScope, boundary) ??
		loadMemoryByDedupeKey(db, "idempotency_key", input.key, duplicateScope, boundary);
	if (!duplicateContent) return null;
	if (
		duplicateContent.row.visibility !== input.saveVisibility ||
		!duplicateContent.projectMatches ||
		!duplicateContent.aggregateRecallMemory
	) {
		return { row: unsavedAggregateResult(input.answer, input.key, input.project), saved: false };
	}
	linkAggregateEvidenceSources(db, duplicateContent.row.id, input.evidenceSources, input.agentId, input.now);
	linkAggregateQueryHint(db, duplicateContent.row.id, input.agentId, input.query, input.now);
	return { row: duplicateContent.row, saved: true };
}

async function embedAggregateMemory(
	agentId: string,
	memoryId: string,
	content: string,
	contentHash: string,
	createdAt: string,
	cfg: EmbeddingConfig,
	embedFn: EmbedFn,
): Promise<boolean> {
	const activeCfg = await getDbAccessor().withReadDbAsync((db) => resolveActiveEmbeddingConfig(db, cfg), {
		siteToken: "db:aggregate-recall.site.720",
		operation: "aggregate-recall.resolve-active-embedding",
	});
	const vec = await embedFn(content, activeCfg, "document");
	if (!vec || vec.length !== activeCfg.dimensions) return false;
	const written = await getDbAccessor().withWriteTxAsync(
		(db) => {
			if (!isActiveEmbeddingConfig(db, activeCfg)) return false;
			const memory = prepareTypedStatement<AggregateModelTarget>(
				db,
				"SELECT id,project,compartment_id,version FROM memories WHERE id=? AND agent_id=? AND content_hash=? AND is_deleted=0 AND stale_at IS NULL",
			).get(memoryId, agentId, contentHash);
			if (!memory) return false;
			const embId = randomUUID();
			syncVecDeleteBySourceId(db, "memory", memoryId);
			db.prepare("DELETE FROM embeddings WHERE source_type = 'memory' AND source_id = ?").run(memoryId);
			db.prepare(`
			INSERT INTO embeddings
			  (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id, compartment_id)
			SELECT ?, ?, ?, ?, 'memory', id, ?, ?, agent_id, compartment_id FROM memories WHERE id=?
		`).run(embId, contentHash, vectorToBlob(vec), vec.length, content, createdAt, memoryId);
			syncVecInsert(db, embId, vec);
			settleStoredModel(db, agentId, memory, activeCfg.model);
			return true;
		},
		{ siteToken: "db:aggregate-recall.site.726" },
	);
	return written;
}

function unsavedAggregateResult(content: string, key: string, project: string | null): RecallResult {
	const now = new Date().toISOString();
	return {
		id: `${key}:unsaved`,
		content,
		content_length: content.length,
		truncated: false,
		score: 1,
		source: "aggregate-recall",
		source_id: key,
		type: "semantic",
		tags: "aggregate,recall",
		pinned: false,
		importance: 0.75,
		who: "signet",
		project,
		created_at: now,
	};
}

async function planQueries(input: {
	readonly router: AggregateInferenceRouter;
	readonly params: RecallParams;
	readonly budget: AggregateRecallBudget;
	readonly maxQueries: number;
	readonly initialRows: readonly RecallResult[];
}): Promise<{ readonly queries: readonly string[]; readonly usage?: AggregateRecallUsageStage }> {
	const remaining = input.maxQueries - 1;
	if (remaining <= 0) return { queries: [] };
	const prompt = [
		"Propose focused follow-up memory recall queries.",
		'Return only JSON with this shape: {"queries":["..."]}.',
		`Original query: ${input.params.query}`,
		`Budget: ${input.budget}; maximum follow-up queries: ${remaining}.`,
		"Current evidence:",
		...input.initialRows.slice(0, 8).map((row, index) => `${index + 1}. ${row.content}`),
	].join("\n");
	const result = await input.router.execute(
		{
			agentId: input.params.agentId,
			operation: "aggregate_recall",
			promptPreview: input.params.query,
			expectedOutputTokens: 300,
		},
		prompt,
		{ maxTokens: 300, timeoutMs: 20_000, acpxHooks: "disabled" },
	);
	return result.ok
		? {
				queries: parsePlannerQueries(result.value.text).slice(0, remaining),
				usage: usageStage("planning", result.value),
			}
		: { queries: [] };
}

async function synthesize(input: {
	readonly router: AggregateInferenceRouter;
	readonly params: RecallParams;
	readonly evidence: readonly RecallResult[];
}): Promise<{ readonly answer: string | null; readonly usage?: AggregateRecallUsageStage }> {
	const prompt = [
		"Write one concise atomic memory note from the memory evidence below.",
		"Use only the evidence.",
		"Write in third person as a standalone memory, not as a direct reply to the question.",
		"Restate the question's subject or relationship in the memory so the note is useful without the original query.",
		"If the evidence partially answers the question, save the stable known facts and omit unknowns or speculation.",
		'Do not begin with "yes", "no", "based on the evidence", "the evidence says", or similar conversational framing.',
		"If there are no useful stable facts relevant to the question, return exactly: INSUFFICIENT_EVIDENCE",
		`Question: ${input.params.query}`,
		"",
		"Evidence:",
		...input.evidence.map((row, index) => {
			const createdAt = row.created_at.slice(0, 10);
			return `${index + 1}. [${row.id}; ${createdAt}; ${row.type}] ${row.content}`;
		}),
	].join("\n");
	const result = await input.router.execute(
		{
			agentId: input.params.agentId,
			operation: "aggregate_recall",
			promptPreview: input.params.query,
			expectedOutputTokens: 700,
		},
		prompt,
		{ maxTokens: 700, timeoutMs: 30_000, acpxHooks: "disabled" },
	);
	if (!result.ok) return { answer: null };
	const text = result.value.text.trim();
	return {
		answer: text.length > 0 ? text : null,
		usage: usageStage("synthesis", result.value),
	};
}

export async function aggregateRecall(
	params: RecallParams,
	cfg: ResolvedMemoryConfig,
	deps: AggregateRecallDeps,
): Promise<RecallResponse> {
	const author = requireWriteAuthor(deps.author);
	if (author.userId !== null && !params.agentId?.trim()) throw new Error("agent_required");
	requireReadScope(params.readScope);
	const budget = normalizeBudget(params.aggregateBudget ?? params.aggregate_budget);
	const maxQueries = BUDGET_QUERY_LIMITS[budget];
	const recall = deps.hybridRecall ?? hybridRecall;
	const writeProject = params.saveAggregate !== false && params.save_aggregate !== false ? deps.writeProject : null;
	const log = deps.logger ?? logger;
	const ingestEnvelope = deps.ingestEnvelope ?? txIngestEnvelope;
	const timings = createAggregateTimingCollector();
	const usageStages: AggregateRecallUsageStage[] = [];
	const now = (deps.now?.() ?? new Date()).toISOString();
	const finish = (response: RecallResponse): RecallResponse => {
		const recallTimings = timings.finish();
		const usage = buildAggregateUsage(usageStages);
		if (recallTimings.totalMs >= AGGREGATE_RECALL_TIMING_LOG_THRESHOLD_MS) {
			log.warn("memory", "Aggregate recall stage timings", {
				agentId: recallAgentId(params),
				budget,
				queryCount: response.aggregate?.queries.length ?? 1,
				sourceMemoryCount: response.aggregate?.sourceMemoryIds.length ?? 0,
				resultCount: response.meta.totalReturned,
				totalMs: recallTimings.totalMs,
				stages: recallTimings.stages,
				...(usage
					? {
							llmInputTokens: usage.inputTokens,
							llmOutputTokens: usage.outputTokens,
							llmTotalCost: usage.totalCost,
						}
					: {}),
			});
		}
		return {
			...response,
			meta: {
				...response.meta,
				timings: recallTimings,
			},
			aggregate: response.aggregate
				? {
						...response.aggregate,
						...(usage ? { usage } : {}),
					}
				: response.aggregate,
		};
	};
	const aggregateRecallParams: RecallParams = { ...params, excludeAggregateRecallMemories: true };
	const first = await timings.timeAsync("aggregate_initial_recall", () =>
		recall(aggregateRecallParams, cfg, deps.embedFn),
	);

	const router = deps.router;
	if (!router) {
		const firstEvidence = uniqueEvidence(first.results);
		const sourceMemoryIds = linkableSourceMemoryIds(firstEvidence);
		if (firstEvidence.length > 0) {
			return finish(
				degradedAggregateResponse(
					params,
					budget,
					[params.query],
					firstEvidence,
					sourceMemoryIds,
					"router_unavailable",
					first.meta.partial === true,
				),
			);
		}
		return finish(
			emptyAggregateResponse(
				params,
				budget,
				[params.query],
				sourceMemoryIds,
				firstEvidence.length === 0 ? "no_evidence" : "router_unavailable",
				first.meta.partial === true,
			),
		);
	}

	const planned = await timings.timeAsync("aggregate_planning", () =>
		planQueries({
			router,
			params,
			budget,
			maxQueries,
			initialRows: uniqueEvidence(first.results),
		}),
	);
	const queries = uniqueQueries(params.query, planned.queries, maxQueries);
	if (planned.usage) usageStages.push(planned.usage);
	const followupQueries = queries.slice(1);
	const followupRecalls =
		followupQueries.length === 0
			? []
			: await timings.timeAsync("aggregate_followup_recalls", () =>
					Promise.all(
						followupQueries.map((query) =>
							recall(
								{
									...params,
									query,
									aggregate: false,
									excludeAggregateRecallMemories: true,
								},
								cfg,
								deps.embedFn,
							),
						),
					),
				);
	const recalls = [first, ...followupRecalls];
	const partial = recalls.some((result) => result.meta.partial === true);

	const evidence = uniqueEvidence(recalls.flatMap((result) => result.results));
	const evidenceIds = evidence.map((row) => row.id);
	const sourceMemoryIds = linkableSourceMemoryIds(evidence);
	const evidenceSources = aggregateEvidenceSources(evidence);
	const saveVisibility = aggregateVisibilityForEvidence(evidence);
	if (evidence.length === 0) {
		return finish(emptyAggregateResponse(params, budget, queries, [], "no_evidence", partial));
	}

	const synthesized = await timings.timeAsync("aggregate_synthesis", () => synthesize({ router, params, evidence }));
	if (synthesized.usage) usageStages.push(synthesized.usage);
	const answer = synthesized.answer;
	if (!answer) {
		return finish(
			degradedAggregateResponse(params, budget, queries, evidence, sourceMemoryIds, "synthesis_failed", partial),
		);
	}

	const agentId = recallAgentId(params);
	const project = writeProject ? writeProject.value : sourceProject(params);
	const key = aggregateKey({ agentId, project, query: params.query, budget, sourceMemoryIds: evidenceIds });

	let row: RecallResult | null;
	let deduped = false;
	let saved = false;
	if (
		writeProject &&
		evidenceCanSaveAsAggregate(evidence) &&
		evidenceWithinWriteProject(evidence, project) &&
		aggregateAnswerCanBeSaved(answer)
	) {
		const normalized = normalizeAndHashContent(answer);
		row = await timings.timeAsync(
			"aggregate_save",
			async () =>
				await getDbAccessor().withWriteTxAsync(
					(db) => {
						const parentCompartment = evidenceCompartmentInTx(
							db,
							agentId,
							evidenceSources.map((source) => ({ kind: citationKind(source.sourceKind), id: source.sourceId })),
						);
						const duplicate = resolveAggregateDuplicate(db, {
							author,
							sessionKey: params.sessionKey,
							key,
							agentId,
							project,
							query: params.query,
							contentHash: normalized.contentHash,
							normalizedContent: normalized.normalizedContent || normalized.hashBasis,
							storageContent: normalized.storageContent,
							answer,
							evidenceSources,
							parentCompartment,
							saveVisibility,
							now,
							readScope: params.readScope,
						});
						if (duplicate) {
							deduped = duplicate.refreshed !== true;
							saved = duplicate.saved;
							return duplicate.row;
						}
						const id = deps.idFactory?.() ?? randomUUID();
						const envelope: IngestEnvelope = {
							author,
							principal: scopeReader(params.readScope).principal,
							parentCompartment,
							sessionKey: params.sessionKey,
							id,
							content: normalized.storageContent,
							normalizedContent: normalized.normalizedContent || normalized.hashBasis,
							contentHash: normalized.contentHash,
							who: "signet",
							why: "aggregate recall",
							project: writeProject,
							importance: 0.75,
							type: "semantic",
							tags: "aggregate,recall",
							pinned: 0,
							extractionStatus: "none",
							embeddingModel: null,
							extractionModel: null,
							updatedBy: "signet",
							sourceType: "aggregate-recall",
							sourceId: key,
							idempotencyKey: key,
							scope: null,
							agentId,
							visibility: saveVisibility,
							createdAt: now,
						};
						ingestEnvelope(db, envelope);
						linkAggregateEvidenceSources(db, id, evidenceSources, agentId, now);
						linkAggregateQueryHint(db, id, agentId, params.query, now);
						saved = true;
						return loadAggregateMemory(db, id);
					},
					{ siteToken: "db:aggregate-recall.site.987" },
				),
		);
		if (row && !deduped) {
			const savedRow = row;
			let embedded = false;
			let embeddingError: unknown;
			try {
				embedded = await timings.timeAsync("aggregate_embedding", () =>
					embedAggregateMemory(
						agentId,
						savedRow.id,
						savedRow.content,
						normalized.contentHash,
						now,
						cfg.embedding,
						deps.embedFn,
					),
				);
			} catch (err) {
				embeddingError = err;
			}
			if (!embedded) {
				log.warn("memory", "Aggregate recall memory saved without embedding", {
					memoryId: savedRow.id,
					agentId,
					project,
					sourceId: key,
					contentHash: normalized.contentHash,
					sourceMemoryIds,
					reason: embeddingError instanceof Error ? "embedding_exception" : "embedding_unavailable",
					...(embeddingError instanceof Error
						? { errorName: embeddingError.name, errorMessage: embeddingError.message }
						: {}),
				});
			}
		}
	} else {
		row = unsavedAggregateResult(answer, key, project);
	}

	return finish({
		results: row ? [{ ...row, content: redactCredentials(row.content) }] : [],
		query: params.query,
		method: "hybrid",
		meta: {
			totalReturned: row ? 1 : 0,
			hasSupplementary: false,
			noHits: !row,
			...(partial ? { partial: true } : {}),
			timings: { totalMs: 0, stages: [] },
		},
		aggregate: {
			savedMemoryId: saved && row ? row.id : null,
			saved,
			deduped,
			budget,
			queries,
			sourceMemoryIds: evidenceSources
				.filter((source) => source.sourceKind === "memory")
				.map((source) => source.sourceId),
			stoppedReason: "complete",
		},
	});
}
