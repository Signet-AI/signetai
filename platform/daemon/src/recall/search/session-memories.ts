import { type ChangedRows, domainParentCall, type DomainWriteHeader, type DomainCommand } from "@signet/core-binding";
import type { WriteDb } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";
import { scopeReader, type ReadScope } from "../scope/read-scope";

export interface SessionMemoryCandidate {
	readonly id: string;
	readonly effScore: number;
	readonly source: "effective" | "fts_only" | "ka_traversal" | "ka_traversal_pinned" | "exploration";
	readonly finalScore?: number;
	readonly entitySlot?: number;
	readonly aspectSlot?: number;
	readonly isConstraint?: number;
	readonly structuralDensity?: number;
	readonly pathJson?: string | null;
}

export interface SessionMemoryScope {
	readonly agentId: string;
	readonly project: string | null;
	readonly readScope: ReadScope;
}

type SessionWrite = "lineage.recordSessionCandidates" | "lineage.trackFts" | "lineage.sessionFeedback";

function telemetryHeader(
	sessionKey: string,
	target: SessionMemoryScope,
	reader = scopeReader(target.readScope),
): DomainWriteHeader {
	return {
		requestId: crypto.randomUUID(),
		now: new Date().toISOString(),
		deadlineMs: 5_000,
		actor: { kind: "principal", principal: reader.principal },
		target: {
			kind: "agent",
			scope: { agentId: target.agentId, project: target.project, sessionKey, compartmentId: null },
		},
	};
}

async function writeTelemetry(
	op: SessionWrite,
	sessionKey: string,
	scope: SessionMemoryScope,
	command: (
		header: DomainWriteHeader,
		reader: ReturnType<typeof scopeReader>,
	) => Extract<DomainCommand, { readonly op: SessionWrite }>,
): Promise<number> {
	try {
		const reader = scopeReader(scope.readScope);
		const header = telemetryHeader(sessionKey, scope, reader);
		const owner = await getDbOwner();
		const result = await owner.submit<ChangedRows>(
			{ kind: "domain", ownerKind: "memory_lineage", command: command(header, reader) },
			{ operation: op, lane: "write", deadlineMs: header.deadlineMs },
		).result;
		return result.changed;
	} catch (error) {
		logger.warn("session-memories", "Session lineage write failed", {
			operation: op,
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	}
}

export async function recordSessionCandidates(
	sessionKey: string | undefined,
	candidates: readonly SessionMemoryCandidate[],
	injectedIds: ReadonlySet<string>,
	scope: SessionMemoryScope,
): Promise<void> {
	if (!sessionKey || candidates.length === 0) return;
	await writeTelemetry("lineage.recordSessionCandidates", sessionKey, scope, (header, reader) => ({
		op: "lineage.recordSessionCandidates",
		payload: { ...header, input: { candidates: [...candidates], injectedIds: [...injectedIds], reader } },
	}));
}

export async function trackFtsHits(
	sessionKey: string | undefined,
	matchedIds: readonly string[],
	scope: SessionMemoryScope,
): Promise<void> {
	if (!sessionKey || matchedIds.length === 0) return;
	await writeTelemetry("lineage.trackFts", sessionKey, scope, (header, reader) => ({
		op: "lineage.trackFts",
		payload: { ...header, input: { memoryIds: [...matchedIds], reader } },
	}));
}

export function parseFeedback(raw: unknown): Record<string, number> | null {
	if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
		return null;
	}
	const result: Record<string, number> = {};
	let count = 0;
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof key !== "string" || key.length === 0) continue;
		if (typeof val !== "number" || !Number.isFinite(val)) continue;
		result[key] = Math.max(-1, Math.min(1, val));
		count++;
	}
	return count > 0 ? result : null;
}
export function recordAgentFeedbackInner(
	db: WriteDb,
	sessionKey: string,
	feedback: Readonly<Record<string, number>>,
	scope: SessionMemoryScope,
): readonly string[] {
	const reader = scopeReader(scope.readScope);
	return domainParentCall(db, "lineage.sessionFeedback", telemetryHeader(sessionKey, scope, reader), {
		feedback,
		reader,
	});
}

export async function recordAgentFeedback(
	sessionKey: string | undefined,
	feedback: Readonly<Record<string, number>>,
	scope: SessionMemoryScope,
): Promise<number> {
	if (!sessionKey || Object.keys(feedback).length === 0) return 0;
	return writeTelemetry("lineage.sessionFeedback", sessionKey, scope, (header, reader) => ({
		op: "lineage.sessionFeedback",
		payload: { ...header, input: { feedback, reader } },
	}));
}
