import { useWhoami } from "@/lib/session";
import { useState } from "react";
import { Bot, Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { ClassifyAction } from "@/components/organization/classifications";
import { agentDisplayName } from "@/components/organization/controls";
import { SettingRow, SettingValue, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
} from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Field, Input, NativeSelect, SearchField } from "@/components/ui/field";
import {
	type OrganizationAgent,
	type OrganizationGroup,
	type OrganizationUser,
	type OrganizationUserRow,
	organizationUser,
} from "@/lib/organization";
import { OrgQuery, sendJSON } from "./shared";
import { OrganizationUpgrade } from "./upgrade";

const KIND_LABELS: Readonly<Record<OrganizationAgent["kind"], string>> = {
	organization: "Organization",
	team: "Team",
	personal: "Personal",
	legacy: "Legacy",
};

export function AgentsPage({ title, description }: { readonly title: string; readonly description: string }) {
	const [creating, setCreating] = useState(false);
	return (
		<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
			{(data, refresh) => (
				<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
					{(groups) => (
						<OrgQuery<{ users: readonly OrganizationUserRow[] }> path="/api/org/users">
							{(users) => (
								<>
									<SettingsHeader title={title} description={description} />
									<AgentsContent
										agents={data.agents}
										groups={groups.groups}
										users={users.users.map(organizationUser)}
										refresh={refresh}
										creating={creating}
										onCreatingChange={setCreating}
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

export function AgentsContent({
	agents,
	groups,
	users,
	refresh,
	creating = false,
	onCreatingChange = () => {},
}: {
	agents: readonly OrganizationAgent[];
	groups: readonly OrganizationGroup[];
	users: readonly OrganizationUser[];
	refresh: () => void;
	creating?: boolean;
	onCreatingChange?: (open: boolean) => void;
}) {
	const organizationAgentId = useWhoami()?.organization.agentId ?? null;
	const [selected, setSelected] = useState<OrganizationAgent | null>(null);
	const [archiving, setArchiving] = useState<OrganizationAgent | null>(null);
	const [search, setSearch] = useState("");
	const [kind, setKind] = useState("");
	const [name, setName] = useState("");
	const [groupId, setGroupId] = useState("");
	const [newOwner, setNewOwner] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const save = async (agent: OrganizationAgent | null, archive = false) => {
		setBusy(true);
		const result = await sendJSON(
			agent ? `/api/agents/${encodeURIComponent(agent.id)}` : "/api/agents",
			agent ? "PATCH" : "POST",
			agent
				? archive
					? { archived: true }
					: agent.kind === "team"
						? { ownerGroupId: newOwner }
						: { ownerUserId: newOwner }
				: { name, kind: "team", ownerGroupId: groupId },
		);
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setSelected(null);
			setName("");
			onCreatingChange(false);
			refresh();
		}
	};
	const owner = (agent: OrganizationAgent) =>
		agent.kind === "organization"
			? "Organization"
			: (users.find((user) => user.id === agent.ownerUserId)?.displayName ??
				groups.find((group) => group.id === agent.ownerGroupId)?.name ??
				(agent.ownerUserId ? "Person" : agent.ownerGroupId ? "Team" : "Unassigned"));
	const writeAccess = (agent: OrganizationAgent) =>
		agent.archivedAt
			? "Nobody"
			: agent.kind === "organization"
				? agent.id === organizationAgentId
					? "Every active user"
					: "Administrator · explicit target only"
				: agent.kind === "team"
					? "Team members"
					: agent.kind === "personal"
						? "Owner only"
						: "Administrators";
	const needle = search.trim().toLowerCase();
	const rows = agents.filter(
		(agent) =>
			(!kind || agent.kind === kind) &&
			`${agentDisplayName(agent, organizationAgentId)} ${agent.id} ${owner(agent)}`.toLowerCase().includes(needle),
	);
	return (
		<>
			<SettingsToolbar
				end={
					<Button size="compact" onClick={() => onCreatingChange(true)}>
						<Plus aria-hidden="true" /> Create agent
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
			<ErrorLine error={error} />
			<SettingsGroup aria-label="Organization agents">
				<SettingsRows label="Organization agents" empty="No agents match.">
					{rows.map((agent) => (
						<SettingsItem
							key={agent.id}
							className="settings-agent-row"
							leading={
								<span className="settings-item-icon">
									<Bot className="size-[18px]" aria-hidden="true" />
								</span>
							}
							title={agentDisplayName(agent, organizationAgentId)}
							meta={`${KIND_LABELS[agent.kind]}${agent.archivedAt ? " · archived" : ""} · Owner ${owner(agent)}`}
							cells={
								<ItemCell width={200} optional>
									{writeAccess(agent)}
								</ItemCell>
							}
							openLabel={`Manage ${agentDisplayName(agent, organizationAgentId)}`}
							onOpen={() => {
								setSelected(agent);
								setNewOwner("");
							}}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<FormDialog
				open={selected !== null}
				title={selected ? agentDisplayName(selected, organizationAgentId) : "Agent"}
				onClose={() => setSelected(null)}
				busy={busy}
				onSubmit={() => {
					if (selected && newOwner) void save(selected);
				}}
				footer={
					selected && selected.kind !== "organization" && !selected.archivedAt ? (
						<>
							<Button
								type="button"
								variant="ghost"
								size="compact"
								className="settings-quiet-action mr-auto"
								disabled={busy || selected.id === organizationAgentId}
								onClick={() => setArchiving(selected)}
							>
								Archive agent
							</Button>
							<DialogActions
								onCancel={() => setSelected(null)}
								busy={busy}
								disabled={!newOwner}
								submit="Transfer ownership"
							/>
						</>
					) : (
						<DialogActions cancel="Close" onCancel={() => setSelected(null)} />
					)
				}
			>
				{selected && (
					<>
						<div className="flex flex-col">
							<SettingRow title="Kind">
								<SettingValue value={KIND_LABELS[selected.kind]} />
							</SettingRow>
							<SettingRow title="Owner">
								<SettingValue value={owner(selected)} />
							</SettingRow>
							<SettingRow title="Who may act as it">
								<SettingValue value={writeAccess(selected)} />
							</SettingRow>
							<SettingRow
								title="You"
								desc={selected.canActAs ? "You may act as this agent." : "You cannot act as this agent."}
							>
								{selected.archivedAt ? <StatusLabel tone="neutral">Archived</StatusLabel> : <span />}
							</SettingRow>
						</div>
						{selected.kind !== "organization" && !selected.archivedAt && (
							<Field label="Transfer ownership to" htmlFor="agent-transfer">
								<NativeSelect
									id="agent-transfer"
									value={newOwner}
									onChange={(event) => setNewOwner(event.target.value)}
								>
									<option value="">Select new owner</option>
									{selected.kind === "team"
										? groups.map((group) => (
												<option key={group.id} value={group.id}>
													{group.name}
												</option>
											))
										: users
												.filter((user) => user.status === "active")
												.map((user) => (
													<option key={user.id} value={user.id}>
														{user.displayName}
													</option>
												))}
								</NativeSelect>
							</Field>
						)}
						<div>
							<ClassifyAction target={{ kind: "agent", id: selected.id, agentId: selected.id }} />
						</div>
					</>
				)}
				<ErrorLine error={error} />
			</FormDialog>
			<ConfirmationDialog
				open={archiving !== null}
				onOpenChange={(open) => {
					if (!open) setArchiving(null);
				}}
				title={`Archive ${archiving?.name ?? "agent"}?`}
				description="Nobody will be able to act as this agent. Its evidence and memories are kept."
				actions={
					<>
						<Button variant="outline" onClick={() => setArchiving(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								const target = archiving;
								setArchiving(null);
								if (target) void save(target, true);
							}}
						>
							Archive agent
						</Button>
					</>
				}
			/>
			<FormDialog
				open={creating}
				title="Create a team or shared agent"
				onClose={() => onCreatingChange(false)}
				busy={busy}
				onSubmit={() => void save(null)}
				footer={
					<DialogActions
						onCancel={() => onCreatingChange(false)}
						busy={busy}
						disabled={!name.trim() || !groupId}
						submit="Create agent"
					/>
				}
			>
				<p className="m-0 settings-row-description">
					A shared agent belongs to a team. Its keys are issued separately with explicit access and expiry.
				</p>
				<Field label="Agent name" htmlFor="org-agent-name">
					<Input id="org-agent-name" value={name} autoFocus onChange={(event) => setName(event.target.value)} />
				</Field>
				<Field label="Owner team" htmlFor="org-agent-team">
					<NativeSelect id="org-agent-team" value={groupId} onChange={(event) => setGroupId(event.target.value)}>
						<option value="">Select owner team</option>
						{groups.map((group) => (
							<option key={group.id} value={group.id}>
								{group.name}
							</option>
						))}
					</NativeSelect>
				</Field>
				<ErrorLine error={error} />
			</FormDialog>
		</>
	);
}
