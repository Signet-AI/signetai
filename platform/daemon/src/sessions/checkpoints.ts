import { type ReadScope, redactCredentials } from "@signet/core";
import type { ContinuityState, StructuralSnapshot } from "./continuity-state";
import type { DbAccessor, ReadDb, WriteDb } from "../db/owner/accessor";
import { logger } from "../runtime/logging/logger";
import type { WriteAuthor } from "../auth/audit-owner";
import { dbOwnerCheckpoint } from "../db/owner/runtime";
import { evidenceScopeSql } from "../recall/scope/tables";

export type CheckpointTrigger =
	| "periodic"
	| "pre_compaction"
	| "session_end"
	| "mid_session_extract"
	| "agent"
	| "explicit"
	| "ttl_expired";

export interface CheckpointRow {
	readonly id: string;
	readonly session_key: string;
	readonly harness: string;
	readonly project: string | null;
	readonly project_normalized: string | null;
	readonly trigger: string;
	readonly digest: string;
	readonly prompt_count: number;
	readonly memory_queries: string | null;
	readonly recent_remembers: string | null;
	readonly focal_entity_ids: string | null;
	readonly focal_entity_names: string | null;
	readonly active_aspect_ids: string | null;
	readonly surfaced_constraint_count: number | null;
	readonly traversal_memory_count: number | null;
	readonly created_at: string;
}

export interface WriteCheckpointParams {
	readonly agentId: string;
	readonly author: WriteAuthor;
	readonly sessionKey: string;
	readonly harness: string;
	readonly project: string | undefined;
	readonly projectNormalized: string | undefined;
	readonly trigger: CheckpointTrigger;
	readonly digest: string;
	readonly promptCount: number;
	readonly memoryQueries: ReadonlyArray<string>;
	readonly recentRemembers: ReadonlyArray<string>;
	readonly focalEntityIds?: ReadonlyArray<string>;
	readonly focalEntityNames?: ReadonlyArray<string>;
	readonly activeAspectIds?: ReadonlyArray<string>;
	readonly surfacedConstraintCount?: number;
	readonly traversalMemoryCount?: number;
}
export type CheckpointReadRow = Omit<CheckpointRow, "session_key"> & { readonly session_key: string | null };

export function redactCheckpointRow(row: CheckpointRow): CheckpointRow;
export function redactCheckpointRow(row: CheckpointReadRow): CheckpointReadRow;
export function redactCheckpointRow(row: CheckpointReadRow): CheckpointReadRow {
	return {
		...row,
		digest: redactCredentials(row.digest),
		recent_remembers: redactRecentRemembers(row.recent_remembers),
	};
}

export function redactRecentRemembers(value: string | null): string | null {
	return value ? JSON.stringify((JSON.parse(value) as string[]).map((text) => redactCredentials(text))) : null;
}

export async function writeCheckpointAsync(
	db: DbAccessor,
	params: WriteCheckpointParams,
	maxPerSession: number,
): Promise<void> {
	await dbOwnerCheckpoint(db, params, maxPerSession);
}

function parseJsonArray(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
	} catch {
		return [];
	}
}

function buildStructuralSection(snapshot?: StructuralSnapshot): string[] {
	if (!snapshot) return [];
	const lines: string[] = [];
	const focalNames = snapshot.focalEntityNames.join(", ");
	const activeAspectCount = snapshot.activeAspectIds.length;
	if (
		focalNames.length === 0 &&
		activeAspectCount === 0 &&
		snapshot.surfacedConstraintCount === 0 &&
		snapshot.traversalMemoryCount === 0
	) {
		return [];
	}

	lines.push("", "### Structural Context");
	if (focalNames.length > 0) {
		lines.push(`Focal entities: ${focalNames}`);
	}
	if (activeAspectCount > 0) {
		lines.push(`Active aspects: ${activeAspectCount}`);
	}
	if (snapshot.surfacedConstraintCount > 0) {
		lines.push(`Active constraints: ${snapshot.surfacedConstraintCount}`);
	}
	if (snapshot.traversalMemoryCount > 0) {
		lines.push(`Traversal memories: ${snapshot.traversalMemoryCount}`);
	}
	return lines;
}
export function getLatestCheckpoint(
	db: DbAccessor,
	projectNormalized: string | undefined,
	withinMs: number,
	scope: ReadScope,
): CheckpointRow | undefined {
	if (!projectNormalized) return undefined;
	const cutoff = new Date(Date.now() - withinMs).toISOString();
	const readable = evidenceScopeSql("cp", scope, { checkpoint: true });

	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return db.withReadDb((rdb: ReadDb) => {
		const row = rdb
			.prepare(
				`SELECT cp.* FROM session_checkpoints cp
				 WHERE cp.project_normalized = ?
				   AND cp.created_at > ?${readable.sql}
				 ORDER BY cp.created_at DESC, cp.rowid DESC
				 LIMIT 1`,
			)
			.get(projectNormalized, cutoff, ...readable.args) as unknown as CheckpointRow | null;
		return row ?? undefined;
	}, "db:session-checkpoints.site.247");
}
export function getLatestCheckpointBySession(
	db: DbAccessor,
	sessionKey: string,
	scope: ReadScope,
): CheckpointRow | undefined {
	const readable = evidenceScopeSql("cp", scope, { checkpoint: true });
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return db.withReadDb((rdb: ReadDb) => {
		const row = rdb
			.prepare(
				`SELECT cp.* FROM session_checkpoints cp
				 WHERE cp.session_key = ?${readable.sql}
				 ORDER BY cp.created_at DESC, cp.rowid DESC
				 LIMIT 1`,
			)
			.get(sessionKey, ...readable.args) as unknown as CheckpointRow | null;
		return row ?? undefined;
	}, "db:session-checkpoints.site.262");
}
export function getCheckpointsBySession(db: DbAccessor, sessionKey: string): ReadonlyArray<CheckpointRow> {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return db.withReadDb((rdb: ReadDb) => {
		return rdb
			.prepare(
				`SELECT * FROM session_checkpoints
				 WHERE session_key = ?
				 ORDER BY created_at DESC, rowid DESC`,
			)
			.all(sessionKey) as unknown as CheckpointRow[];
	}, "db:session-checkpoints.site.276");
}
export async function getCheckpointsBySessionAsync(
	db: DbAccessor,
	sessionKey: string,
): Promise<ReadonlyArray<CheckpointRow>> {
	return await db.withReadDbAsync(
		(rdb) =>
			rdb
				.prepare(
					`SELECT * FROM session_checkpoints
					 WHERE session_key = ?
					 ORDER BY created_at DESC, rowid DESC`,
				)
				.all(sessionKey) as unknown as CheckpointRow[],
		{ siteToken: "db:session-checkpoints.site.290", operation: "http.checkpoints-by-session" },
	);
}
export function getCheckpointsByProject(
	db: DbAccessor,
	projectNormalized: string,
	limit: number,
): ReadonlyArray<CheckpointRow> {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return db.withReadDb((rdb: ReadDb) => {
		return rdb
			.prepare(
				`SELECT * FROM session_checkpoints
				 WHERE project_normalized = ?
				 ORDER BY created_at DESC, rowid DESC
				 LIMIT ?`,
			)
			.all(projectNormalized, limit) as unknown as CheckpointRow[];
	}, "db:session-checkpoints.site.308");
}
export function pruneCheckpoints(db: DbAccessor, retentionDays: number): number {
	const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withWriteTx migration site
	return db.withWriteTx((wdb: WriteDb) => {
		const result = wdb.prepare("DELETE FROM session_checkpoints WHERE created_at < ?").run(cutoff);

		const deleted = (result as unknown as { changes: number }).changes ?? 0;
		if (deleted > 0) {
			logger.info("checkpoints", "Pruned old checkpoints", {
				deleted,
				retentionDays,
			});
		}
		return deleted;
	}, "db:session-checkpoints.site.323");
}
export async function pruneCheckpointsAsync(db: DbAccessor, retentionDays: number): Promise<number> {
	const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
	return await db.withWriteTxAsync(
		(wdb) => {
			const result = wdb.prepare("DELETE FROM session_checkpoints WHERE created_at < ?").run(cutoff);
			const deleted = (result as unknown as { changes: number }).changes ?? 0;
			if (deleted > 0) logger.info("checkpoints", "Pruned old checkpoints", { deleted, retentionDays });
			return deleted;
		},
		{ siteToken: "db:session-checkpoints.site.338", operation: "maintenance.prune-checkpoints", estimatedWorkUnits: 1 },
	);
}

export function formatPeriodicDigest(state: ContinuityState, structuralSnapshot?: StructuralSnapshot): string {
	const elapsed = Date.now() - state.startedAt;
	const elapsedStr = formatDuration(elapsed);

	const parts: string[] = [
		"## Session Checkpoint",
		`Project: ${state.project ?? "unknown"}`,
		`Prompts: ${state.promptCount} | Duration: ${elapsedStr}`,
	];

	parts.push(...buildStructuralSection(structuralSnapshot ?? state.structuralSnapshot));

	if (state.pendingPromptSnippets.length > 0) {
		parts.push("", "### Recent Prompts");
		for (const snippet of state.pendingPromptSnippets) {
			parts.push(`- ${snippet}`);
		}
	}

	if (state.pendingQueries.length > 0) {
		parts.push("", "### Memory Activity Since Last Checkpoint");
		parts.push(`Queries: ${state.pendingQueries.join(", ")}`);
	}

	return parts.join("\n");
}

export function formatPreCompactionDigest(
	state: ContinuityState,
	sessionContext?: string,
	structuralSnapshot?: StructuralSnapshot,
): string {
	const elapsed = Date.now() - state.startedAt;
	const elapsedStr = formatDuration(elapsed);

	const parts: string[] = [
		"## Pre-Compaction Checkpoint",
		`Project: ${state.project ?? "unknown"}`,
		`Duration: ${elapsedStr} | Prompts: ${state.promptCount}`,
	];

	if (sessionContext) {
		parts.push("", "### Session Context", sessionContext);
	}

	parts.push(...buildStructuralSection(structuralSnapshot ?? state.structuralSnapshot));

	if (state.pendingPromptSnippets.length > 0) {
		parts.push("", "### Recent Prompts");
		for (const snippet of state.pendingPromptSnippets) {
			parts.push(`- ${snippet}`);
		}
	}

	if (state.pendingQueries.length > 0) {
		parts.push("", "### Memory Activity");
		parts.push(`Queries: ${state.pendingQueries.join(", ")}`);
	}

	return parts.join("\n");
}

export function formatSessionEndDigest(state: ContinuityState, structuralSnapshot?: StructuralSnapshot): string {
	const elapsed = Date.now() - state.startedAt;
	const elapsedStr = formatDuration(elapsed);

	const parts: string[] = [
		"## Session End Checkpoint",
		`Project: ${state.project ?? "unknown"}`,
		`Duration: ${elapsedStr} | Total Prompts: ${state.totalPromptCount}`,
	];

	parts.push(...buildStructuralSection(structuralSnapshot ?? state.structuralSnapshot));

	if (state.pendingPromptSnippets.length > 0) {
		parts.push("", "### Recent Prompts");
		for (const snippet of state.pendingPromptSnippets) {
			parts.push(`- ${snippet}`);
		}
	}

	if (state.pendingQueries.length > 0) {
		parts.push("", "### Memory Activity");
		parts.push(`Queries: ${state.pendingQueries.join(", ")}`);
	}

	return parts.join("\n");
}

export function getCheckpointStructuralSnapshot(row: CheckpointRow | undefined): StructuralSnapshot | undefined {
	if (!row) return undefined;
	const focalEntityIds = parseJsonArray(row.focal_entity_ids);
	const focalEntityNames = parseJsonArray(row.focal_entity_names);
	const activeAspectIds = parseJsonArray(row.active_aspect_ids);
	const surfacedConstraintCount = row.surfaced_constraint_count ?? 0;
	const traversalMemoryCount = row.traversal_memory_count ?? 0;
	if (
		focalEntityIds.length === 0 &&
		focalEntityNames.length === 0 &&
		activeAspectIds.length === 0 &&
		surfacedConstraintCount === 0 &&
		traversalMemoryCount === 0
	) {
		return undefined;
	}
	return {
		focalEntityIds,
		focalEntityNames,
		activeAspectIds,
		surfacedConstraintCount,
		traversalMemoryCount,
	};
}

export function formatRecoveryDigest(row: CheckpointRow, budgetChars: number): string {
	const digest = row.digest;
	if (budgetChars <= 0) return "";

	const structuralSnapshot = getCheckpointStructuralSnapshot(row);
	if (!structuralSnapshot) {
		return digest.length > budgetChars ? `${digest.slice(0, budgetChars)}\n[truncated]` : digest;
	}

	const recentPromptIndex = digest.indexOf("\n### Recent Prompts");
	const memoryActivityIndex = digest.indexOf("\n### Memory Activity");
	const splitIndices = [recentPromptIndex, memoryActivityIndex].filter((index) => index >= 0);
	const splitIndex = splitIndices.length > 0 ? Math.min(...splitIndices) : digest.length;
	const structuralPriority = digest.slice(0, splitIndex);
	const remainder = digest.slice(splitIndex);

	if (structuralPriority.length >= budgetChars) {
		return `${structuralPriority.slice(0, budgetChars)}\n[truncated]`;
	}

	const remainingBudget = budgetChars - structuralPriority.length;
	if (remainder.length === 0) return structuralPriority;
	if (remainingBudget <= 0) return `${structuralPriority}\n[truncated]`;
	if (remainder.length <= remainingBudget) {
		return structuralPriority + remainder;
	}

	return `${structuralPriority}${remainder.slice(0, remainingBudget)}\n[truncated]`;
}

function formatDuration(ms: number): string {
	const mins = Math.floor(ms / 60_000);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	const remainMins = mins % 60;
	return `${hours}h${remainMins > 0 ? ` ${remainMins}m` : ""}`;
}

interface PendingCheckpoint {
	readonly params: WriteCheckpointParams;
	readonly maxPerSession: number;
}

const pendingWrites = new Map<string, PendingCheckpoint>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let dbRef: DbAccessor | null = null;

const FLUSH_DELAY_MS = 2500;
export function initCheckpointFlush(db: DbAccessor): void {
	dbRef = db;
}
export function queueCheckpointWrite(params: WriteCheckpointParams, maxPerSession: number): void {
	const key = JSON.stringify([params.agentId, params.sessionKey, params.author.userId]);
	const existing = pendingWrites.get(key);
	if (existing) {
		const mergedQueries = [...existing.params.memoryQueries, ...params.memoryQueries].slice(-20);
		const mergedRemembers = [...existing.params.recentRemembers, ...params.recentRemembers].slice(-10);
		const mergedFocalEntityIds = [...(existing.params.focalEntityIds ?? []), ...(params.focalEntityIds ?? [])].filter(
			(value, index, array) => array.indexOf(value) === index,
		);
		const mergedFocalEntityNames = [
			...(existing.params.focalEntityNames ?? []),
			...(params.focalEntityNames ?? []),
		].filter((value, index, array) => array.indexOf(value) === index);
		const mergedActiveAspectIds = [
			...(existing.params.activeAspectIds ?? []),
			...(params.activeAspectIds ?? []),
		].filter((value, index, array) => array.indexOf(value) === index);
		pendingWrites.set(key, {
			params: {
				...params,
				promptCount: existing.params.promptCount + params.promptCount,
				memoryQueries: mergedQueries,
				recentRemembers: mergedRemembers,
				focalEntityIds: mergedFocalEntityIds.length > 0 ? mergedFocalEntityIds : undefined,
				focalEntityNames: mergedFocalEntityNames.length > 0 ? mergedFocalEntityNames : undefined,
				activeAspectIds: mergedActiveAspectIds.length > 0 ? mergedActiveAspectIds : undefined,
				surfacedConstraintCount: Math.max(
					existing.params.surfacedConstraintCount ?? 0,
					params.surfacedConstraintCount ?? 0,
				),
				traversalMemoryCount: Math.max(existing.params.traversalMemoryCount ?? 0, params.traversalMemoryCount ?? 0),
			},
			maxPerSession,
		});
	} else {
		pendingWrites.set(key, { params, maxPerSession });
	}

	if (flushTimer === null) {
		flushTimer = setTimeout(() => {
			void flushPendingCheckpoints();
		}, FLUSH_DELAY_MS);
	}
}
export async function flushPendingCheckpoints(): Promise<void> {
	if (flushTimer !== null) {
		clearTimeout(flushTimer);
		flushTimer = null;
	}

	if (pendingWrites.size === 0 || !dbRef) return;

	const entries = [...pendingWrites.values()];
	pendingWrites.clear();

	for (const entry of entries) {
		try {
			await writeCheckpointAsync(dbRef, entry.params, entry.maxPerSession);
		} catch (err) {
			logger.error("checkpoints", "Failed to flush checkpoint", undefined, {
				sessionKey: entry.params.sessionKey,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
}
