import { usesAdmissionShards } from "@signet/core";
import { createHash } from "node:crypto";
import { recallAgentId } from "./filters";
import { cachedRecallShardNames, withRecallShardCatalogue } from "./shard-catalogue";
import {
	type AccountingProvenance,
	type AccountingSummaryProvenance,
	type AgentRosterReadPolicy,
	LEGACY_OBSIDIAN_CHUNK_SOURCE_TYPE,
	type LlmUsage,
	type ReadScope,
	type RecallSurface,
	type RecallTemporalMeta,
	SOURCE_CHUNK_SOURCE_TYPE,
	redactCredentials,
	redactCredentialsDeep,
	selectShardTables,
	readScopeSql,
	requireReadScope,
	type VectorSearchCompleteness,
	type VectorSearchResponse,
} from "@signet/core";
import { normalizeAndHashContent } from "../text/content-normalization";
import { getDbAccessor, getDbAccessorPath, runWriteTxAsync } from "../../db/owner/accessor";
import type { DbOwnerClient } from "../../db/owner/client";
import type { SourceVectorCandidateOutcome } from "../scope/content-read";
import { vectorSearchThroughDbOwner } from "../../db/owner/recall";
import { cancellableOwner, ownerBytesFromHex, ownerReadAll, ownerReadOne } from "../../db/owner/sql";
import { getDbOwner, getDbRecallOwner } from "../../db/owner/runtime";
import { DB_OWNER_MAX_RESULT_BYTES, DB_OWNER_MAX_WORK_UNITS } from "../../db/owner/protocol";
import type { EmbeddingFetchOptions } from "../../inference/embeddings/fetch";
import {
	embeddingProfileFingerprint,
	embeddingProfileFingerprintsEqual,
	type EmbeddingRole,
} from "../../embeddings/index/profile";
import { parseEmbeddingIndexStateRow, type EmbeddingIndexStateRow } from "../../embeddings/index/state";
import {
	buildMemorySearchFilterClause as buildFilterClause,
	activeMemoryStateSql,
	dateBoundsSql,
	hasDateBounds,
	hasMemoryMetadataFilters,
	hasMemoryOnlyFilters,
	hasRestrictedMemoryContentFilters,
	memorySearchReadScope,
	type MemorySearchFilterClause as FilterClause,
} from "./filters";
import { isFtsIndexIncomplete } from "../../db/integrity/fts-index-state";
import { getLlmProvider } from "../../inference/router/llm";
import { logger } from "../../runtime/logging/logger";
import type { EmbeddingConfig, MemorySearchConfig, ResolvedMemoryConfig } from "../../config/memory-config";
import { NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID } from "../../sources/providers/native-memory/constants";
import { constructContextBlocksViaOwner } from "../context/construction";
import { DEFAULT_DAMPENING, type ScoredRow, applyDampening } from "../text/dampening";
import { getGraphBoostIdsViaOwner, tokenizeGraphQuery } from "../graph/search";
import {
	type resolveFocalEntities,
	resolveFocalEntitiesViaOwner,
	setTraversalStatus,
	traverseKnowledgeGraphViaOwner,
} from "../graph/traversal";
import { type RerankCandidate, noopReranker, rerank } from "../rerank/reranker";
import { createEmbeddingReranker } from "../rerank/embedding";
import { createLlmReranker, summarizeRecallWithLlm } from "../rerank/llm";
import { type RerankOutcome, createCrossEncoderReranker } from "../rerank/cross-encoder";
import { createCrossEncoderScoreMemo } from "../rerank/cross-encoder-memo";
import { type NativeRerankRuntime, nativeRerank, nativeRerankActiveDevice } from "../../inference/rerank/native";
import { FTS_STOP } from "../text/stop-words";
import {
	type EvidenceCandidateInput,
	HINT_ONLY_SCORE_CAP,
	hasDirectEvidence,
	hintQueryCoverage,
	shapeByFacetCoverage,
	shapeStructuredEvidence,
} from "../graph/structured-evidence";
import {
	type StructuredClaimCandidate,
	findStructuredClaimCandidatesViaOwner,
	findStructuredPathCandidatesViaOwner,
	scoreStructuredPathEvidenceViaOwner,
} from "../graph/structured-path-evidence";
import { rankPositions, reciprocalRankScore, selectPrimaryCandidates } from "./rank-fusion";
import {
	type RecallDedupeMeta,
	type RecallReadProvenance,
	applyRecallDedupeAsync,
	recallItemKey,
} from "../context/session-recall-dedupe";
import { recordFirstSourceRecall } from "../../telemetry/search/source-lifecycle";
import { escapeLike } from "../../db/owner/sql-utils";
import { recordRecallPerformed } from "../../telemetry/search/recall";
import { type TemporalTimeOptions, hasFreshnessIntent, resolveTemporalRecall } from "../temporal/recall";

export { buildAgentScopeClause } from "./memory-access-scope";
export { activeMemoryStateSql };

interface ScopeClause {
	readonly sql: string;
	readonly args: readonly unknown[];
}

interface ScopeColumns {
	readonly memory: string | null;
	readonly session: string | null;
	readonly source: string | null;
	readonly project: boolean;
}

const ARTIFACT_COLUMNS: ScopeColumns = { memory: null, session: "session_key", source: "source_id", project: true };
const EMBEDDING_COLUMNS: ScopeColumns = { memory: "source_id", session: null, source: "source_id", project: false };
const ATTRIBUTE_COLUMNS: ScopeColumns = { memory: "memory_id", session: null, source: "source_id", project: false };
const HINT_COLUMNS: ScopeColumns = { memory: "memory_id", session: null, source: null, project: false };
const ENTITY_COLUMNS: ScopeColumns = { memory: null, session: null, source: "source_id", project: false };
const TRANSCRIPT_COLUMNS: ScopeColumns = { memory: null, session: "session_key", source: "source_id", project: true };
const DELIVERED_COLUMNS: ScopeColumns = { memory: "item_id", session: "session_key", source: null, project: false };

export interface RecallScopes {
	readonly memory: ReadScope;
	readonly owned: ReadScope;
	readonly child: ReadScope;
}

export function recallScopes(
	params: Pick<RecallParams, "agentId" | "readPolicy" | "policyGroup" | "readScope">,
): RecallScopes {
	const provided = memorySearchReadScope(params);
	const owned: ReadScope = {
		...provided,
		reach:
			provided.reach.kind === "shared" || provided.reach.kind === "group"
				? { kind: "own", agentId: provided.reach.agentId }
				: provided.reach,
	};
	const child: ReadScope = { ...provided, reach: { kind: "all" } };
	return { memory: provided, owned, child };
}

function scopedRowSql(alias: string, scope: ReadScope, columns: ScopeColumns): ScopeClause {
	if (!columns.project && scope.projects !== null) return { sql: " AND 0", args: [] };
	return readScopeSql(
		alias,
		{ ...scope, projects: columns.project ? scope.projects : null },
		{ visibility: null, memory: columns.memory, session: columns.session, source: columns.source },
	);
}

function childRowSql(alias: string, scope: ReadScope, columns: ScopeColumns): ScopeClause {
	return scopedRowSql(alias, { ...scope, projects: null }, columns);
}

function memoryScopeSql(alias: string, scope: ReadScope): ScopeClause {
	return readScopeSql(alias, scope);
}

type RecallFtsBase =
	| "memories_fts"
	| "memory_hints_fts"
	| "session_transcripts_fts"
	| "memory_artifacts_fts"
	| "entities_fts";

async function readShardCatalogue(
	owner: DbOwnerClient,
	workloadClass: "foreground" | "maintenance",
): Promise<readonly string[]> {
	return cachedRecallShardNames(async () => {
		const rows = await ownerReadAll<Record<string, unknown>>(
			owner,
			"SELECT name FROM sqlite_master WHERE type='table'",
			[],
			{
				operation: "memory-search.shard-catalogue",
				workloadClass,
				estimatedWorkUnits: 1,
				deadlineMs: 5_000,
			},
		);
		return rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
	});
}

export async function ownerFtsShardTables(
	owner: DbOwnerClient,
	base: RecallFtsBase,
	scope: ReadScope,
	workloadClass: "foreground" | "maintenance" = "foreground",
): Promise<string[]> {
	if (usesAdmissionShards(scope))
		return await owner.submit<string[]>(
			{ kind: "content_read", request: { op: "shards", base, scope } },
			{
				operation: "memory-search.fts-admission",
				lane: "read",
				workloadClass,
				deadlineMs: 5000,
				estimatedWorkUnits: 1,
			},
		).result;
	if (scope.compartments !== "all" && scope.compartments.length === 0) return [base];
	return selectShardTables(await readShardCatalogue(owner, workloadClass), scope.compartments).filter(
		(name) => name === base || name.startsWith(`${base}__c`),
	);
}

export async function ownerVecShardTables(
	owner: DbOwnerClient,
	compartments: ReadScope["compartments"],
	base: "vec_embeddings" | "vec_embeddings_staging" = "vec_embeddings",
): Promise<string[]> {
	if (compartments !== "all" && compartments.length === 0) return [base];
	return selectShardTables(await readShardCatalogue(owner, "foreground"), compartments).filter(
		(name) => name === base || name.startsWith(`${base}__c`),
	);
}

export interface RecallParams {
	query: string;
	keywordQuery?: string;
	limit?: number;
	aggregate?: boolean;
	aggregateBudget?: "small" | "medium" | "large";
	aggregate_budget?: "small" | "medium" | "large";
	saveAggregate?: boolean;
	save_aggregate?: boolean;
	agentId?: string;
	readPolicy?: AgentRosterReadPolicy;
	policyGroup?: string | null;
	type?: string;
	tags?: string;
	who?: string;
	pinned?: boolean;
	importance_min?: number;
	since?: string;
	until?: string;
	time?: TemporalTimeOptions;
	scope?: string | null;
	expand?: boolean;
	project?: string;
	sessionKey?: string;
	skipDeliveredIn?: string;
	includeRecalled?: boolean;
	sourceOnly?: boolean;
	recallSurface?: string;
	recallMode?: string;
	claimRecallResults?: boolean;
	excludeAggregateRecallMemories?: boolean;
	trackRecallAccess?: boolean;
	telemetrySurface?: RecallSurface;
	transcriptEvidence?: boolean;
	readScope: ReadScope;
}

export interface RecallTranscriptEvidenceMeta {
	readonly returned: number;
	readonly ranking?: "cross-encoder" | "keyword";
	readonly failed?: true;
}

export interface RecallResult {
	readProvenance?: RecallReadProvenance;
	id: string;
	content: string;
	content_length: number;
	truncated: boolean;
	score: number;
	source: string;
	source_id?: string;
	session_id?: string;
	source_path?: string;
	type: string;
	tags: string | null;
	pinned: boolean;
	importance: number;
	who: string;
	project: string | null;
	created_at: string;
	visibility?: string | null;
	scope?: string | null;
	supplementary?: boolean;
	already_recalled?: boolean;
}

export interface RecallResponse {
	results: RecallResult[];
	query: string;
	method: "hybrid" | "keyword";
	meta: {
		totalReturned: number;
		hasSupplementary: boolean;
		noHits: boolean;
		vectorCompleteness?: VectorSearchCompleteness;
		degraded?: VectorSearchResponse["degraded"];
		searchedWindow?: number;
		sourceVectorSearch?: SourceChunkVectorDiagnostics;
		reranker?: RerankOutcome;
		graphPartial?: boolean;
		transcriptEvidence?: RecallTranscriptEvidenceMeta;
		graphError?: {
			channel: "graph_traversal";
			code: string | number | null;
			message: string;
		};
		degradation?: "fts_incomplete" | "graph_traversal_timeout" | "graph_traversal_failed";
		partial?: boolean;
		timings: RecallTimings;
		temporal?: RecallTemporalMeta;
		dedupe?: RecallDedupeMeta;
	};
	aggregate?: {
		savedMemoryId: string | null;
		saved: boolean;
		deduped: boolean;
		budget: "small" | "medium" | "large";
		queries: readonly string[];
		sourceMemoryIds: readonly string[];
		stoppedReason: "complete" | "no_evidence" | "router_unavailable" | "synthesis_failed";
		partial?: boolean;
		message?: string;
		usage?: AggregateRecallUsage;
	};
	entities?: Array<{
		name: string;
		type: string;
		aspects: Array<{
			name: string;
			attributes: Array<{ content: string; status: string; importance: number }>;
		}>;
	}>;
}

export { classifyRecallTelemetry } from "../../telemetry/search/recall";

export interface AggregateRecallUsage extends Omit<LlmUsage, "accountingProvenance"> {
	readonly accountingProvenance: AccountingSummaryProvenance;
	readonly stages: readonly AggregateRecallUsageStage[];
}

export interface AggregateRecallUsageStage extends Omit<LlmUsage, "accountingProvenance"> {
	readonly accountingProvenance: AccountingProvenance;
	readonly name: "planning" | "synthesis";
	readonly targetRef: string | null;
	readonly attemptCount: number;
	readonly fallbackCount: number;
}

export type EmbedFn = (
	text: string,
	cfg: EmbeddingConfig,
	role?: EmbeddingRole,
	options?: EmbeddingFetchOptions,
) => Promise<number[] | null>;

export interface RecallStageTiming {
	name: string;
	durationMs: number;
	startMs?: number;
}

export interface RecallTimings {
	totalMs: number;
	stages: RecallStageTiming[];
}

type UntimedRecallResponse = Omit<RecallResponse, "meta"> & {
	meta: Omit<RecallResponse["meta"], "timings">;
};

const RECALL_TIMING_LOG_THRESHOLD_MS = 1000;

function roundDuration(ms: number): number {
	return Math.round(ms * 100) / 100;
}

function createRecallTimingCollector(): {
	readonly record: (name: string, start: number) => void;
	readonly time: <T>(name: string, fn: () => T) => T;
	readonly timeAsync: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
	readonly finish: () => RecallTimings;
} {
	const start = performance.now();
	const stages: RecallStageTiming[] = [];
	const record = (name: string, stageStart: number): void => {
		stages.push({
			name,
			durationMs: roundDuration(performance.now() - stageStart),
			startMs: roundDuration(stageStart - start),
		});
	};
	return {
		record,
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
				totalMs: roundDuration(performance.now() - start),
				stages: [...stages],
			};
		},
	};
}

function canUseOntologyClaimRecall(params: RecallParams): boolean {
	return params.sourceOnly !== true && !params.project && !hasMemoryMetadataFilters(params);
}

interface ClaimEvidencePointer {
	readonly source_kind?: string;
	readonly source_id?: string;
	readonly source_path?: string;
	readonly quote?: string;
}

function readEvidenceString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return undefined;
}

function parseClaimEvidence(raw: string | null): ClaimEvidencePointer[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.flatMap((item): ClaimEvidencePointer[] => {
			if (!item || typeof item !== "object") return [];
			const record = item as Record<string, unknown>;
			const sourceKind = readEvidenceString(record, ["source_kind", "source"]);
			const sourceId = readEvidenceString(record, ["source_id", "transcript_id", "session_key", "memory_id", "source"]);
			const sourcePath = readEvidenceString(record, ["source_path"]);
			if (!sourceKind && !sourceId && !sourcePath && typeof record.quote !== "string") return [];
			return [
				{
					source_kind: sourceKind,
					source_id: sourceId,
					source_path: sourcePath,
					quote: typeof record.quote === "string" ? record.quote : undefined,
				},
			];
		});
	} catch {
		return [];
	}
}

function ontologyClaimSourcePath(candidate: StructuredClaimCandidate): string | undefined {
	if (candidate.sourcePath) return candidate.sourcePath;
	return parseClaimEvidence(candidate.proposalEvidence).find((item) => item.source_path)?.source_path;
}

function ontologyClaimContent(candidate: StructuredClaimCandidate): string {
	const path = [candidate.entityName, candidate.aspect, candidate.groupKey, candidate.claimKey]
		.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
		.join(" › ");
	const evidence = parseClaimEvidence(candidate.proposalEvidence).slice(0, 2);
	const evidenceLines = evidence.flatMap((item): string[] => {
		const source = [item.source_kind, item.source_path ?? item.source_id].filter(Boolean).join(": ");
		if (!source && !item.quote) return [];
		const quote = item.quote ? ` — ${item.quote.replace(/\s+/g, " ").trim()}` : "";
		return [`Evidence: ${source || "source"}${quote}`];
	});
	return [`[Ontology claim: ${path}]`, candidate.content, ...evidenceLines].join("\n");
}

function ontologyClaimToRecallResult(candidate: StructuredClaimCandidate, truncateChars: number): RecallResult {
	const content = redactCredentials(ontologyClaimContent(candidate));
	const truncated = content.length > truncateChars;
	const sourcePath = ontologyClaimSourcePath(candidate);
	return {
		id: `ontology-claim:${candidate.id}`,
		content: truncated ? `${content.slice(0, truncateChars)} [truncated]` : content,
		content_length: content.length,
		truncated,
		score: Math.round(Math.max(0.01, Math.min(1.45, 1 + candidate.score * 0.45)) * 100) / 100,
		source: "ontology_claim",
		source_id: candidate.id,
		type: "ontology_claim",
		tags: "ontology,claim,source-backed",
		pinned: false,
		importance: candidate.importance,
		who: "signet",
		project: null,
		created_at: candidate.updatedAt || candidate.createdAt,
		...(sourcePath ? { source_path: sourcePath } : {}),
	};
}

function normalizeRecallLimit(raw: number | undefined): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return 10;
	return Math.max(1, Math.min(50, Math.floor(raw)));
}
export function sanitizeFtsQuery(raw: string): string {
	const tokens = raw
		.replace(/'/g, " ")
		.split(/\s+/)
		.map((token) => {
			const cleaned = token
				.replace(/[":()^*?]/g, "")
				.trim()
				.toLowerCase();
			if (!cleaned || cleaned.length < 2) return null;
			if (FTS_STOP.has(cleaned)) return null;
			return `"${cleaned}"`;
		})
		.filter(Boolean) as string[];

	if (tokens.length === 0) return "";
	if (tokens.length <= 3) return tokens.join(" ");
	return tokens.join(" OR ");
}

function normalizeExpansionToken(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.trim();
	if (!cleaned) return "";
	if (cleaned.endsWith("ies") && cleaned.length > 4) return `${cleaned.slice(0, -3)}y`;
	if (cleaned.endsWith("s") && cleaned.length > 3) return cleaned.slice(0, -1);
	return cleaned;
}
const REHEARSAL_MAX_BOOST = 0.25;
async function applyRehearsalBoost(
	scored: Array<{ id: string; score: number; source: string }>,
	search: MemorySearchConfig,
	freshness: { readonly enabled: boolean; readonly nowMs: number },
	filter: FilterClause,
	execution?: RecallExecutionOptions,
): Promise<void> {
	const rehearsalEnabled = search.rehearsal_enabled && search.rehearsal_weight > 0;
	const freshnessEnabled = freshness.enabled && search.temporal_prior_weight > 0;
	if ((!rehearsalEnabled && !freshnessEnabled) || scored.length === 0) return;
	try {
		const ids = scored.map((s) => s.id);
		const placeholders = ids.map(() => "?").join(", ");
		const rows = await ownerReadAll<{
			readonly id: string;
			readonly access_count: number;
			readonly last_accessed: string | null;
			readonly created_at: string;
		}>(
			await recallOwner(execution),
			`SELECT m.id, m.access_count, m.last_accessed, m.created_at
			 FROM memories m
			 WHERE m.id IN (${placeholders})${filter.sql}`,
			[...ids, ...filter.args],
			{
				operation: "memory-search.rehearsal-boost",
				workloadClass: "foreground",
				estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, ids.length),
				deadlineMs: 5_000,
			},
		);
		const accessRows = rows;

		const accessMap = new Map(accessRows.map((r) => [r.id, r]));
		for (const s of scored) {
			const row = accessMap.get(s.id);
			if (!row) continue;
			if (rehearsalEnabled && row.access_count > 0) {
				const accessedMs = row.last_accessed ? Date.parse(row.last_accessed) : Number.NaN;
				const daysSinceAccess = Number.isNaN(accessedMs)
					? search.rehearsal_half_life_days
					: (freshness.nowMs - accessedMs) / 86_400_000;
				const recencyFactor = 0.5 ** (daysSinceAccess / search.rehearsal_half_life_days);
				const boost = search.rehearsal_weight * Math.log(row.access_count + 1) * recencyFactor;
				s.score *= 1 + Math.min(boost, REHEARSAL_MAX_BOOST);
			}
			if (freshnessEnabled) {
				const createdAtMs = Date.parse(row.created_at);
				if (!Number.isNaN(createdAtMs)) {
					const ageDays = Math.max(0, (freshness.nowMs - createdAtMs) / 86_400_000);
					s.score *= 1 + search.temporal_prior_weight * 0.5 ** (ageDays / search.temporal_prior_half_life_days);
				}
			}
		}
		scored.sort((a, b) => b.score - a.score);
	} catch (e) {
		logger.warn("memory", "Rehearsal/freshness boost failed (non-fatal)", {
			error: e instanceof Error ? e.message : String(e),
		});
	}
}

function mergeCandidate(
	rows: Map<string, { id: string; score: number; source: string }>,
	row: { id: string; score: number; source: string },
): void {
	const existing = rows.get(row.id);
	if (!existing || row.score > existing.score) {
		rows.set(row.id, row);
	}
}
function lexicalFallbackTerms(keywordQuery: string): string[] {
	return [
		...new Set(
			keywordQuery
				.split(/\s+OR\s+|\s+/)
				.map((term) => term.replace(/^"|"$/g, "").trim())
				.filter((term) => term.length >= 2),
		),
	];
}
export const MAX_LEXICAL_FALLBACK_SCAN_ROWS = DB_OWNER_MAX_WORK_UNITS;

async function mergeShardRows<Row>(
	tables: readonly string[],
	limit: number,
	read: (table: string) => Promise<ReadonlyArray<Row>>,
	compare: (left: Row, right: Row) => number,
): Promise<Row[]> {
	const rows: Row[] = [];
	for (const table of tables) rows.push(...(await read(table)));
	return rows.sort(compare).slice(0, limit);
}

interface KeywordHintRow {
	readonly id: string;
	readonly hint: string;
	readonly raw_score: number;
}
interface KeywordStageRows {
	readonly memories: Array<{ id: string; raw_score: number }>;
	readonly hints: KeywordHintRow[];
	readonly hintsUnavailable: boolean;
}
function keywordRequest(
	family: "memory" | "hint" | "combined",
	scope: ReadScope,
	match: string,
	limit: number,
	params: import("./filters").MemorySearchFilterFields,
	includeHints = false,
): Extract<import("../scope/content-read").ContentReadRequest, { op: "fts_candidates" }> {
	return {
		op: "fts_candidates",
		family,
		scope,
		match,
		limit,
		includeHints,
		filters: {
			scope: params.scope,
			type: params.type,
			tags: params.tags,
			who: params.who,
			pinned: params.pinned,
			importance_min: params.importance_min,
			since: params.since,
			until: params.until,
			project: params.project,
			agentId: params.agentId,
			readPolicy: params.readPolicy,
			policyGroup: params.policyGroup,
			aggregate: params.aggregate,
			excludeAggregateRecallMemories: params.excludeAggregateRecallMemories,
		},
	};
}
async function readKeywordCandidates(
	owner: DbOwnerClient,
	scope: ReadScope,
	match: string,
	limit: number,
	params: import("./filters").MemorySearchFilterFields,
	includeHints: boolean,
): Promise<KeywordStageRows> {
	return owner.submit<KeywordStageRows>(
		{ kind: "content_read", request: keywordRequest("combined", scope, match, limit, params, includeHints) },
		{
			operation: "memory-search.keyword-stage",
			lane: "read",
			workloadClass: "foreground",
			estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, limit),
			deadlineMs: 30000,
		},
	).result;
}

async function readLexicalFallbackThroughOwner(
	keywordQuery: string,
	filter: FilterClause,
	resultLimit: number,
	execution?: RecallExecutionOptions,
): Promise<ReadonlyArray<{ id: string; matches: number }>> {
	const terms = lexicalFallbackTerms(keywordQuery);
	if (terms.length === 0) return [];
	const like = terms.map(() => "LOWER(m.content) LIKE ? ESCAPE '\\'");
	const score = terms.map(() => "CASE WHEN LOWER(m.content) LIKE ? ESCAPE '\\' THEN 1 ELSE 0 END");
	const args = terms.map((term) => `%${escapeLike(term.toLowerCase())}%`);
	const match = terms.length <= 3 ? like.join(" AND ") : like.join(" OR ");
	return await ownerReadAll<{ id: string; matches: number }>(
		await recallOwner(execution),
		`WITH fallback_scan AS MATERIALIZED (
			SELECT m.*
			FROM memories m
			WHERE 1 = 1
			  ${activeMemoryStateSql("m")}
			  ${filter.sql}
			ORDER BY m.rowid DESC
			LIMIT ?
		)
		 SELECT m.id, (${score.join(" + ")}) AS matches
		 FROM fallback_scan m
		 WHERE (${match})
		 ORDER BY matches DESC
		 LIMIT ?`,
		[...filter.args, MAX_LEXICAL_FALLBACK_SCAN_ROWS, ...args, ...args, resultLimit],
		{
			operation: "memory-search.lexical-fallback",
			workloadClass: "foreground",
			estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, MAX_LEXICAL_FALLBACK_SCAN_ROWS),
			deadlineMs: 30_000,
		},
	);
}

async function authorizeScoredCandidates(
	scored: ReadonlyArray<{ id: string; score: number; source: string }>,
	filter: FilterClause,
	authorizationOwner?: DbOwnerClient,
	execution?: RecallExecutionOptions,
): Promise<Array<{ id: string; score: number; source: string }>> {
	const ids = [...new Set(scored.map((row) => row.id))];
	if (ids.length === 0) return [];
	const owner = authorizationOwner ?? (await recallOwner(execution));
	const allowed = new Set<string>();
	for (let offset = 0; offset < ids.length; offset += 400) {
		const batch = ids.slice(offset, offset + 400);
		const placeholders = batch.map(() => "?").join(", ");
		const rows = await ownerReadAll<{ id: string }>(
			owner,
			`SELECT m.id
			 FROM memories m
			 WHERE m.id IN (${placeholders})
			   ${activeMemoryStateSql("m")}
			   ${filter.sql}`,
			[...batch, ...filter.args],
			{
				operation: "memory-search.authorize-candidates",
				workloadClass: "foreground",
				estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, batch.length),
				deadlineMs: 5_000,
			},
		);
		for (const row of rows) allowed.add(row.id);
	}
	return scored.filter((row) => allowed.has(row.id));
}

interface AuthorizedVectorCandidates {
	readonly results: ReadonlyArray<{ readonly id: string; readonly score: number }>;
	readonly degraded?: VectorSearchResponse["degraded"];
	readonly completeness: VectorSearchCompleteness;
	readonly searchedWindow?: number;
}

async function findAuthorizedVectorCandidates(
	queryVector: Float32Array,
	params: RecallParams,
	cfg: ResolvedMemoryConfig,
	filter: FilterClause,
	readScope: ReadScope,
	execution?: RecallExecutionOptions,
): Promise<AuthorizedVectorCandidates> {
	const maxWork = Math.min(DB_OWNER_MAX_WORK_UNITS, 10_000);
	const targetCount = Math.min(cfg.search.top_k, maxWork);
	const owner = cancellableOwner(await getDbRecallOwner(getDbAccessorPath()), execution?.signal);
	const shardNames =
		readScope.compartments !== "all" && readScope.compartments.length === 0
			? []
			: await readShardCatalogue(owner, "foreground");
	checkRecallCancellation(execution);
	const vectorResult = await vectorSearchThroughDbOwner(owner, [...queryVector], {
		limit: Math.max(1, targetCount),
		type: params.type,
		currentOnly: true,
		memoryScope: params.scope ?? null,
		excludeAggregateRecall: params.aggregate === true || params.excludeAggregateRecallMemories === true,
		tags: params.tags,
		who: params.who,
		pinned: params.pinned,
		importanceMin: params.importance_min,
		since: params.since,
		until: params.until,
		project: params.project,
		maxScanRows: Math.max(1, targetCount),
		readScope,
		shardNames,
	});
	const searchedWindow = vectorResult.searchedWindow ?? vectorResult.results.length;
	if (vectorResult.completeness === "unavailable")
		return {
			results: [],
			completeness: vectorResult.completeness,
			searchedWindow,
			...(vectorResult.degraded ? { degraded: vectorResult.degraded } : {}),
		};
	const candidates = vectorResult.results
		.filter((row) => Number.isFinite(row.score) && row.score > 0)
		.map((row) => ({ id: row.id, score: row.score, source: "vector" }));
	const scoped = await authorizeScoredCandidates(candidates, filter, owner);
	const unique = new Map(scoped.map((row) => [row.id, { id: row.id, score: row.score }]));
	return {
		results: [...unique.values()].sort((left, right) => right.score - left.score).slice(0, targetCount),
		completeness: vectorResult.completeness,
		searchedWindow,
	};
}

async function loadObservedScores(
	ids: readonly string[],
	agentId: string,
	child: ReadScope,
	execution?: RecallExecutionOptions,
): Promise<Map<string, number>> {
	if (ids.length === 0) return new Map();
	const placeholders = ids.map(() => "?").join(", ");
	const session = scopedRowSql("st", child, TRANSCRIPT_COLUMNS);
	const sessionVisible = `AND (NOT EXISTS (SELECT 1 FROM session_transcripts st WHERE st.session_key = sm.session_key)
			   OR EXISTS (SELECT 1 FROM session_transcripts st WHERE st.session_key = sm.session_key${session.sql}))`;
	const rows = await ownerReadAll<{ memory_id: string; score: number }>(
		await recallOwner(execution),
		`SELECT sm.memory_id, AVG(sm.agent_relevance_score) AS score
		 FROM session_memories sm
		 WHERE sm.agent_id = ?
		   AND sm.memory_id IN (${placeholders})
		   AND sm.agent_relevance_score IS NOT NULL
		   ${sessionVisible}
		 GROUP BY sm.memory_id`,
		[agentId, ...ids, ...session.args],
		{
			operation: "memory-search.observed-scores",
			workloadClass: "foreground",
			estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, ids.length),
			deadlineMs: 5_000,
		},
	);
	return new Map(rows.map((row) => [row.memory_id, row.score]));
}

interface CurrentnessInfo {
	readonly active: readonly string[];
	readonly superseded: ReadonlyArray<{
		readonly content: string;
		readonly replacement: string | null;
	}>;
}

function shortenCurrentnessContent(content: string): string {
	const oneLine = redactCredentials(content).replace(/\s+/g, " ").trim();
	return oneLine.length > 240 ? `${oneLine.slice(0, 237)}...` : oneLine;
}

async function loadCurrentnessInfo(
	ids: readonly string[],
	owned: ReadScope,
	execution?: RecallExecutionOptions,
): Promise<Map<string, CurrentnessInfo>> {
	if (ids.length === 0) return new Map();
	const placeholders = ids.map(() => "?").join(", ");
	const attribute = scopedRowSql("ea", owned, ATTRIBUTE_COLUMNS);
	const replacement = scopedRowSql("replacement", owned, ATTRIBUTE_COLUMNS);
	const rows = await ownerReadAll<{
		memory_id: string;
		content: string;
		status: string;
		replacement_content: string | null;
	}>(
		await recallOwner(execution),
		`SELECT
			 ea.memory_id,
			 ea.content,
			 ea.status,
			 replacement.content AS replacement_content
		 FROM entity_attributes ea
		 LEFT JOIN entity_attributes replacement
		   ON replacement.id = ea.superseded_by
		  AND replacement.agent_id = ea.agent_id${replacement.sql}
		 WHERE ea.memory_id IN (${placeholders})
		   ${attribute.sql}
		   AND ea.status IN ('active', 'superseded')
		 ORDER BY ea.importance DESC, ea.created_at DESC`,
		[...replacement.args, ...ids, ...attribute.args],
		{
			operation: "memory-search.currentness",
			workloadClass: "foreground",
			estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, ids.length),
			deadlineMs: 5_000,
		},
	);

	const mutable = new Map<
		string,
		{ active: string[]; superseded: Array<{ content: string; replacement: string | null }> }
	>();
	for (const row of rows) {
		const existing = mutable.get(row.memory_id) ?? { active: [], superseded: [] };
		if (row.status === "active" && existing.active.length < 3) {
			existing.active.push(shortenCurrentnessContent(row.content));
		}
		if (row.status === "superseded" && existing.superseded.length < 3) {
			existing.superseded.push({
				content: shortenCurrentnessContent(row.content),
				replacement: row.replacement_content ? shortenCurrentnessContent(row.replacement_content) : null,
			});
		}
		mutable.set(row.memory_id, existing);
	}
	return new Map(mutable);
}

function applyCurrentnessBias(
	scored: Array<{ id: string; score: number; source: string }>,
	currentness: ReadonlyMap<string, CurrentnessInfo>,
): void {
	for (const row of scored) {
		const info = currentness.get(row.id);
		if (!info) continue;
		if (info.active.length === 0 && info.superseded.length > 0) {
			row.score *= 0.65;
			continue;
		}
		if (info.superseded.length > 0) {
			row.score *= 0.85;
			continue;
		}
		if (info.active.length > 0) {
			row.score *= 1.03;
		}
	}
	scored.sort((a, b) => b.score - a.score);
}

function annotateCurrentness(content: string, info: CurrentnessInfo | undefined): string {
	if (!info || info.superseded.length === 0) return content;
	const lines = ["[Signet currentness]"];
	if (info.active.length > 0) {
		lines.push("Current structured facts:");
		for (const item of info.active) lines.push(`- ${item}`);
	}
	if (info.superseded.length > 0) {
		lines.push("Superseded structured facts, historical unless the question asks about the past:");
		for (const item of info.superseded) {
			lines.push(`- ${item.content}`);
			if (item.replacement) lines.push(`  Current replacement: ${item.replacement}`);
		}
	}
	return `${lines.join("\n")}\n\n${content}`;
}

interface NativeArtifactRecallHit {
	readonly agentId: string;
	readonly sourceId: string | null;
	readonly sourcePath: string;
	readonly sourceKind: string;
	readonly harness: string | null;
	readonly project: string | null;
	readonly updatedAt: string;
	readonly content: string;
	readonly rank: number;
}

interface SourceChunkVectorHit {
	readonly embeddingId: string;
	readonly sourceId: string;
	readonly sourceType: string;
	readonly sourcePath: string;
	readonly chunkText: string;
	readonly score: number;
	readonly createdAt: string;
	readonly project: string | null;
}

export interface SourceChunkVectorDiagnostics {
	readonly indexedQueries: number;
	readonly fallbackBatches: number;
	readonly candidateRows: number;
	readonly retainedCandidates: number;
	readonly materializedBodies: number;
	readonly materializedBodyBytes: number;
	readonly workUnits: number;
	readonly termination: "enough-eligible" | "exhausted" | "budget";
}

export interface SourceChunkVectorOutcome {
	readonly hits: ReadonlyArray<SourceChunkVectorHit>;
	readonly completeness: VectorSearchCompleteness;
	readonly searchedWindow?: number;
	readonly diagnostics: SourceChunkVectorDiagnostics;
}

export interface RecallExecutionOptions {
	readonly signal?: AbortSignal;
	readonly checkCancelled?: () => void;
}

const SOURCE_CHUNK_BATCH_ROWS = 64;
const SOURCE_CHUNK_BODY_BATCH_ROWS = 64;
const SOURCE_CHUNK_MAX_WORK_UNITS = Math.min(DB_OWNER_MAX_WORK_UNITS, 10_000);
const MAX_SOURCE_CHUNK_BODY_BYTES = 64 * 1024;
const SOURCE_CHUNK_KNN_MAX_K = 4096;

function checkRecallCancellation(options?: RecallExecutionOptions): void {
	options?.checkCancelled?.();
	if (options?.signal?.aborted) {
		const error = options.signal.reason instanceof Error ? options.signal.reason : new Error("Recall cancelled");
		error.name = "AbortError";
		throw error;
	}
}

function rethrowRecallCancellation(execution?: RecallExecutionOptions): (error: unknown) => never {
	return (error) => {
		checkRecallCancellation(execution);
		throw error;
	};
}

async function recallOwner(execution?: RecallExecutionOptions): Promise<DbOwnerClient> {
	return cancellableOwner(await getDbOwner(getDbAccessorPath()), execution?.signal);
}

function ownerVectorFromHex(value: unknown): Float32Array | null {
	if (typeof value !== "string" || !/^(?:[0-9A-Fa-f]{2})*$/.test(value)) return null;
	const bytes = ownerBytesFromHex(value);
	if (bytes.byteLength === 0 || bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return null;
	const vector = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / Float32Array.BYTES_PER_ELEMENT);
	return vector.every(Number.isFinite) ? vector : null;
}

export interface OwnerVectorRow {
	readonly rowid: number;
	readonly source_id: string;
	readonly vector_hex: string | null;
}

export function ownerVectorPageRows(dimensions: number): number {
	const hexChars = Math.max(1, dimensions) * Float32Array.BYTES_PER_ELEMENT * 2;
	return Math.max(1, Math.floor((DB_OWNER_MAX_RESULT_BYTES - 4096) / (hexChars + 256)));
}

export async function readOwnerVectorsBySource(
	sourceIds: readonly string[],
	dimensions: number,
	read: (sql: string, params: readonly unknown[], pageRows: number) => Promise<ReadonlyArray<OwnerVectorRow>>,
	readScope: ReadScope,
): Promise<Array<{ source_id: string; vector: Float32Array }>> {
	const scope = childRowSql("e", requireReadScope(readScope), EMBEDDING_COLUMNS);
	const pageRows = ownerVectorPageRows(dimensions);
	const vectors: Array<{ source_id: string; vector: Float32Array }> = [];
	for (let offset = 0; offset < sourceIds.length; offset += pageRows) {
		const pageIds = sourceIds.slice(offset, offset + pageRows);
		let cursor = 0;
		for (;;) {
			const rows = await read(
				`WITH requested AS MATERIALIZED (SELECT DISTINCT value AS id FROM json_each(?))
				 SELECT e.rowid, e.source_id, hex(e.vector) AS vector_hex
				 FROM requested CROSS JOIN embeddings e ON e.source_type='memory' AND e.source_id=requested.id
				 WHERE e.dimensions = ? AND length(e.vector) = ? AND e.rowid > ?${scope.sql}
				 ORDER BY e.rowid LIMIT ?`,
				[
					JSON.stringify(pageIds),
					dimensions,
					dimensions * Float32Array.BYTES_PER_ELEMENT,
					cursor,
					...scope.args,
					pageRows,
				],
				pageRows,
			);
			for (const row of rows) {
				const vector = ownerVectorFromHex(row.vector_hex);
				if (vector?.length === dimensions) vectors.push({ source_id: row.source_id, vector });
			}
			const last = rows.at(-1);
			if (rows.length < pageRows || last === undefined) break;
			cursor = last.rowid;
		}
	}
	return vectors;
}

function recallQueryVectorIsValid(query: Float32Array, expectedDimensions: number): boolean {
	return query.length === expectedDimensions && query.length > 0 && query.every(Number.isFinite);
}

async function readVectorReadiness(
	embedding: EmbeddingConfig,
	execution?: RecallExecutionOptions,
): Promise<{ readonly projection: "vec_embeddings" | "vec_embeddings_staging"; readonly agentOwned: boolean } | null> {
	const owner = await recallOwner(execution);
	let row: (EmbeddingIndexStateRow & { readonly agent_owned: number }) | null;
	try {
		row = await ownerReadOne<EmbeddingIndexStateRow & { readonly agent_owned: number }>(
			owner,
			"SELECT active_profile_json, staging_profile_json, state, last_error, EXISTS(SELECT 1 FROM pragma_table_info('embeddings') WHERE name='agent_id') AS agent_owned FROM embedding_index_state WHERE id = 1",
			[],
			{
				operation: "memory-search.embedding-profile-state",
				workloadClass: "foreground",
				estimatedWorkUnits: 1,
				deadlineMs: 5_000,
			},
		);
	} catch (error) {
		if (error instanceof Error && /no such table: embedding_index_state/i.test(error.message)) return null;
		throw error;
	}
	const state = parseEmbeddingIndexStateRow(row);
	if (!state || (state.state === "building" && state.staging?.projectionRebuild === true)) return null;
	if (!embeddingProfileFingerprintsEqual(embeddingProfileFingerprint(embedding), state.active.fingerprint)) return null;
	return {
		projection: state.active.projectionSlot === "staging" ? "vec_embeddings_staging" : "vec_embeddings",
		agentOwned: row?.agent_owned === 1,
	};
}

function nativeIdSegment(value: string | null | undefined): string {
	return (
		value
			?.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_.-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "unknown"
	);
}

export function nativeArtifactResultId(agentId: string, sourcePath: string): string {
	return `native-artifact:${createHash("sha256")
		.update(JSON.stringify([agentId, sourcePath]))
		.digest("hex")
		.slice(0, 32)}`;
}

function nativeArtifactProvenance(agentId: string, sourcePath: string): RecallReadProvenance {
	return { artifactKeys: [{ agentId, sourcePath }] };
}

function nativeArtifactPublicId(hit: Pick<NativeArtifactRecallHit, "harness" | "sourceKind" | "sourcePath">): string {
	const digest = createHash("sha256").update(hit.sourcePath).digest("hex").slice(0, 16);
	return `native:${nativeIdSegment(hit.harness)}:${nativeIdSegment(hit.sourceKind)}:${digest}`;
}

function nativeArtifactRecallContent(hit: NativeArtifactRecallHit): string {
	if (hit.harness === "obsidian") {
		return `[Obsidian vault note: ${hit.sourcePath}]\n${hit.content}`;
	}
	if (hit.sourceKind.startsWith("source_import_")) {
		return `[Imported source: ${hit.sourcePath}]\n${hit.content}`;
	}
	return `[Native ${hit.harness ?? "harness"} memory: ${hit.sourcePath}]\n${hit.content}`;
}

function nativeArtifactRecallSource(hit: NativeArtifactRecallHit): string {
	if (hit.sourceKind.startsWith("source_import_")) return "source_import";
	return hit.harness === "obsidian" ? "source_obsidian" : "native_memory";
}

function nativeArtifactRecallTags(hit: NativeArtifactRecallHit): string {
	return [hit.harness, hit.harness === "obsidian" ? "source" : "native-memory", hit.sourceKind]
		.filter(Boolean)
		.join(",");
}

function sourcePathFromChunkText(chunkText: string): string {
	const line = chunkText.split("\n").find((part) => part.toLowerCase().startsWith("source_path:"));
	return line?.slice("source_path:".length).trim() ?? "";
}

function sourceChunkRecallSource(sourceId: string): string {
	return sourceId.startsWith("obsidian:") ? "source_obsidian" : "source";
}

function sourceChunkProvider(sourceId: string): string {
	const separator = sourceId.indexOf(":");
	return separator > 0 ? sourceId.slice(0, separator) : "source";
}

function isVectorIndexUnavailable(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /no such module: vec0|no such table: vec_embeddings|no such column: (?:v\.)?(?:distance|embedding)|unable to use function MATCH in requested context/i.test(
		message,
	);
}

function sourceChunkRecallTags(hit: SourceChunkVectorHit): string {
	const provider = sourceChunkProvider(hit.sourceId);
	return [provider, "source", hit.sourceType, "vector"].join(",");
}

export async function buildSourceChunkVectorHits(
	queryVec: Float32Array | null,
	existingSourceIds: ReadonlySet<string>,
	limit: number,
	agentId: string,
	embedding: EmbeddingConfig,
	project: string | undefined,
	execution: RecallExecutionOptions | undefined,
	readScope: ReadScope,
): Promise<SourceChunkVectorOutcome> {
	const hits: SourceChunkVectorHit[] = [];
	const scope = recallScopes({ agentId, readScope }).owned;
	const stats = {
		indexedQueries: 0,
		fallbackBatches: 0,
		candidateRows: 0,
		retainedCandidates: 0,
		materializedBodies: 0,
		materializedBodyBytes: 0,
		workUnits: 0,
		termination: "exhausted" as SourceChunkVectorDiagnostics["termination"],
	};
	const outcome = (completeness: VectorSearchCompleteness, searchedWindow?: number): SourceChunkVectorOutcome => ({
		hits: [...hits].sort((a, b) => b.score - a.score).slice(0, limit),
		completeness,
		...(searchedWindow === undefined ? {} : { searchedWindow }),
		diagnostics: { ...stats },
	});
	if (!queryVec || limit <= 0 || project || scope.projects !== null) return outcome("complete", 0);
	if (!recallQueryVectorIsValid(queryVec, embedding.dimensions)) return outcome("unavailable");

	const profileCompatible = await readVectorReadiness(embedding, execution);
	if (!profileCompatible) {
		logger.warn(
			"memory",
			"Source vector recall skipped because the active embedding profile is unknown or incompatible",
		);
		return outcome("unavailable");
	}

	const owner = await recallOwner(execution);
	if (!profileCompatible.agentOwned) {
		logger.warn("memory", "Source vector recall skipped because legacy embeddings have no agent ownership column");
		return outcome("unavailable");
	}
	const vecTable = profileCompatible.projection;
	const embeddingScope = scopedRowSql("e", scope, EMBEDDING_COLUMNS);
	const eligibleScope = scopedRowSql("se", scope, EMBEDDING_COLUMNS);
	const types = [SOURCE_CHUNK_SOURCE_TYPE, LEGACY_OBSIDIAN_CHUNK_SOURCE_TYPE] as const;
	const seenIds = new Set<string>();
	const candidateRows = new Map<
		string,
		{
			readonly id: string;
			readonly sourceId: string;
			readonly sourceType: string;
			readonly score: number;
			readonly createdAt: string;
		}
	>();

	const hydrateCandidates = async (
		candidates: ReadonlyArray<{
			readonly id: string;
			readonly sourceId: string;
			readonly sourceType: string;
			readonly score: number;
			readonly createdAt: string;
		}>,
	): Promise<void> => {
		for (let offset = 0; offset < candidates.length; offset += SOURCE_CHUNK_BODY_BATCH_ROWS) {
			checkRecallCancellation(execution);
			const batch = candidates.slice(offset, offset + SOURCE_CHUNK_BODY_BATCH_ROWS);
			if (batch.length === 0) continue;
			const wanted = batch.map(() => "(?)").join(", ");
			const rows = await ownerReadAll<{
				id: string;
				source_id: string;
				source_type: string;
				chunk_text: string;
				created_at: string;
			}>(
				owner,
				`WITH wanted(id) AS (VALUES ${wanted})
				 SELECT e.id, e.source_id, e.source_type, e.chunk_text, e.created_at
				 FROM wanted
				 CROSS JOIN embeddings e ON e.id = wanted.id
				 WHERE e.source_type IN (?, ?)
				   ${embeddingScope.sql}
				   AND length(CAST(e.chunk_text AS BLOB)) <= ?`,
				[...batch.map((candidate) => candidate.id), ...types, ...embeddingScope.args, MAX_SOURCE_CHUNK_BODY_BYTES],
				{
					operation: "memory-search.source-chunk-bodies",
					workloadClass: "foreground",
					estimatedWorkUnits: batch.length,
					deadlineMs: 30_000,
				},
			);
			stats.materializedBodies += rows.length;
			for (const row of rows) {
				stats.materializedBodyBytes += Buffer.byteLength(row.chunk_text, "utf8");
				if (existingSourceIds.has(row.source_id)) continue;
				const candidate = candidateRows.get(row.id);
				if (!candidate) continue;
				hits.push({
					embeddingId: row.id,
					sourceId: row.source_id,
					sourceType: row.source_type,
					sourcePath: sourcePathFromChunkText(row.chunk_text),
					chunkText: redactCredentials(row.chunk_text),
					score: candidate.score,
					createdAt: row.created_at,
					project: null,
				});
			}
			for (const candidate of batch) candidateRows.delete(candidate.id);
		}
	};

	const scopedChunks = await ownerReadOne<{ readonly present: number }>(
		owner,
		`SELECT EXISTS(SELECT 1 FROM embeddings e WHERE e.source_type IN (?, ?)${embeddingScope.sql}) AS present`,
		[...types, ...embeddingScope.args],
		{
			operation: "memory-search.source-chunk-presence",
			workloadClass: "foreground",
			estimatedWorkUnits: 1,
			deadlineMs: 5_000,
		},
	);
	if (scopedChunks?.present !== 1) return outcome("complete", 0);

	const admission = await owner.submit<SourceVectorCandidateOutcome | null>(
		{
			kind: "content_read",
			request: {
				op: "source_vector_candidates",
				scope,
				projection: vecTable,
				vector: [...queryVec],
				excludedSourceIds: [...existingSourceIds],
				limit,
				bodyByteLimit: MAX_SOURCE_CHUNK_BODY_BYTES,
				workUnitLimit: SOURCE_CHUNK_MAX_WORK_UNITS,
			},
		},
		{
			operation: "memory-search.source-candidates",
			lane: "read",
			estimatedWorkUnits: SOURCE_CHUNK_MAX_WORK_UNITS,
			deadlineMs: 30000,
		},
	).result;
	if (admission && "unavailable" in admission) return outcome("unavailable");
	const partitionedCandidates = admission && "rows" in admission ? admission : undefined;
	if (!partitionedCandidates && scope.organizationMode) return outcome("unavailable");

	const excludedSourceIds = [...existingSourceIds];
	const excludedPlaceholders = excludedSourceIds.map(() => "?").join(", ");
	const eligibleSql = (alias: string, clause: ScopeClause): ScopeClause => {
		const excluded = excludedSourceIds.length === 0 ? "" : ` AND ${alias}.source_id NOT IN (${excludedPlaceholders})`;
		return {
			sql: `${alias}.source_type IN (?, ?)${clause.sql}
			   AND length(CAST(${alias}.chunk_text AS BLOB)) <= ?${excluded}`,
			args: [...types, ...clause.args, MAX_SOURCE_CHUNK_BODY_BYTES, ...excludedSourceIds],
		};
	};
	const hitPredicate = eligibleSql("e", embeddingScope);
	const prefilterPredicate = eligibleSql("se", eligibleScope);
	const queryBlob = Buffer.from(queryVec.buffer, queryVec.byteOffset, queryVec.byteLength);
	type KnnRow = {
		readonly id: string;
		readonly source_id: string;
		readonly source_type: string;
		readonly created_at: string;
		readonly distance: number;
	};
	const knnOptions = (requested: number) => ({
		operation: "memory-search.source-chunk-knn",
		workloadClass: "foreground" as const,
		estimatedWorkUnits: requested,
		deadlineMs: 30_000,
	});
	let workUsed = 0;
	let budgetLimited = false;
	const spend = (requested: number): boolean => {
		if (workUsed + requested > SOURCE_CHUNK_MAX_WORK_UNITS) {
			budgetLimited = true;
			return false;
		}
		checkRecallCancellation(execution);
		stats.indexedQueries++;
		stats.workUnits += requested;
		workUsed += requested;
		return true;
	};
	const oversampledShardRows = async (shard: string, size: number): Promise<ReadonlyArray<KnnRow>> => {
		let requested = Math.min(size, limit * 4, SOURCE_CHUNK_KNN_MAX_K);
		let prefiltered = false;
		for (;;) {
			if (!spend(requested)) return [];
			const sql = prefiltered
				? `SELECT e.id, e.source_id, e.source_type, e.created_at, v.distance
				 FROM ${shard} v CROSS JOIN embeddings e ON e.id = v.id
				 WHERE v.embedding MATCH ? AND k = ?
				 AND v.id IN (SELECT se.id FROM embeddings se
				 CROSS JOIN ${shard}_rowids projected ON projected.id = se.id
				 WHERE ${prefilterPredicate.sql})
				 ORDER BY v.distance, e.id`
				: `WITH hits AS MATERIALIZED (
				 SELECT id, distance FROM ${shard} WHERE embedding MATCH ? AND k = ?
				 ) SELECT e.id, e.source_id, e.source_type, e.created_at, hits.distance
				 FROM hits CROSS JOIN embeddings e ON e.id = hits.id
				 WHERE ${hitPredicate.sql} ORDER BY hits.distance, e.id LIMIT ?`;
			const args = prefiltered
				? [queryBlob, requested, ...prefilterPredicate.args]
				: [queryBlob, requested, ...hitPredicate.args, limit];
			const rows = await ownerReadAll<KnnRow>(owner, sql, args, knnOptions(requested));
			if (prefiltered || rows.length >= limit || requested >= size) return rows;
			if (rows.length * 2 < limit || requested >= SOURCE_CHUNK_KNN_MAX_K) {
				prefiltered = true;
				requested = Math.min(limit, SOURCE_CHUNK_KNN_MAX_K);
			} else requested = Math.min(size, requested * 2, SOURCE_CHUNK_KNN_MAX_K);
		}
	};

	const vecTables = partitionedCandidates ? [] : await ownerVecShardTables(owner, scope.compartments, vecTable);
	let indexedSearchAvailable = partitionedCandidates !== undefined || vecTables.length > 0;
	const ranked: KnnRow[] = [...(partitionedCandidates?.rows ?? [])];
	if (partitionedCandidates) {
		stats.indexedQueries = partitionedCandidates.indexedQueries;
		stats.workUnits = partitionedCandidates.workUnits;
		stats.candidateRows = ranked.length;
		workUsed = partitionedCandidates.workUnits;
		budgetLimited = partitionedCandidates.budgetLimited;
	}
	try {
		for (const shard of vecTables) {
			checkRecallCancellation(execution);
			const shardSize = await ownerReadOne<{ readonly count: number }>(
				owner,
				`SELECT COUNT(*) AS count FROM ${shard}`,
				[],
				{
					operation: "memory-search.source-chunk-shard-size",
					workloadClass: "foreground",
					estimatedWorkUnits: 1,
					deadlineMs: 5_000,
				},
			);
			const size = shardSize?.count ?? 0;
			if (size === 0) continue;
			const rows = await oversampledShardRows(shard, size);
			stats.candidateRows += rows.length;
			ranked.push(...rows);
			if (budgetLimited) break;
		}
	} catch (error) {
		checkRecallCancellation(execution);
		if (stats.indexedQueries > 1 || !isVectorIndexUnavailable(error)) throw error;
		indexedSearchAvailable = false;
	}

	if (!indexedSearchAvailable) {
		const heap: Array<{
			readonly id: string;
			readonly sourceId: string;
			readonly sourceType: string;
			readonly createdAt: string;
			readonly score: number;
		}> = [];
		const retainedLimit = Math.min(SOURCE_CHUNK_MAX_WORK_UNITS, Math.max(limit, limit * 16));
		let retentionLimited = false;
		const siftDown = (index: number): void => {
			for (;;) {
				const left = index * 2 + 1;
				const right = left + 1;
				let smallest = index;
				const leftRow = heap[left];
				const currentRow = heap[smallest];
				if (leftRow && currentRow && leftRow.score < currentRow.score) smallest = left;
				const rightRow = heap[right];
				const smallestRow = heap[smallest];
				if (rightRow && smallestRow && rightRow.score < smallestRow.score) smallest = right;
				if (smallest === index) return;
				const current = heap[index];
				const replacement = heap[smallest];
				if (!current || !replacement) return;
				heap[index] = replacement;
				heap[smallest] = current;
				index = smallest;
			}
		};
		const retain = (candidate: (typeof heap)[number]): void => {
			if (heap.length < retainedLimit) {
				heap.push(candidate);
				let index = heap.length - 1;
				while (index > 0) {
					const parent = Math.floor((index - 1) / 2);
					const parentRow = heap[parent];
					const currentRow = heap[index];
					if (!parentRow || !currentRow || parentRow.score <= currentRow.score) break;
					heap[parent] = currentRow;
					heap[index] = parentRow;
					index = parent;
				}
				return;
			}
			retentionLimited = true;
			const weakest = heap[0];
			if (!weakest || candidate.score <= weakest.score) return;
			heap[0] = candidate;
			siftDown(0);
		};
		let cursor = 0;
		let scanComplete = false;
		while (workUsed < SOURCE_CHUNK_MAX_WORK_UNITS) {
			checkRecallCancellation(execution);
			const batchLimit = Math.min(SOURCE_CHUNK_BATCH_ROWS, SOURCE_CHUNK_MAX_WORK_UNITS - workUsed);
			const rows = await ownerReadAll<{
				rowid: number;
				id: string;
				source_type: string;
				source_id: string;
				vector_hex: string | null;
				created_at: string;
			}>(
				owner,
				`SELECT e.rowid, e.id, e.source_type, e.source_id, hex(e.vector) AS vector_hex, e.created_at
				 FROM embeddings e
				 WHERE e.rowid > ? AND e.source_type IN (?, ?)${embeddingScope.sql}
			   AND e.vector IS NOT NULL AND length(CAST(e.chunk_text AS BLOB)) <= ?
			 ORDER BY e.rowid LIMIT ?`,
				[cursor, ...types, ...embeddingScope.args, MAX_SOURCE_CHUNK_BODY_BYTES, batchLimit],
				{
					operation: "memory-search.source-chunk-vector-batch",
					workloadClass: "foreground",
					estimatedWorkUnits: batchLimit,
					deadlineMs: 30_000,
				},
			);
			stats.fallbackBatches++;
			stats.candidateRows += rows.length;
			stats.workUnits += rows.length;
			workUsed += rows.length;
			if (rows.length === 0) {
				scanComplete = true;
				break;
			}
			const lastRow = rows.at(-1);
			if (!lastRow) {
				scanComplete = true;
				break;
			}
			cursor = lastRow.rowid;
			for (const row of rows) {
				const vector = ownerVectorFromHex(row.vector_hex);
				if (!vector) continue;
				const score = cosineSimilarity(queryVec, vector);
				if (score > 0 && !existingSourceIds.has(row.source_id))
					retain({
						id: row.id,
						sourceId: row.source_id,
						sourceType: row.source_type,
						createdAt: row.created_at,
						score,
					});
			}
			if (rows.length < batchLimit) {
				scanComplete = true;
				break;
			}
		}
		heap.sort((a, b) => b.score - a.score);
		stats.retainedCandidates = heap.length;
		for (let offset = 0; offset < heap.length && hits.length < limit; offset += SOURCE_CHUNK_BODY_BATCH_ROWS) {
			const batch = heap.slice(offset, offset + SOURCE_CHUNK_BODY_BATCH_ROWS);
			for (const candidate of batch) candidateRows.set(candidate.id, candidate);
			await hydrateCandidates(batch);
		}
		if (hits.length >= limit) stats.termination = "enough-eligible";
		else if (scanComplete && !retentionLimited) stats.termination = "exhausted";
		else stats.termination = "budget";
		const completeness = scanComplete && (!retentionLimited || hits.length >= limit) ? "complete" : "recent-window";
		return outcome(completeness, stats.candidateRows);
	}

	ranked.sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id));
	const selected = ranked.flatMap((row) => {
		if (seenIds.has(row.id) || !Number.isFinite(row.distance)) return [];
		seenIds.add(row.id);
		const score = Math.max(0, Math.min(1, 1 - row.distance));
		if (score <= 0) return [];
		const candidate = {
			id: row.id,
			sourceId: row.source_id,
			sourceType: row.source_type,
			score,
			createdAt: row.created_at,
		};
		candidateRows.set(row.id, candidate);
		return [candidate];
	});
	const retained = selected.slice(0, limit);
	for (const dropped of selected.slice(limit)) candidateRows.delete(dropped.id);
	stats.retainedCandidates = retained.length;
	await hydrateCandidates(retained);
	if (budgetLimited) {
		stats.termination = "budget";
		return outcome("recent-window", seenIds.size);
	}
	stats.termination = hits.length >= limit ? "enough-eligible" : "exhausted";
	return outcome("complete", seenIds.size);
}

function sessionIdFromSourceId(sourceId: string): string {
	const index = sourceId.lastIndexOf(":");
	return index >= 0 ? sourceId.slice(index + 1) : sourceId;
}

function expandTranscriptTerms(terms: readonly string[]): string[] {
	const expanded = new Set(terms);
	const add = (from: string, variants: readonly string[]): void => {
		if (!expanded.has(from)) return;
		for (const variant of variants) expanded.add(variant);
	};
	add("meet", ["met", "meeting"]);
	add("met", ["meet", "meeting"]);
	add("buy", ["bought", "got", "purchased", "acquired"]);
	add("bought", ["buy", "got", "purchased", "acquired"]);
	add("purchase", ["purchased", "bought", "got", "acquired"]);
	add("investment", ["invest", "invested", "investing"]);
	return [...expanded];
}

function scoreTranscriptWindow(
	window: string,
	terms: readonly string[],
	wantsQuantity: boolean,
	wantsTemporal: boolean,
): number {
	const lower = window.toLowerCase();
	const matched = terms.filter((term) => lower.includes(term));
	const density = matched.reduce((sum, term) => sum + Math.min(term.length, 12), 0);
	const quantityBonus = wantsQuantity && /\b\d+(?:[.,]\d+)?\b/.test(window) ? 8 : 0;
	const temporalBonus =
		wantsTemporal &&
		/\b(ago|week|weeks|month|months|year|years|today|yesterday|last|next|earlier|later)\b|\b\d{1,2}\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.test(
			window,
		)
			? 10
			: 0;
	return matched.length * 20 + density + quantityBonus + temporalBonus;
}

export function transcriptExcerpt(content: string, query: string, maxChars = 650): string {
	const clean = content.replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;

	const terms = expandTranscriptTerms(
		query
			.toLowerCase()
			.split(/\W+/)
			.map(normalizeExpansionToken)
			.filter((term, index, all) => term.length >= 3 && !FTS_STOP.has(term) && all.indexOf(term) === index)
			.sort((a, b) => b.length - a.length)
			.slice(0, 12),
	);
	const lower = clean.toLowerCase();
	const wantsQuantity = /\b(how many|how much|count|number|total)\b/i.test(query);
	const wantsTemporal = /\b(first|before|after|earlier|later|ago|week|month|year|when|date)\b/i.test(query);
	let best = -1;
	let bestScore = -1;
	for (const term of terms) {
		let from = 0;
		let seen = 0;
		while (seen < 8) {
			const index = lower.indexOf(term, from);
			if (index === -1) break;
			const start = Math.max(0, index - Math.floor(maxChars * 0.35));
			const window = clean.slice(start, Math.min(clean.length, start + maxChars));
			const score = scoreTranscriptWindow(window, terms, wantsQuantity, wantsTemporal);
			if (score > bestScore) {
				bestScore = score;
				best = index;
			}
			from = index + term.length;
			seen++;
		}
	}

	if (best === -1) return `${clean.slice(0, maxChars - 3).trim()}...`;
	const start = Math.max(0, best - Math.floor(maxChars * 0.35));
	const end = Math.min(clean.length, start + maxChars);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < clean.length ? "..." : "";
	return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

export async function placeTranscriptEvidence(
	results: readonly RecallResult[],
	candidates: readonly RecallResult[],
	maxExcerpts: number,
	limit: number,
	query: string,
	score: ((query: string, documents: readonly string[]) => Promise<number[]>) | null,
): Promise<{ results: RecallResult[]; returned: number; ranking: "cross-encoder" | "keyword" }> {
	if (candidates.length === 0 || maxExcerpts <= 0) return { results: [...results], returned: 0, ranking: "keyword" };
	if (score !== null) {
		try {
			const kept = results.slice(0, Math.max(0, Math.min(results.length, limit - maxExcerpts)));
			const pool = [...results.slice(kept.length), ...candidates];
			const scores = await score(
				query,
				pool.map((row) => row.content),
			);
			const ordered = pool
				.map((row, index) => ({ row, score: scores[index] ?? Number.NEGATIVE_INFINITY }))
				.sort((a, b) => b.score - a.score);
			const chosen: RecallResult[] = [];
			let excerpts = 0;
			for (const { row } of ordered) {
				if (kept.length + chosen.length >= limit) break;
				const isExcerpt = row.id.startsWith("transcript:");
				if (isExcerpt && excerpts >= maxExcerpts) continue;
				chosen.push(row);
				if (isExcerpt) excerpts++;
			}
			return { results: [...kept, ...chosen], returned: excerpts, ranking: "cross-encoder" };
		} catch (error) {
			logger.warn("memory", "Transcript evidence fell back to keyword placement", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const excerpts = candidates.slice(0, maxExcerpts);
	return {
		results: [...results.slice(0, Math.max(0, limit - excerpts.length)), ...excerpts],
		returned: excerpts.length,
		ranking: "keyword",
	};
}

export const TRANSCRIPT_PAGE_BYTES = Math.floor((DB_OWNER_MAX_RESULT_BYTES - 4096) / 2);
export const TRANSCRIPT_EVIDENCE_MAX_PAGES = 16;
const TRANSCRIPT_EVIDENCE_DEADLINE_MS = 30_000;

async function readTranscriptContent(
	owner: DbOwnerClient,
	scope: ReadScope,
	rowid: number,
	bytes: number,
	deadlineAt: number,
	workloadClass: "foreground" | "maintenance",
	execution?: RecallExecutionOptions,
): Promise<{ readonly text: string; readonly complete: boolean } | null> {
	const pages: Uint8Array[] = [];
	const artifact = scopedRowSql("ma", scope, ARTIFACT_COLUMNS);
	const readBytes = Math.min(bytes, TRANSCRIPT_PAGE_BYTES * TRANSCRIPT_EVIDENCE_MAX_PAGES);
	for (let start = 1; start <= readBytes; start += TRANSCRIPT_PAGE_BYTES) {
		checkRecallCancellation(execution);
		const remainingMs = deadlineAt - Date.now();
		if (remainingMs <= 0) throw new Error("Transcript evidence read exceeded its deadline");
		const page = await ownerReadOne<{ readonly chunk: string | null }>(
			owner,
			`SELECT hex(substr(CAST(ma.content AS BLOB), ?, ?)) AS chunk FROM memory_artifacts ma
			 WHERE ma.rowid = ?${artifact.sql} AND ma.source_kind = 'transcript'
			   AND COALESCE(ma.is_deleted, 0) = 0 AND length(CAST(ma.content AS BLOB)) = ?`,
			[start, Math.min(TRANSCRIPT_PAGE_BYTES, readBytes - start + 1), rowid, ...artifact.args, bytes],
			{
				operation: "memory-search.transcript-evidence.content",
				workloadClass,
				estimatedWorkUnits: 1,
				deadlineMs: remainingMs,
			},
		);
		if (page === null || page.chunk === null) return null;
		pages.push(ownerBytesFromHex(page.chunk));
	}
	return { text: Buffer.concat(pages).toString("utf8"), complete: readBytes === bytes };
}

interface TranscriptEvidenceRow {
	readonly session_id: string | null;
	readonly source_id: string | null;
	readonly source_path: string;
	readonly source_sha256: string;
	readonly updated_at: string;
	readonly harness: string | null;
	readonly project: string | null;
	readonly captured_at: string;
	readonly agent_id: string;
	readonly artifact_rowid: number;
	readonly content_bytes: number;
	readonly rank: number;
}

export interface TranscriptEvidencePrefetch {
	readonly query: string;
	readonly since: RecallParams["since"];
	readonly until: RecallParams["until"];
	readonly fetchLimit: number;
	readonly rows: readonly TranscriptEvidenceRow[];
	readonly results: ReadonlyMap<number, RecallResult | null>;
}

async function readTranscriptEvidenceRows(
	owner: DbOwnerClient,
	scope: ReadScope,
	project: string | undefined,
	dateBounds: Pick<RecallParams, "since" | "until">,
	fts: string,
	fetchLimit: number,
	deadlineAt: number,
	workloadClass: "foreground" | "maintenance",
	execution?: RecallExecutionOptions,
): Promise<ReadonlyArray<TranscriptEvidenceRow>> {
	checkRecallCancellation(execution);
	const remainingMs = deadlineAt - Date.now();
	if (remainingMs <= 0) throw new Error("Transcript evidence read exceeded its deadline");
	const dates = dateBoundsSql("COALESCE(ma.started_at, ma.captured_at)", dateBounds);
	const artifact = scopedRowSql("ma", scope, ARTIFACT_COLUMNS);
	const tables = await ownerFtsShardTables(owner, "memory_artifacts_fts", scope, workloadClass);
	if (tables.length === 0) return [];
	return await mergeShardRows(
		tables,
		fetchLimit,
		async (table) =>
			await ownerReadAll<TranscriptEvidenceRow>(
				owner,
				`SELECT ma.session_id, ma.source_id, ma.source_path, ma.source_sha256, ma.updated_at, ma.harness, ma.project,
					COALESCE(ma.started_at, ma.captured_at) AS captured_at, ma.agent_id, ma.rowid AS artifact_rowid,
					length(CAST(ma.content AS BLOB)) AS content_bytes, bm25(${table}) AS rank
				 FROM ${table}
				 JOIN memory_artifacts ma ON ma.rowid = ${table}.rowid
				 WHERE ${table} MATCH ?
				   ${artifact.sql}
				   AND ma.source_kind = 'transcript'
				   AND COALESCE(ma.is_deleted, 0) = 0
				   ${project ? "AND (ma.project = ? OR ma.project IS NULL)" : ""}
				   ${dates.sql}
				 ORDER BY rank ASC LIMIT ?`,
				[fts, ...artifact.args, ...(project ? [project] : []), ...dates.args, fetchLimit],
				{
					operation: "memory-search.transcript-evidence",
					workloadClass,
					estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, fetchLimit),
					deadlineMs: Math.max(1, remainingMs),
				},
			),
		(left, right) => left.rank - right.rank,
	);
}

async function readTranscriptEvidenceResult(
	owner: DbOwnerClient,
	scope: ReadScope,
	query: string,
	row: TranscriptEvidenceRow,
	deadlineAt: number,
	workloadClass: "foreground" | "maintenance",
	execution?: RecallExecutionOptions,
): Promise<RecallResult | null> {
	checkRecallCancellation(execution);
	const transcript = await readTranscriptContent(
		owner,
		scope,
		row.artifact_rowid,
		row.content_bytes,
		deadlineAt,
		workloadClass,
		execution,
	);
	if (transcript === null) return null;
	const sessionId = row.session_id ?? row.source_path;
	const content = transcriptExcerpt(redactCredentials(transcript.text), query, 900);
	return {
		id: `transcript:${sessionId}`,
		content,
		content_length: content.length,
		truncated: !transcript.complete || content.length < transcript.text.length,
		score: Math.round((1 / (1 + Math.abs(row.rank))) * 100) / 100,
		source: "transcript",
		readProvenance: nativeArtifactProvenance(row.agent_id, row.source_path),
		source_id: row.source_id ?? sessionId,
		session_id: sessionId,
		source_path: row.source_path,
		type: "transcript",
		tags: null,
		pinned: false,
		importance: 0.5,
		who: row.harness ?? "transcript",
		project: row.project,
		created_at: row.captured_at,
		supplementary: true,
	};
}

export async function prefetchTranscriptEvidence(
	project: string | undefined,
	dateBounds: Pick<RecallParams, "since" | "until">,
	query: string,
	maxResults: number,
	resultLimit: number,
	deadlineAt: number,
	execution: RecallExecutionOptions | undefined,
	readScope: ReadScope,
): Promise<TranscriptEvidencePrefetch | null> {
	checkRecallCancellation(execution);
	const scope = recallScopes({ readScope }).owned;
	const fts = sanitizeFtsQuery(query);
	if (fts.length === 0 || maxResults <= 0) return null;
	const owner = await recallOwner(execution);
	const fetchLimit = maxResults + 2 * Math.max(0, resultLimit);
	const rows = await readTranscriptEvidenceRows(
		owner,
		scope,
		project,
		dateBounds,
		fts,
		fetchLimit,
		deadlineAt,
		"maintenance",
		execution,
	);
	const results = new Map<number, RecallResult | null>();
	for (const row of rows.slice(0, maxResults)) {
		results.set(
			row.artifact_rowid,
			await readTranscriptEvidenceResult(owner, scope, query, row, deadlineAt, "maintenance", execution),
		);
	}
	return { query, since: dateBounds.since, until: dateBounds.until, fetchLimit, rows, results };
}

async function buildTranscriptEvidenceResults(
	scope: ReadScope,
	project: string | undefined,
	dateBounds: Pick<RecallParams, "since" | "until">,
	query: string,
	maxResults: number,
	existing: readonly RecallResult[],
	prefetch: TranscriptEvidencePrefetch | null = null,
	deadlineAt = Date.now() + TRANSCRIPT_EVIDENCE_DEADLINE_MS,
	execution?: RecallExecutionOptions,
): Promise<{ results: RecallResult[]; failed: boolean }> {
	checkRecallCancellation(execution);
	const fts = sanitizeFtsQuery(query);
	if (fts.length === 0 || maxResults <= 0) return { results: [], failed: false };
	const represented = new Set(
		existing.flatMap((row) => [row.session_id, row.source_id]).filter((id): id is string => !!id),
	);
	const owner = await recallOwner(execution);
	const fetchLimit = maxResults + represented.size;
	const usablePrefetch =
		prefetch !== null &&
		prefetch.query === query &&
		prefetch.since === dateBounds.since &&
		prefetch.until === dateBounds.until &&
		fetchLimit <= prefetch.fetchLimit;
	const rows = usablePrefetch
		? prefetch.rows.slice(0, fetchLimit)
		: await readTranscriptEvidenceRows(
				owner,
				scope,
				project,
				dateBounds,
				fts,
				fetchLimit,
				deadlineAt,
				"foreground",
				execution,
			);
	const selected = rows
		.filter((row) => {
			const sessionId = row.session_id ?? row.source_path;
			return !represented.has(sessionId) && !(row.source_id && represented.has(row.source_id));
		})
		.slice(0, maxResults);
	const settled = await Promise.allSettled(
		selected.map(async (row) => {
			if (!usablePrefetch || !prefetch.results.has(row.artifact_rowid)) {
				return await readTranscriptEvidenceResult(owner, scope, query, row, deadlineAt, "foreground", execution);
			}
			const prefetched = prefetch.results.get(row.artifact_rowid) ?? null;
			if (prefetched === null) return null;
			checkRecallCancellation(execution);
			const remainingMs = deadlineAt - Date.now();
			if (remainingMs <= 0) throw new Error("Transcript evidence read exceeded its deadline");
			const artifact = scopedRowSql("ma", scope, ARTIFACT_COLUMNS);
			const active = await ownerReadOne<{ readonly active: number }>(
				owner,
				`SELECT 1 AS active FROM memory_artifacts ma
				 WHERE ma.rowid = ?${artifact.sql} AND ma.source_kind = 'transcript'
				   AND COALESCE(ma.is_deleted, 0) = 0
				   AND ma.source_path = ? AND ma.source_sha256 = ? AND ma.updated_at = ?
				   AND ma.session_id IS ? AND ma.source_id IS ? AND ma.project IS ? AND ma.harness IS ?
				   AND COALESCE(ma.started_at, ma.captured_at) = ?`,
				[
					row.artifact_rowid,
					...artifact.args,
					row.source_path,
					row.source_sha256,
					row.updated_at,
					row.session_id,
					row.source_id,
					row.project,
					row.harness,
					row.captured_at,
				],
				{
					operation: "memory-search.transcript-evidence.validate",
					workloadClass: "foreground",
					estimatedWorkUnits: 1,
					deadlineMs: remainingMs,
				},
			);
			return active === null ? null : prefetched;
		}),
	);
	checkRecallCancellation(execution);
	for (const [index, result] of settled.entries()) {
		if (result.status !== "rejected" || (result.reason instanceof Error && result.reason.name === "AbortError"))
			continue;
		logger.warn("memory", "Transcript evidence row failed (non-fatal)", {
			artifactRowid: selected[index]?.artifact_rowid,
			error: result.reason instanceof Error ? result.reason.message : String(result.reason),
		});
	}
	return {
		results: settled.flatMap((result) =>
			result.status === "fulfilled" && result.value !== null ? [result.value] : [],
		),
		failed: settled.some((result) => result.status === "rejected"),
	};
}

async function buildNativeArtifactRecallHits(
	params: RecallParams,
	scopes: RecallScopes,
	query: string,
	existingSourceIds: ReadonlySet<string>,
	execution?: RecallExecutionOptions,
): Promise<NativeArtifactRecallHit[]> {
	const fts = sanitizeFtsQuery(query);
	if (fts.length === 0) return [];

	try {
		const owner = await recallOwner(execution);
		const tables = await ownerFtsShardTables(owner, "memory_artifacts_fts", scopes.owned);
		if (tables.length === 0) return [];
		const artifact = scopedRowSql("ma", scopes.owned, ARTIFACT_COLUMNS);
		const artifactLimit = Math.max(2, Math.min(50, params.limit ?? 10) + existingSourceIds.size);
		const artifactProject = params.project ? "AND (ma.project = ? OR ma.project IS NULL)" : "";
		const artifactDates = dateBoundsSql("ma.captured_at", params);
		const rows = await mergeShardRows(
			tables,
			artifactLimit,
			async (ftsTable) =>
				await ownerReadAll<{
					rowid: number;
					agent_id: string;
					source_id: string | null;
					source_path: string;
					source_kind: string;
					harness: string | null;
					project: string | null;
					source_sha256: string | null;
					updated_at: string;
					content: string;
					rank: number;
				}>(
					owner,
					`SELECT ma.rowid, ma.agent_id, ma.source_id, ma.source_path, ma.source_kind, ma.harness, ma.project, ma.source_sha256,
						COALESCE(ma.captured_at, ma.updated_at) AS updated_at, ma.content,
						bm25(${ftsTable}) AS rank
					 FROM ${ftsTable}
					 JOIN memory_artifacts ma ON ma.rowid = ${ftsTable}.rowid
					 WHERE ${ftsTable} MATCH ?
					   ${artifact.sql}
					   AND (ma.source_kind LIKE 'native_%' OR ma.source_kind LIKE 'source_%')
					   AND COALESCE(ma.is_deleted, 0) = 0
					   AND ma.source_node_id = ?
					   AND ma.harness IS NOT NULL
					   ${artifactProject}
					   ${artifactDates.sql}
					 ORDER BY rank ASC, updated_at DESC LIMIT ?`,
					[
						fts,
						...artifact.args,
						NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID,
						...(params.project ? [params.project] : []),
						...artifactDates.args,
						artifactLimit,
					],
					{
						operation: "memory-search.native-artifact-fts",
						workloadClass: "foreground",
						estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, artifactLimit),
						deadlineMs: 30_000,
					},
				),
			(left, right) =>
				left.rank - right.rank ||
				(right.updated_at < left.updated_at ? -1 : right.updated_at > left.updated_at ? 1 : 0),
		);

		const candidateHashesByRowid = new Map<number, string>();
		const candidateHashes = new Set<string>();
		if (params.sourceOnly !== true) {
			for (const row of rows) {
				if (row.harness !== "hermes-agent") continue;
				const hash = normalizeAndHashContent(row.content).contentHash;
				candidateHashesByRowid.set(row.rowid, hash);
				candidateHashes.add(hash);
			}
		}
		const mirroredHashes = new Set<string>();
		if (candidateHashes.size > 0) {
			const hashPlaceholders = [...candidateHashes].map(() => "?").join(", ");
			const mirrorScope = readScopeSql("m", scopes.owned, { visibility: null, current: true });
			const mirrorParts = [
				"SELECT DISTINCT m.content_hash",
				"FROM memories m",
				`WHERE 1 = 1${mirrorScope.sql}`,
				`${activeMemoryStateSql("m")}`,
				"AND COALESCE(m.visibility, 'global') != 'archived'",
				"AND m.source_type = 'hermes-memory-write'",
			];
			const mirrorArgs: unknown[] = [...mirrorScope.args];
			if (params.project) {
				mirrorParts.push("AND m.project = ?");
				mirrorArgs.push(params.project);
			} else mirrorParts.push("AND m.project IS NULL");
			if (params.scope !== undefined && params.scope !== null) {
				mirrorParts.push("AND m.scope = ?");
				mirrorArgs.push(params.scope);
			} else mirrorParts.push("AND m.scope IS NULL");
			const mirrorDates = dateBoundsSql("m.created_at", params);
			if (mirrorDates.sql) {
				mirrorParts.push(mirrorDates.sql);
				mirrorArgs.push(...mirrorDates.args);
			}
			mirrorParts.push(`AND m.content_hash IN (${hashPlaceholders})`);
			mirrorArgs.push(...candidateHashes);
			const mirrorRows = await ownerReadAll<{ readonly content_hash: string | null }>(
				owner,
				mirrorParts.join("\n"),
				mirrorArgs,
				{
					operation: "memory-search.native-artifact-mirrors",
					workloadClass: "foreground",
					estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, candidateHashes.size),
					deadlineMs: 5_000,
				},
			);
			for (const mirror of mirrorRows) if (mirror.content_hash) mirroredHashes.add(mirror.content_hash);
		}

		const seenHermesHashes = new Set<string>();
		const dedupedRows = rows.filter((row) => {
			if (row.harness !== "hermes-agent") return true;
			if (mirroredHashes.has(candidateHashesByRowid.get(row.rowid) ?? "")) return false;
			if (!row.source_sha256) return true;
			if (seenHermesHashes.has(row.source_sha256)) return false;
			seenHermesHashes.add(row.source_sha256);
			return true;
		});
		const maxRank = dedupedRows.reduce((max, row) => Math.max(max, Math.abs(row.rank)), 1);
		return dedupedRows
			.map((row) => ({
				agentId: row.agent_id,
				sourceId: row.source_id,
				sourcePath: row.source_path,
				sourceKind: row.source_kind,
				harness: row.harness,
				project: row.project,
				updatedAt: row.updated_at,
				content: transcriptExcerpt(redactCredentials(row.content), query, 900),
				rank: maxRank > 0 ? Math.abs(row.rank) / maxRank : 0.2,
			}))
			.filter((row) => row.content.length > 0 && !existingSourceIds.has(nativeArtifactPublicId(row)));
	} catch (e) {
		logger.error("memory", "Native artifact recall query failed", e instanceof Error ? e : new Error(String(e)));
		throw e;
	}
}

function cosineSimilarity(query: Float32Array, memory: Float32Array): number {
	if (query.length === 0 || query.length !== memory.length) return 0;
	let dot = 0;
	let queryNorm = 0;
	let memoryNorm = 0;
	for (let i = 0; i < query.length; i++) {
		const q = query[i] ?? Number.NaN;
		const m = memory[i] ?? Number.NaN;
		if (!Number.isFinite(q) || !Number.isFinite(m)) return 0;
		dot += q * m;
		queryNorm += q * q;
		memoryNorm += m * m;
	}
	const denom = Math.sqrt(queryNorm) * Math.sqrt(memoryNorm);
	if (!Number.isFinite(denom) || denom <= 0) return 0;
	return Math.max(0, Math.min(1, dot / denom));
}

function describeRecallGraphError(error: unknown): {
	readonly code: string | number | null;
	readonly message: string;
} {
	const code =
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(typeof error.code === "string" || typeof error.code === "number")
			? error.code
			: null;
	return { code, message: error instanceof Error ? error.message : String(error) };
}

function isRecallGraphDeadlineError(error: { readonly code: string | number | null }): boolean {
	return error.code === "DB_OWNER_DEADLINE" || error.code === "DB_OWNER_CANCELLED";
}
const DELIVERED_LOOKUP_LIMIT = 10_000;
const DELIVERED_PAGE_ROWS = 1_000;
const TEMPORAL_TOPIC_SCORE_CAP = 0.85;

function temporalTopicTokens(raw: string): string[] {
	return [...new Set(tokenizeGraphQuery(raw))];
}

function scoreTemporalTopicEvidence(query: string, content: string): number {
	const queryTokens = temporalTopicTokens(query);
	if (queryTokens.length === 0) return 0;
	const contentTokens = new Set(temporalTopicTokens(content));
	const matched = queryTokens.filter((token) => contentTokens.has(token));
	if (matched.length === 0) return 0;
	const coverage = matched.length / queryTokens.length;
	const density = matched.length / Math.max(8, contentTokens.size);
	return Math.min(TEMPORAL_TOPIC_SCORE_CAP, 0.35 + coverage * 0.4 + density * 0.1);
}
function nativeRerankRuntime(reranker: ResolvedMemoryConfig["pipelineV2"]["reranker"]): NativeRerankRuntime {
	if (reranker.device === "cpu" || reranker.device === "metal") {
		return {
			device: reranker.device,
			...(reranker.onnxRuntimePath ? { onnxRuntimePath: reranker.onnxRuntimePath } : {}),
		};
	}
	if (reranker.device !== "cuda") return { device: "default" };
	return {
		device: "cuda",
		...(reranker.onnxRuntimePath ? { onnxRuntimePath: reranker.onnxRuntimePath } : {}),
		...(reranker.cudaLibraryPaths.length > 0 ? { cudaLibraryPaths: reranker.cudaLibraryPaths } : {}),
	};
}
export async function hybridRecall(
	params: RecallParams,
	cfg: ResolvedMemoryConfig,
	embedFn: EmbedFn,
	execution?: RecallExecutionOptions,
): Promise<RecallResponse> {
	return withRecallShardCatalogue(() => scopedHybridRecall(params, cfg, embedFn, execution));
}

async function scopedHybridRecall(
	params: RecallParams,
	cfg: ResolvedMemoryConfig,
	embedFn: EmbedFn,
	execution?: RecallExecutionOptions,
): Promise<RecallResponse> {
	checkRecallCancellation(execution);
	const actingAgentId = recallAgentId(params);
	let query = params.query;
	const limit = normalizeRecallLimit(params.limit);
	const minScore = cfg.search.min_score;
	const filter = buildFilterClause(params);
	const scopes = recallScopes(params);
	const keywordReadScope = scopes.memory;
	const needsPostFilter = params.scope !== undefined || !!params.project || !!params.agentId || !!params.readScope;
	const timings = createRecallTimingCollector();
	let lexicalSearchPartial = false;
	let graphPartial = false;
	let graphError: RecallResponse["meta"]["graphError"];
	let graphDegradation: RecallResponse["meta"]["degradation"];
	const selectionSuppressedIds = new Set<string>();
	const lifecycleSourceResults = new Map<string, { readonly source?: string; readonly source_id?: string }>();
	const selectionDedupeEnabled = !!params.sessionKey?.trim() && params.includeRecalled !== true;
	let graphOwner: DbOwnerClient | null = null;
	const getGraphOwner = async (): Promise<DbOwnerClient> => {
		graphOwner ??= await recallOwner(execution);
		return graphOwner;
	};
	const graphOwnerReadAll = async <Row extends object>(
		sql: string,
		params: readonly unknown[],
		operation: string,
		estimatedWorkUnits = 200,
	): Promise<ReadonlyArray<Row>> =>
		await ownerReadAll<Row>(await getGraphOwner(), sql, params, {
			operation,
			lane: "read",
			workloadClass: "foreground",
			deadlineMs: 30_000,
			estimatedWorkUnits,
		});
	const recordGraphResult = (result: {
		readonly timedOut: boolean;
		readonly error?: { readonly code: string | number | null; readonly message: string };
	}): void => {
		if (result.timedOut) {
			graphPartial = true;
			graphDegradation ??= "graph_traversal_timeout";
		}
		if (result.error) {
			graphPartial = true;
			if (isRecallGraphDeadlineError(result.error)) {
				graphDegradation ??= "graph_traversal_timeout";
				return;
			}
			graphDegradation = "graph_traversal_failed";
			graphError = {
				channel: "graph_traversal",
				code: "graph_traversal_failed",
				message: "Knowledge graph traversal was unavailable.",
			};
		}
	};
	const deliveredSession = selectionDedupeEnabled ? undefined : params.skipDeliveredIn?.trim();
	const loadDelivered = async (sessionKey: string): Promise<Set<string>> => {
		const agentId = actingAgentId;
		const eventScope = childRowSql("ev", scopes.child, DELIVERED_COLUMNS);
		const keys = new Set<string>();
		let before = Number.MAX_SAFE_INTEGER;
		while (keys.size < DELIVERED_LOOKUP_LIMIT) {
			const page = await graphOwnerReadAll<{
				readonly cursor: unknown;
				readonly item_kind: unknown;
				readonly item_id: unknown;
			}>(
				`SELECT ev.rowid AS cursor, ev.item_kind, ev.item_id
				 FROM session_recall_events ev
				 WHERE ev.session_key = ?
				   AND ev.agent_id = ?
				   AND ev.context_epoch = COALESCE(
				     (SELECT MAX(context_epoch) FROM session_context_epochs WHERE session_key = ? AND agent_id = ?),
				     0
				   )
				   AND ev.rowid < ?${eventScope.sql}
				 ORDER BY ev.rowid DESC
				 LIMIT ?`,
				[sessionKey, agentId, sessionKey, agentId, before, ...eventScope.args, DELIVERED_PAGE_ROWS],
				"recall.delivered",
				DELIVERED_PAGE_ROWS,
			);
			for (const row of page) keys.add(`${String(row.item_kind)}\0${String(row.item_id)}`);
			const cursor = page.at(-1)?.cursor;
			if (page.length < DELIVERED_PAGE_ROWS || typeof cursor !== "number") return keys;
			before = cursor;
		}
		return keys;
	};
	const delivered = deliveredSession ? await loadDelivered(deliveredSession) : null;
	const suppressPreviouslyRecalledForSelection = async <T extends RecallResult>(items: T[]): Promise<T[]> => {
		if (delivered) {
			return items.filter((item) => {
				if (!delivered.has(recallItemKey(item.id))) return true;
				selectionSuppressedIds.add(item.id);
				return false;
			});
		}
		if (!selectionDedupeEnabled || items.length === 0) return items;
		const deduped = await applyRecallDedupeAsync({
			sessionKey: params.sessionKey,
			agentId: params.agentId,
			includeRecalled: false,
			surface: params.recallSurface ?? "recall",
			mode: params.recallMode ?? "direct",
			claim: false,
			items,
			readScope: params.readScope,
			signal: execution?.signal,
		});
		if (!deduped.meta.enabled) return items;
		const kept = new Set(deduped.items.map((row) => row.id));
		for (const item of items) {
			if (!kept.has(item.id)) selectionSuppressedIds.add(item.id);
		}
		return deduped.items;
	};
	let transcriptEvidenceAllowed = false;
	let transcriptPrefetch: Promise<TranscriptEvidencePrefetch | null> | null = null;
	let transcriptPrefetchReady: TranscriptEvidencePrefetch | null = null;
	let transcriptEvidenceDeadlineAt: number | undefined;
	const crossEncoderModelId = cfg.pipelineV2.reranker.crossEncoderModel;
	const crossEncoderRuntime = nativeRerankRuntime(cfg.pipelineV2.reranker);
	const scoreWithCrossEncoder = createCrossEncoderScoreMemo({
		score: (rerankQuery, documents, deadlineAt) =>
			nativeRerank(crossEncoderModelId, rerankQuery, documents, crossEncoderRuntime, deadlineAt),
		activeDevice: nativeRerankActiveDevice,
		requestedDevice: crossEncoderRuntime.device,
	});
	let vectorDegraded: VectorSearchResponse["degraded"];
	const finish = async (response: UntimedRecallResponse): Promise<RecallResponse> => {
		checkRecallCancellation(execution);
		let transcriptEvidence: RecallTranscriptEvidenceMeta | undefined;
		if (transcriptEvidenceAllowed) {
			const textQuery = params.keywordQuery ?? query;
			const maxExcerpts = Math.min(cfg.search.transcript_evidence_limit, limit);
			const reranker = cfg.pipelineV2.reranker;
			const crossEncoderModel =
				reranker.enabled && !reranker.useExtractionModel && reranker.crossEncoderModel.length > 0
					? reranker.crossEncoderModel
					: null;
			try {
				const placed = await timings.timeAsync("transcript_evidence", async () => {
					const evidence = await timings.timeAsync("transcript_evidence_fetch", async () =>
						buildTranscriptEvidenceResults(
							scopes.owned,
							params.project,
							params,
							textQuery,
							maxExcerpts * 2,
							response.results,
							transcriptPrefetch ? await transcriptPrefetch : null,
							transcriptEvidenceDeadlineAt,
							execution,
						),
					);
					const placement = await placeTranscriptEvidence(
						response.results,
						evidence.results,
						maxExcerpts,
						limit,
						textQuery,
						crossEncoderModel === null
							? null
							: (rerankQuery, documents) =>
									scoreWithCrossEncoder(rerankQuery, documents, [], Date.now() + Math.floor(reranker.timeoutMs * 0.75)),
					);
					return { ...placement, failed: evidence.failed };
				});
				response.results = placed.results;
				transcriptEvidence = {
					returned: placed.returned,
					ranking: placed.ranking,
					...(placed.failed ? { failed: true } : {}),
				};
			} catch (e) {
				checkRecallCancellation(execution);
				transcriptEvidence = { returned: 0, failed: true };
				logger.warn("memory", "Transcript evidence recall failed (non-fatal)", {
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}
		checkRecallCancellation(execution);
		const deduped = await applyRecallDedupeAsync({
			sessionKey: params.sessionKey,
			agentId: params.agentId,
			includeRecalled: params.includeRecalled,
			surface: params.recallSurface ?? "recall",
			mode: params.recallMode ?? "direct",
			claim: params.claimRecallResults !== false,
			items: response.results,
			markRepeated: (item) => ({ ...item, already_recalled: true }),
			readScope: params.readScope,
			signal: execution?.signal,
		});
		const dedupeMeta = deduped.meta.enabled
			? {
					...deduped.meta,
					suppressed: deduped.meta.suppressed + selectionSuppressedIds.size,
				}
			: delivered
				? { ...deduped.meta, suppressed: selectionSuppressedIds.size }
				: deduped.meta;
		response.results = deduped.items;
		response.meta = {
			...response.meta,
			...(vectorDegraded ? { degraded: vectorDegraded, partial: true } : {}),
			totalReturned: response.results.length,
			hasSupplementary: response.results.some((row) => row.supplementary === true),
			noHits: response.results.length === 0,
			...(lexicalSearchPartial || graphPartial ? { partial: true } : {}),
			...(graphPartial ? { graphPartial: true } : {}),
			...(transcriptEvidence ? { transcriptEvidence } : {}),
			...(graphError ? { graphError } : {}),
			...(graphDegradation
				? { degradation: graphDegradation }
				: lexicalSearchPartial
					? { degradation: "fts_incomplete" as const }
					: {}),
			...(dedupeMeta.enabled || dedupeMeta.failedOpen || delivered ? { dedupe: dedupeMeta } : {}),
		};
		try {
			const trackedIds = response.results.map((row) => row.id).filter((id) => !id.includes(":"));
			if (params.trackRecallAccess !== false && trackedIds.length > 0) {
				await timings.timeAsync("access_tracking_update", async () => {
					const trackedPlaceholders = trackedIds.map(() => "?").join(", ");
					await runWriteTxAsync(getDbAccessor(), (db) => {
						db.prepare(
							`UPDATE memories
							 SET last_accessed = datetime('now'), access_count = access_count + 1
							 WHERE id IN (
							   SELECT m.id
							   FROM memories m
							   WHERE m.id IN (${trackedPlaceholders})
							     AND m.is_deleted = 0${filter.sql}
							 )`,
						).run(...trackedIds, ...filter.args);
					});
				});
			}
		} catch (e) {
			logger.warn("memory", "Failed to update access tracking", e as Error);
		}
		const recallTimings = timings.finish();
		recordRecallPerformed(
			{ ...response, meta: { ...response.meta, timings: recallTimings } },
			params.telemetrySurface ?? "other",
			limit,
		);
		const selectedLifecycleSources = response.results.flatMap((row) => {
			const source = lifecycleSourceResults.get(row.id);
			return source ? [source] : [];
		});
		await recordFirstSourceRecall(actingAgentId, [...response.results, ...selectedLifecycleSources]);
		if (recallTimings.totalMs >= RECALL_TIMING_LOG_THRESHOLD_MS) {
			logger.warn("memory", "Recall stage timings", {
				agentId: actingAgentId,
				limit,
				resultCount: response.meta.totalReturned,
				totalMs: recallTimings.totalMs,
				stages: recallTimings.stages,
			});
		}
		return {
			...response,
			meta: {
				...response.meta,
				timings: recallTimings,
			},
		};
	};

	const temporal = resolveTemporalRecall({
		query,
		time: params.time,
		limit,
		agentId: params.agentId,
		readPolicy: params.readPolicy,
		policyGroup: params.policyGroup,
		project: params.project,
		scope: params.scope,
		type: params.type,
		tags: params.tags,
		who: params.who,
		pinned: params.pinned,
		importance_min: params.importance_min,
		since: params.since,
		until: params.until,
		aggregate: params.aggregate === true,
		excludeAggregateRecallMemories: params.excludeAggregateRecallMemories,
		sessionKey: params.sessionKey,
		transcriptEvidence: params.transcriptEvidence,
		readScope: params.readScope,
		...(delivered
			? {
					skip: (id: string) => {
						if (!delivered.has(recallItemKey(id))) return false;
						selectionSuppressedIds.add(id);
						return true;
					},
				}
			: {}),
	});
	if (temporal.response) {
		return await finish({ ...temporal.response, results: [...temporal.response.results] });
	}
	if (temporal.adjustedQuery) {
		query = temporal.adjustedQuery;
	}
	transcriptEvidenceAllowed =
		params.transcriptEvidence !== false &&
		!temporal.meta &&
		params.sourceOnly !== true &&
		!hasMemoryOnlyFilters(params) &&
		cfg.search.transcript_evidence_limit > 0;
	if (transcriptEvidenceAllowed) {
		transcriptEvidenceDeadlineAt = Date.now() + TRANSCRIPT_EVIDENCE_DEADLINE_MS;
		transcriptPrefetch = prefetchTranscriptEvidence(
			params.project,
			params,
			params.keywordQuery ?? query,
			Math.min(cfg.search.transcript_evidence_limit, limit) * 2,
			limit,
			transcriptEvidenceDeadlineAt,
			execution,
			params.readScope,
		).then(
			(prefetched) => {
				transcriptPrefetchReady = prefetched;
				return prefetched;
			},
			(error) => {
				if (error instanceof Error && error.name === "AbortError") return null;
				try {
					checkRecallCancellation(execution);
				} catch {
					return null;
				}
				logger.warn("memory", "Transcript evidence prefetch failed; placement will query directly", {
					error: error instanceof Error ? error.message : String(error),
				});
				return null;
			},
		);
	}
	const temporalCandidateSet = new Set(temporal.candidateIds ?? []);
	const temporalCandidateMap = new Map<string, number>(
		[...temporalCandidateSet].map((id) => [id, Math.max(minScore, 0.05)]),
	);
	const temporalNowMs = Date.now();
	const freshnessIntent =
		cfg.search.temporal_prior_enabled && !params.since && !params.until && hasFreshnessIntent(params.query);

	const keywordQuery = sanitizeFtsQuery((params.keywordQuery ?? query).trim());
	const queryVecPromise = (() => {
		const embeddingStart = performance.now();
		let promise: Promise<number[] | null>;
		try {
			promise = Promise.resolve(
				embedFn(query, cfg.embedding, "query", execution?.signal ? { signal: execution.signal } : undefined),
			);
		} catch (e) {
			promise = Promise.reject(e);
		}
		const timed = promise.finally(() => {
			timings.record("query_embedding_total", embeddingStart);
		});
		timed.catch(() => undefined);
		return timed;
	})();
	let graphQueryTokens: string[] | undefined;
	let focalCache: { agentId: string; value: ReturnType<typeof resolveFocalEntities> } | null = null;
	const getGraphQueryTokens = (): string[] => {
		graphQueryTokens ??= tokenizeGraphQuery(query);
		return graphQueryTokens;
	};
	const getFocalEntities = async (
		owner: DbOwnerClient,
		agentId: string,
		deadlineAt?: number,
	): Promise<ReturnType<typeof resolveFocalEntities>> => {
		if (focalCache?.agentId === agentId) return focalCache.value;
		const value = await resolveFocalEntitiesViaOwner(owner, agentId, {
			queryTokens: getGraphQueryTokens(),
			includePinned: false,
			deadlineAt,
			readScope: params.readScope,
		});
		focalCache = { agentId, value };
		return value;
	};
	let keywordHints: KeywordHintRow[] | null = null;
	let keywordHintsUnavailable = false;
	const bm25Map = new Map<string, number>();
	const hintMap = new Map<string, number>();
	const traversalEvidenceMap = new Map<string, number>();
	let lexicalFallbackAttempted = false;
	try {
		await timings.timeAsync("memory_fts", async () => {
			if (keywordQuery.length === 0) return;
			let ftsRows: Array<{ id: string; raw_score: number }> = [];
			let ftsFailed = false;
			try {
				const owner = await recallOwner(execution);
				const stage = await readKeywordCandidates(
					owner,
					keywordReadScope,
					keywordQuery,
					cfg.search.top_k,
					params,
					cfg.pipelineV2.hints?.enabled === true,
				);
				ftsRows = stage.memories;
				keywordHints = stage.hints;
				keywordHintsUnavailable = stage.hintsUnavailable;
			} catch (error) {
				ftsFailed = true;
				logger.warn("memory", "FTS search failed; attempting lexical fallback", {
					error: error instanceof Error ? error.message : String(error),
				});
			}

			const addFtsScores = (rows: ReadonlyArray<{ id: string; raw_score: number }>): void => {
				const rawScores = rows.map((r) => Math.abs(r.raw_score));
				const maxRaw = rawScores.length > 0 ? Math.max(...rawScores) : 1;
				const normalizer = maxRaw > 0 ? maxRaw : 1;
				for (const row of rows) {
					const normalised = Math.abs(row.raw_score) / normalizer;
					bm25Map.set(row.id, normalised);
				}
			};

			const indexIncomplete = ftsFailed || isFtsIndexIncomplete();
			if (indexIncomplete) {
				lexicalSearchPartial = true;
				lexicalFallbackAttempted = true;
				logger.warn("memory", "FTS index incomplete; using bounded LIKE lexical fallback");
				addFtsScores(ftsRows);
				const fallbackRows = await readLexicalFallbackThroughOwner(keywordQuery, filter, limit, execution);
				const fallbackTermCount = Math.max(1, lexicalFallbackTerms(keywordQuery).length);
				for (const row of fallbackRows) {
					const score = row.matches / fallbackTermCount;
					bm25Map.set(row.id, Math.max(bm25Map.get(row.id) ?? 0, score));
				}
				return;
			}

			addFtsScores(ftsRows);
		});
	} catch (e) {
		if (lexicalFallbackAttempted) {
			logger.error(
				"memory",
				"FTS search and lexical fallback failed; refusing silent empty recall",
				e instanceof Error ? e : new Error(String(e)),
			);
			throw e;
		}
		logger.warn("memory", "FTS search failed, continuing with vector only", {
			error: e instanceof Error ? e.message : String(e),
		});
	}
	if (cfg.pipelineV2.hints?.enabled) {
		try {
			await timings.timeAsync("hints_fts", async () => {
				if (keywordQuery.length === 0) return;
				if (keywordHintsUnavailable) throw new Error("Hint FTS search unavailable");
				const rows =
					keywordHints ??
					(await (
						await recallOwner(execution)
					).submit<KeywordHintRow[]>(
						{
							kind: "content_read",
							request: keywordRequest("hint", keywordReadScope, keywordQuery, cfg.search.top_k, params),
						},
						{
							operation: "memory-search.hints-fts",
							lane: "read",
							workloadClass: "foreground",
							estimatedWorkUnits: Math.min(DB_OWNER_MAX_WORK_UNITS, cfg.search.top_k),
							deadlineMs: 30000,
						},
					).result);

				const rawScores = rows.map((r) => Math.abs(r.raw_score));
				const maxRaw = rawScores.length > 0 ? Math.max(...rawScores) : 1;
				const normalizer = maxRaw > 0 ? maxRaw : 1;
				for (const row of rows) {
					const hint = (Math.abs(row.raw_score) / normalizer) * hintQueryCoverage(keywordQuery, row.hint);
					if (hint <= 0) continue;
					hintMap.set(row.id, Math.max(hintMap.get(row.id) ?? 0, hint));
				}
			});
		} catch (e) {
			logger.warn("memory", "Hints FTS query failed", {
				error: e instanceof Error ? e.message : String(e),
			});
		}
	}
	const structuredCandidateMap = new Map<string, number>();
	let ontologyClaimCandidates: StructuredClaimCandidate[] = [];
	if (cfg.pipelineV2.graph.enabled) {
		try {
			const agentId = actingAgentId;
			const candidates = await timings.timeAsync("structured_path_candidates", async () =>
				findStructuredPathCandidatesViaOwner(await getGraphOwner(), query, agentId, {
					limit: cfg.search.top_k,
					minScore,
					filterSql: filter.sql,
					filterArgs: filter.args,
					readScope: params.readScope,
				}),
			);
			for (const [id, score] of candidates) structuredCandidateMap.set(id, score);
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Structured path candidate search failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		}
		if (canUseOntologyClaimRecall(params) && temporalCandidateSet.size === 0 && !temporal.meta) {
			try {
				const agentId = actingAgentId;
				ontologyClaimCandidates = await timings.timeAsync("ontology_claim_candidates", async () =>
					findStructuredClaimCandidatesViaOwner(await getGraphOwner(), query, agentId, {
						limit: cfg.search.top_k,
						minScore,
						readScope: params.readScope,
					}),
				);
			} catch (e) {
				checkRecallCancellation(execution);
				logger.warn("memory", "Ontology claim candidate search failed (non-fatal)", {
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}
	}
	const traversalPrimary =
		cfg.pipelineV2.graph.enabled && cfg.pipelineV2.traversal?.enabled && cfg.pipelineV2.traversal?.primary !== false;
	const primaryTraversalFetch = timings.timeAsync("traversal_fetch", async () => {
		const traversalCfg = cfg.pipelineV2.traversal;
		if (!traversalPrimary || !traversalCfg || getGraphQueryTokens().length === 0) return null;
		const agentId = actingAgentId;
		const traversalDeadlineAt = Date.now() + traversalCfg.timeoutMs;
		const owner = await getGraphOwner();
		const focal = await getFocalEntities(owner, agentId, traversalDeadlineAt);
		if (focal.entityIds.length === 0) return { focal, traversal: null };
		const traversal = await traverseKnowledgeGraphViaOwner(focal.entityIds, owner, agentId, {
			maxAspectsPerEntity: traversalCfg.maxAspectsPerEntity,
			maxAttributesPerAspect: traversalCfg.maxAttributesPerAspect,
			maxDependencyHops: traversalCfg.maxDependencyHops,
			minDependencyStrength: traversalCfg.minDependencyStrength,
			maxBranching: traversalCfg.maxBranching,
			maxTraversalPaths: traversalCfg.maxTraversalPaths,
			minConfidence: traversalCfg.minConfidence,
			timeoutMs: traversalCfg.timeoutMs,
			deadlineAt: traversalDeadlineAt,
			scope: params.scope,
			readScope: params.readScope,
		});
		return { focal, traversal };
	});
	primaryTraversalFetch.catch(() => undefined);
	const embeddingProfileKnown = readVectorReadiness(cfg.embedding, execution);
	embeddingProfileKnown.catch(() => undefined);
	let queryVecF32: Float32Array | null = null;
	try {
		const queryVec = await timings.timeAsync("query_embedding_wait", () => queryVecPromise);
		if (queryVec) queryVecF32 = new Float32Array(queryVec);
	} catch (e) {
		logger.warn("memory", "Embedding failed", { error: String(e) });
	}
	const vectorMap = new Map<string, number>();
	let vectorCompleteness: VectorSearchCompleteness | undefined;
	let searchedWindow: number | undefined;
	let comparableQueryVector = null as Float32Array | null;
	if (queryVecF32) {
		const queryVector = queryVecF32;
		if (!recallQueryVectorIsValid(queryVector, cfg.embedding.dimensions)) {
			vectorCompleteness = "unavailable";
		} else {
			try {
				await timings.timeAsync("vector_search", async () => {
					if (!(await embeddingProfileKnown)) {
						vectorCompleteness = "unavailable";
						logger.warn(
							"memory",
							"Vector recall skipped because the active embedding profile is unknown or incompatible",
						);
						return;
					}
					comparableQueryVector = queryVector;
					const vectorResult = await findAuthorizedVectorCandidates(
						queryVector,
						params,
						cfg,
						filter,
						scopes.memory,
						execution,
					);
					vectorCompleteness = vectorResult.completeness;
					searchedWindow = vectorResult.searchedWindow;
					if (vectorResult.degraded?.includes("vector_fanout_cap")) {
						vectorDegraded = vectorResult.degraded;
						queryVecF32 = null;
						comparableQueryVector = null;
						logger.warn("memory", "Vector recall skipped: vector_fanout_cap");
					}
					for (const candidate of vectorResult.results) vectorMap.set(candidate.id, candidate.score);
				});
			} catch (e) {
				vectorCompleteness = "unavailable";
				logger.warn("memory", "Vector search failed, using keyword only", {
					error: String(e),
				});
			}
		}
	}
	const semanticEvidenceMap = new Map(vectorMap);
	const allIds = new Set([
		...bm25Map.keys(),
		...hintMap.keys(),
		...vectorMap.keys(),
		...structuredCandidateMap.keys(),
		...temporalCandidateMap.keys(),
	]);
	const flatScored: Array<{ id: string; score: number; source: string }> = [];
	const lexicalRank = rankPositions(bm25Map, minScore);
	const semanticRank = rankPositions(vectorMap, minScore);

	timings.time("flat_score_merge", () => {
		for (const id of allIds) {
			const bm25 = bm25Map.get(id) ?? 0;
			const hint = hintMap.get(id) ?? 0;
			const vec = vectorMap.get(id) ?? 0;
			const structured = structuredCandidateMap.get(id) ?? 0;
			const temporalCandidate = temporalCandidateMap.get(id) ?? 0;
			const topicEvidence = bm25 > 0 || hint > 0 || vec > 0 || structured > 0;
			const temporalScore = temporalCandidateSet.has(id) && topicEvidence ? 0.85 : 0;
			const lexicalPosition = lexicalRank.get(id);
			const semanticPosition = semanticRank.get(id);
			const ranked = lexicalPosition !== undefined || semanticPosition !== undefined;
			let score: number;
			let source: string;

			if (ranked) {
				score = reciprocalRankScore([lexicalPosition, semanticPosition]);
				source =
					lexicalPosition !== undefined && semanticPosition !== undefined
						? "hybrid"
						: semanticPosition !== undefined
							? "vector"
							: "keyword";
			} else if (temporalScore > 0) {
				score = temporalScore;
				source = "temporal";
			} else if (temporalCandidate > 0) {
				score = temporalCandidate;
				source = "temporal_candidate";
			} else {
				score = structured;
				source = "structured";
			}
			if (hint > 0 && hint >= score) {
				const hasDirectEvidence = bm25 > 0 || vec > 0 || structured > 0;
				score = hasDirectEvidence ? hint : Math.min(hint, HINT_ONLY_SCORE_CAP);
				source = bm25 > 0 || vec > 0 ? "hybrid" : structured > 0 ? "sec" : "hint";
			}
			if (structured > 0 && structured >= score) {
				score = structured;
				source = bm25 > 0 || vec > 0 || hint > 0 ? "sec" : "structured";
			}
			if (temporalScore > 0 && temporalScore >= score) {
				score = temporalScore;
				source = bm25 > 0 || vec > 0 || hint > 0 || structured > 0 ? "temporal_hybrid" : "temporal";
			}

			if (ranked || score >= minScore) flatScored.push({ id, score, source });
		}

		flatScored.sort((a, b) => b.score - a.score);
	});
	let scored: Array<{ id: string; score: number; source: string }> = [];

	if (traversalPrimary) {
		await timings.timeAsync("traversal_primary", async () => {
			const traversalScored: Array<{ id: string; score: number; source: string }> = [];

			if (cfg.pipelineV2.traversal) {
				try {
					const fetched = await primaryTraversalFetch;
					if (fetched !== null) {
						const { focal, traversal } = fetched;
						if (focal.error) recordGraphResult({ timedOut: false, error: focal.error });

						if (traversal !== null) {
							recordGraphResult(traversal);
							const cosineMap = new Map<string, number>();
							if (comparableQueryVector && traversal.memoryScores.size > 0) {
								const qv = comparableQueryVector;
								const ids = [...traversal.memoryScores.keys()];
								let embRows: Array<{ source_id: string; vector: Float32Array }> = [];
								try {
									embRows = await readOwnerVectorsBySource(
										ids,
										cfg.embedding.dimensions,
										async (sql, sqlParams, pageRows) =>
											await graphOwnerReadAll<OwnerVectorRow>(
												sql,
												sqlParams,
												"memory-search.traversal.embedding-rescore",
												pageRows,
											),
										scopes.child,
									);
								} catch (e) {
									checkRecallCancellation(execution);
									logger.warn("memory", "Traversal embedding re-scoring failed (non-fatal)", {
										error: e instanceof Error ? e.message : String(e),
									});
								}
								for (const row of embRows) {
									const cosine = cosineSimilarity(qv, row.vector);
									cosineMap.set(row.source_id, cosine);
									semanticEvidenceMap.set(row.source_id, Math.max(semanticEvidenceMap.get(row.source_id) ?? 0, cosine));
								}
							}

							const cosineWeight = 0.7;
							for (const [memoryId, importance] of traversal.memoryScores) {
								const cosine = cosineMap.get(memoryId) ?? 0;
								const imp = Math.max(minScore, Math.min(1, importance));
								traversalEvidenceMap.set(memoryId, Math.max(traversalEvidenceMap.get(memoryId) ?? 0, imp));
								const score = cosine > 0 ? cosineWeight * cosine + (1 - cosineWeight) * imp : imp;
								traversalScored.push({
									id: memoryId,
									score,
									source: "traversal",
								});
							}

							setTraversalStatus({
								phase: "recall",
								at: new Date().toISOString(),
								source: focal.source,
								focalEntityNames: focal.entityNames,
								focalEntities: focal.entityIds.length,
								traversedEntities: traversal.entityCount,
								memoryCount: traversal.memoryIds.size,
								constraintCount: traversal.constraints.length,
								timedOut: traversal.timedOut,
							});
						}
					}
				} catch (e) {
					recordGraphResult({ timedOut: false, error: describeRecallGraphError(e) });
					logger.warn("memory", "Traversal channel failed (non-fatal)", {
						error: e instanceof Error ? e.message : String(e),
					});
				}
			}
			traversalScored.sort((a, b) => b.score - a.score);
			const candidateBudget = Math.max(limit, Math.min(cfg.search.top_k, limit * 4));
			const flatIds = new Set(flatScored.map((row) => row.id));
			const minFlat = Math.ceil(candidateBudget * 0.4);
			const reservedSemantic = Math.ceil(candidateBudget * 0.25);
			const byId = new Map<string, { id: string; score: number; source: string }>();
			for (const row of flatScored) mergeCandidate(byId, row);
			for (const row of traversalScored) mergeCandidate(byId, row);
			const fused = [...byId.values()].sort((a, b) => b.score - a.score);
			const reservedIds = new Set(
				[...semanticRank].filter(([, position]) => position <= reservedSemantic).map(([id]) => id),
			);
			scored = selectPrimaryCandidates(fused, candidateBudget, flatIds, minFlat, reservedIds);
		});
	} else {
		scored = flatScored;
		if (cfg.pipelineV2.graph.enabled && cfg.pipelineV2.graph.boostWeight > 0) {
			try {
				const graphResult = await timings.timeAsync("graph_boost", async () => {
					const owner = await getGraphOwner();
					return await getGraphBoostIdsViaOwner(
						query,
						owner,
						cfg.pipelineV2.graph.boostTimeoutMs,
						params.agentId,
						params.readScope,
					);
				});
				if (graphResult.graphLinkedIds.size > 0) {
					const gw = cfg.pipelineV2.graph.boostWeight;
					for (const s of scored) {
						if (graphResult.graphLinkedIds.has(s.id)) {
							s.score = (1 - gw) * s.score + gw;
							traversalEvidenceMap.set(s.id, Math.max(traversalEvidenceMap.get(s.id) ?? 0, gw));
						}
					}
					scored.sort((a, b) => b.score - a.score);
				}
			} catch (e) {
				checkRecallCancellation(execution);
				logger.warn("memory", "Graph boost failed (non-fatal)", {
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}
		if (cfg.pipelineV2.graph.enabled && cfg.pipelineV2.traversal?.enabled) {
			try {
				await timings.timeAsync("traversal_boost", async () => {
					const traversalCfg = cfg.pipelineV2.traversal;
					const queryTokens = getGraphQueryTokens();
					if (traversalCfg && queryTokens.length > 0) {
						const agentId = actingAgentId;
						const traversalDeadlineAt = Date.now() + traversalCfg.timeoutMs;
						const owner = await getGraphOwner();
						const focal = await getFocalEntities(owner, agentId, traversalDeadlineAt);
						if (focal.error) recordGraphResult({ timedOut: false, error: focal.error });

						if (focal.entityIds.length > 0) {
							const traversal = await traverseKnowledgeGraphViaOwner(focal.entityIds, owner, agentId, {
								maxAspectsPerEntity: traversalCfg.maxAspectsPerEntity,
								maxAttributesPerAspect: traversalCfg.maxAttributesPerAspect,
								maxDependencyHops: traversalCfg.maxDependencyHops,
								minDependencyStrength: traversalCfg.minDependencyStrength,
								maxBranching: traversalCfg.maxBranching,
								maxTraversalPaths: traversalCfg.maxTraversalPaths,
								minConfidence: traversalCfg.minConfidence,
								timeoutMs: traversalCfg.timeoutMs,
								deadlineAt: traversalDeadlineAt,
								readScope: params.readScope,
							});
							recordGraphResult(traversal);

							const tw = traversalCfg.boostWeight;
							const scoredById = new Map(scored.map((row) => [row.id, row]));
							const missingIds: string[] = [];

							for (const memoryId of traversal.memoryIds) {
								const existing = scoredById.get(memoryId);
								if (existing) {
									existing.score = (1 - tw) * existing.score + tw;
									traversalEvidenceMap.set(memoryId, Math.max(traversalEvidenceMap.get(memoryId) ?? 0, tw));
								} else {
									missingIds.push(memoryId);
								}
							}

							if (missingIds.length > 0) {
								const placeholders = missingIds.map(() => "?").join(", ");
								let baseRows: Array<{ id: string; traversal_score: number }> = [];
								const attribute = scopedRowSql("ea", scopes.owned, ATTRIBUTE_COLUMNS);
								try {
									baseRows = [
										...(await graphOwnerReadAll<{ id: string; traversal_score: number }>(
											`SELECT
											 m.id,
											 COALESCE(MAX(ea.importance), m.importance, 0.5) AS traversal_score
										 FROM memories m
										 LEFT JOIN entity_attributes ea
										   ON ea.memory_id = m.id${attribute.sql}
										  AND ea.status = 'active'
										 WHERE m.id IN (${placeholders})
										   ${activeMemoryStateSql("m")}
										   ${filter.sql}
										 GROUP BY m.id, m.importance`,
											[...attribute.args, ...missingIds, ...filter.args],
											"memory-search.traversal.candidate-hydration",
											missingIds.length,
										)),
									];
								} catch (e) {
									checkRecallCancellation(execution);
									logger.warn("memory", "KA traversal candidate hydration failed (non-fatal)", {
										error: e instanceof Error ? e.message : String(e),
									});
								}

								for (const row of baseRows) {
									const traversalScore = Math.max(minScore, Math.min(1, row.traversal_score));
									traversalEvidenceMap.set(row.id, Math.max(traversalEvidenceMap.get(row.id) ?? 0, traversalScore));
									scored.push({
										id: row.id,
										score: traversalScore,
										source: "ka_traversal",
									});
								}
							}

							scored.sort((a, b) => b.score - a.score);

							setTraversalStatus({
								phase: "recall",
								at: new Date().toISOString(),
								source: focal.source,
								focalEntityNames: focal.entityNames,
								focalEntities: focal.entityIds.length,
								traversedEntities: traversal.entityCount,
								memoryCount: traversal.memoryIds.size,
								constraintCount: traversal.constraints.length,
								timedOut: traversal.timedOut,
							});
						}
					}
				});
			} catch (e) {
				recordGraphResult({ timedOut: false, error: describeRecallGraphError(e) });
				logger.warn("memory", "KA traversal boost failed (non-fatal)", {
					error: e instanceof Error ? e.message : String(e),
				});
			}
		}
	}

	if (structuredCandidateMap.size > 0) {
		const byId = new Map<string, { id: string; score: number; source: string }>();
		for (const row of scored) mergeCandidate(byId, row);
		for (const [id, score] of [...structuredCandidateMap.entries()].sort((a, b) => b[1] - a[1])) {
			mergeCandidate(byId, { id, score, source: "structured" });
		}
		scored = [...byId.values()].sort((a, b) => b.score - a.score);
	}

	if (scored.length > 0) {
		scored = await authorizeScoredCandidates(scored, filter, undefined, execution);
	}
	const structuredEvidenceMap = new Map(structuredCandidateMap);
	const temporalTopicEvidenceMap = new Map<string, number>();
	if (temporalCandidateSet.size > 0 && scored.length > 0) {
		try {
			const candidateIds = scored.filter((row) => temporalCandidateSet.has(row.id)).map((row) => row.id);
			if (candidateIds.length > 0) {
				const placeholders = candidateIds.map(() => "?").join(", ");
				const contentRows = await getDbAccessor()
					.withReadDbAsync(
						async (db) =>
							db
								.prepare(
									`SELECT m.id, m.content FROM memories m
								 WHERE m.id IN (${placeholders})${filter.sql}`,
								)
								.all(...candidateIds, ...filter.args) as Array<{ id: string; content: string }>,
						{ siteToken: "db:recall.temporal-topic.content", signal: execution?.signal },
					)
					.catch(rethrowRecallCancellation(execution));
				for (const row of contentRows) {
					const score = scoreTemporalTopicEvidence(query, row.content);
					if (score <= 0) continue;
					temporalTopicEvidenceMap.set(row.id, score);
					semanticEvidenceMap.set(row.id, Math.max(semanticEvidenceMap.get(row.id) ?? 0, score));
				}
			}
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Temporal topic evidence failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		}
		for (const row of scored) {
			const topicScore = temporalTopicEvidenceMap.get(row.id) ?? 0;
			if (topicScore <= 0) continue;
			if (row.source === "temporal_candidate" || topicScore > row.score) {
				row.score = topicScore;
				row.source = row.source === "temporal_candidate" ? "temporal_topic" : "temporal_hybrid";
			}
		}
		scored.sort((a, b) => b.score - a.score);
	}
	if (scored.length > 0) {
		const structuredEvidenceStart = performance.now();
		try {
			const byId = new Map<string, { id: string; score: number; source: string }>();
			for (const row of scored) mergeCandidate(byId, row);

			const candidates = [...byId.values()];
			try {
				const agentId = actingAgentId;
				const structured = await scoreStructuredPathEvidenceViaOwner(
					await getGraphOwner(),
					candidates.map((row) => row.id),
					query,
					agentId,
					params.readScope,
				);
				for (const [id, score] of structured) {
					structuredEvidenceMap.set(id, score);
				}
			} catch (e) {
				checkRecallCancellation(execution);
				logger.warn("memory", "Structured path evidence failed (non-fatal)", {
					error: e instanceof Error ? e.message : String(e),
				});
			}

			const evidence: EvidenceCandidateInput[] = candidates.map((row) => ({
				id: row.id,
				source: row.source,
				lexical: Math.max(bm25Map.get(row.id) ?? 0, temporalTopicEvidenceMap.get(row.id) ?? 0),
				semantic: semanticEvidenceMap.get(row.id),
				hint: hintMap.get(row.id),
				traversal: traversalEvidenceMap.get(row.id),
				structured: structuredEvidenceMap.get(row.id),
			}));

			const shaped = shapeStructuredEvidence(evidence, { minScore });
			if (shaped.length > 0) {
				const coverageLimit = Math.max(limit, cfg.search.top_k);
				const coverageIds = shaped.slice(0, coverageLimit).map((row) => row.id);
				let contentMap = new Map<string, string>();
				if (coverageIds.length > 0) {
					const wanted = coverageIds.map(() => "(?)").join(", ") || "(NULL)";
					const contentRows = await getDbAccessor()
						.withReadDbAsync(
							async (db) =>
								db
									.prepare(
										`WITH wanted(id) AS (VALUES ${wanted})
 SELECT m.id, m.content FROM wanted CROSS JOIN memories m ON m.id = wanted.id
 WHERE 1 = 1${filter.sql}`,
									)
									.all(...coverageIds, ...filter.args) as Array<{ id: string; content: string }>,
							{ siteToken: "db:recall.facet-coverage.content", signal: execution?.signal },
						)
						.catch(rethrowRecallCancellation(execution));
					contentMap = new Map(contentRows.map((row) => [row.id, row.content]));
				}

				scored = shapeByFacetCoverage(query, shaped, contentMap, coverageLimit).map((row) => ({
					id: row.id,
					score: row.score,
					source: row.source,
				}));
			}
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Structured evidence shaping failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("structured_evidence", structuredEvidenceStart);
		}
	}

	await timings.timeAsync("rehearsal_boost", () =>
		applyRehearsalBoost(scored, cfg.search, { enabled: freshnessIntent, nowMs: temporalNowMs }, filter, execution),
	);
	let recallSummary: string | undefined;
	let summarizeLeft = 0;
	let rerankOutcome: RerankOutcome | undefined;
	if (cfg.pipelineV2.reranker.enabled && scored.length > 0) {
		const rerankerStageStart = performance.now();
		try {
			const rerankStart = Date.now();
			const topForRerank = scored.slice(0, cfg.pipelineV2.reranker.topN);
			const rerankIds = topForRerank.map((s) => s.id);
			const rerankPlaceholders = rerankIds.map(() => "?").join(", ");
			const contentRows = await getDbAccessor()
				.withReadDbAsync(
					async (db) =>
						db
							.prepare(
								`SELECT m.id, m.content FROM memories m
							 WHERE m.id IN (${rerankPlaceholders})${filter.sql}`,
							)
							.all(...rerankIds, ...filter.args) as Array<{
							id: string;
							content: string;
						}>,
					{ siteToken: "db:recall.reranker.content", signal: execution?.signal },
				)
				.catch(rethrowRecallCancellation(execution));
			const contentMap = new Map(contentRows.map((r) => [r.id, r.content]));

			const candidates: RerankCandidate[] = topForRerank.map((s) => ({
				id: s.id,
				content: redactCredentials(contentMap.get(s.id) ?? ""),
				score: s.score,
			}));
			const blend = queryVecF32
				? createEmbeddingReranker(getDbAccessor(), queryVecF32, params.readScope)
				: noopReranker;
			rerankOutcome = { kind: cfg.pipelineV2.reranker.useExtractionModel ? "llm" : queryVecF32 ? "embedding" : "none" };
			const outcome = rerankOutcome;
			const crossEncoderModel = cfg.pipelineV2.reranker.crossEncoderModel;
			const provider = cfg.pipelineV2.reranker.useExtractionModel
				? createLlmReranker(getLlmProvider())
				: crossEncoderModel.length > 0
					? createCrossEncoderReranker({
							model: crossEncoderModel,
							score: (rerankQuery, documents, deadlineAt) =>
								scoreWithCrossEncoder(
									rerankQuery,
									documents,
									rerankQuery === (params.keywordQuery ?? query) && transcriptPrefetchReady !== null
										? [...transcriptPrefetchReady.results.values()].flatMap((row) => (row ? [row.content] : []))
										: [],
									deadlineAt,
								),
							fallback: blend,
							outcome,
						})
					: blend;
			const reranked = await rerank(query, candidates, provider, {
				topN: cfg.pipelineV2.reranker.topN,
				timeoutMs: cfg.pipelineV2.reranker.timeoutMs,
				model: cfg.pipelineV2.reranker.model,
				throwOnError: cfg.pipelineV2.reranker.useExtractionModel,
			});
			const rerankedMap = new Map(reranked.map((row) => [row.id, row.score]));
			if (outcome.kind === "cross-encoder") {
				const device = nativeRerankActiveDevice();
				if (device !== null) outcome.device = device;
			}
			for (const s of scored) {
				const score = rerankedMap.get(s.id);
				if (typeof score === "number" && Number.isFinite(score)) {
					s.score = score;
				}
			}
			if (cfg.pipelineV2.reranker.useExtractionModel) {
				const elapsed = Date.now() - rerankStart;
				const left = cfg.pipelineV2.reranker.timeoutMs - elapsed;
				if (left <= 0) {
					logger.warn("memory", "LLM summary skipped (reranker timeout budget exhausted)", {
						timeoutMs: cfg.pipelineV2.reranker.timeoutMs,
						elapsedMs: elapsed,
					});
				} else {
					summarizeLeft = left;
				}
			}
			scored.sort((a, b) => b.score - a.score);
		} catch (e) {
			checkRecallCancellation(execution);
			if (cfg.pipelineV2.reranker.useExtractionModel) {
				logger.error("memory", "Reranker failed (fatal)", e as Error);
				throw e;
			}
			logger.warn("memory", "Reranker failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("reranker", rerankerStageStart);
		}
	}
	if (scored.length > 0) {
		const dampeningStart = performance.now();
		try {
			const dampenIds = scored.map((s) => s.id);
			const dampenPh = dampenIds.map(() => "?").join(", ");
			const dampenRows = await getDbAccessor()
				.withReadDbAsync(
					async (db) =>
						db
							.prepare(
								`WITH wanted(id) AS (VALUES ${dampenIds.map(() => "(?)").join(", ") || "(NULL)"})
 SELECT m.id, m.content, m.type FROM wanted CROSS JOIN memories m ON m.id = wanted.id
 WHERE 1 = 1${filter.sql}`,
							)
							.all(...dampenIds, ...filter.args) as Array<{
							id: string;
							content: string;
							type: string;
						}>,
					{ siteToken: "db:recall.dampening.metadata", signal: execution?.signal },
				)
				.catch(rethrowRecallCancellation(execution));
			const meta = new Map(dampenRows.map((r) => [r.id, r]));
			const entities = new Map<string, Set<string>>();
			const degrees = new Map<string, number>();
			let agentMemoryCount: number | undefined;

			if (cfg.pipelineV2.graph.enabled) {
				const linkedEntity = scopedRowSql("en", scopes.child, ENTITY_COLUMNS);
				const links = await graphOwnerReadAll<{
					memory_id: string;
					entity_id: string;
				}>(
					`SELECT mem.memory_id, mem.entity_id FROM memory_entity_mentions mem
					 ${scopes.child === null ? "" : `JOIN entities en ON en.id = mem.entity_id${linkedEntity.sql}`}
					 WHERE mem.memory_id IN (${dampenPh})`,
					[...linkedEntity.args, ...dampenIds],
					"memory-search.dampening.links",
					dampenIds.length,
				);

				const entityIds = new Set<string>();
				for (const row of links) {
					let set = entities.get(row.memory_id);
					if (!set) {
						set = new Set();
						entities.set(row.memory_id, set);
					}
					set.add(row.entity_id);
					entityIds.add(row.entity_id);
				}
				if (entityIds.size > 0) {
					const eidList = [...entityIds];
					const eidPh = eidList.map(() => "?").join(", ");
					const mentionScope = memoryScopeSql("m", params.readScope);
					const degreeRows = await graphOwnerReadAll<{
						entity_id: string;
						cnt: number;
					}>(
						`SELECT mem.entity_id, COUNT(*) AS cnt
							 FROM memory_entity_mentions mem
							 JOIN memories m ON m.id = mem.memory_id
							 WHERE mem.entity_id IN (${eidPh})${mentionScope.sql}
							 GROUP BY mem.entity_id`,
						[...eidList, ...mentionScope.args],
						"memory-search.dampening.degrees",
						eidList.length,
					);
					for (const row of degreeRows) {
						degrees.set(row.entity_id, row.cnt);
					}
					const countScope = memoryScopeSql("m", params.readScope);
					const [memoryCount] = await graphOwnerReadAll<{ cnt: number }>(
						`SELECT COUNT(*) AS cnt FROM memories m WHERE COALESCE(m.is_deleted, 0) = 0${countScope.sql}`,
						countScope.args,
						"memory-search.dampening.agent-memories",
						1,
					);
					agentMemoryCount = memoryCount?.cnt;
				}
			}
			const dampened = applyDampening(
				scored
					.map((s) => {
						const m = meta.get(s.id);
						if (!m) return null;
						return {
							id: s.id,
							score: s.score,
							source: s.source,
							content: m.content,
							type: m.type,
						};
					})
					.filter((r): r is ScoredRow => r !== null),
				query,
				DEFAULT_DAMPENING,
				entities,
				degrees,
				agentMemoryCount,
			);
			const dampenedMap = new Map(dampened.map((r) => [r.id, r.score]));
			for (const s of scored) {
				const ds = dampenedMap.get(s.id);
				if (ds !== undefined) s.score = ds;
			}
			scored.sort((a, b) => b.score - a.score);
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Dampening failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("dampening", dampeningStart);
		}
	}

	let currentness = new Map<string, CurrentnessInfo>();
	if (scored.length > 0) {
		const currentnessStart = performance.now();
		try {
			currentness = await loadCurrentnessInfo(
				scored.map((row) => row.id),
				scopes.owned,
				execution,
			);
			applyCurrentnessBias(scored, currentness);
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Currentness shaping failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("currentness", currentnessStart);
		}
	}

	await timings.timeAsync("final_rank", async () => {
		if (temporalCandidateSet.size > 0) {
			scored = scored.filter((row) => {
				if (!temporalCandidateSet.has(row.id)) return false;
				return (
					(bm25Map.get(row.id) ?? 0) > 0 ||
					(vectorMap.get(row.id) ?? 0) > 0 ||
					(hintMap.get(row.id) ?? 0) > 0 ||
					(structuredEvidenceMap.get(row.id) ?? 0) > 0 ||
					(temporalTopicEvidenceMap.get(row.id) ?? 0) > 0
				);
			});
		}
		for (const row of scored) {
			const direct = hasDirectEvidence({
				lexical: Math.max(bm25Map.get(row.id) ?? 0, temporalTopicEvidenceMap.get(row.id) ?? 0),
				semantic: semanticEvidenceMap.get(row.id),
				structured: structuredEvidenceMap.get(row.id),
			});
			if ((hintMap.get(row.id) ?? 0) > 0 && !direct) {
				row.score = Math.min(row.score, HINT_ONLY_SCORE_CAP);
			}
		}
		const observedScores = await loadObservedScores(
			scored.map((row) => row.id),
			actingAgentId,
			scopes.child,
			execution,
		);
		scored.sort((a, b) => {
			const aObserved = observedScores.get(a.id);
			const bObserved = observedScores.get(b.id);
			return (bObserved ?? b.score) - (aObserved ?? a.score);
		});
		if (temporalCandidateSet.size > 0 && scored.length < limit) {
			const present = new Set(scored.map((row) => row.id));
			const missing = [...temporalCandidateSet].filter((id) => !present.has(id));
			if (missing.length > 0) {
				const similarity = new Map<string, number>();
				if (comparableQueryVector) {
					const queryVector = comparableQueryVector;
					let embRows: Array<{ source_id: string; vector: Float32Array }> = [];
					try {
						embRows = await readOwnerVectorsBySource(
							missing,
							cfg.embedding.dimensions,
							async (sql, sqlParams, pageRows) =>
								await graphOwnerReadAll<OwnerVectorRow>(sql, sqlParams, "memory-search.temporal-window-fill", pageRows),
							scopes.child,
						);
					} catch (e) {
						checkRecallCancellation(execution);
						logger.warn("memory", "Temporal window vector ordering failed (non-fatal)", {
							error: e instanceof Error ? e.message : String(e),
						});
					}
					for (const row of embRows) {
						similarity.set(row.source_id, cosineSimilarity(queryVector, row.vector));
					}
				}
				const floor = Math.min(minScore, ...scored.map((row) => row.score));
				const fill = missing
					.sort((a, b) => (similarity.get(b) ?? 0) - (similarity.get(a) ?? 0))
					.slice(0, limit - scored.length)
					.map((id, index) => ({ id, score: floor * (1 - (index + 1) / (limit * 2)), source: "temporal_window" }));
				scored.push(...(await authorizeScoredCandidates(fill, filter, undefined, execution)));
			}
		}
	});
	if (delivered) {
		scored = scored.filter((row) => {
			if (!delivered.has(recallItemKey(row.id))) return true;
			selectionSuppressedIds.add(row.id);
			return false;
		});
	}
	const preHydrate = selectionDedupeEnabled
		? Math.max(needsPostFilter ? limit * 3 : limit, Math.min(scored.length, Math.max(limit * 4, limit + 10)))
		: needsPostFilter
			? limit * 3
			: limit;
	const topIds = params.sourceOnly === true ? [] : scored.slice(0, preHydrate).map((s) => s.id);
	const recallTruncate = cfg.pipelineV2.guardrails.recallTruncateChars;
	const ontologyClaimResults = ontologyClaimCandidates.map((candidate) =>
		ontologyClaimToRecallResult(candidate, recallTruncate),
	);
	const allowArtifactFallbacks = temporalCandidateSet.size === 0 && !hasMemoryOnlyFilters(params);
	const allowSourceFallbacks = allowArtifactFallbacks && !hasDateBounds(params);
	let sourceChunkSearchDiagnostics: SourceChunkVectorDiagnostics | undefined;

	if (topIds.length === 0) {
		const results = (await suppressPreviouslyRecalledForSelection(ontologyClaimResults)).slice(0, limit);
		const fallbackLimit = selectionDedupeEnabled ? Math.max(limit * 3, limit + 10) : limit;
		const sourceChunkOutcome =
			allowSourceFallbacks && results.length < limit
				? await timings.timeAsync(
						"source_chunk_vector_fallback",
						async () =>
							await buildSourceChunkVectorHits(
								queryVecF32,
								new Set(),
								fallbackLimit,
								actingAgentId,
								cfg.embedding,
								params.project,
								execution,
								params.readScope,
							),
					)
				: undefined;
		sourceChunkSearchDiagnostics = sourceChunkOutcome?.diagnostics;
		if (sourceChunkOutcome?.completeness === "recent-window") {
			vectorCompleteness = "recent-window";
			searchedWindow = sourceChunkOutcome.searchedWindow;
		} else if (sourceChunkOutcome?.completeness === "unavailable" && vectorCompleteness === undefined) {
			vectorCompleteness = "unavailable";
		}
		if (sourceChunkOutcome && sourceChunkOutcome.hits.length > 0 && results.length < limit) {
			const sourceResults = await suppressPreviouslyRecalledForSelection(
				sourceChunkOutcome.hits.slice(0, fallbackLimit).map((hit): RecallResult => {
					const content = `[Source chunk: ${hit.sourcePath}]\n${hit.chunkText}`;
					const truncated = content.length > recallTruncate;
					return {
						id: `source-chunk:${hit.embeddingId}`,
						content: truncated ? `${content.slice(0, recallTruncate)} [truncated]` : content,
						content_length: content.length,
						truncated,
						score: Math.round(Math.max(0.01, Math.min(1, hit.score)) * 100) / 100,
						source: sourceChunkRecallSource(hit.sourceId),
						source_id: hit.sourceId,
						session_id: hit.sourceId,
						type: hit.sourceType,
						tags: sourceChunkRecallTags(hit),
						pinned: false,
						importance: 0.6,
						who: sourceChunkProvider(hit.sourceId),
						project: hit.project,
						created_at: hit.createdAt,
						source_path: hit.sourcePath,
						supplementary: true,
					};
				}),
			);
			for (const row of sourceResults) {
				if (results.length >= limit) break;
				results.push(row);
			}
		}
		const nativeHits =
			allowArtifactFallbacks && results.length < limit
				? await timings.timeAsync(
						"native_artifact_fallback",
						async () => await buildNativeArtifactRecallHits(params, scopes, query, new Set(), execution),
					)
				: [];
		if (nativeHits.length > 0 && results.length < limit) {
			const nativeResults = await suppressPreviouslyRecalledForSelection(
				nativeHits.slice(0, fallbackLimit).map((hit): RecallResult => {
					const content = nativeArtifactRecallContent(hit);
					const truncated = content.length > recallTruncate;
					const sourceId =
						hit.sourceKind.startsWith("source_import_") && hit.sourceId ? hit.sourceId : nativeArtifactPublicId(hit);
					const id = nativeArtifactResultId(hit.agentId, hit.sourcePath);
					if (hit.sourceId)
						lifecycleSourceResults.set(id, {
							source: nativeArtifactRecallSource(hit),
							source_id: hit.sourceId,
						});
					return {
						id,
						readProvenance: nativeArtifactProvenance(hit.agentId, hit.sourcePath),
						content: truncated ? `${content.slice(0, recallTruncate)} [truncated]` : content,
						content_length: content.length,
						truncated,
						score: Math.round(Math.max(0.01, Math.min(1.1, hit.rank)) * 100) / 100,
						source: nativeArtifactRecallSource(hit),
						source_id: sourceId,
						session_id: sourceId,
						type: hit.sourceKind,
						tags: nativeArtifactRecallTags(hit),
						pinned: false,
						importance: 0.55,
						who: hit.harness ?? "",
						project: hit.project,
						created_at: hit.updatedAt,
						source_path: hit.sourcePath,
						supplementary: true,
					};
				}),
			);
			for (const row of nativeResults) {
				if (results.length >= limit) break;
				results.push(row);
			}
		}
		return await finish({
			results,
			query,
			method: queryVecF32 ? "hybrid" : "keyword",
			meta: {
				totalReturned: results.length,
				hasSupplementary: results.some((row) => row.supplementary === true),
				noHits: results.length === 0,
				...(vectorCompleteness === undefined ? {} : { vectorCompleteness }),
				...(searchedWindow === undefined ? {} : { searchedWindow }),
				...(sourceChunkOutcome === undefined ? {} : { sourceVectorSearch: sourceChunkOutcome.diagnostics }),
				...(rerankOutcome === undefined ? {} : { reranker: rerankOutcome }),
			},
		});
	}
	const wantedIds = topIds.map(() => "(?)").join(", ") || "(NULL)";

	const rows = await timings.timeAsync(
		"hydrate_memory_rows",
		async () =>
			await getDbAccessor()
				.withReadDbAsync(
					async (db) =>
						db
							.prepare(
								`WITH wanted(id) AS (VALUES ${wantedIds})
 SELECT m.id, m.content, m.source_id, m.type, m.tags, m.pinned, m.importance, m.who, m.project, m.created_at, m.visibility, m.scope
 FROM wanted CROSS JOIN memories m ON m.id = wanted.id
 WHERE 1 = 1${activeMemoryStateSql("m")}${filter.sql}`,
							)
							.all(...topIds, ...filter.args) as Array<{
							id: string;
							content: string;
							source_id: string | null;
							type: string;
							tags: string | null;
							pinned: number;
							importance: number;
							who: string;
							project: string | null;
							created_at: string;
							visibility: string | null;
							scope: string | null;
						}>,
					{ siteToken: "db:recall.final-candidates.hydrate", signal: execution?.signal },
				)
				.catch(rethrowRecallCancellation(execution)),
	);

	const rowMap = new Map(rows.map((r) => [r.id, r]));
	let results: RecallResult[] = await timings.timeAsync(
		"assemble_results",
		async () =>
			await suppressPreviouslyRecalledForSelection(
				scored
					.slice(0, preHydrate)
					.filter((s) => rowMap.has(s.id))
					.flatMap((s) => {
						const r = rowMap.get(s.id);
						if (!r) return [];
						const content = annotateCurrentness(redactCredentials(r.content), currentness.get(r.id));
						const isTruncated = content.length > recallTruncate;
						return [
							{
								id: r.id,
								content: isTruncated ? `${content.slice(0, recallTruncate)} [truncated]` : content,
								content_length: content.length,
								truncated: isTruncated,
								score: Math.round(s.score * 100) / 100,
								source: s.source,
								...(r.source_id ? { source_id: r.source_id, session_id: sessionIdFromSourceId(r.source_id) } : {}),
								type: r.type,
								tags: r.tags,
								pinned: !!r.pinned,
								importance: r.importance,
								who: r.who,
								project: r.project,
								created_at: r.created_at,
								visibility: r.visibility,
								scope: r.scope,
							},
						];
					}),
			),
	);

	if (ontologyClaimResults.length > 0) {
		results = (await suppressPreviouslyRecalledForSelection([...results, ...ontologyClaimResults]))
			.sort((a, b) => b.score - a.score)
			.slice(0, limit);
	} else if (results.length > limit) {
		results = results.slice(0, limit);
	}

	if (results.length < limit) {
		const existingSourceIds = new Set(results.map((row) => row.source_id).filter((id): id is string => !!id));
		const fill = limit - results.length;
		const sourceChunkOutcome = allowSourceFallbacks
			? await timings.timeAsync(
					"source_chunk_vector_supplement",
					async () =>
						await buildSourceChunkVectorHits(
							queryVecF32,
							existingSourceIds,
							selectionDedupeEnabled ? Math.max(fill * 3, fill + 10) : fill,
							actingAgentId,
							cfg.embedding,
							params.project,
							execution,
							params.readScope,
						),
				)
			: undefined;
		if (sourceChunkOutcome) {
			sourceChunkSearchDiagnostics = sourceChunkOutcome.diagnostics;
			if (sourceChunkOutcome.completeness !== "complete") vectorCompleteness = sourceChunkOutcome.completeness;
			searchedWindow = sourceChunkOutcome.searchedWindow ?? searchedWindow;
		}
		const candidates = (sourceChunkOutcome?.hits ?? []).map((hit): RecallResult => {
			const content = `[Source chunk: ${hit.sourcePath}]\n${hit.chunkText}`;
			const truncated = content.length > recallTruncate;
			return {
				id: `source-chunk:${hit.embeddingId}`,
				content: truncated ? `${content.slice(0, recallTruncate)} [truncated]` : content,
				content_length: content.length,
				truncated,
				score: Math.round(Math.max(0.01, Math.min(1, hit.score)) * 100) / 100,
				source: sourceChunkRecallSource(hit.sourceId),
				source_id: hit.sourceId,
				session_id: hit.sourceId,
				type: hit.sourceType,
				tags: sourceChunkRecallTags(hit),
				pinned: false,
				importance: 0.6,
				who: sourceChunkProvider(hit.sourceId),
				project: hit.project,
				created_at: hit.createdAt,
				source_path: hit.sourcePath,
				supplementary: true,
			};
		});
		for (const row of await suppressPreviouslyRecalledForSelection(candidates)) {
			if (results.length >= limit) break;
			results.push(row);
			if (row.source_id) existingSourceIds.add(row.source_id);
		}
	}

	if (results.length < limit) {
		const existingSourceIds = new Set(results.map((row) => row.source_id).filter((id): id is string => !!id));
		const nativeHits = allowArtifactFallbacks
			? await timings.timeAsync("native_artifact_supplement", () =>
					buildNativeArtifactRecallHits(params, scopes, query, existingSourceIds, execution),
				)
			: [];
		const candidates = nativeHits.map((hit): RecallResult => {
			const content = nativeArtifactRecallContent(hit);
			const truncated = content.length > recallTruncate;
			const sourceId = nativeArtifactPublicId(hit);
			const id = nativeArtifactResultId(hit.agentId, hit.sourcePath);
			if (hit.sourceId)
				lifecycleSourceResults.set(id, {
					source: nativeArtifactRecallSource(hit),
					source_id: hit.sourceId,
				});
			return {
				id,
				readProvenance: nativeArtifactProvenance(hit.agentId, hit.sourcePath),
				content: truncated ? `${content.slice(0, recallTruncate)} [truncated]` : content,
				content_length: content.length,
				truncated,
				score: Math.round(Math.max(0.01, Math.min(1, hit.rank * 0.85)) * 100) / 100,
				source: nativeArtifactRecallSource(hit),
				source_id: sourceId,
				session_id: sourceId,
				type: hit.sourceKind,
				tags: nativeArtifactRecallTags(hit),
				pinned: false,
				importance: 0.55,
				who: hit.harness ?? "",
				project: hit.project,
				created_at: hit.updatedAt,
				source_path: hit.sourcePath,
				supplementary: true,
			};
		});
		for (const row of await suppressPreviouslyRecalledForSelection(candidates)) {
			if (results.length >= limit) break;
			results.push(row);
		}
	}
	if (summarizeLeft > 0 && results.length > 0 && limit >= 2) {
		const llmSummaryStart = performance.now();
		try {
			const summCandidates = results.slice(0, 12).map((r) => ({ id: r.id, content: r.content, score: r.score }));
			const s = await summarizeRecallWithLlm(getLlmProvider(), query, summCandidates, summarizeLeft);
			if (s) recallSummary = redactCredentials(s);
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "LLM summary failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("llm_summary", llmSummaryStart);
		}
	}

	if (recallSummary && limit >= 2) {
		const digest = createHash("sha256").update(query).digest("hex").slice(0, 12);
		const content = `[model summary, verify against source memories] ${recallSummary}`;
		const score = results.length > 0 ? Math.max(0.01, Math.min(1, results[0].score)) : 0.5;
		const summary = await suppressPreviouslyRecalledForSelection([
			{
				id: `summary:${digest}`,
				content,
				content_length: content.length,
				truncated: false,
				score,
				source: "llm_summary",
				readProvenance: {
					resultIds: results
						.slice(0, 12)
						.flatMap((row) => row.readProvenance?.resultIds ?? (row.readProvenance?.artifactKeys ? [] : [row.id])),
					compartmentIds: results.slice(0, 12).flatMap((row) => row.readProvenance?.compartmentIds ?? []),
					attributeIds: results.slice(0, 12).flatMap((row) => row.readProvenance?.attributeIds ?? []),
					artifactKeys: results.slice(0, 12).flatMap((row) => row.readProvenance?.artifactKeys ?? []),
				},
				type: "semantic",
				tags: null,
				pinned: false,
				importance: 0.9,
				who: "",
				project: null,
				created_at: new Date().toISOString(),
				supplementary: true,
			},
		]);
		if (summary.length > 0) {
			if (results.length >= limit) results.length = limit - 1;
			results.unshift(summary[0]);
		}
	}
	const decisionIds = results.filter((r) => r.type === "decision").map((r) => r.id);
	const existingIds = new Set(results.map((r) => r.id));

	if (decisionIds.length > 0 && cfg.pipelineV2.graph.enabled && results.length < limit) {
		const rationaleStart = performance.now();
		try {
			const dPlaceholders = decisionIds.map(() => "?").join(", ");
			const rationaleEntity = scopedRowSql("en", scopes.child, ENTITY_COLUMNS);
			const entityIds = await graphOwnerReadAll<{ entity_id: string }>(
				`SELECT DISTINCT mem.entity_id FROM memory_entity_mentions mem
				 ${scopes.child === null ? "" : `JOIN entities en ON en.id = mem.entity_id${rationaleEntity.sql}`}
				 WHERE mem.memory_id IN (${dPlaceholders})`,
				[...rationaleEntity.args, ...decisionIds],
				"memory-search.rationale.entities",
				decisionIds.length,
			);
			const supplementary =
				entityIds.length === 0
					? []
					: await (async () => {
							const eIds = entityIds.map((row) => row.entity_id);
							const ePlaceholders = eIds.map(() => "?").join(", ");
							return await graphOwnerReadAll<{
								id: string;
								content: string;
								type: string;
								tags: string | null;
								pinned: number;
								importance: number;
								who: string;
								project: string | null;
								created_at: string;
								visibility?: string | null;
								scope?: string | null;
							}>(
								`SELECT DISTINCT m.id, m.content, m.type, m.tags, m.pinned,
						        m.importance, m.who, m.project, m.created_at, m.visibility, m.scope
						 FROM memory_entity_mentions mem
						 JOIN memories m ON m.id = mem.memory_id
						 WHERE mem.entity_id IN (${ePlaceholders})
						   AND m.type = 'rationale'
						   ${activeMemoryStateSql("m")}
						   ${filter.sql}
						 LIMIT 10`,
								[...eIds, ...filter.args],
								"memory-search.rationale.memories",
								10,
							);
						})();

			for (const r of supplementary) {
				if (results.length >= limit) break;
				if (existingIds.has(r.id)) continue;
				existingIds.add(r.id);
				const content = redactCredentials(r.content);
				const isTrunc = content.length > recallTruncate;
				results.push({
					id: r.id,
					content: isTrunc ? `${content.slice(0, recallTruncate)} [truncated]` : content,
					content_length: content.length,
					truncated: isTrunc,
					score: 0,
					source: "graph",
					type: r.type,
					tags: r.tags,
					pinned: !!r.pinned,
					importance: r.importance,
					who: r.who,
					project: r.project,
					created_at: r.created_at,
					visibility: r.visibility,
					scope: r.scope,
					supplementary: true,
				});
			}
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Rationale linking failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("rationale_linking", rationaleStart);
		}
	}
	let entityContext: RecallResponse["entities"];
	let focalEids: string[] = [];
	let contextBlocks: Awaited<ReturnType<typeof constructContextBlocksViaOwner>>["blocks"] = [];

	if (cfg.pipelineV2.graph.enabled && cfg.pipelineV2.traversal?.enabled) {
		const entityContextStart = performance.now();
		try {
			const queryTokens = getGraphQueryTokens();
			if (queryTokens.length > 0) {
				const agentId = actingAgentId;
				const owner = await getGraphOwner();
				const focal = await getFocalEntities(owner, agentId);
				if (focal.error) recordGraphResult({ timedOut: false, error: focal.error });
				const ctx = await (async () => {
					if (focal.entityIds.length === 0) return null;
					let eids = focal.entityIds;
					const ph = eids.map(() => "?").join(", ");
					const contextEntity = scopedRowSql("en", scopes.child, ENTITY_COLUMNS);
					const scoped = await graphOwnerReadAll<{ entity_id: string }>(
						`SELECT DISTINCT mem.entity_id
						 FROM memory_entity_mentions mem
						 JOIN memories m ON m.id = mem.memory_id
						 ${scopes.child === null ? "" : `JOIN entities en ON en.id = mem.entity_id${contextEntity.sql}`}
						 WHERE mem.entity_id IN (${ph})
						   ${activeMemoryStateSql("m")}
						   ${filter.sql}`,
						[...contextEntity.args, ...eids, ...filter.args],
						"memory-search.entity-context.scope",
						eids.length,
					);
					eids = scoped.map((row) => row.entity_id);
					if (eids.length === 0) return null;

					const blockLimit =
						results.length < limit ? Math.min(limit - results.length, Math.max(3, Math.ceil(limit * 0.3))) : 0;
					const snapshot = await constructContextBlocksViaOwner(
						owner,
						agentId,
						eids,
						blockLimit,
						filter,
						!hasRestrictedMemoryContentFilters(params),
						params.readScope,
					);
					return { eids, snapshot };
				})();

				if (ctx) {
					entityContext = redactCredentialsDeep(ctx.snapshot.entities);
					contextBlocks = ctx.snapshot.blocks;
					focalEids = ctx.eids;
				}
			}
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Entity context fetch failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("entity_context", entityContextStart);
		}
	}
	if (focalEids.length > 0 && results.length < limit) {
		const constructedStart = performance.now();
		try {
			const cap = Math.min(limit - results.length, Math.max(3, Math.ceil(limit * 0.3)));
			const blocks = contextBlocks;
			const now = new Date().toISOString();
			const minReal = results.length > 0 ? Math.min(...results.map((r) => r.score)) : 0.5;
			const maxConstructed = Math.max(0.01, minReal - 0.01);
			let added = 0;
			for (const block of blocks) {
				if (added >= cap || results.length >= limit) break;
				const syntheticId = `constructed:${block.provenance.entityName}`;
				if (existingIds.has(syntheticId)) continue;
				existingIds.add(syntheticId);
				added++;

				const content = redactCredentials(block.content);
				results.push({
					id: syntheticId,
					content,
					content_length: content.length,
					truncated: block.truncated,
					score: Math.round(Math.min(block.score, maxConstructed) * 100) / 100,
					source: "constructed",
					readProvenance: {
						compartmentIds: block.provenance.compartmentIds,
						attributeIds: block.provenance.attributeIds,
					},
					type: "semantic",
					tags: null,
					pinned: false,
					importance: 0.85,
					who: "",
					project: null,
					created_at: now,
					supplementary: true,
				});
			}
		} catch (e) {
			checkRecallCancellation(execution);
			logger.warn("memory", "Constructed context failed (non-fatal)", {
				error: e instanceof Error ? e.message : String(e),
			});
		} finally {
			timings.record("constructed_context", constructedStart);
		}
	}

	results = await suppressPreviouslyRecalledForSelection(results);
	if (results.length > limit) results.length = limit;

	return await finish({
		results,
		query,
		method: vectorMap.size > 0 ? "hybrid" : "keyword",
		meta: {
			totalReturned: results.length,
			hasSupplementary: results.some((row) => row.supplementary === true),
			noHits: results.length === 0,
			...(vectorCompleteness === undefined ? {} : { vectorCompleteness }),
			...(searchedWindow === undefined ? {} : { searchedWindow }),
			...(sourceChunkSearchDiagnostics === undefined ? {} : { sourceVectorSearch: sourceChunkSearchDiagnostics }),
			...(temporal.meta ? { temporal: temporal.meta } : {}),
			...(rerankOutcome === undefined ? {} : { reranker: rerankOutcome }),
		},
		entities: entityContext && entityContext.length > 0 ? entityContext : undefined,
	});
}
