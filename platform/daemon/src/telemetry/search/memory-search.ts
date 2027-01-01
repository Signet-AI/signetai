import {
	readScopedSearchTelemetry,
	readSearchTelemetryExportPage,
	SEARCH_TELEMETRY_EXPORT_BYTES,
} from "../diagnostics/diagnostics";
import type { ChangedRows, IsolationPrincipal } from "@signet/core-binding";
import { attemptAsync } from "@signet/core";
import type { ReadScope } from "../../recall/scope/read-scope";
import type { DbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import type { RecallParams, RecallResponse, RecallResult, RecallTimings } from "../../recall/search/memory-search";
import { recallWriteHeader, wireRecallItem } from "../../recall/context/session-recall-dedupe";

export interface MemorySearchTelemetryRecordInput {
	readonly principal: IsolationPrincipal;
	readonly route: string;
	readonly agentId: string;
	readonly sessionKey: string | null;
	readonly project: string | null;
	readonly params: Omit<RecallParams, "readScope">;
	readonly response: RecallResponse;
	readonly retentionDays: number;
}

export interface MemorySearchTelemetryQuery {
	readonly agentId?: string;
	readonly scope: ReadScope;
	readonly sessionKey?: string;
	readonly project?: string;
	readonly route?: string;
	readonly since?: string;
	readonly until?: string;
	readonly noHits?: boolean;
	readonly limit?: number;
	readonly offset?: number;
}

export interface MemorySearchTelemetryCursor {
	readonly createdAt: string;
	readonly id: string;
}
export interface MemorySearchTelemetryExportPage {
	readonly rows: readonly MemorySearchTelemetryRow[];
	readonly hasMore: boolean;
	readonly oversized: boolean;
}

export interface MemorySearchTelemetryResultSnapshot {
	readonly rank: number;
	readonly id: string;
	readonly content: string;
	readonly content_length: number;
	readonly truncated: boolean;
	readonly score: number;
	readonly source: string;
	readonly source_id?: string;
	readonly session_id?: string;
	readonly source_path?: string;
	readonly type: string;
	readonly tags: string | null;
	readonly pinned: boolean;
	readonly importance: number;
	readonly who: string;
	readonly project: string | null;
	readonly created_at: string;
	readonly supplementary?: boolean;
}

export interface MemorySearchTelemetryItem {
	readonly id: string;
	readonly created_at: string;
	readonly route: string;
	readonly agent_id: string;
	readonly session_key: string | null;
	readonly project: string | null;
	readonly query: string;
	readonly keyword_query: string | null;
	readonly filters: Readonly<Record<string, unknown>>;
	readonly method: RecallResponse["method"];
	readonly result_count: number;
	readonly top_score: number | null;
	readonly no_hits: boolean;
	readonly duration_ms: number;
	readonly timings: RecallTimings;
	readonly results: readonly MemorySearchTelemetryResultSnapshot[];
	readonly sources: Readonly<Record<string, string>> | null;
}

export interface MemorySearchTelemetryRow {
	readonly id: string;
	readonly created_at: string;
	readonly route: string;
	readonly agent_id: string;
	readonly session_key: string | null;
	readonly project: string | null;
	readonly query: string;
	readonly keyword_query: string | null;
	readonly filters_json: string;
	readonly method: string;
	readonly result_count: number;
	readonly top_score: number | null;
	readonly no_hits: number;
	readonly duration_ms: number;
	readonly timings_json: string;
	readonly results_json: string;
	readonly sources_json: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function stringifyJson(value: unknown, fallback: string): string {
	try {
		return JSON.stringify(value);
	} catch {
		return fallback;
	}
}

function parseJsonRecord(raw: string, fallback: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Readonly<Record<string, unknown>>;
		}
		return fallback;
	} catch {
		return fallback;
	}
}

function parseStringRecord(raw: string | null): Readonly<Record<string, string>> | null {
	if (raw === null) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const entries = Object.entries(parsed as Record<string, unknown>).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		);
		return Object.fromEntries(entries);
	} catch {
		return null;
	}
}

function isTelemetryResultSnapshot(value: unknown): value is MemorySearchTelemetryResultSnapshot {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return typeof row.rank === "number" && typeof row.id === "string" && typeof row.content === "string";
}

function parseResults(raw: string): readonly MemorySearchTelemetryResultSnapshot[] {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(isTelemetryResultSnapshot);
	} catch {
		return [];
	}
}

function parseTimings(raw: string): RecallTimings {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { totalMs: 0, stages: [] };
		}
		const row = parsed as Record<string, unknown>;
		const stages = Array.isArray(row.stages)
			? row.stages
					.filter((stage): stage is { name: string; durationMs: number } => {
						if (typeof stage !== "object" || stage === null || Array.isArray(stage)) return false;
						const candidate = stage as Record<string, unknown>;
						return typeof candidate.name === "string" && typeof candidate.durationMs === "number";
					})
					.map((stage) => ({ name: stage.name, durationMs: stage.durationMs }))
			: [];
		return {
			totalMs: typeof row.totalMs === "number" ? row.totalMs : 0,
			stages,
		};
	} catch {
		return { totalMs: 0, stages: [] };
	}
}

function buildFilters(params: Omit<RecallParams, "readScope">): Readonly<Record<string, unknown>> {
	return {
		limit: params.limit ?? null,
		type: params.type ?? null,
		tags: params.tags ?? null,
		who: params.who ?? null,
		pinned: params.pinned ?? null,
		importance_min: params.importance_min ?? null,
		since: params.since ?? null,
		until: params.until ?? null,
		scope: params.scope ?? null,
		expand: params.expand ?? null,
		readPolicy: params.readPolicy ?? null,
		policyGroup: params.policyGroup ?? null,
		project: params.project ?? null,
	};
}

function snapshotResult(row: RecallResult, index: number): MemorySearchTelemetryResultSnapshot {
	return {
		rank: index + 1,
		id: row.id,
		content: row.content,
		content_length: row.content_length,
		truncated: row.truncated,
		score: row.score,
		source: row.source,
		...(row.source_id ? { source_id: row.source_id } : {}),
		...(row.session_id ? { session_id: row.session_id } : {}),
		...(row.source_path ? { source_path: row.source_path } : {}),
		type: row.type,
		tags: row.tags,
		pinned: row.pinned,
		importance: row.importance,
		who: row.who,
		project: row.project,
		created_at: row.created_at,
		...(row.supplementary === true ? { supplementary: true } : {}),
	};
}

function rowToItem(row: MemorySearchTelemetryRow): MemorySearchTelemetryItem {
	return {
		id: row.id,
		created_at: row.created_at,
		route: row.route,
		agent_id: row.agent_id,
		session_key: row.session_key,
		project: row.project,
		query: row.query,
		keyword_query: row.keyword_query,
		filters: parseJsonRecord(row.filters_json, {}),
		method: row.method === "keyword" ? "keyword" : "hybrid",
		result_count: row.result_count,
		top_score: row.top_score,
		no_hits: row.no_hits === 1,
		duration_ms: row.duration_ms,
		timings: parseTimings(row.timings_json),
		results: parseResults(row.results_json),
		sources: parseStringRecord(row.sources_json),
	};
}

export { recallResultEvidenceInTx } from "../../db/owner/helpers";

export async function recordMemorySearchTelemetry(input: MemorySearchTelemetryRecordInput): Promise<void> {
	const { results, method, meta } = input.response;
	const header = recallWriteHeader(input.principal, input.agentId);
	try {
		const owner = await getDbOwner();
		await owner.submit<ChangedRows>(
			{
				kind: "domain",
				ownerKind: "recall_observation",
				command: {
					op: "recall.recordSearchObservation",
					payload: {
						...header,
						input: {
							route: input.route,
							sessionKey: input.sessionKey,
							project: input.project,
							query: input.params.query,
							keywordQuery: input.params.keywordQuery ?? null,
							filtersJson: stringifyJson(buildFilters(input.params), "{}"),
							method,
							topScore: results[0]?.score ?? null,
							noHits: meta.noHits === true,
							durationMs: meta.timings.totalMs,
							timingsJson: stringifyJson(meta.timings, '{"totalMs":0,"stages":[]}'),
							resultsJson: stringifyJson(results.map(snapshotResult), "[]"),
							results: results.map(wireRecallItem),
							cutoff: new Date(Date.parse(header.now) - input.retentionDays * DAY_MS).toISOString(),
						},
					},
				},
			},
			{
				operation: "recall.recordSearchObservation",
				lane: "write",
				deadlineMs: header.deadlineMs,
				estimatedWorkUnits: Math.max(1, results.length),
			},
		).result;
	} catch (err) {
		logger.warn("memory", "Dropped memory search telemetry after async write failure", {
			dropped: 1,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

export function streamMemorySearchTelemetry(
	db: DbAccessor,
	query: MemorySearchTelemetryQuery,
	signal?: AbortSignal,
	refreshScope?: () => Promise<ReadScope>,
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	let cancelled = false;
	let emitted = false;
	const encodeRecord = (value: unknown) => encoder.encode(`${emitted ? "\n" : ""}${JSON.stringify(value)}`);
	async function* records() {
		let cursor: MemorySearchTelemetryCursor | undefined;
		let remaining = query.limit;
		const deadline = Date.now() + 120000;
		for (;;) {
			if (cancelled || signal?.aborted) return;
			if (Date.now() >= deadline) {
				yield encodeRecord({ kind: "error", error: "export_deadline" });
				return;
			}
			const page = await attemptAsync(async () =>
				readSearchTelemetryExportPage(
					{
						...query,
						scope: cursor && refreshScope ? await refreshScope() : query.scope,
						limit: remaining,
						offset: undefined,
					},
					cursor,
					db,
				),
			);
			if (cancelled || signal?.aborted) return;
			if (!page || page.oversized) {
				yield encodeRecord({ kind: "error", error: page?.oversized ? "export_row_too_large" : "export_failed" });
				return;
			}
			for (const row of page.rows) {
				if (cancelled || signal?.aborted) return;
				if (Date.now() >= deadline) {
					yield encodeRecord({ kind: "error", error: "export_deadline" });
					return;
				}
				const line = encodeRecord(rowToItem(row));
				if (line.byteLength > SEARCH_TELEMETRY_EXPORT_BYTES) {
					yield encodeRecord({ kind: "error", error: "export_row_too_large" });
					return;
				}
				yield line;
				emitted = true;
				cursor = { createdAt: row.created_at, id: row.id };
				if (remaining !== undefined && --remaining === 0) return;
			}
			if (!page.hasMore) return;
			if (page.rows.length === 0) {
				yield encodeRecord({ kind: "error", error: "export_failed" });
				return;
			}
		}
	}
	const iterator = records();
	return new ReadableStream({
		async pull(controller) {
			const next = await attemptAsync(() => iterator.next());
			if (cancelled || signal?.aborted) {
				await iterator.return();
				if (!cancelled) controller.close();
				return;
			}
			if (!next) {
				controller.enqueue(encodeRecord({ kind: "error", error: "export_failed" }));
				controller.close();
				return;
			}
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
		async cancel() {
			cancelled = true;
			await iterator.return();
		},
	});
}

export async function listMemorySearchTelemetry(
	db: DbAccessor,
	query: MemorySearchTelemetryQuery,
): Promise<readonly MemorySearchTelemetryItem[]> {
	return (await readScopedSearchTelemetry(query, db)).map(rowToItem);
}
