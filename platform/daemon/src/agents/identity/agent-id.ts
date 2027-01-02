import { randomUUID } from "node:crypto";
import type { AgentRosterReadPolicy } from "@signet/core";
import type { ChangedRows } from "@signet/core-binding";
import { registerDbAccessorCloseParticipant } from "../../db/owner/accessor-lifecycle";
import { getDbAccessorPath } from "../../db/owner/accessor";
import type { DbOwnerClient } from "../../db/owner/client";
import { getDbOwner } from "../../db/owner/runtime";
import { ownerReadOne } from "../../db/owner/sql";

export interface AgentScope {
	readonly readPolicy: AgentRosterReadPolicy;
	readonly policyGroup: string | null;
}
export function defaultAgentId(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env.SIGNET_AGENT_ID?.trim();
	return configured && configured.length > 0 ? configured : "default";
}
export function requestedAgentId(body: { agentId?: string; sessionKey?: string }): string | undefined {
	const explicit = body.agentId?.trim();
	if (explicit) return explicit;
	const parts = (body.sessionKey ?? "").split(":");
	if (parts[0] === "agent" && parts[1]?.trim()) return parts[1].trim();
	return undefined;
}

export function resolveAgentId(
	body: { agentId?: string; sessionKey?: string },
	env: NodeJS.ProcessEnv = process.env,
): string {
	return requestedAgentId(body) ?? defaultAgentId(env);
}

export function resolveDaemonAgentId(env: NodeJS.ProcessEnv = process.env): string {
	return defaultAgentId(env);
}

function parseScopeValue(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	return text.length > 0 ? text : null;
}

function parseReadPolicy(value: unknown): AgentRosterReadPolicy {
	const policy = parseScopeValue(value);
	if (policy === "shared" || policy === "group" || policy === "isolated") return policy;
	return "isolated";
}

interface AgentScopeCacheEntry {
	readonly scope: AgentScope;
	readonly expiresAt: number;
}

const AGENT_SCOPE_CACHE_TTL_MS = 30_000;
const agentScopeCache = new Map<string, AgentScopeCacheEntry>();
const agentScopeReads = new Map<string, Promise<AgentScope>>();
let agentScopeGeneration = 0;

const isolatedScope: AgentScope = { readPolicy: "isolated", policyGroup: null };

function normalizedAgentId(agentId: string): string {
	return agentId.trim() || "default";
}
export function invalidateAgentScopeCache(agentId?: string): void {
	agentScopeGeneration += 1;
	if (agentId === undefined) {
		agentScopeCache.clear();
		return;
	}
	agentScopeCache.delete(normalizedAgentId(agentId));
}

registerDbAccessorCloseParticipant({
	name: "agent-scope-cache",
	order: 200,
	close: () => invalidateAgentScopeCache(),
});
interface AgentScopeRow {
	readonly read_policy: unknown;
	readonly policy_group: unknown;
}

async function readAgentScopeRow(owner: DbOwnerClient, id: string): Promise<AgentScopeRow | null> {
	return await ownerReadOne<AgentScopeRow>(owner, "SELECT read_policy, policy_group FROM agents WHERE id = ?", [id], {
		operation: "agent-scope.read",
		lane: "read",
		deadlineMs: 5_000,
		estimatedWorkUnits: 1,
	});
}

export async function getAgentScope(agentId: string): Promise<AgentScope> {
	const id = normalizedAgentId(agentId);
	while (true) {
		const generation = agentScopeGeneration;
		const cached = agentScopeCache.get(id);
		if (cached !== undefined && cached.expiresAt > Date.now()) return cached.scope;

		let read = agentScopeReads.get(id);
		if (read === undefined) {
			read = Promise.resolve()
				.then(async () => {
					const owner = await getDbOwner(getDbAccessorPath());
					const row = await readAgentScopeRow(owner, id);
					if (!row) return isolatedScope;
					return {
						readPolicy: parseReadPolicy(row.read_policy),
						policyGroup: parseScopeValue(row.policy_group),
					};
				})
				.catch(() => isolatedScope)
				.then((scope) => {
					if (generation === agentScopeGeneration) {
						agentScopeCache.set(id, { scope, expiresAt: Date.now() + AGENT_SCOPE_CACHE_TTL_MS });
					}
					return scope;
				});
			agentScopeReads.set(id, read);
		}

		let scope: AgentScope;
		try {
			scope = await read;
		} finally {
			if (agentScopeReads.get(id) === read) agentScopeReads.delete(id);
		}
		if (generation === agentScopeGeneration) return scope;
		if (agentScopeReads.get(id) === read) agentScopeReads.delete(id);
	}
}

export async function isAgentRegistered(agentId: string): Promise<boolean> {
	const owner = await getDbOwner(getDbAccessorPath());
	const row = await readAgentScopeRow(owner, normalizedAgentId(agentId));
	return row !== null;
}

export async function ensureAgentRegistered(agentId: string): Promise<void> {
	const id = agentId.trim();
	if (!id) return;
	const operation = "agent.ensureLegacyRegistration";
	const deadlineMs = 5000;
	try {
		const owner = await getDbOwner(getDbAccessorPath());
		if (await readAgentScopeRow(owner, id)) return;
		const registered = await owner.submit<ChangedRows>(
			{
				kind: "domain",
				ownerKind: "agent_registration",
				command: {
					op: operation,
					payload: {
						requestId: randomUUID(),
						now: new Date().toISOString(),
						deadlineMs,
						actor: { kind: "scheduler" },
						target: { kind: "agent", scope: { agentId: id, project: null, compartmentId: null, sessionKey: null } },
						input: {},
					},
				},
			},
			{ operation, lane: "write", deadlineMs, estimatedWorkUnits: 1 },
		).result;
		if (registered.changed > 0) invalidateAgentScopeCache(id);
	} catch (err) {
		console.warn(
			`[agent-id] Failed to register agent "${id}" (non-fatal):`,
			err instanceof Error ? err.message : String(err),
		);
	}
}
