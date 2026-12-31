import { randomUUID } from "node:crypto";
import type { AgentRemovalResult as NativeRemovalResult, DomainWriteHeader } from "@signet/core-binding";
import { isolationPrincipal, localPrincipal, type Principal } from "../../auth/principal";
import { IdentityError } from "../../auth/organization-store";
import { pruneAgentRosterProjection } from "../../config/runtime-file";
import type { ReadDb } from "../../db/owner/accessor";
import { isDbOwnerUnavailable } from "../../db/owner/client";
import { dbOwnerQuery, getDbOwner } from "../../db/owner/runtime";
import { logger } from "../../runtime/logging/logger";

export async function retiredAgentPurgeTarget(agentId: string): Promise<boolean> {
	const row = await dbOwnerQuery<{ readonly id: string } | null>(
		{
			sql: `SELECT p.agent_id AS id FROM agent_purge_progress p LEFT JOIN org_jobs j ON j.id=p.job_id
			 WHERE p.agent_id=?1 AND p.phase<>'complete' AND (p.job_id='legacy-archive:'||?1
			 OR (j.kind='agent_purge' AND json_extract(j.params_json,'$.agentId')=?1 AND json_extract(j.params_json,'$.rosterAlreadyRemoved')=1))`,
			params: [agentId],
			result: "get",
		},
		{ operation: "agent.retiredPurgeTarget", lane: "read", deadlineMs: 5_000 },
	);
	return Boolean(row);
}

const agentWriteFence = "SELECT agent_id FROM agent_write_fence WHERE agent_id=? LIMIT 1";

export function isAgentWriteFencedInTx(db: Pick<ReadDb, "prepare">, agentId: string): boolean {
	return !agentId || Boolean(db.prepare(agentWriteFence).get(agentId));
}

export async function isAgentWriteFenced(agentId: string): Promise<boolean> {
	if (!agentId) return true;
	const row = await dbOwnerQuery<{ readonly agent_id: string } | null>(
		{ sql: agentWriteFence, params: [agentId], result: "get" },
		{ operation: "agent.writeFence", lane: "read", deadlineMs: 5_000 },
	);
	return Boolean(row);
}

export async function isAgentKnownFenced(agentId: string): Promise<boolean> {
	const [outcome] = await Promise.allSettled([isAgentWriteFenced(agentId)]);
	if (outcome.status === "fulfilled") return outcome.value;
	const error: unknown = outcome.reason;
	if (!isDbOwnerUnavailable(error) || error.code === "STALE_EPOCH") throw error;
	logger.warn("hooks", "Agent removal state unavailable; the database still refuses writes for a removed agent", {
		agentId,
		error: error.message,
	});
	return false;
}

export function isAgentWriteFenceError(error: unknown): boolean {
	return error instanceof Error && error.message.includes("agent_write_fenced");
}

export function agentScope(agentId: string) {
	return { agentId, project: null, compartmentId: null, sessionKey: null };
}

export function agentLifecycleHeader(p: Principal, agentId: string, deadlineMs = 5_000): DomainWriteHeader {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		deadlineMs,
		actor: { kind: "principal", principal: isolationPrincipal(p) },
		target: { kind: "agent", scope: agentScope(agentId) },
	};
}

export async function removeFromRosterFile(workspace: string, name: string): Promise<void> {
	const [outcome] = await Promise.allSettled([pruneAgentRosterProjection(workspace, [name])]);
	if (outcome.status === "rejected")
		logger.warn("api", "Could not take a removed agent out of agent.yaml", { name, error: String(outcome.reason) });
}

interface ArchiveRun {
	readonly first: Promise<NativeRemovalResult>;
	readonly complete: Promise<NativeRemovalResult>;
}

function archiveResponse(run: ArchiveRun, respondAsync: boolean) {
	return respondAsync
		? run.first.then((result) => (result.status === "in_progress" ? result : run.complete))
		: run.complete;
}

const archives = new Map<string, ArchiveRun>();

const ARCHIVE_ADMISSION_WAIT_MS = 60_000;
const ARCHIVE_STALL_LIMIT_MS = 30 * 60_000;
const ARCHIVE_RETRY_MAX_MS = 5_000;
const OWNER_LOST_CODES: ReadonlySet<string> = new Set([
	"STALE_EPOCH",
	"DB_OWNER_CLOSED",
	"DB_OWNER_WRITES_BLOCKED",
	"DB_OWNER_WORK_BUDGET",
	"DB_OWNER_MIGRATION_STALLED",
]);

async function outlastOwnerOutage<Result>(
	run: (retried: boolean) => Promise<Result>,
	limitMs: number,
	shouldStop: () => boolean,
): Promise<Result> {
	const deadline = Date.now() + limitMs;
	for (let delay = 250, retried = false; ; delay = Math.min(delay * 2, ARCHIVE_RETRY_MAX_MS), retried = true) {
		const [outcome] = await Promise.allSettled([run(retried)]);
		if (outcome.status === "fulfilled") return outcome.value;
		const error: unknown = outcome.reason;
		if (
			!isDbOwnerUnavailable(error) ||
			OWNER_LOST_CODES.has(String(error.code)) ||
			shouldStop() ||
			Date.now() + delay >= deadline
		)
			throw error;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
}

async function archiveCheckpoint(agentId: string): Promise<"pending" | "complete" | null> {
	const row = await dbOwnerQuery<{ readonly cursor: string | null } | null>(
		{
			sql: "SELECT cursor FROM agent_purge_progress WHERE agent_id=?1 AND job_id='legacy-archive:'||?1",
			params: [agentId],
			result: "get",
		},
		{ operation: "agent.archiveStatus", lane: "read", deadlineMs: 5_000 },
	);
	if (!row) return null;
	return row.cursor === null ? "complete" : "pending";
}

export async function readAgentArchive(agentId: string): Promise<"running" | "paused" | "complete" | null> {
	if (archives.has(agentId)) return "running";
	const checkpoint = await archiveCheckpoint(agentId);
	if (archives.has(agentId)) return "running";
	return checkpoint === "pending" ? "paused" : checkpoint;
}

export async function archiveAndRemoveAgent(
	p: Principal,
	agentId: string,
	name: string,
	workspace: string,
	respondAsync: boolean,
	shouldStop: () => boolean = () => false,
): Promise<NativeRemovalResult> {
	const active = archives.get(agentId);
	if (active) return archiveResponse(active, respondAsync);
	if (archives.size >= 8) throw new IdentityError(429, "capacity", "Too many agent archives are running");
	const op = "agent.archiveAndRemove";
	const step = async (retried: boolean): Promise<NativeRemovalResult> => {
		const header = agentLifecycleHeader(p, agentId);
		const result = await (await getDbOwner()).submit<NativeRemovalResult>(
			{
				kind: "domain",
				ownerKind: "agent_remove",
				command: { op, payload: { ...header, input: { changedBy: "agents-api" } } },
			},
			{ operation: op, lane: "maintenance", deadlineMs: header.deadlineMs },
		).result;
		if (!retried || result.status !== "not_found") return result;
		return (await archiveCheckpoint(agentId)) === "complete" ? { status: "removed", mode: "archive" } : result;
	};
	const first = outlastOwnerOutage(step, ARCHIVE_ADMISSION_WAIT_MS, shouldStop);
	const complete = first
		.then(async (initial) => {
			if (initial.status === "not_found") return initial;
			await removeFromRosterFile(workspace, name);
			let result = initial;
			while (result.status === "in_progress" && !shouldStop())
				result = await outlastOwnerOutage(step, ARCHIVE_STALL_LIMIT_MS, shouldStop);
			return result;
		})
		.finally(() => archives.delete(agentId));
	const run = { first, complete };
	archives.set(agentId, run);
	void Promise.allSettled([complete]).then(([outcome]) => {
		if (outcome.status === "rejected")
			logger.warn("api", "Agent archive did not finish", { agentId, error: String(outcome.reason) });
	});
	return archiveResponse(run, respondAsync);
}

export async function resumeAgentArchives(workspace: string, shouldStop: () => boolean): Promise<void> {
	let after = "";
	while (!shouldStop()) {
		const pending = await outlastOwnerOutage(
			() =>
				dbOwnerQuery<readonly { readonly id: string; readonly name: string }[]>(
					{
						sql: `SELECT a.id, a.name FROM agent_purge_progress p JOIN agents a ON a.id=p.agent_id
						 WHERE p.agent_id>? AND p.job_id='legacy-archive:'||p.agent_id AND p.cursor IS NOT NULL
						 ORDER BY p.agent_id LIMIT 32`,
						params: [after],
						result: "all",
					},
					{ operation: "agent.pendingArchives", lane: "read", deadlineMs: 5_000 },
				),
			ARCHIVE_STALL_LIMIT_MS,
			shouldStop,
		);
		if (pending.length === 0) return;
		for (const { id, name } of pending) {
			if (shouldStop()) return;
			after = id;
			const [outcome] = await Promise.allSettled([
				archiveAndRemoveAgent(localPrincipal(), id, name, workspace, false, shouldStop),
			]);
			if (outcome.status === "rejected")
				logger.warn("startup-recovery", "Could not resume agent archive", {
					agentId: id,
					error: String(outcome.reason),
				});
		}
	}
}
