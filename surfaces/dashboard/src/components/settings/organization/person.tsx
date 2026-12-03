import { useState } from "react";
import { ArrowLeft } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { agentDisplayName } from "@/components/organization/controls";
import { TrackedJob } from "@/components/organization/job";
import { SettingRow, SettingValue, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	GroupHead,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	formatDate,
	relativeTime,
} from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Field, NativeSelect } from "@/components/ui/field";
import {
	EVERYONE_TEAM_ID,
	ORGANIZATION_ROLES,
	type OrganizationAgent,
	type OrganizationGroup,
	type OrganizationKey,
	type OrganizationUser,
	type OrganizationUserRow,
	organizationUser,
} from "@/lib/organization";
import { COMPLIANCE_COPY, actAsReason, permissionCopy, roleCopy } from "@/lib/organization-access";
import { useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { roleLabel } from "./account";
import type { EffectiveAccess } from "./oversight";
import { OffboardingDialog } from "./people";
import { OrgQuery, sendJSON } from "./shared";

const KIND_LABELS: Readonly<Record<string, string>> = {
	organization: "Organization agent",
	team: "Team agent",
	personal: "Personal agent",
	legacy: "Legacy agent",
};

export function PersonDetail({ userId, onBack }: { readonly userId: string; readonly onBack: () => void }) {
	return (
		<>
			<Button variant="ghost" size="compact" className="mb-3 -ml-2.5" onClick={onBack}>
				<ArrowLeft aria-hidden="true" /> People
			</Button>
			<OrgQuery<EffectiveAccess> path={`/api/org/access/${encodeURIComponent(userId)}`}>
				{(access, refresh) => (
					<OrgQuery<{ users: readonly OrganizationUserRow[] }> path="/api/org/users">
						{(users, refreshUsers) => (
							<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
								{(groups) => (
									<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
										{(agents) => (
											<PersonContent
												access={access}
												users={users.users.map(organizationUser)}
												groups={groups.groups}
												agents={agents.agents}
												refresh={() => {
													refresh();
													refreshUsers();
												}}
											/>
										)}
									</OrgQuery>
								)}
							</OrgQuery>
						)}
					</OrgQuery>
				)}
			</OrgQuery>
		</>
	);
}

export function PersonContent({
	access,
	users,
	groups,
	agents,
	refresh,
}: {
	readonly access: EffectiveAccess;
	readonly users: readonly OrganizationUser[];
	readonly groups: readonly OrganizationGroup[];
	readonly agents: readonly OrganizationAgent[];
	readonly refresh: () => void;
}) {
	const whoami = useWhoami();
	const { openSettings } = useView();
	const organizationName = whoami?.organization.name ?? "the organization";
	const organizationAgentId = whoami?.organization.agentId ?? null;
	const person = users.find((user) => user.id === access.user.id) ?? access.user;
	const self = whoami?.user.id === person.id;
	const teams = access.teams ?? [];
	const [changingRole, setChangingRole] = useState(false);
	const [addingTeam, setAddingTeam] = useState(false);
	const [leaving, setLeaving] = useState<{ id: string; name: string } | null>(null);
	const [offboarding, setOffboarding] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const send = async (path: string, method: string, body?: unknown) => {
		setBusy(true);
		setError(null);
		const result = await sendJSON(path, method, body);
		setBusy(false);
		setError(result.error);
		if (result.data) refresh();
		return Boolean(result.data);
	};
	const member = (groupId: string) =>
		`/api/org/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(person.id)}`;
	const active = person.status === "active";
	const contact = [
		person.username.toLowerCase() === person.displayName.toLowerCase() ? null : person.username,
		person.email,
		active
			? "lastActiveAt" in person && person.lastActiveAt
				? `active ${relativeTime(person.lastActiveAt)}`
				: "not active yet"
			: "deactivated",
	]
		.filter(Boolean)
		.join(" · ");
	const agentName = (id: string) =>
		agentDisplayName(
			agents.find((agent) => agent.id === id),
			organizationAgentId,
		);
	return (
		<>
			<SettingsHeader
				title={self ? `${person.displayName} (you)` : person.displayName}
				description={contact}
				action={
					<div className="flex gap-2">
						{active && (
							<>
								<Button variant="outline" size="compact" onClick={() => setChangingRole(true)}>
									Change role
								</Button>
								<Button variant="outline" size="compact" onClick={() => setAddingTeam(true)}>
									Add to team
								</Button>
								{!self && (
									<Button variant="ghost" size="compact" onClick={() => setOffboarding(true)}>
										Offboard…
									</Button>
								)}
							</>
						)}
						{!active && (
							<Button
								variant="outline"
								size="compact"
								disabled={busy}
								onClick={() => void send(`/api/org/users/${encodeURIComponent(person.id)}/reactivate`, "POST", {})}
							>
								Reactivate
							</Button>
						)}
					</div>
				}
			/>
			<ErrorLine error={error} />
			<SettingsGroup aria-label="Role">
				<SettingRow title="Role" desc={roleCopy(access.role)}>
					<SettingValue value={roleLabel(access.role)} />
				</SettingRow>
				{person.compliance && (
					<SettingRow title="Compliance" desc={COMPLIANCE_COPY}>
						<SettingValue value="On" />
					</SettingRow>
				)}
			</SettingsGroup>
			<SettingsGroup aria-label="Teams">
				<GroupHead label={`Teams · ${teams.length}`} />
				<SettingsRows label="Teams" empty="Not in any team. Teams decide which shared agents a person can use.">
					{teams.map((team) => (
						<SettingsItem
							key={team.id}
							dense
							title={team.name}
							cells={<ItemCell width={110}>{team.role === "owner" ? "Team owner" : "Member"}</ItemCell>}
							actions={
								team.managedBy !== "idp" &&
								team.id !== EVERYONE_TEAM_ID && (
									<Button
										variant="ghost"
										size="compact"
										className="settings-quiet-action"
										disabled={busy}
										onClick={() => setLeaving({ id: team.id, name: team.name })}
									>
										Remove
									</Button>
								)
							}
							openLabel={`Open team ${team.name}`}
							onOpen={() => openSettings("teams", team.id)}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<SettingsGroup aria-label="Agents they can use">
				<GroupHead label={`Agents they can use · ${access.actAs.length}`} />
				<SettingsRows
					label="Agents they can use"
					empty={
						active ? "No agents. Add them to a team to share its agents." : "Deactivated people cannot use any agent."
					}
				>
					{access.actAs.map((row) => (
						<SettingsItem
							key={row.agentId}
							dense
							title={agentName(row.agentId)}
							meta={row.team?.id === EVERYONE_TEAM_ID ? "Shared with everyone" : (KIND_LABELS[row.kind] ?? row.kind)}
							cells={
								<ItemCell width={240} optional>
									{actAsReason(row, organizationName)}
								</ItemCell>
							}
							openLabel={`Open ${agentName(row.agentId)}`}
							onOpen={() => openSettings("org-agents", row.agentId)}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<SettingsGroup aria-label="What their role allows">
				<GroupHead label="What their role allows" />
				<SettingsRows label="What their role allows" empty="Nothing.">
					{access.permissions.map((permission) => (
						<SettingsItem
							key={permission}
							dense
							title={permissionCopy(permission).label}
							meta={permissionCopy(permission).detail}
						/>
					))}
				</SettingsRows>
				<p className="m-0 pt-2 settings-row-description">
					These apply only inside the agents listed above. Classifications can still hide material.
				</p>
			</SettingsGroup>
			<SettingsGroup aria-label="Classified material they can read">
				<GroupHead label="Classified material they can read" />
				<SettingsRows label="Classified material they can read" empty="No classifications you can see.">
					{access.readableClassifications.map((item) => (
						<SettingsItem key={item.id} dense title={item.name} meta={item.why} />
					))}
				</SettingsRows>
			</SettingsGroup>
			<PersonKeys userId={person.id} />
			<ChangeRoleDialog
				open={changingRole}
				user={{ ...person, role: access.role }}
				busy={busy}
				onClose={() => setChangingRole(false)}
				onChange={(role) =>
					void send(`/api/org/users/${encodeURIComponent(person.id)}`, "PATCH", { role }).then((ok) => {
						if (ok) setChangingRole(false);
					})
				}
			/>
			<AddToTeamDialog
				open={addingTeam}
				name={person.displayName}
				groups={groups.filter(
					(group) => group.managed_by !== "idp" && !group.builtIn && !teams.some((team) => team.id === group.id),
				)}
				agents={agents}
				busy={busy}
				onClose={() => setAddingTeam(false)}
				onAdd={(groupId, role) =>
					void send(member(groupId), "PUT", { role }).then((ok) => {
						if (ok) setAddingTeam(false);
					})
				}
			/>
			<ConfirmationDialog
				open={leaving !== null}
				onOpenChange={(open) => {
					if (!open) setLeaving(null);
				}}
				title={`Remove ${person.displayName} from ${leaving?.name ?? "this team"}?`}
				description={`They lose the agents ${leaving?.name ?? "the team"} shares, and its team-classified material.`}
				actions={
					<>
						<Button variant="outline" onClick={() => setLeaving(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								const target = leaving;
								setLeaving(null);
								if (target) void send(member(target.id), "DELETE");
							}}
						>
							Remove from team
						</Button>
					</>
				}
			/>
			{offboarding && (
				<OffboardingDialog
					user={person}
					users={users}
					onClose={() => {
						setOffboarding(false);
						refresh();
					}}
				/>
			)}
		</>
	);
}

export function ChangeRoleDialog({
	open,
	user,
	busy,
	onClose,
	onChange,
}: {
	readonly open: boolean;
	readonly user: { readonly displayName: string; readonly role: string };
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onChange: (role: string) => void;
}) {
	const [role, setRole] = useState(user.role);
	return (
		<FormDialog
			open={open}
			title={`Change ${user.displayName}'s role`}
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (role !== user.role) onChange(role);
			}}
			footer={<DialogActions onCancel={onClose} busy={busy} disabled={role === user.role} submit="Change role" />}
		>
			<Field label="New role" htmlFor="change-role">
				<NativeSelect id="change-role" value={role} onChange={(event) => setRole(event.target.value)}>
					{ORGANIZATION_ROLES.map((value) => (
						<option key={value} value={value}>
							{roleLabel(value)}
						</option>
					))}
				</NativeSelect>
			</Field>
			<p className="m-0 settings-row-description">
				{roleLabel(role)}: {roleCopy(role)} Their teams and agents stay the same.
			</p>
		</FormDialog>
	);
}

function AddToTeamDialog({
	open,
	name,
	groups,
	agents,
	busy,
	onClose,
	onAdd,
}: {
	readonly open: boolean;
	readonly name: string;
	readonly groups: readonly OrganizationGroup[];
	readonly agents: readonly OrganizationAgent[];
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onAdd: (groupId: string, role: string) => void;
}) {
	const [groupId, setGroupId] = useState("");
	const [role, setRole] = useState("member");
	const shared = agents.filter((agent) => agent.ownerGroupId === groupId && !agent.archivedAt);
	return (
		<FormDialog
			open={open}
			title={`Add ${name} to a team`}
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (groupId) onAdd(groupId, role);
			}}
			footer={<DialogActions onCancel={onClose} busy={busy} disabled={!groupId} submit="Add to team" />}
		>
			{groups.length === 0 ? (
				<p className="m-0 settings-row-description">
					There are no other teams. Create one in Teams, or create a team agent with a new team in Agents.
				</p>
			) : (
				<>
					<Field label="Team" htmlFor="add-team">
						<NativeSelect id="add-team" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
							<option value="">Choose a team</option>
							{groups.map((group) => (
								<option key={group.id} value={group.id}>
									{group.name}
								</option>
							))}
						</NativeSelect>
					</Field>
					<Field label="Team role" htmlFor="add-team-role" hint="Team owners can add members and create team agents.">
						<NativeSelect id="add-team-role" value={role} onChange={(event) => setRole(event.target.value)}>
							<option value="member">Member</option>
							<option value="owner">Owner</option>
						</NativeSelect>
					</Field>
					{groupId && (
						<p className="m-0 settings-row-description">
							{shared.length
								? `${name} will be able to use ${shared.map((agent) => agent.name).join(", ")}.`
								: "This team has no agents yet."}
						</p>
					)}
				</>
			)}
		</FormDialog>
	);
}

function PersonKeys({ userId }: { readonly userId: string }) {
	const [jobId, setJobId] = useState<string | null>(null);
	const [version, setVersion] = useState(0);
	const [error, setError] = useState<string | null>(null);
	return (
		<SettingsGroup aria-label="Devices and keys">
			<OrgQuery<{ keys: readonly OrganizationKey[] }>
				key={version}
				path={`/api/org/keys?userId=${encodeURIComponent(userId)}`}
			>
				{(data) => {
					const live = data.keys.filter((key) => !key.revoked_at);
					return (
						<>
							<GroupHead label={`Devices and keys · ${live.length}`} />
							{jobId && <TrackedJob id={jobId} onComplete={() => setVersion((value) => value + 1)} />}
							<ErrorLine error={error} />
							<SettingsRows label="Devices and keys" empty="No devices or keys.">
								{live.map((key) => (
									<SettingsItem
										key={key.id}
										dense
										title={
											<>
												{key.name}{" "}
												<span className="font-mono text-small font-normal text-muted-foreground">{key.prefix}</span>
											</>
										}
										meta={`${key.harness ?? "Script"} · last used ${relativeTime(key.last_used_at)} · expires ${formatDate(key.expires_at)}`}
										actions={
											<Button
												variant="ghost"
												size="compact"
												className="settings-quiet-action"
												onClick={() =>
													void sendJSON<{ jobId: string }>("/api/org/keys/revoke", "POST", { ids: [key.id] }).then(
														(result) => {
															setError(result.error);
															setJobId(result.data?.jobId ?? null);
														},
													)
												}
											>
												Revoke
											</Button>
										}
									/>
								))}
							</SettingsRows>
							{data.keys.length > live.length && (
								<p className="m-0 pt-2 settings-row-description">
									<StatusLabel tone="neutral">{data.keys.length - live.length} revoked</StatusLabel>
								</p>
							)}
						</>
					);
				}}
			</OrgQuery>
		</SettingsGroup>
	);
}
