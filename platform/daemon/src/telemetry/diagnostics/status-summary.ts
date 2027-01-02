import type { SchemaType } from "@signet/core";
import type { KnowledgeStats, OfflineInspectResponse } from "@signet/core-binding";
import { coreOperation } from "../../db/maintenance/core-operation";
import type { DbAccessor } from "../../db/owner/accessor";
import type { DbOwnerClient } from "../../db/owner/client";
import { withRegisteredDbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { ownerReadOne } from "../../db/owner/sql";
import { graphRead } from "../../ontology/graph/graph-read";
import { localAllReadScope } from "../../recall/scope/read-scope";

export interface WorkspaceStatusSummary {
	readonly agentId: string;
	readonly memoryCount: number;
	readonly capturedSessionCount: number | null;
	readonly schema: SchemaType;
	readonly needsMigration: boolean;
	readonly ontology: KnowledgeStats;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCount(row: Readonly<Record<string, unknown>> | undefined | null, key: string): number {
	if (row == null) throw new Error(`Workspace status count is unavailable: ${String(key)}`);
	const count = Number(row[key]);
	if (!Number.isSafeInteger(count) || count < 0) {
		throw new Error(`Workspace status count is invalid: ${String(key)}`);
	}
	return count;
}

async function readWorkspaceSnapshot(
	owner: DbOwnerClient,
	agentId: string,
): Promise<{
	readonly memoryCount: number;
	readonly capturedSessionCount: number | null;
	readonly schema: SchemaType;
	readonly needsMigration: boolean;
	readonly ontology: KnowledgeStats;
}> {
	const queryOptions = { deadlineMs: 5_000, estimatedWorkUnits: 1 } as const;
	const sessionTable = await ownerReadOne<{ readonly name: string }>(
		owner,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_transcripts'",
		[],
		{ operation: "db:status.workspace-summary.read", ...queryOptions },
	);
	const sessionCountSql =
		sessionTable === null
			? "NULL"
			: `(SELECT COUNT(DISTINCT session_key)
   FROM session_transcripts
   WHERE COALESCE(NULLIF(agent_id, ''), 'default') = ? AND turn_storage <> 2)`;
	const inspection = await coreOperation(
		owner,
		{
			op: "offline.inspect",
			payload: {
				scope: {
					kind: "workspaceBackup",
					principal: { kind: "workspaceMaintenance", operatorId: "workspace-status", local: true },
				},
				includeMemoryCount: true,
				diagnosticAgentId: agentId,
			},
		},
		{ deadlineMs: 5000, lane: "read" },
	);
	const summary = workspaceInspectionSummary(inspection);
	const row = await ownerReadOne<Record<string, unknown>>(
		owner,
		`SELECT ${sessionCountSql} AS capturedSessionCount`,
		sessionTable === null ? [] : [agentId],
		{ operation: "db:status.workspace-summary.snapshot", ...queryOptions, estimatedWorkUnits: 4 },
	);
	if (!isRecord(row)) throw new Error("Workspace status snapshot is unavailable");
	const memoryCount = summary.memoryCount;
	const capturedSessionCount = row.capturedSessionCount === null ? null : readCount(row, "capturedSessionCount");
	return {
		memoryCount,
		capturedSessionCount,
		schema: summary.schema,
		needsMigration: !inspection.current,
		ontology: await graphRead(
			localAllReadScope({ kind: "own", agentId }),
			{ op: "workspaceStats", agentId },
			{ owner, deadlineMs: queryOptions.deadlineMs, estimatedWorkUnits: 12 },
		),
	};
}

export function workspaceInspectionSummary(inspection: OfflineInspectResponse): {
	readonly schema: SchemaType;
	readonly memoryCount: number;
} {
	if (inspection.schemaKind === "empty" || inspection.memoryCount === undefined || inspection.memoryCount === null)
		throw new Error("Workspace status is unavailable: memories table not found");
	const schema: SchemaType =
		inspection.schemaKind === "unified"
			? "core"
			: inspection.schemaKind === "python"
				? "python"
				: inspection.schemaKind === "cli_v1"
					? "cli-v1"
					: "unknown";
	return { schema, memoryCount: inspection.memoryCount };
}

export async function getWorkspaceStatusSummary(
	accessor: DbAccessor,
	agentId: string,
): Promise<WorkspaceStatusSummary> {
	const result = await withRegisteredDbOwnerMaintenance(async () => {
		const owner = await getDbOwnerForAccessor(accessor);
		return await readWorkspaceSnapshot(owner, agentId);
	});
	if (result === undefined) throw new Error("DB owner is unavailable for workspace status");

	return {
		agentId,
		memoryCount: result.memoryCount,
		capturedSessionCount: result.capturedSessionCount,
		schema: result.schema,
		needsMigration: result.needsMigration,
		ontology: result.ontology,
	};
}
