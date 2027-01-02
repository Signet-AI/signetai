import type { RecallTemporalMeta, RecallTimeOptions, TemporalFacet } from "@signet/core";
import {
	pure,
	type TemporalRecallResult,
	type TemporalRecallRow,
	type TemporalTimeOptions as WireTime,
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

function normalizeBound(value: unknown): unknown {
	if (typeof value !== "string" || !value.trim()) return value;
	return normalizeTemporalTimestamp(value) ?? "\0";
}

export function validateTemporalTimeOptions(time: unknown): string | null {
	if (time === undefined) return null;
	const normalized =
		typeof time === "object" && time !== null && !Array.isArray(time)
			? {
					...time,
					...("start" in time ? { start: normalizeBound(time.start) } : {}),
					...("end" in time ? { end: normalizeBound(time.end) } : {}),
				}
			: time;
	return pure("recall.validateTime", normalized);
}

function wireTime(time: TemporalTimeOptions | undefined): WireTime | undefined {
	if (time === undefined) return undefined;
	const start = normalizeTemporalTimestamp(time.start);
	const end = normalizeTemporalTimestamp(time.end);
	return {
		...(start === null || (time.end !== undefined && end === null) ? {} : { start }),
		...(end === null ? {} : { end }),
		...(time.facets === undefined ? {} : { facets: [...time.facets] }),
		...(time.mode === undefined ? {} : { mode: time.mode }),
	};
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

function recallView(result: TemporalRecallResult) {
	return {
		freshness: result.freshness,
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
	const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const time = wireTime(params.time);
	if (time?.start === undefined) {
		const [intent, freshness] = pure<readonly [RecallTemporalMeta | null, boolean]>("recall.temporalIntent", {
			query: params.query,
			timezone,
			...(time === undefined ? {} : { time }),
		});
		if (intent === null) return Promise.resolve(recallView({ freshness, suppressedIds: [] }));
	}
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
								query: params.query,
								timezone,
								...(time === undefined ? {} : { time }),
								limit: params.limit,
								filters: searchFilters(params),
								hasScopeFilter: params.scope !== undefined,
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
