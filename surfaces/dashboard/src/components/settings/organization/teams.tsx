import { useState } from "react";
import { ArrowLeft, Department, Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { GroupLabel, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	GroupHead,
	Initials,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
} from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Field, Input, NativeSelect, SearchField } from "@/components/ui/field";
import {
	EVERYONE_TEAM_ID,
	type OrganizationAgent,
	type OrganizationClassification,
	type OrganizationGroup,
	type OrganizationMember,
} from "@/lib/organization";
import { useSession, useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { SharedKeyDialog } from "./api-keys";
import { type LookupPerson, PersonPicker } from "./person-picker";
import { OrgQuery, sendJSON } from "./shared";

export function TeamsPage({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const session = useSession();
	const { settingsDetail, openSettings } = useView();
	const selected = settingsDetail === "new" ? null : settingsDetail;
	const setSelected = (id: string | null) => openSettings("teams", id ?? undefined);
	const [creating, setCreating] = useState(settingsDetail === "new");
	const [search, setSearch] = useState("");
	if (!whoami) return null;
	const admin = whoami.user.role === "admin";
	const permissions = session.kind === "signed-in" ? (session.permissions ?? []) : [];
	const memberOf = whoami.user.groups.map((group) => group.id);
	const owned = whoami.user.groups.filter((group) => group.role === "owner").map((group) => group.id);
	return (
		<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
			{(data, refresh) => {
				if (selected)
					return (
						<>
							<Button variant="ghost" size="compact" className="mb-3 -ml-2.5" onClick={() => setSelected(null)}>
								<ArrowLeft aria-hidden="true" /> {title}
							</Button>
							<OrgQuery<OrganizationGroup & { members?: readonly OrganizationMember[] }>
								path={`/api/org/groups/${encodeURIComponent(selected)}`}
							>
								{(group, reload) => (
									<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
										{(agents) => (
											<OrgQuery<readonly OrganizationClassification[]> path="/api/classifications">
												{(classifications) => (
													<TeamContent
														group={group}
														agents={agents.agents}
														classifications={classifications}
														canManage={admin || owned.includes(group.id)}
														admin={admin}
														permissions={permissions}
														refresh={reload}
													/>
												)}
											</OrgQuery>
										)}
									</OrgQuery>
								)}
							</OrgQuery>
						</>
					);
				const visible = data.groups.filter((group) => admin || memberOf.includes(group.id));
				const needle = search.trim().toLowerCase();
				return (
					<>
						<SettingsHeader
							title={admin ? title : "My teams"}
							description={admin ? description : "Teams you belong to, their members and team agents."}
						/>
						{(admin || visible.length > 0) && (
							<SettingsToolbar
								end={
									admin && (
										<Button size="compact" onClick={() => setCreating(true)}>
											<Plus aria-hidden="true" /> Create team
										</Button>
									)
								}
							>
								<SearchField
									aria-label="Search teams"
									placeholder="Search teams"
									value={search}
									onChange={(event) => setSearch(event.target.value)}
								/>
							</SettingsToolbar>
						)}
						<TeamDirectory
							groups={visible.filter((group) =>
								`${group.name} ${group.description ?? ""}`.toLowerCase().includes(needle),
							)}
							onSelect={setSelected}
						/>
						{admin && (
							<CreateTeamDialog
								open={creating}
								onClose={() => {
									setCreating(false);
									if (settingsDetail === "new") openSettings("teams");
								}}
								onCreated={(id) => {
									refresh();
									setSelected(id);
								}}
							/>
						)}
					</>
				);
			}}
		</OrgQuery>
	);
}

export function TeamDirectory({
	groups,
	onSelect,
}: {
	groups: readonly OrganizationGroup[];
	onSelect: (id: string) => void;
}) {
	const guide = !groups.some((group) => !group.builtIn) && (
		<SettingsGroup>
			<GroupLabel>No teams yet</GroupLabel>
			<p className="m-0 settings-row-description">
				Create a team, add members, then create a team agent. Everyone in a team can use its agents. Your organization
				administrator can create the team and name its owners; team owners then manage membership and agents. If your
				organization uses SSO group sync, teams may appear here automatically.
			</p>
		</SettingsGroup>
	);
	if (groups.length === 0) return guide;
	return (
		<>
			{guide}
			<SettingsRows label="Teams">
				{groups.map((group) => (
					<SettingsItem
						key={group.id}
						leading={
							<span className="settings-item-icon">
								<Department className="size-[18px]" aria-hidden="true" />
							</span>
						}
						title={group.name}
						meta={group.description ?? undefined}
						cells={
							<ItemCell width={190} optional>
								{group.id === EVERYONE_TEAM_ID
									? "Every active person"
									: group.managed_by === "idp"
										? "Managed by your identity provider"
										: "Managed in Signet"}
							</ItemCell>
						}
						openLabel={`Open ${group.name}`}
						onOpen={() => onSelect(group.id)}
					/>
				))}
			</SettingsRows>
		</>
	);
}

function CreateTeamDialog({
	open,
	onClose,
	onCreated,
}: {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly onCreated: (id: string) => void;
}) {
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const create = async () => {
		setBusy(true);
		const result = await sendJSON<{ id: string }>("/api/org/groups", "POST", {
			name: name.trim(),
			...(description.trim() ? { description: description.trim() } : {}),
		});
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setName("");
			setDescription("");
			onCreated(result.data.id);
		}
	};
	return (
		<FormDialog
			open={open}
			title="Create a team"
			onClose={onClose}
			busy={busy}
			onSubmit={() => void create()}
			footer={<DialogActions onCancel={onClose} busy={busy} disabled={!name.trim()} submit="Create team" />}
		>
			<Field label="Team name" htmlFor="team-name">
				<Input id="team-name" value={name} autoFocus onChange={(event) => setName(event.target.value)} />
			</Field>
			<Field label="Description" htmlFor="team-description" hint="Optional.">
				<Input id="team-description" value={description} onChange={(event) => setDescription(event.target.value)} />
			</Field>
			<ErrorLine error={error} />
		</FormDialog>
	);
}

export function TeamContent({
	group,
	agents,
	classifications,
	canManage,
	admin,
	permissions,
	refresh,
}: {
	group: OrganizationGroup & { readonly members?: readonly OrganizationMember[] };
	agents: readonly OrganizationAgent[];
	classifications: readonly OrganizationClassification[];
	canManage: boolean;
	admin: boolean;
	permissions: readonly string[];
	refresh: () => void;
}) {
	const { openSettings } = useView();
	const [renaming, setRenaming] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [teamName, setTeamName] = useState(group.name);
	const [adding, setAdding] = useState(false);
	const [person, setPerson] = useState<LookupPerson | null>(null);
	const [role, setRole] = useState("member");
	const [creatingAgent, setCreatingAgent] = useState(false);
	const [issuing, setIssuing] = useState(false);
	const [teamAgentName, setTeamAgentName] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const everyone = group.id === EVERYONE_TEAM_ID;
	const members = group.members;
	const editable = canManage && group.managed_by !== "idp" && !everyone;
	const member = async (id: string, add: boolean) => {
		setBusy(true);
		const result = await sendJSON(
			`/api/org/groups/${encodeURIComponent(group.id)}/members/${encodeURIComponent(id)}`,
			add ? "PUT" : "DELETE",
			add ? { role } : undefined,
		);
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setAdding(false);
			setPerson(null);
			refresh();
		}
	};
	const createAgent = async () => {
		if (busy || !teamAgentName.trim()) return;
		setBusy(true);
		const result = await sendJSON("/api/agents", "POST", {
			name: teamAgentName.trim(),
			kind: "team",
			ownerGroupId: group.id,
		});
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setTeamAgentName("");
			setCreatingAgent(false);
			refresh();
		}
	};
	const teamAgents = agents.filter((agent) => agent.ownerGroupId === group.id);
	const owned = classifications.filter((classification) =>
		classification.audience?.some((principal) => principal.kind === "group" && principal.id === group.id),
	);
	return (
		<>
			<SettingsHeader
				title={group.name}
				description={
					everyone
						? "Every active person is in Everyone. People join when they accept an invitation and leave when they are offboarded. Its agents are shared with all of them."
						: group.managed_by === "idp"
							? "Membership is managed by your identity provider. Manual changes are unavailable."
							: (group.description ?? "Members, team agents and classifications for this team.")
				}
				action={
					admin &&
					!everyone &&
					group.managed_by !== "idp" && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button variant="ghost" size="compact" aria-label={`More actions for ${group.name}`}>
									⋯
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end">
								<DropdownMenuItem onSelect={() => setRenaming(true)}>Rename…</DropdownMenuItem>
								<DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
									Delete team…
								</DropdownMenuItem>
							</DropdownMenuContent>
						</DropdownMenu>
					)
				}
			/>
			<ErrorLine error={error} />
			{members && (
				<SettingsGroup aria-label="Members">
					<GroupHead
						label={`Members · ${members.length}`}
						action={
							editable && (
								<Button variant="outline" size="compact" onClick={() => setAdding(true)}>
									Add member
								</Button>
							)
						}
					/>
					<SettingsRows label="Members" empty="No members yet.">
						{members.map((item) => (
							<SettingsItem
								key={item.id}
								dense
								leading={<Initials name={item.display_name} />}
								title={item.display_name}
								meta={item.username === item.display_name ? undefined : item.username}
								cells={
									everyone ? undefined : (
										<ItemCell width={90}>{item.role === "owner" ? "Team owner" : "Member"}</ItemCell>
									)
								}
								openLabel={admin ? `Open ${item.display_name}` : undefined}
								onOpen={admin ? () => openSettings("people", item.id) : undefined}
								actions={
									editable && (
										<Button
											variant="ghost"
											size="compact"
											className="settings-quiet-action"
											disabled={busy}
											onClick={() => void member(item.id, false)}
										>
											Remove
										</Button>
									)
								}
							/>
						))}
					</SettingsRows>
				</SettingsGroup>
			)}
			<SettingsGroup aria-label="Team agents">
				<GroupHead
					label="Team agents"
					action={
						canManage && (
							<div className="flex gap-2">
								{teamAgents.some((agent) => !agent.archivedAt) && (
									<Button variant="outline" size="compact" onClick={() => setIssuing(true)}>
										Issue shared-agent key
									</Button>
								)}
								<Button variant="outline" size="compact" onClick={() => setCreatingAgent(true)}>
									Create team agent
								</Button>
							</div>
						)
					}
				/>
				<SettingsRows
					label="Team agents"
					empty={
						everyone
							? "No agent for everyone yet. Create one to share it with every active person."
							: "No team agent yet. Add members, then create a shared agent for this team's sessions."
					}
				>
					{teamAgents.map((agent) => (
						<SettingsItem
							key={agent.id}
							dense
							title={agent.name}
							cells={
								<span className="settings-item-cell">
									{agent.archivedAt
										? "Archived"
										: everyone
											? "Every active person can use it"
											: `Everyone in ${group.name} can use it`}
								</span>
							}
							openLabel={admin ? `Open ${agent.name}` : undefined}
							onOpen={admin ? () => openSettings("org-agents", agent.id) : undefined}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<SettingsGroup aria-label="Team classifications">
				<GroupLabel>Team classifications</GroupLabel>
				<SettingsRows label="Team classifications" empty="No team audience definitions are available.">
					{owned.map((classification) => (
						<SettingsItem
							key={classification.id}
							dense
							leading={<span className="settings-swatch" style={{ background: classification.color ?? undefined }} />}
							title={classification.name}
							cells={classification.archived_at ? <StatusLabel tone="neutral">Archived</StatusLabel> : undefined}
						/>
					))}
				</SettingsRows>
				{admin && (
					<p className="m-0 pt-2 settings-row-description">
						Identity-provider group mappings are configured in Security.
					</p>
				)}
			</SettingsGroup>
			<FormDialog
				open={adding}
				title={`Add a member to ${group.name}`}
				onClose={() => setAdding(false)}
				busy={busy}
				onSubmit={() => {
					if (person) void member(person.id, true);
				}}
				footer={
					<DialogActions
						onCancel={() => setAdding(false)}
						busy={busy}
						disabled={!person}
						submit={person ? `Add ${person.displayName}` : "Add member"}
					/>
				}
			>
				<PersonPicker label="Find a person" onSelect={setPerson} onSearch={() => setPerson(null)} />
				<Field label="Membership role" htmlFor="team-member-role">
					<NativeSelect id="team-member-role" value={role} onChange={(event) => setRole(event.target.value)}>
						<option value="member">Member</option>
						<option value="owner">Owner</option>
					</NativeSelect>
				</Field>
			</FormDialog>
			<FormDialog
				open={creatingAgent}
				title="Create a team agent"
				onClose={() => setCreatingAgent(false)}
				busy={busy}
				onSubmit={() => void createAgent()}
				footer={
					<DialogActions
						onCancel={() => setCreatingAgent(false)}
						busy={busy}
						disabled={!teamAgentName.trim()}
						submit="Create team agent"
					/>
				}
			>
				<Field label="Team agent name" htmlFor="team-agent-name">
					<Input
						id="team-agent-name"
						value={teamAgentName}
						autoFocus
						onChange={(event) => setTeamAgentName(event.target.value)}
					/>
				</Field>
			</FormDialog>
			<FormDialog
				open={renaming}
				title="Rename team"
				onClose={() => setRenaming(false)}
				busy={busy}
				onSubmit={() => {
					if (!teamName.trim() || teamName.trim() === group.name) return;
					setBusy(true);
					void sendJSON(`/api/org/groups/${encodeURIComponent(group.id)}`, "PATCH", { name: teamName.trim() }).then(
						(result) => {
							setBusy(false);
							setError(result.error);
							if (result.data) {
								setRenaming(false);
								refresh();
							}
						},
					);
				}}
				footer={
					<DialogActions
						onCancel={() => setRenaming(false)}
						busy={busy}
						disabled={!teamName.trim() || teamName.trim() === group.name}
						submit="Rename"
					/>
				}
			>
				<Field label="Team name" htmlFor="rename-team">
					<Input id="rename-team" value={teamName} autoFocus onChange={(event) => setTeamName(event.target.value)} />
				</Field>
			</FormDialog>
			<ConfirmationDialog
				open={deleting}
				onOpenChange={setDeleting}
				title={`Delete ${group.name}?`}
				description={
					teamAgents.some((agent) => !agent.archivedAt)
						? `Its ${group.members?.length ?? 0} members lose ${teamAgents
								.filter((agent) => !agent.archivedAt)
								.map((agent) => agent.name)
								.join(", ")}. Nobody can use those agents until you move them to another team.`
						: `Its ${group.members?.length ?? 0} members lose access to anything shared through this team.`
				}
				actions={
					<>
						<Button variant="outline" onClick={() => setDeleting(false)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								setDeleting(false);
								void sendJSON(`/api/org/groups/${encodeURIComponent(group.id)}`, "DELETE").then((result) => {
									setError(result.error);
									if (result.data) openSettings("teams");
								});
							}}
						>
							Delete team
						</Button>
					</>
				}
			/>
			{canManage && (
				<SharedKeyDialog
					open={issuing}
					onClose={() => setIssuing(false)}
					agents={teamAgents.filter((agent) => !agent.archivedAt)}
					permissions={permissions}
				/>
			)}
		</>
	);
}
