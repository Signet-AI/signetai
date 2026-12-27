export type OrganizationRole = "admin" | "operator" | "member" | "readonly";
export const ORGANIZATION_ROLES: readonly OrganizationRole[] = ["admin", "operator", "member", "readonly"];
export const ORGANIZATION_PERMISSIONS = [
	"remember",
	"recall",
	"modify",
	"forget",
	"recover",
	"documents",
	"connectors",
	"diagnostics",
	"analytics",
	"admin",
	"audit",
	"classify",
] as const;

export function rolePermissions(role: OrganizationRole): readonly string[] {
	const member = ["remember", "recall", "modify", "forget", "recover", "documents"];
	if (role === "readonly") return ["recall"];
	if (role === "member") return member;
	const operator = [...member, "connectors", "diagnostics", "analytics"];
	return role === "operator" ? operator : [...operator, "admin", "audit"];
}

export interface OrganizationUser {
	readonly id: string;
	readonly username: string;
	readonly displayName: string;
	readonly email: string | null;
	readonly role: OrganizationRole;
	readonly compliance: boolean;
	readonly status: "active" | "deactivated";
	readonly lastActiveAt?: string | null;
}
export interface OrganizationUserRow {
	readonly id: string;
	readonly username: string;
	readonly display_name: string;
	readonly email: string | null;
	readonly role: OrganizationRole;
	readonly compliance: number;
	readonly status: "active" | "deactivated";
	readonly last_active_at: string | null;
}
export function organizationUser(row: OrganizationUserRow): OrganizationUser {
	return {
		id: row.id,
		username: row.username,
		displayName: row.display_name,
		email: row.email,
		role: row.role,
		compliance: Boolean(row.compliance),
		status: row.status,
		lastActiveAt: row.last_active_at,
	};
}
export const EVERYONE_TEAM_ID = "everyone";
export interface OrganizationGroup {
	readonly id: string;
	readonly name: string;
	readonly description: string | null;
	readonly managed_by: "signet" | "idp";
	readonly idp_group?: string | null;
	readonly builtIn?: "everyone";
}
export interface OrganizationMember {
	readonly id: string;
	readonly username: string;
	readonly display_name: string;
	readonly role: "owner" | "member";
	readonly managed_by: "signet" | "idp";
}
export interface OrganizationAgent {
	readonly id: string;
	readonly name: string;
	readonly kind: "legacy" | "personal" | "team" | "organization";
	readonly ownerUserId: string | null;
	readonly ownerGroupId: string | null;
	readonly archivedAt: string | null;
	readonly canActAs: boolean;
	readonly usedBy?: "everyone" | "owner" | "team" | "administrators";
}
export function isEveryoneAgent(agent: { readonly kind: string; readonly ownerGroupId: string | null }): boolean {
	return agent.kind === "team" && agent.ownerGroupId === EVERYONE_TEAM_ID;
}
export interface OffboardingPlan {
	readonly userId: string;
	readonly mode: "keep" | "transfer" | "purge";
	readonly transferTo: string | null;
	readonly counts: Readonly<Record<string, number>>;
	readonly truncatedCounts?: readonly string[];
	readonly ownedAgentsTruncated?: boolean;
	readonly ownedAgents?: readonly {
		readonly id: string;
		readonly name: string;
		readonly kind: string;
		readonly transferTo: { readonly userId: string; readonly displayName: string } | null;
	}[];
}
export function offboardingRequest(plan: OffboardingPlan | null, name: string, typed: string) {
	if (!plan || name !== typed) return null;
	return { mode: plan.mode, ...(plan.transferTo ? { transferTo: plan.transferTo } : {}), dryRun: false };
}
export function terminalJob(status: string): boolean {
	return status === "complete" || status === "incomplete" || status === "failed" || status === "cancelled";
}
export interface OrganizationJob {
	readonly id: string;
	readonly kind: string;
	readonly status: "pending" | "running" | "complete" | "incomplete" | "failed" | "cancelled";
	readonly progress_json: string | null;
	readonly error: string | null;
}
export interface ClassificationJob extends OrganizationJob {
	readonly created_at: string;
	readonly classification_id: string | null;
	readonly target_kind: string | null;
	readonly target_id: string | null;
}
export interface ClassificationPrincipal {
	readonly displayName?: string;
	readonly kind: "user" | "group";
	readonly id: string;
}
export interface OrganizationClassification {
	readonly id: string;
	readonly name: string;
	readonly color: string | null;
	readonly description: string | null;
	readonly archived_at: string | null;
	readonly audience?: readonly ClassificationPrincipal[];
	readonly appliers?: readonly ClassificationPrincipal[];
}
export interface ClassificationTarget {
	readonly kind: "memory" | "session" | "source" | "agent";
	readonly id: string;
	readonly agentId: string;
}
export interface OrganizationKey {
	readonly id: string;
	readonly name: string;
	readonly prefix: string;
	readonly user_id: string | null;
	readonly device_id: string | null;
	readonly agent_id: string | null;
	readonly harness: string | null;
	readonly last_used_at: string | null;
	readonly expires_at: string | null;
	readonly revoked_at: string | null;
}
export interface OrganizationSettings {
	readonly name: string;
	readonly agentModel?: "personal" | "single";
	readonly personalAgentsSelfService?: boolean;
	readonly passwordLogin: boolean;
	readonly requireSso: boolean;
	readonly sessionTtlSeconds: number;
	readonly connectorKeyTtlSeconds: number;
	readonly auditRetentionDays: number;
	readonly publicUrl: string | null;
	readonly oidc: {
		readonly issuer: string;
		readonly clientId: string;
		readonly clientSecretRef?: string;
		readonly scopes?: readonly string[];
		readonly groupClaim?: string;
		readonly groupMap?: Readonly<Record<string, string>>;
		readonly allowedDomains: readonly string[];
	} | null;
}

export function classificationImpact(kind: ClassificationTarget["kind"], evidence: number, derived: number): string {
	const noun = kind === "memory" ? (evidence === 1 ? "memory" : "memories") : evidence === 1 ? "item" : "items";
	return `This will classify ${evidence} ${noun} and ${derived} ${derived === 1 ? "item" : "items"} derived from ${evidence === 1 ? "it" : "them"}.`;
}
