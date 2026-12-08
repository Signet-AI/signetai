import { EVERYONE_TEAM_ID, type OrganizationRole } from "./organization";

export interface PermissionCopy {
	readonly label: string;
	readonly detail: string;
}

const PERMISSION_COPY: Readonly<Record<string, PermissionCopy>> = {
	recall: { label: "Read memories", detail: "Search and read memories through the agents they can use." },
	remember: { label: "Save memories", detail: "Write new memories and sessions through those agents." },
	modify: { label: "Edit memories", detail: "Change memories that are already saved." },
	forget: { label: "Forget memories", detail: "Delete memories so recall no longer finds them." },
	recover: { label: "Restore memories", detail: "Bring back memories that were forgotten." },
	documents: { label: "Add documents", detail: "Import files and documents as evidence." },
	connectors: { label: "Connect tools", detail: "Set up harness connectors for this instance." },
	diagnostics: { label: "See diagnostics", detail: "Read logs and instance health." },
	analytics: { label: "See usage", detail: "Read usage and pipeline analytics." },
	admin: { label: "Administer", detail: "Manage people, teams, agents, keys and settings." },
	audit: { label: "Read the audit log", detail: "See who did what, and check anyone's access." },
	classify: { label: "Classify", detail: "Apply classifications that limit who can read material." },
};

export function permissionCopy(permission: string): PermissionCopy {
	return PERMISSION_COPY[permission] ?? { label: permission, detail: "Granted by the daemon." };
}

export const ROLE_COPY: Readonly<Record<OrganizationRole, string>> = {
	admin: "Manages people, teams, agents, keys and settings, and uses agents like a member.",
	operator: "Keeps the instance running: connectors, logs and health. Uses agents like a member.",
	member: "Saves, reads, edits and forgets memories through the agents they can use.",
	readonly: "Searches and reads memories through the agents they can use. Cannot change anything.",
};

export const COMPLIANCE_COPY = "Compliance adds classify and audit. It never opens material outside an audience.";

export function roleCopy(role: string): string {
	return role in ROLE_COPY ? ROLE_COPY[role as OrganizationRole] : "A role defined by the daemon.";
}

export function memoryAbility(permissions: readonly string[]): string {
	const write = ["remember", "modify", "forget"].some((permission) => permissions.includes(permission));
	if (write && permissions.includes("recall")) return "Can read and write";
	if (permissions.includes("recall")) return "Can read";
	if (write) return "Can write";
	return "No memory access";
}

export type AgentRule = "everyone" | "owner" | "team" | "administrators" | "nobody";

export interface AgentAccessPerson {
	readonly userId: string;
	readonly username: string;
	readonly displayName: string;
	readonly role: string;
	readonly via: "organization" | "owner" | "team" | "administrator";
	readonly team?: { readonly id: string; readonly name: string };
	readonly teamRole?: string | null;
	readonly permissions: readonly string[];
}

export interface AgentAccess {
	readonly agent: {
		readonly id: string;
		readonly name: string;
		readonly kind: "legacy" | "personal" | "team" | "organization";
		readonly archivedAt: string | null;
		readonly organization: boolean;
		readonly ownerUserId: string | null;
		readonly ownerName: string | null;
		readonly ownerGroupId: string | null;
	};
	readonly rule: AgentRule;
	readonly team: { readonly id: string; readonly name: string; readonly managedBy: string } | null;
	readonly people: readonly AgentAccessPerson[];
	readonly classifications: readonly { readonly id: string; readonly name: string }[];
}

export interface AccessExplanation {
	readonly allowed: boolean;
	readonly reason: string;
	readonly summary: string;
	readonly team: { readonly id: string; readonly name: string } | null;
	readonly permissions: readonly string[];
}

export function ruleSentence(access: AgentAccess, organizationName: string): string {
	switch (access.rule) {
		case "everyone":
			return `Everyone in ${organizationName} can use this agent. It needs no team.`;
		case "owner":
			return `Only ${access.agent.ownerName ?? "its owner"} can use this personal agent. Transfer it to a team to share it.`;
		case "team":
			if (access.team?.id === EVERYONE_TEAM_ID)
				return `Every active person in ${organizationName} can use this agent, including people who join later.`;
			return access.team
				? `Everyone in ${access.team.name} can use this agent. Add someone to ${access.team.name} to give them access.`
				: "This team agent has no team, so nobody can use it. Transfer it to a team.";
		case "administrators":
			return "Only administrators can use this agent, and only when they name it explicitly.";
		default:
			return "This agent is archived. Nobody can use it.";
	}
}

export function viaLabel(person: AgentAccessPerson, organizationName: string): string {
	if (person.via === "organization") return `Everyone in ${organizationName}`;
	if (person.via === "owner") return "Owner";
	if (person.via === "administrator") return "Administrator";
	const role = person.teamRole === "owner" ? " (team owner)" : "";
	return person.team ? `Through ${person.team.name}${role}` : "Through the team";
}

export interface ActAsRow {
	readonly agentId: string;
	readonly kind: string;
	readonly why: string;
	readonly team?: { readonly id: string; readonly name: string };
}

export function actAsReason(row: ActAsRow, organizationName: string): string {
	if (row.why === "active user") return `Everyone in ${organizationName} can use it`;
	if (row.why === "personal owner") return "Their personal agent";
	if (row.why === "group membership" && row.team?.id === EVERYONE_TEAM_ID)
		return `Everyone in ${organizationName} can use it`;
	if (row.why === "group membership") return row.team ? `Because they are in ${row.team.name}` : "Through its team";
	if (row.why === "administrator") return "Because they are an administrator";
	return "Granted by the daemon";
}
