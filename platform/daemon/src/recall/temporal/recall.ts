import type { RecallTemporalMeta, RecallTimeOptions, TemporalFacet } from "@signet/core";
import {
	pure,
	type TemporalRecallResult,
	type TemporalRecallRow,
	type TemporalCalendarDay,
	type TemporalCalendarQuery,
} from "@signet/core-binding";
import { agentScope } from "../../agents/identity/removal";
import { getDbOwner } from "../../db/owner/runtime";
import { cancellableOwner } from "../../db/owner/sql";
import { type MemorySearchFilterInput, memorySearchReadScope, recallAgentId, searchFilters } from "../search/filters";
import { scopeReader } from "../scope/read-scope";

export type TemporalTimeOptions = RecallTimeOptions;

export interface TemporalRecallParams extends MemorySearchFilterInput {
	readonly query: string;
	readonly time?: TemporalTimeOptions;
	readonly limit: number;
	readonly transcriptEvidence?: boolean;
	readonly delivered?: ReadonlySet<string>;
	readonly signal?: AbortSignal;
}

const DEFAULT_TEMPORAL_FACETS: readonly TemporalFacet[] = [
	"session",
	"source",
	"occurred",
	"observed",
	"valid",
	"captured",
];
const TEMPORAL_FACET_SET: ReadonlySet<string> = new Set(DEFAULT_TEMPORAL_FACETS);

function localDayRange({ year, month, day }: TemporalCalendarDay): { start: string; end: string } | null {
	const start = new Date(year, month - 1, day);
	if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return null;
	return { start: start.toISOString(), end: new Date(year, month - 1, day + 1).toISOString() };
}

function queryRange(calendar: TemporalCalendarQuery | null): { start: string; end: string } | null {
	if (calendar === null) return null;
	const start = localDayRange(calendar.start);
	if (!start || calendar.end === null) return start;
	const end = localDayRange(calendar.end);
	if (!end || Date.parse(end.start) <= Date.parse(start.start)) return null;
	return { start: start.start, end: end.end };
}

function requestRange(time: TemporalTimeOptions | undefined): { start: string; end: string } | null {
	if (!time?.start) return null;
	const start = new Date(time.start);
	if (Number.isNaN(start.getTime())) return null;
	const end = time.end ? new Date(time.end) : new Date(start.getTime() + 86_400_000);
	if (Number.isNaN(end.getTime())) return null;
	return { start: start.toISOString(), end: end.toISOString() };
}

export function parseTemporalRecallIntent(query: string, time?: TemporalTimeOptions) {
	const [calendar, freshness] = pure<readonly [TemporalCalendarQuery | null, boolean]>("recall.temporalIntent", {
		query,
	});
	const requested = requestRange(time);
	const range = requested ?? queryRange(calendar);
	if (!range) return { intent: null, freshness };
	const contentQuery = requested ? query.trim() : (calendar?.contentQuery ?? "");
	const mode = time?.mode === "timeline" || time?.mode === "filter" ? time.mode : contentQuery ? "filter" : "timeline";
	const facets = [...new Set(time?.facets ?? [])].filter((facet) => TEMPORAL_FACET_SET.has(facet));
	const intent: RecallTemporalMeta = {
		...range,
		mode,
		source: requested ? "request" : "query",
		originalQuery: query,
		contentQuery,
		facets: facets.length > 0 ? facets : DEFAULT_TEMPORAL_FACETS,
	};
	return { intent, freshness };
}

export function validateTemporalTimeOptions(time: unknown): string | null {
	if (time === undefined) return null;
	if (typeof time !== "object" || time === null || Array.isArray(time)) return "time must be an object";
	const start = "start" in time ? time.start : undefined;
	const end = "end" in time ? time.end : undefined;
	const facets = "facets" in time ? time.facets : undefined;
	const mode = "mode" in time ? time.mode : undefined;
	if (typeof start !== "string" || start.trim().length === 0) {
		return "time.start is required when time is provided";
	}
	const startDate = new Date(start);
	if (Number.isNaN(startDate.getTime())) return "time.start must be a valid ISO timestamp";
	if (end !== undefined) {
		if (typeof end !== "string" || end.trim().length === 0) {
			return "time.end must be a valid ISO timestamp";
		}
		const endDate = new Date(end);
		if (Number.isNaN(endDate.getTime())) return "time.end must be a valid ISO timestamp";
		if (endDate.getTime() <= startDate.getTime()) return "time.end must be after time.start";
	}
	if (facets !== undefined) {
		if (!Array.isArray(facets)) return "time.facets must be an array";
		for (const facet of facets) {
			if (typeof facet !== "string" || !TEMPORAL_FACET_SET.has(facet)) {
				return "time.facets entries must be one of: session, source, captured, observed, occurred, valid";
			}
		}
	}
	if (
		mode !== undefined &&
		(typeof mode !== "string" || (mode !== "auto" && mode !== "timeline" && mode !== "filter"))
	) {
		return "time.mode must be one of: auto, timeline, filter";
	}
	return null;
}

function orderedMeta(meta: RecallTemporalMeta): RecallTemporalMeta {
	return {
		mode: meta.mode,
		source: meta.source,
		originalQuery: meta.originalQuery,
		contentQuery: meta.contentQuery,
		start: meta.start,
		end: meta.end,
		facets: meta.facets,
		...(meta.window === undefined ? {} : { window: meta.window }),
	};
}

function orderedRow(row: TemporalRecallRow): TemporalRecallRow {
	return {
		id: row.id,
		content: row.content,
		content_length: row.content_length,
		truncated: row.truncated,
		score: row.score,
		source: row.source,
		source_id: row.source_id,
		session_id: row.session_id,
		source_path: row.source_path,
		type: row.type,
		tags: row.tags,
		pinned: row.pinned,
		importance: row.importance,
		who: row.who,
		project: row.project,
		created_at: row.created_at,
		visibility: row.visibility,
		scope: row.scope,
		temporal_facet: row.temporal_facet,
		temporal_start_at: row.temporal_start_at,
		temporal_end_at: row.temporal_end_at,
		subject_type: row.subject_type,
		subject_id: row.subject_id,
	};
}

function recallView(result: TemporalRecallResult, freshness: boolean) {
	return {
		freshness,
		suppressedIds: result.suppressedIds,
		...(result.response === undefined
			? {}
			: {
					response: {
						results: result.response.results.map(orderedRow),
						query: result.response.query,
						method: "keyword" as const,
						meta: {
							totalReturned: result.response.meta.totalReturned,
							hasSupplementary: result.response.meta.hasSupplementary,
							noHits: result.response.meta.noHits,
							temporal: orderedMeta(result.response.meta.temporal),
						},
					},
				}),
		...(result.adjustedQuery === undefined || result.intent === undefined
			? {}
			: {
					adjustedQuery: result.adjustedQuery,
					meta: orderedMeta(result.intent),
					...(result.candidates === undefined
						? {}
						: { candidateIds: result.candidates.map((candidate) => candidate.id) }),
				}),
	};
}

export function resolveTemporalRecall(params: TemporalRecallParams): Promise<ReturnType<typeof recallView>> {
	const scope = memorySearchReadScope(params);
	const { intent, freshness } = parseTemporalRecallIntent(params.query, params.time);
	if (intent === null) return Promise.resolve(recallView({ suppressedIds: [] }, freshness));
	const now = new Date().toISOString();
	const reader = { ...scopeReader(scope), now };
	const target = agentScope(recallAgentId(params));
	return getDbOwner().then(async (owner) =>
		recallView(
			await cancellableOwner(owner, params.signal).submit<TemporalRecallResult>(
				{
					kind: "domain",
					ownerKind: "recall_temporal",
					command: {
						op: "recall.temporal",
						payload: {
							reader,
							target,
							input: {
								intent: { ...intent, facets: [...intent.facets] },
								limit: params.limit,
								filters: searchFilters(params),
								memoryOnly:
									params.scope !== undefined ||
									params.type !== undefined ||
									params.tags !== undefined ||
									params.who !== undefined ||
									params.pinned === true ||
									params.importance_min !== undefined ||
									params.since !== undefined ||
									params.until !== undefined,
								transcriptEvidence: params.transcriptEvidence !== false,
								delivered: [...(params.delivered ?? [])].filter((id) => id.startsWith("temporal:")),
							},
						},
					},
				},
				{
					operation: "recall.temporal",
					lane: "read",
					workloadClass: "foreground",
					deadlineMs: 30_000,
					estimatedWorkUnits: params.limit * 20,
				},
			).result,
			freshness,
		),
	);
}

export function createTemporalEdgeId(input: {
	readonly agentId: string;
	readonly subjectType: string;
	readonly subjectId: string;
	readonly facet: TemporalFacet;
	readonly startAt: string;
}): string {
	return ["temporal", input.agentId, input.subjectType, input.subjectId, input.facet, input.startAt]
		.join(":")
		.replace(/[^a-zA-Z0-9:._-]+/g, "-");
}

export function normalizeTemporalTimestamp(value: unknown): string | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const parsed = new Date(value);
	if (Number.isNaN(parsed.getTime())) return null;
	return parsed.toISOString();
}
