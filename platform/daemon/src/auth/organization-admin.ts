import type { AgentArchive } from "@signet/core-binding";
import { invalidateAgentScopeCache } from "../agents/identity/agent-id";
import { agentLifecycleHeader } from "../agents/identity/removal";
import { getDbOwner } from "../db/owner/runtime";
import { classifyCoreIsolationError } from "./write-destination";
import { readableCompartments } from "../recall/scope/read-scope";
import { AuthRateLimiter } from "./rate-limiter";
import { cancelInviteEmailStatement } from "./organization-email";
import { oidcSchema, settingsSchema } from "./organization-settings-contract";
import { operatorActor, operatorRequest } from "../runtime/operator/jobs";
import { EVERYONE_GROUP_ID, attempt, attemptAsync } from "@signet/core";
import { z } from "zod";
import { userLookupInput } from "./user-lookup-contract";
import { readableClassificationsFor } from "../memory/classifications/classifications";
import { type ReadScope, resolveReadScope } from "../recall/scope/read-scope";
import { authoredMaterial, runOffboardPurge } from "./organization-purge";
import { dbOwnerOrganizationPurgePlan } from "../db/owner/runtime";
import type { DbOwnerStatement } from "../db/owner/protocol";
import { logger } from "../runtime/logging/logger";
import { type AgentRecord, canActAs, organizationAgentOf } from "./agent-access";
import {
	requireAuthority,
	requireGroupOwnerOrAdmin,
	requireAdmin,
	requireAudit,
	whoami,
} from "./organization-operations";
import {
	auditStatement,
	IdentityError,
	id,
	lastLinkedAdministratorSql,
	organizationQuery,
	organizationWrite,
	readOrganization,
	readUser,
	requireOtherLinkedAdministrator,
	requireVisibleAgent,
	statement,
	type UserRow,
	userPrincipal,
	userView,
	visibleAgentSql,
	voidPasswordResetStatements,
} from "./organization-store";
import type { Principal } from "./principal";
import { rolePermissions } from "./principal";

const text = z.string().trim().min(1).max(128);
const lookupLimiter = new AuthRateLimiter(60_000, 30);
export async function lookupUsers(p: Principal, input: unknown) {
	if (!(p.permissions.has("admin") || (p.compliance && p.permissions.has("classify"))))
		throw new IdentityError(403, "permission", "Requires admin or compliance access");
	if (p.boundAgentId !== null) throw new IdentityError(403, "agent_not_permitted");
	if (p.allowedProjects !== null) throw new IdentityError(403, "project_not_permitted");
	const data = userLookupInput.parse(input);
	const principalId = p.userId ?? `${p.credential.kind}:${p.credential.id}`;
	if (!lookupLimiter.check(principalId).allowed) throw new IdentityError(429, "rate_limit");
	lookupLimiter.record(principalId);
	const pattern = `%${data.q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
	const rows = await organizationQuery<readonly { id: string; displayName: string; email: string | null }[]>(
		statement(
			"SELECT id,display_name AS displayName,email FROM users WHERE status='active' AND (? IS NULL OR id>?) AND (display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\') ORDER BY id LIMIT ?",
			[data.cursor ?? null, data.cursor ?? null, pattern, pattern, data.limit + 1],
			"all",
		),
	);
	const users = rows.slice(0, data.limit);
	await organizationWrite([auditStatement(p, "user.lookup", "user", null, { count: users.length })]);
	return { users, nextCursor: rows.length > data.limit ? (users.at(-1)?.id ?? null) : null };
}
export async function invites(p: Principal) {
	requireAdmin(p);
	return {
		invites: await organizationQuery(
			statement(
				"SELECT i.id,i.email,i.role,i.group_ids_json,i.created_by,i.created_at,i.expires_at,i.used_at,i.used_by,o.status AS email_status,o.last_error AS email_error,o.sent_at AS email_sent_at,o.attempts AS email_attempts FROM user_invites i LEFT JOIN email_outbox o ON o.id=(SELECT id FROM email_outbox WHERE ref_id=i.id AND kind='invite' ORDER BY created_at DESC LIMIT 1) ORDER BY i.created_at DESC LIMIT 1000",
				[],
				"all",
			),
		),
	};
}
export async function deleteInvite(p: Principal, inviteId: string) {
	requireAdmin(p);
	await organizationWrite([
		statement("DELETE FROM user_invites WHERE id = ?", [inviteId]),
		cancelInviteEmailStatement(inviteId),
		auditStatement(p, "invite.deleted", "invite", inviteId),
	]);
	return { ok: true };
}
interface GroupRow {
	id: string;
	name: string;
	description: string | null;
	managed_by: "signet" | "idp";
}
function everyoneTeam(): IdentityError {
	return new IdentityError(
		409,
		"everyone_team",
		"Everyone always includes every active person. Invite or offboard people to change it",
	);
}
function requireOrdinaryTeamName(name: string | undefined): void {
	if (name?.trim().toLowerCase() === "everyone") throw everyoneTeam();
}
function builtIn(row: GroupRow) {
	return row.id === EVERYONE_GROUP_ID ? { ...row, builtIn: "everyone" as const } : row;
}
export async function groups(_p: Principal) {
	const rows = await organizationQuery<GroupRow[]>(
		statement(
			"SELECT * FROM groups ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END,name LIMIT 1000",
			[EVERYONE_GROUP_ID],
			"all",
		),
	);
	return { groups: rows.map(builtIn) };
}
function findGroup(groupId: string): Promise<GroupRow | null> {
	return organizationQuery<GroupRow | null>(statement("SELECT * FROM groups WHERE id = ?", [groupId], "get"));
}
async function readGroup(groupId: string): Promise<GroupRow> {
	const row = await findGroup(groupId);
	if (!row) throw new IdentityError(404, "not_found");
	return row;
}
export async function group(p: Principal, groupId: string) {
	const admin = p.role === "admin" && p.permissions.has("admin");
	const row = await findGroup(groupId);
	const members = row
		? await organizationQuery<readonly { id: string }[]>(
				statement(
					"SELECT u.id,u.username,u.display_name,m.role,m.managed_by FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY u.username LIMIT 1000",
					[groupId],
					"all",
				),
			)
		: [];
	if (!row || !(admin || members.some((member) => member.id === p.userId))) throw new IdentityError(404, "not_found");
	if (row.id === EVERYONE_GROUP_ID && !admin) return builtIn(row);
	return { ...builtIn(row), members };
}
export async function createGroup(p: Principal, input: unknown) {
	requireAdmin(p);
	const data = z.object({ name: text, description: z.string().max(2048).optional() }).parse(input);
	requireOrdinaryTeamName(data.name);
	const groupId = id("grp"),
		now = new Date().toISOString();
	await organizationWrite([
		statement("INSERT INTO groups (id,name,description,created_at,updated_at) VALUES (?,?,?,?,?)", [
			groupId,
			data.name,
			data.description ?? null,
			now,
			now,
		]),
		auditStatement(p, "group.created", "group", groupId),
	]);
	return group(p, groupId);
}
export async function changeGroup(p: Principal, groupId: string, input: unknown | null) {
	requireAdmin(p);
	const row = await readGroup(groupId);
	if (row.id === EVERYONE_GROUP_ID) throw everyoneTeam();
	if (row.managed_by === "idp") throw new IdentityError(409, "managed_by_idp");
	let writes: DbOwnerStatement[];
	if (input === null)
		writes = [
			statement("DELETE FROM group_members WHERE group_id = ?", [groupId]),
			statement("DELETE FROM groups WHERE id = ?", [groupId]),
		];
	else {
		const data = z.object({ name: text.optional(), description: z.string().max(2048).optional() }).parse(input);
		requireOrdinaryTeamName(data.name);
		writes = [
			statement(
				"UPDATE groups SET name = COALESCE(?,name),description = COALESCE(?,description),updated_at = ? WHERE id = ?",
				[data.name ?? null, data.description ?? null, new Date().toISOString(), groupId],
			),
		];
	}
	await organizationWrite([
		...writes,
		auditStatement(p, input === null ? "group.deleted" : "group.updated", "group", groupId),
	]);
	return { ok: true };
}
export async function groupMember(p: Principal, groupId: string, userId: string, input: unknown | null) {
	const row = await readGroup(groupId);
	if (row.id === EVERYONE_GROUP_ID) throw everyoneTeam();
	if (row.managed_by === "idp") throw new IdentityError(409, "managed_by_idp");
	await requireGroupOwnerOrAdmin(
		p,
		groupId,
		`Ask a team owner (${Array.from(row.name, (character) => (character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ? " " : character)).join("")})`,
	);
	if (!(await readUser(userId))) throw new IdentityError(404, "not_found");
	const role = input === null ? null : z.object({ role: z.enum(["owner", "member"]) }).parse(input).role;
	const current = await organizationQuery<{ role: string; owners: number } | null>(
		statement(
			"SELECT m.role,(SELECT COUNT(*) FROM group_members o WHERE o.group_id=m.group_id AND o.role='owner') AS owners FROM group_members m WHERE m.group_id=? AND m.user_id=?",
			[groupId, userId],
			"get",
		),
	);
	const leavesOwner = current?.role === "owner" && role !== "owner";
	const lastOwner = new IdentityError(
		409,
		"last_owner",
		`${row.name} needs at least one owner. Make someone else an owner of ${row.name} first, or delete the team`,
	);
	if (leavesOwner && (current?.owners ?? 0) <= 1) throw lastOwner;
	const keepsAnOwner =
		"(role<>'owner' OR (SELECT COUNT(*) FROM group_members o WHERE o.group_id=? AND o.role='owner')>1)";
	const write: DbOwnerStatement =
		role === null
			? statement(`DELETE FROM group_members WHERE group_id = ? AND user_id = ? AND ${keepsAnOwner}`, [
					groupId,
					userId,
					groupId,
				])
			: statement(
					`INSERT INTO group_members (group_id,user_id,role,created_at) VALUES (?,?,?,?) ON CONFLICT(group_id,user_id) DO UPDATE SET role = excluded.role WHERE excluded.role='owner' OR ${keepsAnOwner}`,
					[groupId, userId, role, new Date().toISOString(), groupId],
				);
	await organizationWrite(
		[
			leavesOwner ? { ...write, requireChanges: true } : write,
			auditStatement(p, "group.membership_updated", "group", groupId, { userId }),
		],
		409,
	).catch((error: unknown) => {
		throw error instanceof IdentityError && error.status === 409 ? lastOwner : error;
	});
	return { ok: true };
}
interface NamedAgent extends AgentRecord {
	name: string;
}
export async function agents(p: Principal) {
	const visible = visibleAgentSql(p);
	const rows = await organizationQuery<NamedAgent[]>(
		statement(`SELECT a.* FROM agents a WHERE ${visible.sql} ORDER BY name LIMIT 1000`, visible.args, "all"),
	);
	const organizationAgentId = (await readOrganization()).organization_agent_id;
	return {
		agents: rows.map((a) => ({
			id: a.id,
			name: a.kind === "organization" && a.id !== organizationAgentId ? `${a.name} (imported)` : a.name,
			kind: a.kind,
			ownerUserId: a.owner_user_id,
			ownerGroupId: a.owner_group_id,
			archivedAt: a.archived_at,
			canActAs: canActAs(p, a, organizationAgentId),
			usedBy: usedBy(a, organizationAgentId),
		})),
	};
}
export async function createAgent(p: Principal, input: unknown) {
	if (p.role === "admin") requireAdmin(p);
	else requireAuthority(p, "modify");
	if (p.boundAgentId || p.allowedProjects) throw new IdentityError(403, "permission");
	const data = z
		.object({
			name: text,
			kind: z.enum(["personal", "team"]),
			ownerGroupId: text.optional(),
			newTeam: z
				.object({ name: text, description: z.string().max(2048).optional() })
				.strict()
				.optional(),
		})
		.parse(input);
	if (data.newTeam && (data.kind !== "team" || data.ownerGroupId))
		throw new IdentityError(400, "invalid_request", "Choose an existing team or a new team, not both");
	if (data.kind === "team" && !data.ownerGroupId && !data.newTeam)
		throw new IdentityError(400, "team_required", "A team agent needs a team");
	if (data.newTeam) requireAdmin(p);
	requireOrdinaryTeamName(data.newTeam?.name);
	const org = await readOrganization();
	if (data.kind === "personal" && !org.personal_agents_self_service) throw new IdentityError(403, "org_policy");
	if (data.kind === "team" && data.ownerGroupId) await requireGroupOwnerOrAdmin(p, data.ownerGroupId);
	if (data.ownerGroupId) await readGroup(data.ownerGroupId);
	const agentId = `agent-${crypto.randomUUID().replaceAll("-", "")}`,
		groupId = data.newTeam ? id("grp") : (data.ownerGroupId ?? null),
		now = new Date().toISOString();
	await organizationWrite([
		...(data.newTeam
			? [
					statement("INSERT INTO groups (id,name,description,created_at,updated_at) VALUES (?,?,?,?,?)", [
						groupId,
						data.newTeam.name,
						data.newTeam.description ?? null,
						now,
						now,
					]),
					auditStatement(p, "group.created", "group", groupId),
				]
			: []),
		statement(
			"INSERT INTO agents (id,name,kind,read_policy,owner_user_id,owner_group_id,created_at,updated_at) VALUES (?,?,?,'isolated',?,?,?,?)",
			[agentId, data.name, data.kind, data.kind === "personal" ? p.userId : null, groupId, now, now],
		),
		auditStatement(p, "agent.created", "agent", agentId),
	]);
	return data.newTeam ? { agentId, groupId } : { agentId };
}
export async function updateAgent(p: Principal, agentId: string, input: unknown) {
	const data = z
		.object({
			name: text.optional(),
			ownerUserId: text.optional(),
			ownerGroupId: text.optional(),
			archived: z.boolean().optional(),
		})
		.strict()
		.parse(input);
	if (p.boundAgentId && p.boundAgentId !== agentId) throw new IdentityError(403, "agent_binding_conflict");
	if (p.role === "admin") requireAdmin(p);
	else {
		const owned = await organizationQuery<AgentRecord | null>(
			statement("SELECT id,kind,owner_user_id,owner_group_id,archived_at FROM agents WHERE id=?", [agentId], "get"),
		);
		if (
			!p.permissions.has("modify") ||
			!data.name ||
			Object.keys(data).some((key) => key !== "name") ||
			owned?.kind !== "personal" ||
			owned.owner_user_id !== p.userId ||
			owned.archived_at
		)
			throw new IdentityError(403, "not_owner", "Only the owner can rename a personal agent");
	}
	if (data.ownerUserId && data.ownerGroupId) throw new IdentityError(400, "invalid_transfer");
	if (
		agentId === (await readOrganization()).organization_agent_id &&
		(data.archived || data.ownerUserId || data.ownerGroupId)
	)
		throw new IdentityError(403, "org_policy");
	if (data.ownerUserId) await activeTarget(data.ownerUserId);
	if (data.ownerGroupId) await readGroup(data.ownerGroupId);
	if (data.archived !== undefined) {
		const op = "agent.setArchived";
		const header = agentLifecycleHeader(p, agentId);
		const { archived, ...changes } = data;
		try {
			await (await getDbOwner()).submit<AgentArchive>(
				{
					kind: "domain",
					ownerKind: "agent_remove",
					command: { op, payload: { ...header, input: { archived, ...changes } } },
				},
				{ operation: op, lane: "write", deadlineMs: header.deadlineMs },
			).result;
		} catch (error) {
			throw classifyCoreIsolationError(error) ?? error;
		}
		invalidateAgentScopeCache(agentId);
		return { ok: true };
	}
	const transfer =
		data.ownerUserId || data.ownerGroupId
			? [
					statement("UPDATE agents SET kind=?,owner_user_id=?,owner_group_id=? WHERE id=?", [
						data.ownerUserId ? "personal" : "team",
						data.ownerUserId ?? null,
						data.ownerGroupId ?? null,
						agentId,
					]),
				]
			: [];
	await organizationWrite([
		...transfer,
		{
			...statement(
				"UPDATE agents SET name = COALESCE(?,name),owner_user_id = COALESCE(?,owner_user_id),owner_group_id = COALESCE(?,owner_group_id),updated_at = ? WHERE id = ?",
				[data.name ?? null, data.ownerUserId ?? null, data.ownerGroupId ?? null, new Date().toISOString(), agentId],
			),
			requireChanges: true,
		},
		auditStatement(p, "agent.updated", "agent", agentId),
	]);
	return { ok: true };
}
export async function legacyAgents(p: Principal) {
	requireAdmin(p);
	const visible = visibleAgentSql(p);
	return {
		agents: await organizationQuery(
			statement(
				`SELECT id,name FROM agents a WHERE kind = 'legacy' AND ${visible.sql} ORDER BY name LIMIT 1000`,
				visible.args,
				"all",
			),
		),
	};
}
export async function mapAgent(p: Principal, agentId: string, input: unknown) {
	requireAdmin(p);
	const data = z
		.object({
			kind: z.enum(["personal", "team", "organization"]),
			ownerUserId: text.optional(),
			ownerGroupId: text.optional(),
		})
		.strict()
		.parse(input);
	if (data.kind === "organization" && agentId !== (await readOrganization()).organization_agent_id)
		throw new IdentityError(403, "org_policy");
	const { upgradeMappingSchema } = await import("../workspace/organization-upgrade-contract");
	const mapping = upgradeMappingSchema.parse({ ...data, agentId });
	return operatorRequest<{ ok: boolean }>({
		op: "organization-upgrade",
		actor: operatorActor(p),
		command: { action: "map-agent", agentId, mapping },
	});
}
const MEMORY_PERMISSIONS: ReadonlySet<string> = new Set([
	"remember",
	"recall",
	"modify",
	"forget",
	"recover",
	"documents",
]);
function agentPermissions(role: UserRow["role"], compliance: number): string[] {
	return [...rolePermissions(role, Boolean(compliance))].filter((permission) => MEMORY_PERMISSIONS.has(permission));
}
async function teamRef(groupId: string | null): Promise<{ id: string; name: string; managedBy: string } | null> {
	if (!groupId) return null;
	const row = await organizationQuery<{ id: string; name: string; managed_by: string } | null>(
		statement("SELECT id,name,managed_by FROM groups WHERE id = ?", [groupId], "get"),
	);
	return row ? { id: row.id, name: row.name, managedBy: row.managed_by } : null;
}
function audienceAllowsUserSql(agentColumn: string, userColumn: string): string {
	return `NOT EXISTS(SELECT 1 FROM classification_assignments ca WHERE ca.target_kind='agent' AND ca.target_id=${agentColumn} AND NOT EXISTS(SELECT 1 FROM classification_audience audience WHERE audience.classification_id=ca.classification_id AND ((audience.principal_kind='user' AND audience.principal_id=${userColumn}) OR (audience.principal_kind='group' AND audience.principal_id IN (SELECT group_id FROM group_members WHERE user_id=${userColumn})))))`;
}
type AgentRule = "everyone" | "owner" | "team" | "administrators" | "nobody";
function usedBy(agent: AgentRecord, organizationAgentId: string): Exclude<AgentRule, "nobody"> {
	const rule = agentRule({ ...agent, archived_at: null }, organizationAgentId);
	if (rule === "nobody") return "administrators";
	return rule === "team" && agent.owner_group_id === EVERYONE_GROUP_ID ? "everyone" : rule;
}
function agentRule(agent: AgentRecord, organizationAgentId: string): AgentRule {
	if (agent.archived_at) return "nobody";
	if (agent.kind === "organization" && agent.id === organizationAgentId) return "everyone";
	if (agent.kind === "personal") return "owner";
	if (agent.kind === "team") return "team";
	return "administrators";
}
function requireInspector(p: Principal): void {
	requireAuthority(p, "audit", p.role === "admin" || p.compliance);
}
async function agentClassifications(agentId: string) {
	return organizationQuery<{ id: string; name: string }[]>(
		statement(
			"SELECT DISTINCT c.id,c.name FROM classification_assignments ca JOIN classifications c ON c.id=ca.classification_id WHERE ca.target_kind='agent' AND ca.target_id=? ORDER BY c.name",
			[agentId],
			"all",
		),
	);
}
export async function agentAccess(p: Principal, agentId: string) {
	requireInspector(p);
	const agent = await requireVisibleAgent(p, agentId);
	const org = await readOrganization();
	const rule = agentRule(agent, org.organization_agent_id);
	const team = await teamRef(agent.owner_group_id);
	const candidate =
		rule === "everyone"
			? { sql: "1=1", args: [] }
			: rule === "owner"
				? { sql: "u.id = ?", args: [agent.owner_user_id] }
				: rule === "team"
					? { sql: "m.group_id IS NOT NULL", args: [] }
					: rule === "administrators"
						? { sql: "u.role = 'admin'", args: [] }
						: { sql: "0=1", args: [] };
	const rows =
		rule === "nobody"
			? []
			: await organizationQuery<
					{
						id: string;
						username: string;
						display_name: string;
						role: UserRow["role"];
						compliance: number;
						team_role: string | null;
					}[]
				>(
					statement(
						`SELECT u.id,u.username,u.display_name,u.role,u.compliance,m.role AS team_role FROM users u LEFT JOIN group_members m ON m.user_id=u.id AND m.group_id=? WHERE u.status='active' AND ${candidate.sql} AND ${audienceAllowsUserSql("?", "u.id")} ORDER BY u.display_name,u.id LIMIT 1000`,
						[agent.owner_group_id, ...candidate.args, agent.id],
						"all",
					),
				);
	const owner = rule === "owner" && agent.owner_user_id ? await readUser(agent.owner_user_id) : null;
	return {
		agent: {
			id: agent.id,
			name: agent.name,
			kind: agent.kind,
			archivedAt: agent.archived_at,
			organization: agent.id === org.organization_agent_id,
			ownerUserId: agent.owner_user_id,
			ownerName: owner?.display_name ?? null,
			ownerGroupId: agent.owner_group_id,
		},
		rule,
		team: team ? { id: team.id, name: team.name, managedBy: team.managedBy } : null,
		people: rows.map((row) => ({
			userId: row.id,
			username: row.username,
			displayName: row.display_name,
			role: row.role,
			via: rule === "everyone" ? "organization" : rule === "administrators" ? "administrator" : rule,
			...(rule === "team" && team ? { team: { id: team.id, name: team.name }, teamRole: row.team_role } : {}),
			permissions: agentPermissions(row.role, row.compliance),
		})),
		classifications: await agentClassifications(agent.id),
	};
}
export async function explainAccess(p: Principal, userId: string, agentId: string) {
	requireInspector(p);
	const agent = await requireVisibleAgent(p, agentId);
	const u = await readUser(userId);
	if (!u) throw new IdentityError(404, "not_found");
	const org = await readOrganization();
	const rule = agentRule(agent, org.organization_agent_id);
	const team = await teamRef(agent.owner_group_id);
	const teamView = team ? { id: team.id, name: team.name } : null;
	const permissions = agentPermissions(u.role, u.compliance);
	const who = u.display_name;
	const answer = (allowed: boolean, reason: string, summary: string) => ({
		user: userView(u),
		agent: { id: agent.id, name: agent.name, kind: agent.kind },
		allowed,
		reason,
		summary,
		team: teamView,
		permissions: allowed ? permissions : [],
	});
	if (agent.archived_at) return answer(false, "archived", `${agent.name} is archived. Nobody can use it.`);
	if (u.status !== "active") return answer(false, "deactivated", `${who} is deactivated and cannot use any agent.`);
	const target = await userPrincipal(u, { kind: "session", id: "access-inspector" }, null, null);
	if (!canActAs(target, agent, org.organization_agent_id)) {
		if (rule === "owner") {
			const owner = agent.owner_user_id ? await readUser(agent.owner_user_id) : null;
			return answer(
				false,
				"not_owner",
				`${who} cannot use ${agent.name}. It is ${owner?.display_name ?? "another person"}'s personal agent, and only its owner can use it.`,
			);
		}
		if (rule === "team")
			return answer(
				false,
				"not_in_team",
				team
					? `${who} cannot use ${agent.name}. Add them to ${team.name} to give access.`
					: `${who} cannot use ${agent.name}. It has no team.`,
			);
		return answer(false, "administrators_only", `Only administrators can use ${agent.name}.`);
	}
	const visible = visibleAgentSql(target);
	const sees = await organizationQuery<{ id: string } | null>(
		statement(`SELECT a.id FROM agents a WHERE a.id=? AND ${visible.sql}`, [agent.id, ...visible.args], "get"),
	);
	if (!sees) {
		const labels = (await agentClassifications(agent.id)).map((item) => item.name).join(", ");
		return answer(
			false,
			"classified",
			`${who} cannot see ${agent.name}: it is classified ${labels || "for a restricted audience"} and they are not in its audience.`,
		);
	}
	if (rule === "everyone")
		return answer(true, "organization_agent", `Everyone in ${org.name ?? "the organization"} can use ${agent.name}.`);
	if (rule === "owner") return answer(true, "personal_owner", `${agent.name} is ${who}'s personal agent.`);
	if (rule === "team")
		return answer(true, "team_member", `${who} can use ${agent.name} because they are in ${team?.name ?? "its team"}.`);
	return answer(true, "administrator", `${who} can use ${agent.name} because they are an administrator.`);
}
async function teamAgentTarget(p: Principal, agentId: string) {
	const agent = await requireVisibleAgent(p, agentId);
	const org = await readOrganization();
	const rule = agentRule(agent, org.organization_agent_id);
	if (rule === "nobody") throw new IdentityError(409, "archived", "This agent is archived");
	if (rule === "everyone")
		throw new IdentityError(409, "everyone_has_access", "Everyone in the organization can already use this agent");
	if (rule === "owner")
		throw new IdentityError(
			409,
			"personal_agent",
			"Only its owner can use a personal agent. Transfer it to a team to share it",
		);
	if (rule === "administrators")
		throw new IdentityError(409, "administrators_only", "Only administrators can use this agent");
	const team = await teamRef(agent.owner_group_id);
	if (!team) throw new IdentityError(409, "team_required", "This team agent has no team");
	if (team.id === EVERYONE_GROUP_ID)
		throw new IdentityError(409, "everyone_has_access", "Everyone in the organization can already use this agent");
	await requireGroupOwnerOrAdmin(p, team.id, `Ask an owner of ${team.name}`);
	if (team.managedBy === "idp") throw new IdentityError(409, "managed_by_idp");
	const visible = visibleAgentSql(p);
	const siblings = await organizationQuery<{ id: string; name: string }[]>(
		statement(
			`SELECT a.id,a.name FROM agents a WHERE a.owner_group_id=? AND a.id<>? AND a.archived_at IS NULL AND ${visible.sql} ORDER BY a.name LIMIT 1000`,
			[team.id, agent.id, ...visible.args],
			"all",
		),
	);
	return { agent, team: { id: team.id, name: team.name }, siblings };
}
export async function grantAgentAccess(p: Principal, agentId: string, input: unknown) {
	const data = z.object({ userId: text }).strict().parse(input);
	const target = await teamAgentTarget(p, agentId);
	const u = await readUser(data.userId);
	if (u?.status !== "active") throw new IdentityError(404, "not_found");
	await organizationWrite([
		statement(
			"INSERT INTO group_members (group_id,user_id,role,created_at) VALUES (?,?,'member',?) ON CONFLICT(group_id,user_id) DO NOTHING",
			[target.team.id, u.id, new Date().toISOString()],
		),
		auditStatement(p, "agent.access_granted", "agent", target.agent.id, { userId: u.id, groupId: target.team.id }),
	]);
	return { granted: true, team: target.team, alsoGrants: target.siblings };
}
export async function revokeAgentAccess(p: Principal, agentId: string, userId: string) {
	const target = await teamAgentTarget(p, agentId);
	const member = await organizationQuery<{ role: string; display_name: string } | null>(
		statement(
			"SELECT m.role,u.display_name FROM group_members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? AND m.user_id=?",
			[target.team.id, userId],
			"get",
		),
	);
	if (!member)
		throw new IdentityError(409, "not_through_team", `This person does not have access through ${target.team.name}`);
	if (member.role === "owner")
		throw new IdentityError(
			409,
			"team_owner",
			`${member.display_name} is an owner of ${target.team.name}. Removing their access would remove an owner; change their role in ${target.team.name} first`,
		);
	await organizationWrite(
		[
			{
				...statement("DELETE FROM group_members WHERE group_id=? AND user_id=? AND role='member'", [
					target.team.id,
					userId,
				]),
				requireChanges: true,
			},
			auditStatement(p, "agent.access_revoked", "agent", target.agent.id, { userId, groupId: target.team.id }),
		],
		409,
	);
	return { revoked: true, team: target.team, alsoRevokes: target.siblings };
}
export async function effectiveAccess(p: Principal, userId: string) {
	requireInspector(p);
	const u = await readUser(userId);
	if (!u) throw new IdentityError(404, "not_found");
	const target = await userPrincipal(u, { kind: "session", id: "access-inspector" }, null, null);
	const visible = visibleAgentSql(p);
	const usable = visibleAgentSql(target);
	const rows = await organizationQuery<AgentRecord[]>(
		statement(
			`SELECT a.* FROM agents a WHERE archived_at IS NULL AND ${visible.sql} AND ${usable.sql}`,
			[...visible.args, ...usable.args],
			"all",
		),
	);
	const teams = new Map<string, { id: string; name: string }>();
	for (const row of rows)
		if (row.kind === "team" && row.owner_group_id && !teams.has(row.owner_group_id)) {
			const team = await teamRef(row.owner_group_id);
			if (team) teams.set(team.id, { id: team.id, name: team.name });
		}
	return {
		user: userView(u),
		role: u.role,
		permissions: [...rolePermissions(u.role, Boolean(u.compliance))],
		groups: target.groupIds,
		teams: await organizationQuery<{ id: string; name: string; role: string; managedBy: string }[]>(
			statement(
				"SELECT g.id,g.name,m.role,g.managed_by AS managedBy FROM group_members m JOIN groups g ON g.id=m.group_id WHERE m.user_id=? ORDER BY g.name LIMIT 1000",
				[u.id],
				"all",
			),
		),
		actAs:
			u.status !== "active"
				? []
				: rows
						.filter((a) => canActAs(target, a, organizationAgentOf(p)))
						.map((a) => ({
							agentId: a.id,
							kind: a.kind,
							why:
								a.kind === "organization"
									? "active user"
									: a.kind === "personal"
										? "personal owner"
										: a.kind === "team"
											? "group membership"
											: "administrator",
							...(a.kind === "team" && a.owner_group_id && teams.get(a.owner_group_id)
								? { team: teams.get(a.owner_group_id) }
								: {}),
						})),
		readableClassifications: await readableClassificationsForCaller(p, userId),
	};
}
async function readableClassificationsForCaller(p: Principal, userId: string) {
	const target = await readableClassificationsFor(p, userId);
	if (p.kind === "local") return target;
	const caller = new Set((p.userId ? await readableClassificationsFor(p, p.userId) : []).map((label) => label.id));
	return target.filter((label) => caller.has(label.id));
}

export async function settings(p: Principal) {
	requireAdmin(p);
	const org = await readOrganization();
	return {
		name: org.name,
		agentModel: org.agent_model,
		personalAgentsSelfService: Boolean(org.personal_agents_self_service),
		passwordLogin: Boolean(org.password_login),
		requireSso: Boolean(org.require_sso),
		sessionTtlSeconds: org.session_ttl_seconds,
		refreshTtlSeconds: org.refresh_ttl_seconds,
		accessTtlSeconds: org.access_ttl_seconds,
		connectorKeyTtlSeconds: org.connector_key_ttl_seconds,
		legacyKeyDeadline: org.legacy_key_deadline,
		auditRetentionDays: org.audit_retention_days,
		publicUrl: org.public_url,
		publicUrlInvalid: org.public_url_invalid,
		oidc: org.oidc_json ? oidcSchema.parse(JSON.parse(org.oidc_json)) : null,
	};
}
export async function updateSettings(p: Principal, input: unknown) {
	requireAdmin(p);
	const data = settingsSchema.parse(input);
	await operatorRequest({ op: "settings", actor: operatorActor(p), input: data });
	return settings(p);
}

export async function keys(p: Principal, filters: Record<string, string | undefined>) {
	requireAdmin(p);
	const where: string[] = [];
	const params: (string | null)[] = [];
	for (const [key, column] of Object.entries({
		userId: "user_id",
		deviceId: "device_id",
		harness: "harness",
		agentId: "agent_id",
		legacy: "legacy",
	})) {
		const value = filters[key];
		if (value !== undefined) {
			where.push(`${column} = ?`);
			params.push(value);
		}
	}
	const visible = visibleAgentSql(p);
	where.push(`(k.agent_id IS NULL OR EXISTS(SELECT 1 FROM agents a WHERE a.id=k.agent_id AND ${visible.sql}))`);
	params.push(...visible.args);
	return {
		keys: await organizationQuery(
			statement(
				`SELECT id,prefix,name,user_id,device_id,harness,agent_id,kind,legacy,created_at,last_used_at,expires_at,revoked_at FROM api_keys k WHERE ${where.join(" AND ") || "1=1"} ORDER BY created_at DESC LIMIT 1000`,
				params,
				"all",
			),
		),
	};
}
export async function assignKey(p: Principal, keyId: string, input: unknown) {
	requireAdmin(p);
	const data = z.object({ userId: text }).strict().parse(input);
	return operatorRequest<{ ok: boolean }>({
		op: "organization-upgrade",
		actor: operatorActor(p),
		command: { action: "assign-key", keyId, userId: data.userId },
	});
}
export async function settleOffboardPurge(work: Promise<void>, jobId: string): Promise<void> {
	const [result] = await Promise.allSettled([work]);
	if (result?.status !== "rejected") return;
	const [recorded] = await Promise.allSettled([
		organizationWrite([
			{
				...statement("UPDATE org_jobs SET status='failed',error=?,finished_at=? WHERE id=?", [
					result.reason instanceof Error ? result.reason.message : String(result.reason),
					new Date().toISOString(),
					jobId,
				]),
				requireChanges: true,
			},
		]),
	]);
	if (recorded?.status === "rejected")
		logger.error(
			"auth",
			"Offboarding failure could not be persisted",
			recorded.reason instanceof Error ? recorded.reason : undefined,
			{ jobId },
		);
}

async function activeTarget(userId: string) {
	const u = await readUser(userId);
	if (!u || u.status !== "active") throw new IdentityError(400, "invalid_user");
	return u;
}
export async function bulkRevoke(p: Principal, input: unknown) {
	requireAdmin(p);
	const data = z.object({ ids: z.array(text).min(1).max(1000) }).parse(input);
	const jobId = id("job"),
		now = new Date().toISOString();
	await organizationWrite([
		statement(
			"INSERT INTO org_jobs (id,kind,status,params_json,progress_json,created_by,created_at,started_at,finished_at) VALUES (?,'bulk_revoke','complete',?,?,?,?,?,?)",
			[jobId, JSON.stringify({ ids: data.ids }), JSON.stringify({ revoked: data.ids.length }), p.userId, now, now, now],
		),
		...data.ids.map((keyId) => statement("UPDATE api_keys SET revoked_at = ? WHERE id = ?", [now, keyId])),
		auditStatement(p, "key.bulk_revoked", "job", jobId, { ids: data.ids }),
	]);
	return { jobId };
}
export async function auditOrgExport(p: Principal, author: string | null, all: boolean) {
	await organizationWrite([auditStatement(p, "organization.export", "user", author, { all })]);
}
export async function organizationDoctor(
	p: Principal,
	org: import("./organization-store").OrganizationRow,
	proxy: boolean,
) {
	if (!p.permissions.has("diagnostics")) throw new IdentityError(403, "permission", "Requires diagnostics permission");
	const database = await attemptAsync(() =>
		organizationQuery<{ available: number }>(statement("SELECT 1 AS available", [], "get")),
	);
	const identity = await whoami(p, org, proxy);
	await organizationWrite([auditStatement(p, "operator.doctor", "instance", null)]);
	return {
		identity,
		serverTime: new Date().toISOString(),
		diagnostics: { database: database?.available === 1 ? "ready" : "unavailable", content: "unavailable" },
		status: database?.available === 1 ? "healthy" : "degraded",
	};
}
export async function beginSupervisedRestart(p: Principal, supervisor: string) {
	requireAdmin(p);
	const jobId = id("job"),
		now = new Date().toISOString();
	await organizationWrite([
		statement(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at) VALUES(?,'restart','pending',?,?,?)",
			[jobId, JSON.stringify({ supervisor, originPid: process.pid }), p.userId, now],
		),
		auditStatement(p, "operator.restart_requested", "job", jobId),
	]);
	return jobId;
}
export async function settleSupervisedRestart(jobId: string, status: "running" | "incomplete", p: Principal) {
	await organizationWrite([
		statement(
			"UPDATE org_jobs SET status=?,error=?,started_at=coalesce(started_at,?) WHERE id=? AND kind='restart' AND status IN ('pending','running')",
			[status, status === "incomplete" ? "restart_unconfirmed" : null, new Date().toISOString(), jobId],
		),
		auditStatement(p, `operator.restart_${status}`, "job", jobId),
	]);
}
export async function completeSupervisedRestart(supervisor: string) {
	const rows = await organizationQuery<readonly { id: string }[]>(
		statement(
			"SELECT id FROM org_jobs WHERE kind='restart' AND status IN ('pending','running','incomplete') AND json_extract(params_json,'$.supervisor')=? AND json_extract(params_json,'$.originPid')<>? ORDER BY created_at LIMIT 100",
			[supervisor, process.pid],
			"all",
		),
	);
	for (const row of rows)
		await organizationWrite([
			statement("UPDATE org_jobs SET status='complete',error=NULL,finished_at=? WHERE id=?", [
				new Date().toISOString(),
				row.id,
			]),
			statement(
				"INSERT INTO audit_events(id,at,actor_credential,action,target_kind,target_id,outcome) VALUES(?,?,'system','operator.restart_completed','job',?,'ok')",
				[id("aud"), new Date().toISOString(), row.id],
			),
		]);
}

const CLASSIFICATION_JOB_KINDS: ReadonlySet<string> = new Set([
	"classify",
	"unclassify",
	"classify-preparing",
	"classify-cancelling",
	"recompute",
	"supersede-audience-repair",
	"supersede-restore",
]);
const cancellingJob = z.object({ cancelling: z.literal(true) });
interface JobProgressRow {
	readonly kind: string;
	readonly status: string;
	readonly progress_json: string | null;
}
function jobView<T extends JobProgressRow>(row: T): T {
	if (!CLASSIFICATION_JOB_KINDS.has(row.kind)) return row;
	const progress = attempt((): unknown => JSON.parse(row.progress_json ?? "null"));
	return {
		...row,
		progress_json: JSON.stringify({
			done: ["complete", "failed", "cancelled"].includes(row.status),
			...(cancellingJob.safeParse(progress).success ? { cancelling: true } : {}),
		}),
	};
}
interface ClassificationJobRow extends JobProgressRow {
	readonly id: string;
	readonly error: string | null;
	readonly created_by: string | null;
	readonly created_at: string;
	readonly finished_at: string | null;
	readonly classification_id: string | null;
	readonly target_kind: string | null;
	readonly target_id: string | null;
	readonly agent_id: string | null;
}
const classificationJobPage = z.object({
	limit: z.coerce.number().int().min(1).max(100).default(50),
	cursor: z.string().max(512).optional(),
});
export async function classificationJobs(p: Principal, input: Record<string, string>) {
	if (p.allowedProjects !== null) throw new IdentityError(403, "project_not_permitted");
	const { limit, cursor } = classificationJobPage.parse(input);
	const [at, after] = cursor
		? z.tuple([z.string(), z.string()]).parse(JSON.parse(Buffer.from(cursor, "base64url").toString()))
		: [null, null];
	const rows = await organizationQuery<readonly ClassificationJobRow[]>(
		statement(
			"SELECT * FROM (SELECT id,kind,status,progress_json,error,created_by,created_at,finished_at,json_extract(params_json,'$.id') AS classification_id,json_extract(params_json,'$.target.kind') AS target_kind,json_extract(params_json,'$.target.id') AS target_id,COALESCE(json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.agentId')) AS agent_id FROM org_jobs WHERE kind IN (SELECT value FROM json_each(?)) AND status IN ('pending','running','failed') AND json_extract(params_json,'$.cancellationOf') IS NULL) WHERE (?=1 OR created_by=?) AND (? IS NULL OR agent_id=?) AND (? IS NULL OR (created_at,id)<(?,?)) ORDER BY created_at DESC,id DESC LIMIT ?",
			[
				JSON.stringify([...CLASSIFICATION_JOB_KINDS]),
				Number(p.role === "admin" && p.permissions.has("admin")),
				p.userId,
				p.boundAgentId,
				p.boundAgentId,
				at,
				at,
				after,
				limit + 1,
			],
			"all",
		),
	);
	const page = rows.slice(0, limit);
	const last = page.at(-1);
	return {
		jobs: page.map(jobView),
		nextCursor:
			rows.length > limit && last
				? Buffer.from(JSON.stringify([last.created_at, last.id])).toString("base64url")
				: null,
	};
}
export async function jobs(p: Principal, kind?: string) {
	requireAdmin(p);
	return {
		jobs: [
			...(p.boundAgentId === null && p.allowedProjects === null && (!kind || kind === "organization_upgrade")
				? await operatorRequest<readonly import("../workspace/organization-upgrade-contract").UpgradeView[]>({
						op: "organization-upgrade",
						actor: operatorActor(p),
						command: { action: "list" },
					})
				: []),
			...(
				await operatorRequest<readonly import("../runtime/operator/job-contract").OperatorJobRow[]>({
					op: "list",
					actor: operatorActor(p),
				})
			).filter(() => !kind || kind === "operator"),
			...(
				await organizationQuery<readonly import("../runtime/operator/job-contract").OperatorJobRow[]>(
					statement(
						"SELECT id,kind,status,json_remove(params_json,'$.authoredPurge') AS params_json,progress_json,error,created_by,created_at,started_at,finished_at FROM org_jobs WHERE kind NOT IN ('operator','organization_upgrade','classification_author_purge') AND (kind<>'offboard' OR created_by=?) AND (kind NOT IN ('restart','agent_purge') OR (? IS NULL AND ? IS NULL)) AND (? IS NULL OR kind = ?) ORDER BY created_at DESC LIMIT 1000",
						[p.userId, p.boundAgentId, p.allowedProjects === null ? null : "restricted", kind ?? null, kind ?? null],
						"all",
					),
				)
			).map(jobView),
		]
			.sort((a, b) => b.created_at.localeCompare(a.created_at))
			.slice(0, 1000),
	};
}
export async function job(p: Principal, jobId: string) {
	const result = await organizationQuery<import("../runtime/operator/job-contract").OperatorJobRow | null>(
		statement(
			"SELECT id,kind,status,json_remove(params_json,'$.authoredPurge') AS params_json,progress_json,error,created_by,created_at,started_at,finished_at FROM org_jobs WHERE id = ?",
			[jobId],
			"get",
		),
	);
	if (!result || (["offboard", "classification_author_purge"].includes(result.kind) && result.created_by !== p.userId))
		throw new IdentityError(404, "not_found");
	if (result.kind === "organization_upgrade") {
		if (p.role !== "admin" || !p.permissions.has("admin") || p.boundAgentId !== null || p.allowedProjects !== null)
			throw new IdentityError(404, "not_found");
		return operatorRequest<import("../workspace/organization-upgrade-contract").UpgradeView>({
			op: "organization-upgrade",
			actor: operatorActor(p),
			command: { action: "read", jobId },
		});
	}
	if (["restart", "agent_purge"].includes(result.kind) && (p.boundAgentId !== null || p.allowedProjects !== null))
		throw new IdentityError(404, "not_found");
	if (result.kind === "agent_purge") {
		const actor = operatorActor(p);
		const checkpoint = await organizationQuery<{ paramsJson: string } | undefined>(
			statement(
				"SELECT json_object('agentId',agent_id) AS paramsJson FROM agent_purge_progress WHERE job_id=?",
				[jobId],
				"get",
			),
		);
		await operatorRequest({ op: "authorize-global", actor });
		const plan = checkpoint ?? {
			paramsJson: JSON.stringify(z.object({ agentId: z.string() }).parse(JSON.parse(result.params_json))),
		};
		return { ...result, params_json: plan.paramsJson };
	}
	if (result.kind === "operator") return operatorRequest({ op: "get", actor: operatorActor(p), jobId });
	if (result.created_by !== p.userId) requireAdmin(p);
	return jobView(result);
}
export async function audit(p: Principal, filters: Record<string, string | undefined>) {
	requireAudit(p);
	const limit = z.coerce
		.number()
		.int()
		.min(1)
		.max(1000)
		.parse(filters.limit ?? 100);
	const predicates: string[] = [];
	const params: (string | number)[] = [];
	const compartments = await readableCompartments(p);
	predicates.push(
		"(action<>'purge.hidden_material' OR (?=1 AND (?=1 OR json_extract(detail_json,'$.compartmentId') IN (SELECT value FROM json_each(?)))))",
	);
	params.push(
		Number(p.compliance || p.kind === "local"),
		Number(compartments === "all"),
		JSON.stringify(compartments === "all" ? [] : compartments),
	);
	for (const [key, column] of Object.entries({
		actor: "actor_user_id",
		action: "action",
		targetKind: "target_kind",
		targetId: "target_id",
	})) {
		const value = filters[key];
		if (value) {
			predicates.push(`${column} = ?`);
			params.push(value);
		}
	}
	if (filters.since) {
		predicates.push("at >= ?");
		params.push(z.iso.datetime().parse(filters.since));
	}
	if (filters.until) {
		predicates.push("at <= ?");
		params.push(z.iso.datetime().parse(filters.until));
	}
	if (filters.cursor) {
		const cursor = z
			.tuple([z.string(), z.string()])
			.parse(JSON.parse(Buffer.from(filters.cursor, "base64url").toString()));
		predicates.push("(at,id) < (?,?)");
		params.push(...cursor);
	}
	const rows = await organizationQuery<Record<string, unknown>[]>(
		statement(
			`SELECT * FROM audit_events WHERE ${predicates.join(" AND ") || "1=1"} ORDER BY at DESC,id DESC LIMIT ?`,
			[...params, limit + 1],
			"all",
		),
	);
	const events = rows.slice(0, limit);
	const last = events.at(-1);
	return {
		events,
		nextCursor:
			rows.length > limit && last ? Buffer.from(JSON.stringify([last.at, last.id])).toString("base64url") : null,
	};
}
export async function auditExport(p: Principal, filters: Record<string, string | undefined>) {
	requireAudit(p);
	const lines: string[] = [];
	let cursor = filters.cursor;
	do {
		const page = await audit(p, { ...filters, limit: "1000", cursor });
		lines.push(...page.events.map((row) => JSON.stringify(row)));
		cursor = page.nextCursor ?? undefined;
		if (lines.length >= 100_000 && cursor)
			throw new IdentityError(400, "export_limit", "Narrow the audit export time range");
	} while (cursor);
	return `${lines.join("\n")}\n`;
}
function purgeTooLarge() {
	return new IdentityError(
		400,
		"plan_limit",
		"This person has too much material or too many agents for a purge. Offboard them with keep or transfer",
	);
}
async function purgeImpact(userId: string, scope: ReadScope) {
	try {
		return await dbOwnerOrganizationPurgePlan(userId, scope);
	} catch (error) {
		if (error instanceof Error && error.message === "plan_limit") throw purgeTooLarge();
		throw error;
	}
}
export async function purgeClassificationAuthor(
	p: Principal,
	classificationId: string,
	input: unknown,
	basePath: string,
) {
	if (!p.userId || !p.permissions.has("classify") || !p.compliance) throw new IdentityError(403, "permission");
	if (!(await readableClassificationsFor(p, p.userId)).some((label) => label.id === classificationId))
		throw new IdentityError(404, "not_found");
	const data = z
		.object({ userId: text, dryRun: z.boolean().default(true) })
		.strict()
		.parse(input);
	const departed = await readUser(data.userId);
	if (departed?.status !== "deactivated") throw new IdentityError(400, "author_not_deactivated");
	const scope = await resolveReadScope(
		{ reach: p.boundAgentId ? { kind: "own", agentId: p.boundAgentId } : { kind: "all" }, projects: p.allowedProjects },
		p,
	);
	const counts = await dbOwnerOrganizationPurgePlan(data.userId, scope, classificationId);
	const plan = { userId: data.userId, classificationId, counts };
	if (data.dryRun) {
		await organizationWrite([
			auditStatement(p, "classification.author_purge_previewed", "classification", classificationId, plan),
		]);
		return { plan };
	}
	const jobId = id("job"),
		now = new Date().toISOString();
	await organizationWrite([
		statement(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_by,created_at,started_at) VALUES(?,'classification_author_purge','running',?,?,?,?)",
			[jobId, JSON.stringify(plan), p.userId, now, now],
		),
		auditStatement(p, "classification.author_purge_started", "classification", classificationId, {
			userId: data.userId,
			jobId,
		}),
	]);
	void settleOffboardPurge(runOffboardPurge(p, jobId, data.userId, basePath, classificationId), jobId);
	return { jobId };
}

export async function deactivate(p: Principal, userId: string, input: unknown, basePath: string) {
	requireAdmin(p);
	if (userId === p.userId) throw new IdentityError(403, "org_policy", "Cannot deactivate yourself");
	const data = z
		.object({
			mode: z.enum(["keep", "transfer", "purge"]),
			transferTo: text.optional(),
			dryRun: z.boolean().default(true),
		})
		.parse(input);
	const departing = await readUser(userId);
	if (!departing) throw new IdentityError(404, "not_found");
	await requireOtherLinkedAdministrator(userId);
	const last = lastLinkedAdministratorSql(userId);
	let transferTarget: { userId: string; displayName: string } | null = null;
	if (data.mode === "transfer") {
		if (!data.transferTo || data.transferTo === userId) throw new IdentityError(400, "invalid_transfer");
		const recipient = await activeTarget(data.transferTo);
		transferTarget = { userId: recipient.id, displayName: recipient.display_name };
	}
	const scope = await resolveReadScope(
		{ reach: p.boundAgentId ? { kind: "own", agentId: p.boundAgentId } : { kind: "all" }, projects: p.allowedProjects },
		p,
	);
	const material = data.mode !== "purge" && data.dryRun ? await authoredMaterial(userId, scope) : null;
	const impact = data.mode === "purge" ? await purgeImpact(userId, scope) : (material?.counts ?? {});
	const visibility = visibleAgentSql(p);
	const visibleAgents = `WITH visible_agents AS (SELECT a.id,a.name,a.kind,a.owner_user_id FROM agents a WHERE a.archived_at IS NULL AND ${visibility.sql})`;
	const agentArgs = visibility.args;
	const at = new Date().toISOString();
	const counts = await organizationQuery<Record<string, number>>(
		statement(
			`${visibleAgents} SELECT (SELECT COUNT(*) FROM api_keys k WHERE k.user_id=? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at>?) AND (k.agent_id IS NULL OR k.agent_id IN (SELECT id FROM visible_agents))) AS keys,(SELECT COUNT(*) FROM auth_sessions WHERE user_id=? AND revoked_at IS NULL AND (access_expires_at>? OR refresh_expires_at>?)) AS sessions,(SELECT COUNT(*) FROM visible_agents WHERE owner_user_id=?) AS agents`,
			[...agentArgs, userId, at, userId, at, at, userId],
			"get",
		),
	);
	const owned = await organizationQuery<{ id: string; name: string; kind: string }[]>(
		statement(
			`${visibleAgents} SELECT id,name,kind FROM visible_agents WHERE owner_user_id=? ORDER BY id LIMIT 1000`,
			[...agentArgs, userId],
			"all",
		),
	);
	const ownedAgentsTruncated = (counts.agents ?? 0) > owned.length;
	if (data.mode === "purge" && ownedAgentsTruncated) throw purgeTooLarge();
	const plan = {
		userId,
		mode: data.mode,
		transferTo: data.transferTo ?? null,
		counts: { ...counts, ...impact },
		truncatedCounts: material?.truncatedCounts ?? [],
		ownedAgents: owned.map((agent) => ({ ...agent, transferTo: transferTarget })),
		ownedAgentsTruncated,
	};
	if (data.dryRun) {
		await organizationWrite([auditStatement(p, "user.offboarding_previewed", "user", userId, plan)]);
		return { plan };
	}
	const jobId = id("job"),
		now = new Date().toISOString();
	const writes = [
		statement(
			"INSERT INTO org_jobs (id,kind,status,params_json,created_by,created_at,started_at) VALUES (?,'offboard','running',?,?,?,?)",
			[jobId, JSON.stringify(plan), p.userId, now, now],
		),
		{
			...statement(
				`UPDATE users SET status = 'deactivated',deactivated_at = ?,updated_at = ? WHERE id = ? AND deactivated_at IS ? AND (? IS NULL OR EXISTS (SELECT 1 FROM users r WHERE r.id = ? AND r.status = 'active')) AND NOT ${last.sql}`,
				[
					now,
					now,
					userId,
					departing.deactivated_at,
					transferTarget?.userId ?? null,
					transferTarget?.userId ?? null,
					...last.args,
				],
			),
			requireChanges: true,
		},
		statement(
			"UPDATE auth_sessions SET revoked_at = ?,revoked_reason = 'user_deactivated',refresh_retry_json = '[]' WHERE user_id = ? AND revoked_at IS NULL",
			[now, userId],
		),
		statement("UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [now, userId]),
		...voidPasswordResetStatements(userId, "The account was deactivated before this email was sent", now),
		auditStatement(p, "user.deactivated", "user", userId, plan),
	];
	if (data.mode === "transfer") {
		writes.push(
			statement("UPDATE agents SET owner_user_id = ? WHERE owner_user_id = ?", [data.transferTo ?? null, userId]),
		);
	}
	if (data.mode !== "purge")
		writes.push(
			statement("UPDATE org_jobs SET status = 'complete',progress_json = ?,finished_at = ? WHERE id = ?", [
				JSON.stringify({ mode: data.mode, counts }),
				now,
				jobId,
			]),
		);
	await organizationWrite(writes, 409).catch(async (error: unknown) => {
		await requireOtherLinkedAdministrator(userId);
		throw error;
	});
	if (data.mode === "purge") void settleOffboardPurge(runOffboardPurge(p, jobId, userId, basePath), jobId);
	return { jobId };
}
