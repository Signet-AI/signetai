import { ChangePasswordGroup } from "./operations";
import { RemoteAccessGroup } from "./remote-access";
import { readSingleSignOn, SingleSignOnGroup, type SingleSignOnProfile } from "./single-sign-on";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Laptop, Monitor, Plus } from "@/components/mingcute-icons";
import { ConnectorErrors } from "@/components/settings/connector-errors";
import { GroupLabel, SettingRow, SettingValue, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import { ProfileFields } from "@/components/settings/profile-fields";
import {
	ErrorLine,
	GroupHead,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	formatDate,
	relativeTime,
} from "@/components/settings/rows";
import { StatusLabel } from "@/components/dashboard/heading";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Field, Input, NativeSelect } from "@/components/ui/field";
import { getJSONResult } from "@/lib/api";
import { getDesktopBridge } from "@/lib/desktop";
import { refreshSession, useCan, useSession, useWhoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { useView } from "@/lib/view-context";
import { isEveryoneAgent } from "@/lib/organization";
import { useOrganizationAgents } from "@/components/shell/attribution";
import { CommandBlock, SecretReveal, sendJSON, QueryPanel } from "./shared";

interface KeyRecord {
	readonly id: string;
	readonly name: string;
	readonly prefix: string;
	readonly harness: string | null;
	readonly agent_id: string | null;
	readonly created_at: string;
	readonly expires_at: string | null;
	readonly last_used_at: string | null;
	readonly revoked_at: string | null;
	readonly kind: string;
}
interface PersonalAgent {
	readonly id: string;
	readonly name: string;
	readonly kind: string;
	readonly ownerUserId: string | null;
	readonly canActAs: boolean;
	readonly archivedAt: string | null;
}
interface ProfileResponse extends Partial<SingleSignOnProfile> {
	readonly identityProvider: SingleSignOnProfile["identityProvider"];
	readonly user: { readonly id: string; readonly displayName: string; readonly email: string | null };
	readonly editableFields: readonly string[];
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
	admin: "Administrator",
	operator: "Operator",
	member: "Member",
	readonly: "Read only",
	owner: "Owner",
};
export function roleLabel(role: string): string {
	return ROLE_LABELS[role] ?? role;
}

async function revoke(path: string, refresh: () => void) {
	const result = await sendJSON(path, "DELETE");
	if (result.error) toast.error(result.error);
	else refresh();
}

export function ProfileSection({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const { settingsDetail, openSettings } = useView();
	const { result, refresh } = usePanelQuery<ProfileResponse>("/api/auth/profile");
	const [name, setName] = useState(whoami?.user.displayName ?? "");
	const email = result?.data?.user.email ?? whoami?.user.email ?? "";
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [identityError, setIdentityError] = useState<string | null>(null);
	if (!whoami) return null;
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (!result?.data || result.data.identityProvider) return;
		const submitted = { displayName: name };
		setBusy(true);
		setError(null);
		const response = await sendJSON<ProfileResponse>("/api/auth/profile", "PATCH", submitted);
		if (response.error) {
			setError(response.error);
			setBusy(false);
			return;
		}
		const confirmed = await getJSONResult<ProfileResponse>("/api/auth/profile");
		if (!confirmed.data || confirmed.data.user.displayName !== submitted.displayName.trim())
			setError(confirmed.error ?? "The saved profile could not be confirmed. Refresh before retrying.");
		else {
			setName((current) =>
				current === submitted.displayName ? (confirmed.data?.user.displayName ?? current) : current,
			);
			await refreshSession();
			refresh();
			toast.success("Profile saved");
		}
		setBusy(false);
	};
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<SettingsGroup title="Profile">
				<ProfileFields
					name={name}
					email={email}
					editableFields={result?.data?.editableFields ?? []}
					ssoManaged={Boolean(result?.data?.identityProvider) || whoami.user.ssoManaged === true}
					busy={busy}
					onNameChange={setName}
					onSubmit={(event) => void submit(event)}
				/>
				<ErrorLine error={error} />
			</SettingsGroup>
			<SettingsGroup title="Account">
				<SettingRow title="Username" desc="Used to sign in with a password.">
					<SettingValue value={whoami.user.username} />
				</SettingRow>
				<SettingRow title="Role" desc={`Your role in ${whoami.organization.name}.`}>
					<SettingValue value={`${roleLabel(whoami.user.role)}${whoami.user.compliance ? " · Compliance" : ""}`} />
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup>
				<GroupLabel suffix={`· ${whoami.user.groups.length}`}>Teams</GroupLabel>
				<SettingsRows label="Your teams" empty="You don't belong to a team yet.">
					{whoami.user.groups.map((group) => (
						<SettingsItem
							key={group.id}
							dense
							title={group.name}
							cells={
								<span className="settings-item-cell">
									{roleLabel(group.role)}
									{group.managedBy === "idp" ? " · Managed by your identity provider" : ""}
								</span>
							}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			{result && (
				<QueryPanel result={result} onRetry={refresh}>
					{(data) => (
						<SingleSignOnGroup
							profile={readSingleSignOn(data)}
							outcome={settingsDetail}
							error={identityError}
							onError={setIdentityError}
							onStart={() => openSettings("profile")}
							onChanged={() => {
								refresh();
								void refreshSession();
							}}
						/>
					)}
				</QueryPanel>
			)}
			{(result?.data?.passwordSet ?? !whoami.user.ssoManaged) && <ChangePasswordGroup />}
		</>
	);
}

interface DeviceRecord {
	readonly id: string;
	readonly name: string;
	readonly platform: string | null;
	readonly created_at: string;
	readonly last_seen_at: string | null;
	readonly revoked_at: string | null;
	readonly keys: readonly KeyRecord[];
}
interface SessionRecord {
	readonly id: string;
	readonly kind: string;
	readonly device_id: string | null;
	readonly user_agent: string | null;
	readonly last_used_at: string | null;
	readonly access_expires_at: string;
	readonly revoked_at: string | null;
}

function browserName(agent: string | null): string {
	if (!agent) return "Browser";
	const browser = /Edg\//.test(agent)
		? "Edge"
		: /Firefox\//.test(agent)
			? "Firefox"
			: /Chrome\//.test(agent)
				? "Chrome"
				: /Safari\//.test(agent)
					? "Safari"
					: "Browser";
	const os = /Mac OS X/.test(agent)
		? "macOS"
		: /Windows/.test(agent)
			? "Windows"
			: /Android/.test(agent)
				? "Android"
				: /iPhone|iPad/.test(agent)
					? "iOS"
					: /Linux/.test(agent)
						? "Linux"
						: null;
	return os ? `${browser} on ${os}` : browser;
}

export function DevicesSection({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const devices = usePanelQuery<{ devices: readonly DeviceRecord[] }>("/api/auth/devices");
	const sessions = usePanelQuery<{ sessions: readonly SessionRecord[] }>("/api/auth/sessions");
	const [connect, setConnect] = useState(false);
	const [confirm, setConfirm] = useState<{ path: string; name: string; refresh: () => void } | null>(null);
	const [agentId, setAgentId] = useState("");
	const sharedAgents = (useOrganizationAgents() ?? []).filter(
		(agent) => agent.canActAs && !agent.archivedAt && agent.kind === "team",
	);
	const solo = whoami?.organization.solo === true;
	const connectCommand = `signet connect <harness>${agentId ? ` --agent ${agentId}` : ""}`;
	const commands = solo
		? `signet setup --join ${location.origin}\n${connectCommand}`
		: `signet login --url ${location.origin}\n${connectCommand}`;
	return (
		<>
			<SettingsHeader
				title={solo ? "Use Signet on another device" : title}
				description={
					solo
						? "Other devices sign in as you. Run the commands on the other device, then approve the sign-in here or with your password. Revoke a lost device below."
						: description
				}
				action={
					<Button size="compact" onClick={() => setConnect(true)}>
						<Plus aria-hidden="true" /> Connect a device
					</Button>
				}
			/>
			{whoami?.user.role === "admin" && <RemoteAccessGroup />}
			<SettingsGroup aria-label="Devices">
				<GroupLabel>Devices</GroupLabel>
				<QueryPanel
					result={devices.result}
					onRetry={devices.refresh}
					empty={devices.result?.data?.devices.length === 0}
					emptyMessage="No devices yet. Connect a device to use Signet from your harnesses."
				>
					{({ devices: list }) => (
						<SettingsRows label="Devices">
							{list.map((device) => (
								<DeviceRow
									key={device.id}
									device={device}
									onRevoke={(path, name) => setConfirm({ path, name, refresh: devices.refresh })}
								/>
							))}
						</SettingsRows>
					)}
				</QueryPanel>
			</SettingsGroup>
			<SettingsGroup aria-label="Browser sessions">
				<GroupLabel>Browser sessions</GroupLabel>
				<QueryPanel
					result={sessions.result}
					onRetry={sessions.refresh}
					empty={sessions.result?.data?.sessions.length === 0}
					emptyMessage="No sessions."
				>
					{({ sessions: list }) => (
						<SettingsRows label="Browser sessions">
							{list.map((session) => {
								const current = session.id === whoami?.credential.id;
								return (
									<SettingsItem
										key={session.id}
										leading={
											<span className="settings-item-icon">
												<Monitor className="size-[18px]" aria-hidden="true" />
											</span>
										}
										title={session.kind === "browser" ? browserName(session.user_agent) : session.kind}
										meta={`Last active ${relativeTime(session.last_used_at)} · Expires ${formatDate(session.access_expires_at)}`}
										actions={
											current ? (
												<StatusLabel tone="ok">This browser</StatusLabel>
											) : session.revoked_at ? (
												<StatusLabel tone="neutral">Revoked</StatusLabel>
											) : (
												<Button
													variant="outline"
													size="compact"
													onClick={() =>
														setConfirm({
															path: `/api/auth/sessions/${encodeURIComponent(session.id)}`,
															name: "this session",
															refresh: sessions.refresh,
														})
													}
												>
													Revoke
												</Button>
											)
										}
									/>
								);
							})}
						</SettingsRows>
					)}
				</QueryPanel>
			</SettingsGroup>
			<FormDialog open={connect} title="Connect a device" onClose={() => setConnect(false)}>
				<p className="m-0 settings-row-description">
					{solo
						? "Run these on the other device. It signs in as you after you approve it here or with your password."
						: "Run these on the other device. Signet opens a browser there so you can approve it."}
				</p>
				{sharedAgents.length > 0 && (
					<Field
						label="Agent"
						htmlFor="connect-agent"
						hint="The harness reads and writes through this agent. Run the command again to change it."
					>
						<NativeSelect id="connect-agent" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
							<option value="">Your default agent</option>
							{sharedAgents.map((agent) => (
								<option key={agent.id} value={agent.id}>
									{isEveryoneAgent(agent) ? `${agent.name} · Everyone` : `${agent.name} · Team`}
								</option>
							))}
						</NativeSelect>
					</Field>
				)}
				<CommandBlock command={commands} label="Commands" />
				<p className="m-0 settings-row-description">
					Each harness gets its own connector key. It appears here once the device signs in.
				</p>
			</FormDialog>
			<ConfirmationDialog
				open={confirm !== null}
				onOpenChange={(open) => {
					if (!open) setConfirm(null);
				}}
				title={`Revoke ${confirm?.name ?? ""}?`}
				description="It stops working on its next request. Revoking a device also revokes its sessions and connector keys."
				actions={
					<>
						<Button variant="outline" onClick={() => setConfirm(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								if (confirm) void revoke(confirm.path, confirm.refresh);
								setConfirm(null);
							}}
						>
							Revoke
						</Button>
					</>
				}
			/>
		</>
	);
}

function DeviceRow({
	device,
	onRevoke,
}: {
	readonly device: DeviceRecord;
	readonly onRevoke: (path: string, name: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const live = device.keys.filter((key) => !key.revoked_at);
	return (
		<>
			<SettingsItem
				leading={
					<span className="settings-item-icon">
						<Laptop className="size-[18px]" aria-hidden="true" />
					</span>
				}
				title={device.name}
				meta={[
					device.platform ?? "Unknown platform",
					`last seen ${relativeTime(device.last_seen_at)}`,
					live.length ? `${live.length} connector ${live.length === 1 ? "key" : "keys"}` : "no connector keys",
				].join(" · ")}
				onOpen={device.keys.length ? () => setOpen(!open) : undefined}
				openLabel={`${open ? "Hide" : "Show"} connector keys for ${device.name}`}
				actions={
					device.revoked_at ? (
						<StatusLabel tone="neutral">Revoked</StatusLabel>
					) : (
						<Button
							variant="outline"
							size="compact"
							onClick={() => onRevoke(`/api/auth/devices/${encodeURIComponent(device.id)}`, device.name)}
						>
							Revoke
						</Button>
					)
				}
			/>
			{open &&
				device.keys.map((key) => (
					<li key={key.id} className="flex flex-col gap-1 py-2 pl-[44px]">
						<div className="flex items-center gap-3">
							<div className="min-w-0 flex-1">
								<p className="m-0 truncate text-body text-[var(--home-title)]">
									{key.harness ?? key.name}{" "}
									<span className="font-mono text-small text-muted-foreground">{key.prefix}</span>
								</p>
								<p className="m-0 truncate text-small text-[var(--home-secondary)]">
									Last used {relativeTime(key.last_used_at)} · Expires {formatDate(key.expires_at)}
								</p>
							</div>
							{key.revoked_at ? (
								<StatusLabel tone="neutral">Revoked</StatusLabel>
							) : (
								<Button
									variant="outline"
									size="compact"
									onClick={() =>
										onRevoke(
											`/api/auth/${key.kind === "connector" ? "connector-keys" : "api-keys"}/${encodeURIComponent(key.id)}`,
											key.harness ?? key.name,
										)
									}
								>
									Revoke
								</Button>
							)}
						</div>
						{key.kind === "connector" && <ConnectorErrors keyId={key.id} />}
					</li>
				))}
		</>
	);
}

const EXPIRY_DAYS = [
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "365", label: "1 year" },
] as const;

function accessPresets(granted: readonly string[]) {
	const write = ["remember", "recall", "modify", "forget", "recover", "documents"].filter((item) =>
		granted.includes(item),
	);
	const presets = [
		{ value: "role", label: "Everything your role allows", permissions: granted },
		{ value: "write", label: "Read and write memories", permissions: write },
		{ value: "read", label: "Read only", permissions: granted.includes("recall") ? ["recall"] : [] },
	];
	return presets.filter(
		(preset, index) =>
			preset.permissions.length > 0 &&
			presets.findIndex((other) => other.permissions.join() === preset.permissions.join()) === index,
	);
}

export function PersonalKeysGroup({
	creating,
	onCreatingChange,
}: {
	readonly creating: boolean;
	readonly onCreatingChange: (open: boolean) => void;
}) {
	const session = useSession();
	const permissions = session.kind === "signed-in" || session.kind === "signed-out" ? (session.permissions ?? []) : [];
	const { result, refresh } = usePanelQuery<{ apiKeys: readonly KeyRecord[] }>("/api/auth/api-keys");
	const roster = usePanelQuery<{ agents: readonly PersonalAgent[] }>(creating ? "/api/agents" : null);
	const presets = accessPresets(permissions);
	const [name, setName] = useState("");
	const [agentId, setAgentId] = useState("");
	const [access, setAccess] = useState("");
	const [expiry, setExpiry] = useState("90");
	const [secret, setSecret] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<KeyRecord | null>(null);
	const preset = presets.find((item) => item.value === access) ?? presets[0];
	const close = () => {
		onCreatingChange(false);
		setError(null);
	};
	const submit = async () => {
		if (!preset) return;
		setBusy(true);
		setError(null);
		const response = await sendJSON<{ secret: string }>("/api/auth/api-keys", "POST", {
			name: name.trim(),
			kind: "personal",
			...(agentId ? { agentId } : {}),
			permissions: preset.permissions,
			expiresAt: new Date(Date.now() + Number(expiry) * 86_400_000).toISOString(),
		});
		setBusy(false);
		if (response.error || !response.data?.secret) setError(response.error ?? "The instance did not return a key.");
		else {
			setSecret(response.data.secret);
			setName("");
			close();
			refresh();
		}
	};
	const keys = result?.data?.apiKeys.filter((key) => key.kind === "personal") ?? [];
	return (
		<SettingsGroup aria-label="Your keys">
			<GroupLabel suffix={result?.data ? `· ${keys.filter((key) => !key.revoked_at).length} active` : undefined}>
				Your keys
			</GroupLabel>
			{secret && (
				<SecretReveal
					title="Copy your key now. It won't be shown again."
					value={secret}
					label="API key"
					note={
						<>
							Use it as <code className="font-mono">SIGNET_API_KEY</code> for scripts and the CLI.
						</>
					}
					onDone={() => setSecret(null)}
				/>
			)}
			<QueryPanel
				result={result}
				onRetry={refresh}
				empty={result?.data !== null && result?.data !== undefined && keys.length === 0}
				emptyMessage="No personal API keys yet."
			>
				{() => (
					<SettingsRows label="Your keys">
						{keys.map((key) => (
							<SettingsItem
								key={key.id}
								title={
									<>
										{key.name}{" "}
										<span className="font-mono text-small font-normal text-muted-foreground">{key.prefix}</span>
									</>
								}
								meta={`${key.agent_id ? `Agent ${key.agent_id}` : "Your default agent"} · last used ${relativeTime(key.last_used_at)} · expires ${formatDate(key.expires_at)}`}
								actions={
									key.revoked_at ? (
										<StatusLabel tone="neutral">Revoked</StatusLabel>
									) : (
										<Button variant="outline" size="compact" onClick={() => setRevoking(key)}>
											Revoke
										</Button>
									)
								}
							/>
						))}
					</SettingsRows>
				)}
			</QueryPanel>
			<FormDialog
				open={creating}
				title="Create a personal API key"
				onClose={close}
				busy={busy}
				onSubmit={() => void submit()}
				footer={
					<DialogActions
						onCancel={close}
						busy={busy}
						disabled={!name.trim() || !preset}
						submit={busy ? "Creating…" : "Create key"}
					/>
				}
			>
				<Field label="Name" htmlFor="personal-key-name" hint="Name it after the tool or machine, like ci-runner.">
					<Input
						id="personal-key-name"
						value={name}
						maxLength={128}
						required
						autoFocus
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<Field label="Agent" htmlFor="personal-key-agent">
					<NativeSelect id="personal-key-agent" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
						<option value="">Your default write agent</option>
						{roster.result?.data?.agents
							.filter((agent) => agent.canActAs && !agent.archivedAt)
							.map((agent) => (
								<option key={agent.id} value={agent.id}>
									{agent.name}
								</option>
							))}
					</NativeSelect>
				</Field>
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label="Access" htmlFor="personal-key-access">
						<NativeSelect
							id="personal-key-access"
							value={preset?.value ?? ""}
							onChange={(event) => setAccess(event.target.value)}
						>
							{presets.map((item) => (
								<option key={item.value} value={item.value}>
									{item.label}
								</option>
							))}
						</NativeSelect>
					</Field>
					<Field label="Expires" htmlFor="personal-key-expiry">
						<NativeSelect id="personal-key-expiry" value={expiry} onChange={(event) => setExpiry(event.target.value)}>
							{EXPIRY_DAYS.map((item) => (
								<option key={item.value} value={item.value}>
									{item.label}
								</option>
							))}
						</NativeSelect>
					</Field>
				</div>
				<ErrorLine error={error} />
			</FormDialog>
			<ConfirmationDialog
				open={revoking !== null}
				onOpenChange={(open) => {
					if (!open) setRevoking(null);
				}}
				title={`Revoke ${revoking?.name ?? "key"}?`}
				description="The key stops working on its next request. This cannot be undone."
				actions={
					<>
						<Button variant="outline" onClick={() => setRevoking(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								if (revoking) void revoke(`/api/auth/api-keys/${encodeURIComponent(revoking.id)}`, refresh);
								setRevoking(null);
							}}
						>
							Revoke key
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}

export function desktopKeysBlocked(): boolean {
	return Boolean(getDesktopBridge());
}

export function MyAgentsSection({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const canRename = useCan("modify");
	const { result, refresh } = usePanelQuery<{ agents: readonly PersonalAgent[] }>("/api/agents");
	const [creating, setCreating] = useState(false);
	const [renaming, setRenaming] = useState<PersonalAgent | null>(null);
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const close = () => {
		setCreating(false);
		setRenaming(null);
		setError(null);
	};
	const create = async () => {
		setBusy(true);
		setError(null);
		const response = await sendJSON("/api/agents", "POST", { name: value, kind: "personal" });
		setBusy(false);
		if (response.error) setError(response.error);
		else {
			close();
			refresh();
		}
	};
	const rename = async () => {
		if (!renaming) return;
		setBusy(true);
		setError(null);
		const response = await sendJSON(`/api/agents/${encodeURIComponent(renaming.id)}`, "PATCH", { name: value });
		if (response.error) {
			setError(response.error);
			setBusy(false);
			return;
		}
		const confirmed = await getJSONResult<{ agents: readonly PersonalAgent[] }>("/api/agents");
		if (!confirmed.data?.agents.some((agent) => agent.id === renaming.id && agent.name === value.trim()))
			setError(confirmed.error ?? "The renamed agent could not be confirmed. Refresh before retrying.");
		else {
			close();
			refresh();
			toast.success("Agent renamed");
		}
		setBusy(false);
	};
	const own =
		result?.data?.agents.filter((agent) => agent.kind === "personal" && agent.ownerUserId === whoami?.user.id) ?? [];
	return (
		<>
			<SettingsHeader
				title={title}
				description={description}
				action={
					<Button
						size="compact"
						onClick={() => {
							setValue("");
							setCreating(true);
						}}
					>
						<Plus aria-hidden="true" /> Create agent
					</Button>
				}
			/>
			<SettingsGroup>
				<GroupHead label="Personal agents" />
				<QueryPanel result={result} onRetry={refresh} empty={own.length === 0} emptyMessage="No personal agents.">
					{() => (
						<SettingsRows label="Personal agents">
							{own.map((agent) => (
								<SettingsItem
									key={agent.id}
									title={agent.name}
									meta={
										<>
											<span className="font-mono">{agent.id}</span>
											{agent.id === whoami?.agents.defaultWrite ? " · Default write agent" : ""}
											{agent.archivedAt ? " · Archived" : ""}
										</>
									}
									actions={
										<Button
											variant="outline"
											size="compact"
											disabled={busy || !canRename || Boolean(agent.archivedAt)}
											title={!canRename ? "Requires the modify permission" : undefined}
											onClick={() => {
												setValue(agent.name);
												setRenaming(agent);
											}}
										>
											Rename
										</Button>
									}
								/>
							))}
						</SettingsRows>
					)}
				</QueryPanel>
				<p className="m-0 settings-row-description">
					Your organization's personal-agent policy decides whether you can create more agents.
				</p>
			</SettingsGroup>
			<FormDialog
				open={creating || renaming !== null}
				title={renaming ? `Rename ${renaming.name}` : "Create a personal agent"}
				onClose={close}
				busy={busy}
				onSubmit={() => void (renaming ? rename() : create())}
				footer={
					<DialogActions
						onCancel={close}
						busy={busy}
						disabled={!value.trim()}
						submit={renaming ? "Save agent name" : "Create agent"}
					/>
				}
			>
				<Field label={renaming ? "New agent name" : "Agent name"} htmlFor="personal-agent-name">
					<Input
						id="personal-agent-name"
						name="agentName"
						value={value}
						required
						maxLength={128}
						autoFocus
						onChange={(event) => setValue(event.target.value)}
					/>
				</Field>
				<ErrorLine error={error} />
			</FormDialog>
		</>
	);
}
