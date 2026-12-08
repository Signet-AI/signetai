import { useState } from "react";
import { ArrowLeft, Bot, Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { ClassifyAction } from "@/components/organization/classifications";
import { agentDisplayName } from "@/components/organization/controls";
import { TrackedJob } from "@/components/organization/job";
import { SettingsGroup } from "@/components/settings/controls";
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
	formatDate,
	relativeTime,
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
	isEveryoneAgent,
	type OrganizationAgent,
	type OrganizationGroup,
	type OrganizationKey,
	type OrganizationUser,
	type OrganizationUserRow,
	organizationUser,
} from "@/lib/organization";
import {
	type AccessExplanation,
	type AgentAccess,
	type AgentAccessPerson,
	memoryAbility,
	ruleSentence,
	viaLabel,
} from "@/lib/organization-access";
import { useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { type LookupPerson, PersonPicker } from "./person-picker";
import { OrgQuery, sendJSON } from "./shared";
import { OrganizationUpgrade } from "./upgrade";

const KIND_LABELS: Readonly<Record<OrganizationAgent["kind"], string>> = {
	organization: "Organization agent",
	team: "Team agent",
	personal: "Personal agent",
	legacy: "Legacy agent",
};

export function AgentsPage({ title, description }: { readonly title: string; readonly description: string }) {
	const { settingsDetail, openSettings } = useView();
	const [creating, setCreating] = useState(false);
	if (settingsDetail)
		return <AgentDetail key={settingsDetail} agentId={settingsDetail} onBack={() => openSettings("org-agents")} />;
	return (
		<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
			{(data, refresh) => (
				<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
					{(groups, refreshGroups) => (
						<OrgQuery<{ users: readonly OrganizationUserRow[] }> path="/api/org/users">
							{(users) => (
								<>
									<SettingsHeader title={title} description={description} />
									<AgentsContent
										agents={data.agents}
										groups={groups.groups}
										users={users.users.map(organizationUser)}
										refresh={() => {
											refresh();
											refreshGroups();
										}}
										creating={creating}
										onCreatingChange={setCreating}
										onOpen={(id) => openSettings("org-agents", id)}
									/>
									<OrganizationUpgrade onUpdated={refresh} />
								</>
							)}
						</OrgQuery>
					)}
				</OrgQuery>
			)}
		</OrgQuery>
	);
}

function pinRank(agent: OrganizationAgent, organizationAgentId: string | null): number {
	if (agent.id === organizationAgentId) return 0;
	return isEveryoneAgent(agent) ? 1 : 2;
}

function kindLabel(agent: Pick<OrganizationAgent, "kind" | "ownerGroupId">): string {
	return isEveryoneAgent(agent) ? "Shared with everyone" : KIND_LABELS[agent.kind];
}

export function whoCanUse(
	agent: OrganizationAgent,
	organizationAgentId: string | null,
	organizationName: string,
	users: readonly OrganizationUser[],
	groups: readonly OrganizationGroup[],
): string {
	if (agent.archivedAt) return "Nobody · archived";
	if (agent.kind === "organization")
		return agent.id === organizationAgentId ? `Everyone in ${organizationName}` : "Administrators only";
	if (agent.kind === "personal")
		return `Only ${users.find((user) => user.id === agent.ownerUserId)?.displayName ?? "its owner"}`;
	if (isEveryoneAgent(agent)) return `Everyone in ${organizationName}`;
	if (agent.kind === "team") {
		const team = groups.find((group) => group.id === agent.ownerGroupId);
		return team ? `Everyone in ${team.name}` : "Nobody · no team";
	}
	return "Administrators only";
}

export function AgentsContent({
	agents,
	groups,
	users,
	refresh,
	creating = false,
	onCreatingChange = () => {},
	onOpen = () => {},
}: {
	agents: readonly OrganizationAgent[];
	groups: readonly OrganizationGroup[];
	users: readonly OrganizationUser[];
	refresh: () => void;
	creating?: boolean;
	onCreatingChange?: (open: boolean) => void;
	onOpen?: (agentId: string) => void;
}) {
	const whoami = useWhoami();
	const organizationAgentId = whoami?.organization.agentId ?? null;
	const organizationName = whoami?.organization.name ?? "the organization";
	const [search, setSearch] = useState("");
	const [kind, setKind] = useState("");
	const needle = search.trim().toLowerCase();
	const rows = [...agents]
		.filter(
			(agent) =>
				(!kind || agent.kind === kind) &&
				`${agentDisplayName(agent, organizationAgentId)} ${agent.name} ${agent.id}`.toLowerCase().includes(needle),
		)
		.sort((left, right) => pinRank(left, organizationAgentId) - pinRank(right, organizationAgentId));
	return (
		<>
			<SettingsToolbar
				end={
					<Button size="compact" onClick={() => onCreatingChange(true)}>
						<Plus aria-hidden="true" /> New agent
					</Button>
				}
			>
				<SearchField
					aria-label="Search agents"
					placeholder="Search agents"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
				/>
				<NativeSelect aria-label="Kind" value={kind} onChange={(event) => setKind(event.target.value)}>
					<option value="">All kinds</option>
					<option value="organization">Organization</option>
					<option value="team">Team</option>
					<option value="personal">Personal</option>
					<option value="legacy">Legacy</option>
				</NativeSelect>
			</SettingsToolbar>
			<SettingsGroup aria-label="Organization agents">
				<SettingsRows label="Organization agents" empty="No agents match.">
					{rows.map((agent) => {
						const name = agentDisplayName(agent, organizationAgentId);
						return (
							<SettingsItem
								key={agent.id}
								className="settings-agent-row"
								leading={
									<span className="settings-item-icon">
										<Bot className="size-[18px]" aria-hidden="true" />
									</span>
								}
								title={name}
								meta={`${kindLabel(agent)}${agent.archivedAt ? " · archived" : ""}`}
								cells={
									<ItemCell width={210} optional>
										{whoCanUse(agent, organizationAgentId, organizationName, users, groups)}
									</ItemCell>
								}
								openLabel={`Open ${name}`}
								onOpen={() => onOpen(agent.id)}
							/>
						);
					})}
				</SettingsRows>
			</SettingsGroup>
			<NewAgentDialog
				open={creating}
				groups={groups}
				onClose={() => onCreatingChange(false)}
				onCreated={(agentId) => {
					onCreatingChange(false);
					refresh();
					onOpen(agentId);
				}}
			/>
		</>
	);
}

const NEW_TEAM = "__new__";

export function NewAgentDialog({
	open,
	groups,
	onClose,
	onCreated,
	initialTeam = "",
	admin,
}: {
	readonly open: boolean;
	readonly groups: readonly OrganizationGroup[];
	readonly onClose: () => void;
	readonly onCreated: (agentId: string) => void;
	readonly initialTeam?: string;
	readonly admin?: boolean;
}) {
	const whoami = useWhoami();
	const organizationName = whoami?.organization.name ?? "the organization";
	const forEveryone = admin ?? whoami?.user.role === "admin";
	const editable = groups.filter((group) => group.managed_by !== "idp" && !group.builtIn);
	const [name, setName] = useState("");
	const [audience, setAudience] = useState<"everyone" | "team" | "personal">(
		forEveryone && !initialTeam ? "everyone" : "team",
	);
	const [team, setTeam] = useState(initialTeam || (editable[0]?.id ?? NEW_TEAM));
	const [teamName, setTeamName] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const ready = name.trim() && (audience !== "team" || team !== NEW_TEAM || teamName.trim());
	const close = () => {
		setName("");
		setTeamName("");
		setError(null);
		onClose();
	};
	const create = async () => {
		if (!ready) return;
		setBusy(true);
		const result = await sendJSON<{ agentId: string }>(
			"/api/agents",
			"POST",
			audience === "personal"
				? { name: name.trim(), kind: "personal" }
				: audience === "everyone"
					? { name: name.trim(), kind: "team", ownerGroupId: EVERYONE_TEAM_ID }
					: team === NEW_TEAM
						? { name: name.trim(), kind: "team", newTeam: { name: teamName.trim() } }
						: { name: name.trim(), kind: "team", ownerGroupId: team },
		);
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setName("");
			setTeamName("");
			onCreated(result.data.agentId);
		}
	};
	return (
		<FormDialog
			open={open}
			title="New agent"
			onClose={close}
			busy={busy}
			onSubmit={() => void create()}
			footer={<DialogActions onCancel={close} busy={busy} disabled={!ready} submit="Create agent" />}
		>
			<Field label="Name" htmlFor="new-agent-name">
				<Input id="new-agent-name" value={name} autoFocus onChange={(event) => setName(event.target.value)} />
			</Field>
			<Field
				label="Who will use it"
				htmlFor="new-agent-audience"
				hint={
					audience === "everyone"
						? `Every active person in ${organizationName} can read and write through it, including people who join later.`
						: audience === "team"
							? "Everyone in the team can read and write through it."
							: "Only you can use a personal agent. You can move it to a team later."
				}
			>
				<NativeSelect
					id="new-agent-audience"
					value={audience}
					onChange={(event) =>
						setAudience(
							event.target.value === "personal" ? "personal" : event.target.value === "everyone" ? "everyone" : "team",
						)
					}
				>
					{forEveryone && <option value="everyone">Everyone in {organizationName}</option>}
					<option value="team">A team</option>
					<option value="personal">Only me</option>
				</NativeSelect>
			</Field>
			{audience === "team" && (
				<Field label="Team" htmlFor="new-agent-team">
					<NativeSelect id="new-agent-team" value={team} onChange={(event) => setTeam(event.target.value)}>
						{editable.map((group) => (
							<option key={group.id} value={group.id}>
								{group.name}
							</option>
						))}
						<option value={NEW_TEAM}>New team…</option>
					</NativeSelect>
				</Field>
			)}
			{audience === "team" && team === NEW_TEAM && (
				<Field label="New team name" htmlFor="new-agent-team-name" hint="The team is created with the agent.">
					<Input id="new-agent-team-name" value={teamName} onChange={(event) => setTeamName(event.target.value)} />
				</Field>
			)}
			<ErrorLine error={error} />
		</FormDialog>
	);
}

function personMeta(person: AgentAccessPerson): string | undefined {
	return person.username.toLowerCase() === person.displayName.toLowerCase() ? undefined : person.username;
}

export function AgentDetail({ agentId, onBack }: { readonly agentId: string; readonly onBack: () => void }) {
	return (
		<>
			<Button variant="ghost" size="compact" className="mb-3 -ml-2.5" onClick={onBack}>
				<ArrowLeft aria-hidden="true" /> Agents
			</Button>
			<OrgQuery<AgentAccess> path={`/api/org/agents/${encodeURIComponent(agentId)}/access`}>
				{(access, refresh) => (
					<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
						{(agents, refreshAgents) => (
							<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
								{(groups) => (
									<AgentDetailContent
										access={access}
										agents={agents.agents}
										groups={groups.groups}
										refresh={() => {
											refresh();
											refreshAgents();
										}}
										onBack={onBack}
									/>
								)}
							</OrgQuery>
						)}
					</OrgQuery>
				)}
			</OrgQuery>
		</>
	);
}

export function AgentDetailContent({
	access,
	agents,
	groups,
	refresh,
	onBack,
}: {
	readonly access: AgentAccess;
	readonly agents: readonly OrganizationAgent[];
	readonly groups: readonly OrganizationGroup[];
	readonly refresh: () => void;
	readonly onBack: () => void;
}) {
	const whoami = useWhoami();
	const { openSettings } = useView();
	const organizationName = whoami?.organization.name ?? "the organization";
	const agent = access.agent;
	const name = agentDisplayName(agent, whoami?.organization.agentId ?? null);
	const [granting, setGranting] = useState(false);
	const [removing, setRemoving] = useState<AgentAccessPerson | null>(null);
	const [renaming, setRenaming] = useState(false);
	const [transferring, setTransferring] = useState(false);
	const [archiving, setArchiving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const teamEditable =
		access.rule === "team" &&
		access.team !== null &&
		access.team.managedBy !== "idp" &&
		access.team.id !== EVERYONE_TEAM_ID;
	const siblings = agents.filter(
		(item) =>
			item.ownerGroupId === agent.ownerGroupId && item.id !== agent.id && item.kind === "team" && !item.archivedAt,
	);
	const also = siblings.length ? ` They can also use ${siblings.map((item) => item.name).join(", ")}.` : "";
	const send = async (path: string, method: string, body?: unknown) => {
		setBusy(true);
		setError(null);
		const result = await sendJSON(path, method, body);
		setBusy(false);
		setError(result.error);
		if (result.data) refresh();
		return Boolean(result.data);
	};
	const base = `/api/org/agents/${encodeURIComponent(agent.id)}/access`;
	const manageable = !agent.organization && !agent.archivedAt;
	return (
		<>
			<SettingsHeader
				title={name}
				description={`${isEveryoneAgent(agent) ? kindLabel(agent) : `${KIND_LABELS[agent.kind]}${access.team ? ` · ${access.team.name}` : agent.ownerName ? ` · ${agent.ownerName}` : ""}`}${agent.archivedAt ? " · archived" : ""}`}
				action={
					<div className="flex gap-2">
						{teamEditable && !agent.archivedAt && (
							<Button variant="outline" size="compact" onClick={() => setGranting(true)}>
								Give access
							</Button>
						)}
						{manageable && (
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button variant="ghost" size="compact" aria-label={`More actions for ${name}`}>
										⋯
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem onSelect={() => setRenaming(true)}>Rename…</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => setTransferring(true)}>Move to another owner…</DropdownMenuItem>
									<DropdownMenuItem variant="destructive" onSelect={() => setArchiving(true)}>
										Archive…
									</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
						)}
					</div>
				}
			/>
			<ErrorLine error={error} />
			<SettingsGroup aria-label="Who can use it">
				<GroupHead label={`Who can use it · ${access.people.length}`} />
				<p className="m-0 pb-2 settings-row-description">{ruleSentence(access, organizationName)}</p>
				<SettingsRows label="Who can use it" empty="Nobody can use this agent right now.">
					{access.people.map((person) => (
						<SettingsItem
							key={person.userId}
							dense
							leading={<Initials name={person.displayName} />}
							title={person.displayName}
							meta={personMeta(person)}
							cells={
								<>
									<ItemCell width={130}>{memoryAbility(person.permissions)}</ItemCell>
									<ItemCell width={190} optional>
										{viaLabel(person, organizationName)}
									</ItemCell>
								</>
							}
							actions={
								teamEditable &&
								person.via === "team" && (
									<Button
										variant="ghost"
										size="compact"
										className="settings-quiet-action"
										disabled={busy}
										onClick={() => setRemoving(person)}
									>
										Remove
									</Button>
								)
							}
							openLabel={`Open ${person.displayName}`}
							onOpen={() => openSettings("people", person.userId)}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			{access.team && (
				<SettingsGroup aria-label="Team">
					<GroupHead label="Team" />
					<SettingsRows label="Team">
						<SettingsItem
							dense
							title={access.team.name}
							meta={access.team.managedBy === "idp" ? "Managed by your identity provider" : undefined}
							cells={
								<ItemCell width={190} optional>
									{siblings.length ? `Also uses ${siblings.map((item) => item.name).join(", ")}` : "No other agents"}
								</ItemCell>
							}
							openLabel={`Open team ${access.team.name}`}
							onOpen={() => access.team && openSettings("teams", access.team.id)}
						/>
					</SettingsRows>
				</SettingsGroup>
			)}
			<SettingsGroup aria-label="Classification">
				<GroupHead
					label="Classification"
					action={!agent.archivedAt && <ClassifyAction target={{ kind: "agent", id: agent.id, agentId: agent.id }} />}
				/>
				<p className="m-0 settings-row-description">
					{access.classifications.length
						? `Classified ${access.classifications.map((item) => item.name).join(", ")}. Only the people in its audience can see this agent, even if they are listed above.`
						: "Not classified. Everyone who can use this agent reads its memories."}
				</p>
			</SettingsGroup>
			<AgentKeys agentId={agent.id} />
			<CheckAccess agentId={agent.id} />
			<FormDialog open={granting} title={`Give access to ${name}`} onClose={() => setGranting(false)} busy={busy} bare>
				<GrantAccess
					team={access.team?.name ?? "the team"}
					also={also}
					busy={busy}
					onCancel={() => setGranting(false)}
					onGrant={(person) =>
						void send(base, "POST", { userId: person.id }).then((ok) => {
							if (ok) setGranting(false);
						})
					}
				/>
			</FormDialog>
			<ConfirmationDialog
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) setRemoving(null);
				}}
				title={`Remove ${removing?.displayName ?? "this person"} from ${access.team?.name ?? "the team"}?`}
				description={`They will no longer be able to use ${name}.${siblings.length ? ` They also lose ${siblings.map((item) => item.name).join(", ")}.` : ""}`}
				actions={
					<>
						<Button variant="outline" onClick={() => setRemoving(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								const target = removing;
								setRemoving(null);
								if (target) void send(`${base}/${encodeURIComponent(target.userId)}`, "DELETE");
							}}
						>
							Remove access
						</Button>
					</>
				}
			/>
			<RenameAgentDialog
				open={renaming}
				name={agent.name}
				onClose={() => setRenaming(false)}
				onRename={(value) =>
					void send(`/api/agents/${encodeURIComponent(agent.id)}`, "PATCH", { name: value }).then((ok) => {
						if (ok) setRenaming(false);
					})
				}
				busy={busy}
			/>
			<TransferAgentDialog
				open={transferring}
				agent={access}
				groups={groups}
				busy={busy}
				onClose={() => setTransferring(false)}
				onTransfer={(body) =>
					void send(`/api/agents/${encodeURIComponent(agent.id)}`, "PATCH", body).then((ok) => {
						if (ok) setTransferring(false);
					})
				}
			/>
			<ConfirmationDialog
				open={archiving}
				onOpenChange={setArchiving}
				title={`Archive ${name}?`}
				description="Nobody will be able to use this agent. Its evidence and memories are kept."
				actions={
					<>
						<Button variant="outline" onClick={() => setArchiving(false)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								setArchiving(false);
								void send(`/api/agents/${encodeURIComponent(agent.id)}`, "PATCH", { archived: true }).then((ok) => {
									if (ok) onBack();
								});
							}}
						>
							Archive agent
						</Button>
					</>
				}
			/>
		</>
	);
}

function GrantAccess({
	team,
	also,
	busy,
	onCancel,
	onGrant,
}: {
	readonly team: string;
	readonly also: string;
	readonly busy: boolean;
	readonly onCancel: () => void;
	readonly onGrant: (person: LookupPerson) => void;
}) {
	const [person, setPerson] = useState<LookupPerson | null>(null);
	return (
		<form
			className="flex min-h-0 flex-1 flex-col"
			onSubmit={(event) => {
				event.preventDefault();
				if (person) onGrant(person);
			}}
		>
			<div className="cs-body">
				<PersonPicker label="Find a person" onSelect={setPerson} onSearch={() => setPerson(null)} />
				<p className="m-0 settings-row-description">
					{person
						? `${person.displayName} joins ${team} and can use this agent.${also}`
						: `Access to a team agent comes from its team. The person you choose joins ${team}.`}
				</p>
			</div>
			<footer className="cs-foot">
				<DialogActions
					onCancel={onCancel}
					busy={busy}
					disabled={!person}
					submit={person ? `Add ${person.displayName} to ${team}` : "Give access"}
				/>
			</footer>
		</form>
	);
}

function RenameAgentDialog({
	open,
	name,
	busy,
	onClose,
	onRename,
}: {
	readonly open: boolean;
	readonly name: string;
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onRename: (name: string) => void;
}) {
	const [value, setValue] = useState(name);
	return (
		<FormDialog
			open={open}
			title="Rename agent"
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (value.trim() && value.trim() !== name) onRename(value.trim());
			}}
			footer={
				<DialogActions
					onCancel={onClose}
					busy={busy}
					disabled={!value.trim() || value.trim() === name}
					submit="Rename"
				/>
			}
		>
			<Field label="Name" htmlFor="rename-agent">
				<Input id="rename-agent" value={value} autoFocus onChange={(event) => setValue(event.target.value)} />
			</Field>
		</FormDialog>
	);
}

function TransferAgentDialog({
	open,
	agent,
	groups,
	busy,
	onClose,
	onTransfer,
}: {
	readonly open: boolean;
	readonly agent: AgentAccess;
	readonly groups: readonly OrganizationGroup[];
	readonly busy: boolean;
	readonly onClose: () => void;
	readonly onTransfer: (body: { ownerGroupId: string } | { ownerUserId: string }) => void;
}) {
	const [target, setTarget] = useState("");
	const [person, setPerson] = useState<LookupPerson | null>(null);
	return (
		<FormDialog
			open={open}
			title={`Move ${agent.agent.name}`}
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (target === "person" && person) onTransfer({ ownerUserId: person.id });
				else if (target.startsWith("team:")) onTransfer({ ownerGroupId: target.slice(5) });
			}}
			footer={
				<DialogActions
					onCancel={onClose}
					busy={busy}
					disabled={!(target.startsWith("team:") || (target === "person" && person))}
					submit="Move agent"
				/>
			}
		>
			<p className="m-0 settings-row-description">
				Moving changes who can use the agent. It never changes who wrote its memories.
			</p>
			<Field label="New owner" htmlFor="agent-transfer">
				<NativeSelect id="agent-transfer" value={target} onChange={(event) => setTarget(event.target.value)}>
					<option value="">Choose an owner</option>
					{groups
						.filter((group) => group.id !== agent.agent.ownerGroupId)
						.map((group) => (
							<option key={group.id} value={`team:${group.id}`}>
								Team · {group.name}
							</option>
						))}
					<option value="person">A person (personal agent)…</option>
				</NativeSelect>
			</Field>
			{target === "person" && (
				<PersonPicker label="Find a person" onSelect={setPerson} onSearch={() => setPerson(null)} />
			)}
			{target.startsWith("team:") && (
				<p className="m-0 settings-row-description">Everyone in the new team will be able to use it.</p>
			)}
		</FormDialog>
	);
}

function AgentKeys({ agentId }: { readonly agentId: string }) {
	const [jobId, setJobId] = useState<string | null>(null);
	const [version, setVersion] = useState(0);
	const [error, setError] = useState<string | null>(null);
	return (
		<SettingsGroup aria-label="Keys for this agent">
			<GroupHead label="Keys for this agent" />
			{jobId && <TrackedJob id={jobId} onComplete={() => setVersion((value) => value + 1)} />}
			<ErrorLine error={error} />
			<OrgQuery<{ keys: readonly OrganizationKey[] }>
				key={version}
				path={`/api/org/keys?agentId=${encodeURIComponent(agentId)}`}
			>
				{(data) => (
					<SettingsRows
						label="Keys for this agent"
						empty="No keys are bound to this agent. Issue one from API keys when a script or tool needs it."
					>
						{data.keys.map((key) => (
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
									key.revoked_at ? (
										<StatusLabel tone="neutral">Revoked</StatusLabel>
									) : (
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
									)
								}
							/>
						))}
					</SettingsRows>
				)}
			</OrgQuery>
		</SettingsGroup>
	);
}

function CheckAccess({ agentId }: { readonly agentId: string }) {
	const [person, setPerson] = useState<LookupPerson | null>(null);
	return (
		<SettingsGroup aria-label="Check someone">
			<GroupHead label="Check someone" />
			<PersonPicker
				label="Check whether a person can use this agent"
				placeholder="Search a person to check"
				onSelect={setPerson}
				onSearch={() => setPerson(null)}
			/>
			{person && (
				<OrgQuery<AccessExplanation>
					path={`/api/org/access/${encodeURIComponent(person.id)}/agents/${encodeURIComponent(agentId)}`}
				>
					{(explanation) => <AccessAnswer explanation={explanation} />}
				</OrgQuery>
			)}
		</SettingsGroup>
	);
}

export function AccessAnswer({ explanation }: { readonly explanation: AccessExplanation }) {
	return (
		<div className="flex items-center gap-3 pt-3" role="status">
			<StatusLabel tone={explanation.allowed ? "ok" : "neutral"}>
				{explanation.allowed ? "Can use" : "Cannot use"}
			</StatusLabel>
			<p className="m-0 min-w-0 flex-1 text-body text-[var(--home-body)]">
				{explanation.summary}
				{explanation.allowed && explanation.permissions.length > 0 && (
					<span className="text-[var(--home-secondary)]"> {memoryAbility(explanation.permissions)}.</span>
				)}
			</p>
		</div>
	);
}
