import { dbOwnerQuery } from "../../db/owner/runtime";
import { importedConversationCountStatement } from "./purge-tx";

export type SourceHealthStatus = "healthy" | "degraded" | "unhealthy" | "empty" | "unknown";

export type Counted = { readonly ok: true; readonly value: number } | { readonly ok: false; readonly error: string };

export interface SourceHealthInputs {
	readonly permission: "clear" | "denied";
	readonly evidence: readonly Counted[];
	readonly failures: number;
	readonly checkpoints: { readonly partial: number; readonly stale: number };
	readonly retainedArtifacts: number;
	readonly orphanChunks: number;
}

export interface ProjectedSourceHealth {
	readonly status: SourceHealthStatus;
	readonly error?: string;
}

const IMPORTED_CONVERSATION_COUNT_LIMIT = 10_000;

export function projectSourceHealth(inputs: SourceHealthInputs): ProjectedSourceHealth {
	if (inputs.permission === "denied") return { status: "unhealthy" };
	const degraded =
		inputs.failures > 0 ||
		inputs.checkpoints.partial > 0 ||
		inputs.checkpoints.stale > 0 ||
		inputs.retainedArtifacts > 0 ||
		inputs.orphanChunks > 0;
	if (degraded) return { status: "degraded" };
	if (inputs.evidence.some((count) => count.ok && count.value > 0)) return { status: "healthy" };
	const unread = inputs.evidence.find((count) => !count.ok);
	if (unread && !unread.ok)
		return { status: "unknown", error: `Source evidence could not be counted: ${unread.error}` };
	return { status: "empty" };
}

export function countedSourceStats(stats: {
	readonly artifacts: number;
	readonly chunks: number;
	readonly error?: string;
}): Counted {
	return stats.error === undefined
		? { ok: true, value: stats.artifacts + stats.chunks }
		: { ok: false, error: stats.error };
}

export async function countImportedConversations(sourceId: string, agentId: string): Promise<Counted> {
	try {
		const row = await dbOwnerQuery(
			importedConversationCountStatement(sourceId, agentId, IMPORTED_CONVERSATION_COUNT_LIMIT),
			{
				operation: "sources.health_imported_conversations",
				lane: "read",
				deadlineMs: 3_000,
			},
		);
		const value: unknown = typeof row === "object" && row !== null ? Reflect.get(row, "n") : undefined;
		return typeof value === "number"
			? { ok: true, value }
			: { ok: false, error: "imported conversation count unavailable" };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
