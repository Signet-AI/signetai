import type { Principal } from "./principal";

export function organizationReadRequest(method: string, path: string): boolean {
	return (
		["GET", "HEAD"].includes(method) ||
		(method === "POST" &&
			[
				"/api/assistant/chat",
				"/api/knowledge/expand",
				"/api/knowledge/expand/session",
				"/api/graph/impact",
				"/api/sessions/summaries/expand",
				...[
					"memory_head_read",
					"search_entities",
					"get_entity",
					"list_aspect_claims",
					"search_evidence",
					"validate_proposal",
					"zoom_history",
					"attention_list",
				].map((id) => `/api/dream/tools/${id}`),
				"/api/memory/recall",
				"/api/hooks/recall",
				"/api/hook/recall",
				"/api/recall",
				"/api/memory/search",
				"/api/search",
				"/api/sessions/search",
				"/api/sessions/summaries/expand",
			].includes(path))
	);
}
export interface AgentRecord {
	readonly id: string;
	readonly kind: "legacy" | "personal" | "team" | "organization";
	readonly owner_user_id: string | null;
	readonly owner_group_id: string | null;
	readonly archived_at: string | null;
}
export interface OrganizationSettings {
	readonly agentModel: "personal" | "single";
	readonly personalAgentsSelfService: boolean;
	readonly organizationAgentId: string;
	readonly personalAgentId: string | null;
	readonly defaultReadAgentId: string | null;
	readonly agents: readonly AgentRecord[];
}
export interface Forbidden {
	readonly status: 400 | 403 | 404;
	readonly reason: string;
	readonly error: string;
}
export type Result<T, E = Forbidden> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly error: E };
const access = new WeakMap<Principal, OrganizationSettings>();
export function bindPrincipalAccess(p: Principal, settings: OrganizationSettings): void {
	access.set(p, settings);
}
export function principalAccess(p: Principal): OrganizationSettings | undefined {
	return access.get(p);
}
function denied(reason: string, status: 400 | 403 | 404 = 403): Result<never> {
	return { ok: false, error: { status, reason, error: reason.replaceAll("_", " ") } };
}

export function organizationAgentOf(p: Principal): string | null {
	return access.get(p)?.organizationAgentId ?? null;
}
export function canActAs(
	p: Pick<Principal, "kind" | "role" | "credential" | "boundAgentId" | "userId" | "groupIds">,
	agent: AgentRecord,
	organizationAgentId: string | null,
): boolean {
	if (agent.archived_at) return false;
	if (p.kind === "local") return true;
	if (agent.kind === "organization" && agent.id !== organizationAgentId) return p.kind === "user" && p.role === "admin";
	if (p.kind === "legacy" && p.credential.kind === "api_key" && p.boundAgentId === agent.id) return true;
	if (agent.kind === "legacy")
		return p.role === "admin" || (p.credential.kind === "api_key" && p.boundAgentId === agent.id);
	if (p.kind !== "user") return agent.kind === "organization" && p.credential.kind === "api_key";
	if (agent.kind === "organization") return true;
	if (agent.kind === "personal") return agent.owner_user_id === p.userId;
	return agent.owner_group_id !== null && p.groupIds.includes(agent.owner_group_id);
}
export function reconcileAgentSources(sources: readonly (string | undefined)[]): Result<string | undefined> {
	const values = [...new Set(sources.map((s) => s?.trim()).filter((s): s is string => Boolean(s)))];
	if (values.length > 1) return denied("agent_conflict", 400);
	return { ok: true, value: values[0] };
}
function boundTarget(p: Principal, requested: string | undefined): Result<string | undefined> {
	if (p.boundAgentId && requested && p.boundAgentId !== requested) return denied("agent_binding_conflict");
	return { ok: true, value: requested ?? p.boundAgentId ?? undefined };
}
export function resolveWriteAgent(
	p: Principal,
	requested: string | undefined,
	org: OrganizationSettings,
): Result<string> {
	const target = boundTarget(p, requested);
	if (!target.ok) return target;
	if (p.osIdentity && !target.value) return denied("agent_required");
	let id =
		target.value ??
		(org.agentModel === "personal" && p.kind === "user" ? org.personalAgentId : org.organizationAgentId);
	if (!id) return denied("org_policy");
	const agent = org.agents.find((a) => a.id === id);
	if (!agent) return denied("not_found", 404);
	if (!canActAs(p, agent, org.organizationAgentId)) return denied("agent_not_permitted");
	if (agent.kind === "organization" && agent.id !== org.organizationAgentId) {
		if (p.role !== "admin" || requested !== agent.id) return denied("agent_not_permitted");
		return { ok: true, value: agent.id };
	}
	if (org.agentModel === "personal" && agent.kind === "organization" && p.kind === "user") {
		if (!org.personalAgentId) return denied("org_policy");
		id = org.personalAgentId;
		const personal = org.agents.find((a) => a.id === id);
		if (!personal || personal.kind !== "personal" || !canActAs(p, personal, org.organizationAgentId))
			return denied("agent_not_permitted");
	}
	return { ok: true, value: id };
}
export function resolveReadAgent(p: Principal, requested: string | undefined): Result<string> {
	const target = boundTarget(p, requested);
	if (!target.ok) return target;
	const org = access.get(p);
	if (!org) return denied("org_policy");
	if (p.osIdentity && !target.value) return denied("agent_required");
	const id = target.value ?? org.defaultReadAgentId ?? org.organizationAgentId;
	const agent = org.agents.find((a) => a.id === id);
	if (!agent || agent.archived_at) return denied("not_found", 404);
	return { ok: true, value: id };
}
export function checkPrincipalProject(p: Principal, project: string | undefined): Result<undefined> {
	return project && p.allowedProjects && !p.allowedProjects.includes(project)
		? denied("project_not_permitted")
		: { ok: true, value: undefined };
}
