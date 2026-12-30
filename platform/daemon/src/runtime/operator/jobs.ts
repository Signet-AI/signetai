import { attemptAsync } from "@signet/core";
import { logger } from "../logging/logger";
import { randomUUID } from "node:crypto";
import { getDbAccessor, resolveSqliteAgentsDir } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { IdentityError } from "../../auth/organization-store";
import type { Principal } from "../../auth/principal";
import {
	principalAccess,
	canActAs,
	resolveWriteAgent,
	resolveReadAgent,
	reconcileAgentSources,
} from "../../auth/agent-access";
import { resolveReadScope } from "../../recall/scope/read-scope";
import { loadMemoryConfig, type EmbeddingConfig } from "../../config/memory-config";
import { fetchEmbedding } from "../../inference/embeddings/fetch";
import type { UnembeddedRow } from "../../embeddings/index/coverage";

import { operatorInputSchema, type OperatorActor, type OperatorRequest } from "./job-contract";
const runtimeId = randomUUID();
const active = new Set<string>();
const admitted = new Map<string | null, number>();
let admittedTotal = 0;
export async function operatorRequest<T>(request: OperatorRequest): Promise<T> {
	const admissionKey = request.actor?.userId ?? null;
	if (admittedTotal >= 8 || (admitted.get(admissionKey) ?? 0) >= 2) throw new IdentityError(503, "busy");
	admittedTotal++;
	admitted.set(admissionKey, (admitted.get(admissionKey) ?? 0) + 1);
	try {
		return await submitOperatorRequest<T>(request);
	} finally {
		admittedTotal--;
		const remaining = (admitted.get(admissionKey) ?? 1) - 1;
		if (remaining) admitted.set(admissionKey, remaining);
		else admitted.delete(admissionKey);
	}
}
async function submitOperatorRequest<T>(request: OperatorRequest): Promise<T> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	if (!owner) throw new IdentityError(503, "db_owner_unavailable");
	try {
		return await owner.submit<T>(
			{ kind: "operator_job", request: { ...request, runtimeId } },
			{
				operation: `operator.${request.op}`,
				lane: "maintenance",
				workloadClass: "maintenance",
				deadlineMs: request.op === "logs-access" ? 1000 : 5000,
				estimatedWorkUnits: 1000,
			},
		).result;
	} catch (error) {
		if (isDbOwnerUnavailable(error)) throw new IdentityError(503, "busy");
		if (error instanceof DbOwnerError && error.message.startsWith("operator:")) {
			const reason = error.message.slice("operator:".length);
			throw new IdentityError(
				reason === "not_found"
					? 404
					: reason === "capacity"
						? 429
						: [
									"purge_requires_archive",
									"purge_limit",
									"protected_agent",
									"purge_blocked",
									"org_policy",
									"settings_changed",
									"sso_administrator_required",
									"upgrade_revision_conflict",
									"upgrade_inventory_changed",
									"upgrade_owner_unavailable",
									"upgrade_not_confirmed",
									"upgrade_inventory_limit",
								].includes(reason)
							? 409
							: 403,
				reason,
				reason === "not_found"
					? "not found"
					: reason === "permission"
						? "Requires the admin role with permission for this operation and scope"
						: reason === "settings_changed"
							? "The SSO settings changed meanwhile; check them and try again"
							: reason === "sso_administrator_required"
								? "No active administrator is linked to this single sign-on provider yet, so this would lock everyone out. Turn password sign-in on and Require single sign-on off in one change, and make sure that an administrator has a password; if none has, invite one who joins with a password. Then save the provider, let that administrator link their account in Settings > Profile, and make this change again."
								: reason,
			);
		}
		throw error;
	}
}
export function operatorActor(p: Principal): OperatorActor {
	if (!p.userId || (p.credential.kind !== "session" && p.credential.kind !== "api_key"))
		throw new IdentityError(403, "permission");
	return {
		userId: p.userId,
		credentialKind: p.credential.kind,
		credentialId: p.credential.id,
		permissions: [...p.permissions],
		boundAgentId: p.boundAgentId,
		allowedProjects: p.allowedProjects,
	};
}
const starting = new Map<string, number>();
let startingTotal = 0;
export async function startOperatorJob(p: Principal, raw: unknown, headerAgent?: string) {
	const principal = p.userId ?? p.credential.id;
	if (startingTotal >= 8 || (starting.get(principal) ?? 0) >= 2) throw new IdentityError(503, "busy");
	startingTotal++;
	starting.set(principal, (starting.get(principal) ?? 0) + 1);
	try {
		return await startAdmittedOperatorJob(p, raw, headerAgent);
	} catch (error) {
		if (isDbOwnerUnavailable(error)) throw new IdentityError(503, "busy");
		throw error;
	} finally {
		startingTotal--;
		const remaining = (starting.get(principal) ?? 1) - 1;
		if (remaining) starting.set(principal, remaining);
		else starting.delete(principal);
	}
}
async function startAdmittedOperatorJob(p: Principal, raw: unknown, headerAgent?: string) {
	const parsed = operatorInputSchema.parse(raw);
	const reconciled = reconcileAgentSources([parsed.agentId, headerAgent]);
	if (!reconciled.ok) throw new IdentityError(reconciled.error.status, reconciled.error.reason);
	const input = { ...parsed, agentId: reconciled.value };
	if (!p.permissions.has(input.action === "embed.audit" ? "diagnostics" : "admin"))
		throw new IdentityError(
			403,
			"permission",
			input.action === "embed.audit" ? "Requires diagnostics permission" : "Requires the admin role",
		);
	const actor = operatorActor(p);
	const settings = principalAccess(p);
	if (!settings) throw new IdentityError(403, "permission");
	const selected =
		input.action === "embed.audit" ? resolveReadAgent(p, input.agentId) : resolveWriteAgent(p, input.agentId, settings);
	if (!selected.ok) throw new IdentityError(selected.error.status, selected.error.reason, selected.error.error);
	const agent = principalAccess(p)?.agents.find((a) => a.id === selected.value);
	if (!agent || !canActAs(p, agent, settings.organizationAgentId)) throw new IdentityError(403, "agent_not_permitted");
	const scope = await resolveReadScope(
		{ reach: { kind: "own", agentId: selected.value }, projects: p.allowedProjects },
		p,
	);
	const cfg = loadMemoryConfig(resolveSqliteAgentsDir());
	if (active.size >= 2 && input.action === "embed.backfill" && !input.options.dryRun)
		throw new IdentityError(429, "capacity");
	const result = await operatorRequest<{ jobId: string; rows: readonly UnembeddedRow[]; embedding: EmbeddingConfig }>({
		op: "create",
		actor,
		input: { ...input, agentId: selected.value },
		scope,
		pipeline: cfg.pipelineV2,
		embedding: cfg.embedding,
		runtimeId,
	});
	if (input.action === "queue.requeue" && !input.options.dryRun)
		(await import("../../transcripts/capture/worker")).nudgeTranscriptCaptureWorker(getDbAccessor());
	if (result.rows.length) {
		active.add(result.jobId);
		void runBackfill(actor, result.jobId, result.rows, result.embedding).finally(() => active.delete(result.jobId));
	}
	return { jobId: result.jobId };
}
async function runBackfill(
	actor: OperatorActor,
	jobId: string,
	rows: readonly UnembeddedRow[],
	embedding: EmbeddingConfig,
): Promise<void> {
	const signal = AbortSignal.timeout(60_000);
	const completed = await attemptAsync(async () => {
		for (const memory of rows) {
			signal.throwIfAborted();
			await operatorRequest({ op: "admit", actor, jobId, runtimeId, memory });
			const vector = await fetchEmbedding(memory.content, embedding, { signal, timeoutMs: 10_000 });
			if (!vector?.length || vector.length > 8192 || vector.some((n) => !Number.isFinite(n)))
				throw new Error("provider_failed");
			await operatorRequest({ op: "commit", actor, jobId, runtimeId, memory, vector, embedding });
		}
		return true;
	});
	const reason = completed ? null : signal.aborted ? "deadline_exceeded" : "backfill_failed";
	const settled = await attemptAsync(() => operatorRequest({ op: "finish", actor, jobId, runtimeId, error: reason }));
	if (!settled) logger.error("daemon", "Organization operator job settlement failed", undefined, { jobId });
}
