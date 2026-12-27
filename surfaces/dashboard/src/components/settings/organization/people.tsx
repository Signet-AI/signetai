import { useState } from "react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Check, InfoIcon, Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { TrackedJob } from "@/components/organization/job";
import { GroupLabel, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	Initials,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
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
import { getDesktopBridge } from "@/lib/desktop";
import {
	ORGANIZATION_PERMISSIONS,
	ORGANIZATION_ROLES,
	type OffboardingPlan,
	type OrganizationGroup,
	type OrganizationUser,
	type OrganizationUserRow,
	offboardingRequest,
	organizationUser,
	rolePermissions,
} from "@/lib/organization";
import { usePanelQuery } from "@/lib/use-panel-query";
import { roleLabel } from "./account";
import { OrgQuery, SecretReveal, sendJSON } from "./shared";
import { COMPLIANCE_COPY, permissionCopy, roleCopy } from "@/lib/organization-access";
import { refreshSession, useWhoami } from "@/lib/session";
import { useView } from "@/lib/view-context";
import { ChangeRoleDialog, PersonDetail } from "./person";

export function permissionLabel(permission: string): string {
	return permissionCopy(permission).label;
}

export function RolesMatrix() {
	return (
		<div className="flex flex-col gap-3">
			<p className="m-0 text-small font-medium text-[var(--home-title)]">Roles</p>
			<dl className="m-0 flex flex-col gap-2">
				{ORGANIZATION_ROLES.map((role) => (
					<div key={role}>
						<dt className="text-small font-medium text-[var(--home-title)]">{roleLabel(role)}</dt>
						<dd className="m-0 text-small text-[var(--home-secondary)]">{roleCopy(role)}</dd>
					</div>
				))}
			</dl>
			<table className="w-full text-left text-small">
				<thead>
					<tr className="border-b">
						<th scope="col" className="py-1.5 pr-3 font-medium text-[var(--home-secondary)]">
							What it allows
						</th>
						{ORGANIZATION_ROLES.map((role) => (
							<th key={role} scope="col" className="px-1.5 py-1.5 text-center font-medium text-[var(--home-secondary)]">
								{roleLabel(role)}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{ORGANIZATION_PERMISSIONS.map((permission) => (
						<tr key={permission} className="h-7 border-b last:border-0" title={permissionCopy(permission).detail}>
							<th scope="row" className="pr-3 font-normal text-[var(--home-body)]">
								{permissionLabel(permission)}
							</th>
							{ORGANIZATION_ROLES.map((role) => (
								<td key={role} className="text-center">
									{rolePermissions(role).includes(permission) ? (
										<Check className="inline size-3.5" aria-label="Granted" />
									) : (
										<span className="sr-only">Not granted</span>
									)}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
			<p className="m-0 settings-row-description">
				{COMPLIANCE_COPY} Roles say what someone can do; teams decide which agents they can do it in.
			</p>
		</div>
	);
}

function RolesPopover() {
	return (
		<PopoverPrimitive.Root>
			<PopoverPrimitive.Trigger asChild>
				<Button variant="ghost" size="compact" aria-label="Roles and permissions">
					<InfoIcon aria-hidden="true" /> Roles
				</Button>
			</PopoverPrimitive.Trigger>
			<PopoverPrimitive.Portal>
				<PopoverPrimitive.Content
					align="end"
					sideOffset={6}
					className="z-50 w-[440px] max-w-[calc(100vw-24px)] rounded-[12px] border bg-popover p-4 text-popover-foreground shadow-lg"
				>
					<RolesMatrix />
				</PopoverPrimitive.Content>
			</PopoverPrimitive.Portal>
		</PopoverPrimitive.Root>
	);
}

interface InviteRow {
	readonly id: string;
	readonly email: string | null;
	readonly role: string;
	readonly created_at: string;
	readonly expires_at: string;
	readonly used_at: string | null;
	readonly email_status?: "queued" | "sent" | "failed" | "cancelled" | null;
	readonly email_error?: string | null;
}

export type InviteEmail =
	| { readonly status: "queued"; readonly to: string }
	| { readonly status: "not_sent"; readonly reason: "email_not_configured" | "no_address" | "no_public_url" };

interface CreatedInvite {
	readonly inviteUrl: string | null;
	readonly linkWarning: string | null;
	readonly email: InviteEmail;
}

export function inviteEmailMessage(email: InviteEmail): string {
	if (email.status === "queued")
		return `Invitation created. Email queued to ${email.to}; its status shows under Pending invitations. If it doesn't arrive, send them this link yourself.`;
	if (email.reason === "no_public_url")
		return "Invitation created. Email not sent: set a public URL (Settings > Devices > Remote access). Send this link yourself.";
	if (email.reason === "email_not_configured")
		return "Invitation created. Email isn't set up, so send this link yourself.";
	return "Invitation created. Send this link to the person you're inviting.";
}

export function inviteEmailState(invite: Pick<InviteRow, "email" | "email_status" | "email_error">): string | null {
	if (!invite.email || !invite.email_status) return null;
	if (invite.email_status === "sent") return "Email sent";
	if (invite.email_status === "queued")
		return invite.email_error ? `Email retrying: ${invite.email_error}` : "Email queued";
	if (invite.email_status === "failed") return `Email failed: ${invite.email_error ?? "unknown reason"}`;
	if (invite.email_status === "cancelled")
		return invite.email_error?.startsWith("Not sent")
			? invite.email_error
			: `Not sent: ${invite.email_error ?? "cancelled"}`;
	return null;
}

function expiresIn(value: string): string {
	const days = Math.ceil((new Date(value).getTime() - Date.now()) / 86_400_000);
	return days <= 1 ? "Expires within a day" : `Expires in ${days} days`;
}

export function InviteDialog({
	open,
	onClose,
	onInvited,
}: {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly onInvited?: () => void;
}) {
	const [email, setEmail] = useState("");
	const [role, setRole] = useState("member");
	const [invite, setInvite] = useState<CreatedInvite | null>(null);
	const emailSetup = usePanelQuery<{ configured: boolean }>(open ? "/api/org/email" : null);
	const emailConfigured = emailSetup.result?.data?.configured === true;
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const close = () => {
		if (invite) void refreshSession();
		setInvite(null);
		setEmail("");
		setError(null);
		onClose();
	};
	const create = async () => {
		setBusy(true);
		setError(null);
		const result = await sendJSON<CreatedInvite>("/api/org/invites", "POST", {
			email: email || undefined,
			role,
			groupIds: [],
		});
		setBusy(false);
		setError(result.error);
		setInvite(result.data ?? null);
		if (result.data) onInvited?.();
	};
	const desktop = Boolean(getDesktopBridge());
	return (
		<FormDialog
			open={open}
			title="Invite people"
			onClose={close}
			busy={busy}
			onSubmit={() => void create()}
			footer={
				invite || desktop ? (
					<DialogActions cancel="Done" onCancel={close} />
				) : (
					<DialogActions onCancel={close} busy={busy} submit={busy ? "Creating…" : "Create invitation"} />
				)
			}
		>
			{desktop ? (
				<p className="m-0 settings-row-description">Create invitations from the browser dashboard or the CLI</p>
			) : invite ? (
				<>
					<p role="status" className="m-0 settings-row-description">
						{inviteEmailMessage(invite.email)}
					</p>
					{invite.linkWarning && <p className="m-0 settings-row-description">{invite.linkWarning}</p>}
					{invite.inviteUrl && (
						<SecretReveal
							title="This link is shown once. Copy it if you need it."
							value={invite.inviteUrl}
							label="Invitation link"
							note="It expires in 7 days and works once."
						/>
					)}
				</>
			) : (
				<>
					<Field
						label="Email"
						htmlFor="invite-email"
						hint={
							emailConfigured
								? "Optional. Signet emails the invitation to this address."
								: "Optional. Set up Email in Settings to send invitations automatically."
						}
					>
						<Input
							id="invite-email"
							type="email"
							value={email}
							autoFocus
							onChange={(event) => setEmail(event.target.value)}
						/>
					</Field>
					<Field label="Role" htmlFor="invite-role">
						<NativeSelect id="invite-role" value={role} onChange={(event) => setRole(event.target.value)}>
							{ORGANIZATION_ROLES.map((value) => (
								<option key={value} value={value}>
									{roleLabel(value)}
								</option>
							))}
						</NativeSelect>
					</Field>
				</>
			)}
			<ErrorLine error={error} />
		</FormDialog>
	);
}

export function PeoplePage({ title, description }: { readonly title: string; readonly description: string }) {
	const { settingsDetail, openSettings } = useView();
	if (settingsDetail && settingsDetail !== "invite")
		return <PersonDetail key={settingsDetail} userId={settingsDetail} onBack={() => openSettings("people")} />;
	return <PeopleList title={title} description={description} invite={settingsDetail === "invite"} />;
}

function PeopleList({
	title,
	description,
	invite,
}: {
	readonly title: string;
	readonly description: string;
	readonly invite: boolean;
}) {
	const whoami = useWhoami();
	const { openSettings } = useView();
	const [q, setQ] = useState("");
	const [status, setStatus] = useState("");
	const [role, setRole] = useState("");
	const [group, setGroup] = useState("");
	const [inviting, setInviting] = useState(invite);
	const [generation, setGeneration] = useState(0);
	const groups = usePanelQuery<{ groups: readonly OrganizationGroup[] }>("/api/org/groups");
	const query = new URLSearchParams();
	for (const [key, value] of Object.entries({ q, status, role, group })) if (value) query.set(key, value);
	const solo = whoami?.organization.solo === true && !q && !status && !role && !group;
	return (
		<>
			<SettingsHeader title={title} description={description} action={<RolesPopover />} />
			<SettingsToolbar
				end={
					<Button size="compact" onClick={() => setInviting(true)}>
						<Plus aria-hidden="true" /> Invite people
					</Button>
				}
			>
				<SearchField
					aria-label="Search people"
					placeholder="Search people"
					value={q}
					onChange={(event) => setQ(event.target.value)}
				/>
				<NativeSelect aria-label="Role" value={role} onChange={(event) => setRole(event.target.value)}>
					<option value="">All roles</option>
					{ORGANIZATION_ROLES.map((value) => (
						<option key={value} value={value}>
							{roleLabel(value)}
						</option>
					))}
				</NativeSelect>
				<NativeSelect aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
					<option value="">All statuses</option>
					<option value="active">Active</option>
					<option value="deactivated">Deactivated</option>
				</NativeSelect>
				<NativeSelect aria-label="Team" value={group} onChange={(event) => setGroup(event.target.value)}>
					<option value="">All teams</option>
					{groups.result?.data?.groups.map((team) => (
						<option key={team.id} value={team.id}>
							{team.name}
						</option>
					))}
				</NativeSelect>
			</SettingsToolbar>
			<SettingsGroup aria-label="People">
				<OrgQuery<{ users: readonly OrganizationUserRow[] }>
					path={`/api/org/users?${query}`}
					empty={(data) => data.users.length === 0}
					emptyMessage="No people match these filters."
				>
					{(data, refresh) => (
						<UsersContent
							users={data.users.map(organizationUser)}
							refresh={refresh}
							onOpen={(id) => openSettings("people", id)}
						/>
					)}
				</OrgQuery>
			</SettingsGroup>
			{solo && (
				<SettingsGroup aria-label="Just you so far">
					<p className="m-0 settings-row-title">Just you so far.</p>
					<p className="m-0 settings-row-description">
						Invite someone to share agents and memory with them. You can create teams and agents before anyone joins.
					</p>
					<div className="flex gap-2 pt-3">
						<Button variant="outline" size="compact" onClick={() => setInviting(true)}>
							Invite someone
						</Button>
						<Button variant="outline" size="compact" onClick={() => openSettings("teams", "new")}>
							Create a team
						</Button>
					</div>
				</SettingsGroup>
			)}
			<PendingInvites key={generation} />
			<InviteDialog
				open={inviting}
				onClose={() => {
					setInviting(false);
					if (invite) openSettings("people");
				}}
				onInvited={() => setGeneration((n) => n + 1)}
			/>
		</>
	);
}

function PendingInvites() {
	const { result, refresh } = usePanelQuery<{ invites: readonly InviteRow[] }>("/api/org/invites");
	const [revoking, setRevoking] = useState<InviteRow | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [resending, setResending] = useState<string | null>(null);
	const [copied, setCopied] = useState<{ readonly url: string; readonly note: string } | null>(null);
	const emailSetup = usePanelQuery<{ configured: boolean; publicUrl: string | null }>("/api/org/email");
	const canEmail = emailSetup.result?.data?.configured === true && Boolean(emailSetup.result.data.publicUrl);
	const resend = async (invite: InviteRow) => {
		setResending(invite.id);
		setError(null);
		setNotice(null);
		setCopied(null);
		const response = await sendJSON<{ email: InviteEmail; inviteUrl: string | null }>(
			`/api/org/invites/${encodeURIComponent(invite.id)}/resend`,
			"POST",
			{},
		);
		setResending(null);
		setError(response.error);
		if (response.data) {
			setNotice(`${inviteEmailMessage(response.data.email)} Earlier links no longer work.`);
			if (response.data.inviteUrl)
				setCopied({ url: response.data.inviteUrl, note: "It works once, alongside the emailed link." });
		}
		refresh();
	};
	const copyLink = async (invite: InviteRow) => {
		setError(null);
		setNotice(null);
		setCopied(null);
		const response = await sendJSON<{ inviteUrl: string }>(
			`/api/org/invites/${encodeURIComponent(invite.id)}/link`,
			"POST",
			{},
		);
		setError(response.error);
		if (response.data)
			setCopied({
				url: response.data.inviteUrl,
				note: "The link you copied before no longer works. An emailed link keeps working.",
			});
	};
	const now = new Date().toISOString();
	const pending = (result?.data?.invites ?? []).filter((invite) => !invite.used_at && invite.expires_at > now);
	if (!result?.data || pending.length === 0) return null;
	return (
		<SettingsGroup aria-label="Pending invitations">
			<GroupLabel suffix={`· ${pending.length}`}>Pending invitations</GroupLabel>
			<SettingsRows label="Pending invitations">
				{pending.map((invite) => (
					<SettingsItem
						key={invite.id}
						leading={<Initials name={invite.email ?? "?"} />}
						title={invite.email ?? "Anyone with the link"}
						meta={[inviteEmailState(invite), roleLabel(invite.role), expiresIn(invite.expires_at)]
							.filter(Boolean)
							.join(" · ")}
						actions={
							<div className="flex items-center gap-2">
								<Button variant="ghost" size="compact" onClick={() => void copyLink(invite)}>
									Copy link
								</Button>
								{invite.email && canEmail && (
									<Button
										variant="ghost"
										size="compact"
										disabled={resending !== null}
										onClick={() => void resend(invite)}
									>
										{resending === invite.id ? "Sending…" : "Resend"}
									</Button>
								)}
								<Button variant="outline" size="compact" onClick={() => setRevoking(invite)}>
									Revoke
								</Button>
							</div>
						}
					/>
				))}
			</SettingsRows>
			<ErrorLine error={error} />
			{notice && (
				<p role="status" className="m-0 settings-row-description">
					{notice}
				</p>
			)}
			{copied && (
				<SecretReveal
					title="This link is shown once. Copy it if you need it."
					value={copied.url}
					label="Invitation link"
					note={copied.note}
				/>
			)}
			<ConfirmationDialog
				open={revoking !== null}
				onOpenChange={(open) => {
					if (!open) setRevoking(null);
				}}
				title="Revoke this invitation?"
				description="The link stops working immediately."
				actions={
					<>
						<Button variant="outline" onClick={() => setRevoking(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								const target = revoking;
								setRevoking(null);
								if (target)
									void sendJSON(`/api/org/invites/${encodeURIComponent(target.id)}`, "DELETE").then((response) => {
										setError(response.error);
										refresh();
										void refreshSession();
									});
							}}
						>
							Revoke invitation
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}

function userContact(user: OrganizationUser): string {
	return [user.username.toLowerCase() === user.displayName.toLowerCase() ? null : user.username, user.email]
		.filter(Boolean)
		.join(" · ");
}

export function UsersContent({
	users,
	refresh,
	onOpen,
}: {
	users: readonly OrganizationUser[];
	refresh: () => void;
	onOpen?: (userId: string) => void;
}) {
	const whoami = useWhoami();
	const [offboarding, setOffboarding] = useState<OrganizationUser | null>(null);
	const [roleUser, setRoleUser] = useState<OrganizationUser | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const update = async (user: OrganizationUser, newRole?: string) => {
		setBusy(true);
		const result = await sendJSON(
			`/api/org/users/${encodeURIComponent(user.id)}${newRole ? "" : "/reactivate"}`,
			newRole ? "PATCH" : "POST",
			newRole ? { role: newRole } : {},
		);
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setRoleUser(null);
			refresh();
		}
	};
	return (
		<>
			<ErrorLine error={error} />
			<SettingsRows label="People">
				{users.map((user) => (
					<SettingsItem
						key={user.id}
						leading={<Initials name={user.displayName} />}
						title={user.id === whoami?.user.id ? `${user.displayName} (you)` : user.displayName}
						meta={userContact(user) || undefined}
						cells={
							<>
								<ItemCell width={150}>
									{roleLabel(user.role)}
									{user.compliance ? " · Compliance" : ""}
								</ItemCell>
								<ItemCell width={120} optional>
									{user.status !== "active" ? (
										<StatusLabel tone="neutral">Deactivated</StatusLabel>
									) : user.lastActiveAt ? (
										`Active ${relativeTime(user.lastActiveAt)}`
									) : (
										"Not active yet"
									)}
								</ItemCell>
							</>
						}
						openLabel={onOpen ? `Open ${user.displayName}` : undefined}
						onOpen={onOpen ? () => onOpen(user.id) : undefined}
						actions={
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button variant="ghost" size="compact" aria-label={`Actions for ${user.displayName}`} disabled={busy}>
										⋯
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end">
									<DropdownMenuItem onSelect={() => setRoleUser(user)}>Change role…</DropdownMenuItem>
									{user.status === "active" ? (
										user.id !== whoami?.user.id && (
											<DropdownMenuItem variant="destructive" onSelect={() => setOffboarding(user)}>
												Offboard…
											</DropdownMenuItem>
										)
									) : (
										<DropdownMenuItem onSelect={() => void update(user)}>Reactivate</DropdownMenuItem>
									)}
								</DropdownMenuContent>
							</DropdownMenu>
						}
					/>
				))}
			</SettingsRows>
			{roleUser && (
				<ChangeRoleDialog
					open
					user={roleUser}
					busy={busy}
					onClose={() => setRoleUser(null)}
					onChange={(role) => void update(roleUser, role)}
				/>
			)}
			{offboarding && (
				<OffboardingDialog
					user={offboarding}
					users={users}
					onClose={() => {
						setOffboarding(null);
						refresh();
					}}
				/>
			)}
		</>
	);
}

const IMPACT_LABELS: Readonly<Record<string, string>> = {
	memories: "Memories",
	transcripts: "Transcripts",
	keys: "API keys",
	apiKeys: "API keys",
	sessions: "Active sessions",
	artifacts: "Source files",
	documents: "Documents",
	claims: "Derived claims",
};

export function OwnedAgentsNotice({ plan }: { plan: OffboardingPlan }) {
	if (!plan.ownedAgentsTruncated) return null;
	return (
		<p className="m-0 settings-row-description">
			Only the first {plan.ownedAgents?.length.toLocaleString()} agents are listed.
			{plan.mode === "transfer" && " All of this person's agents transfer."}
		</p>
	);
}
export function OffboardingImpact({ plan }: { plan: OffboardingPlan }) {
	return (
		<dl className="m-0 flex flex-col">
			{Object.entries(plan.counts).map(([kind, count]) => (
				<div key={kind} className="flex h-9 items-center justify-between border-b text-small last:border-0">
					<dt className="text-[var(--home-secondary)]">{IMPACT_LABELS[kind] ?? kind}</dt>
					<dd className="m-0 tabular-nums text-[var(--home-title)]">
						{count.toLocaleString()}
						{plan.truncatedCounts?.includes(kind) && "+"}
					</dd>
				</div>
			))}
		</dl>
	);
}

export function OffboardingDialog({
	user,
	users,
	onClose,
}: {
	user: OrganizationUser;
	users: readonly OrganizationUser[];
	onClose: () => void;
}) {
	const [step, setStep] = useState(1);
	const [mode, setMode] = useState("keep");
	const [transferTo, setTransferTo] = useState("");
	const [typed, setTyped] = useState("");
	const [plan, setPlan] = useState<OffboardingPlan | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const path = `/api/org/users/${encodeURIComponent(user.id)}/deactivate`;
	const preview = async () => {
		setBusy(true);
		setError(null);
		const result = await sendJSON<{ plan: OffboardingPlan }>(path, "POST", {
			mode,
			...(mode === "transfer" ? { transferTo } : {}),
			dryRun: true,
		});
		setBusy(false);
		setError(result.error);
		setPlan(result.data?.plan ?? null);
		if (result.data) setStep(2);
	};
	const confirm = async () => {
		const body = offboardingRequest(plan, user.displayName, typed);
		if (!body) return;
		setBusy(true);
		setError(null);
		const result = await sendJSON<{ jobId: string }>(path, "POST", body);
		setBusy(false);
		setError(result.error);
		setJobId(result.data?.jobId ?? null);
	};
	const destination = users.find((person) => person.id === transferTo)?.displayName ?? "the selected person";
	const back = () => {
		if (step > 1 && !jobId) setStep(step - 1);
		else onClose();
	};
	return (
		<FormDialog
			open
			title={`Offboard ${user.displayName}`}
			onClose={onClose}
			busy={busy}
			onSubmit={() => {
				if (jobId) return;
				if (step === 1) void preview();
				else if (step === 2) setStep(3);
				else void confirm();
			}}
			footer={
				jobId ? (
					<DialogActions cancel="Close" onCancel={onClose} />
				) : (
					<>
						<Button type="button" variant="ghost" size="compact" disabled={busy} onClick={back}>
							{step > 1 ? "Back" : "Cancel"}
						</Button>
						<Button
							type="submit"
							size="compact"
							variant={step === 3 ? "destructive" : "default"}
							disabled={
								busy ||
								(step === 1 && mode === "transfer" && !transferTo) ||
								(step === 3 && !offboardingRequest(plan, user.displayName, typed))
							}
						>
							{step === 1 ? "Preview offboarding" : step === 2 ? "Continue" : `Offboard ${user.displayName}`}
						</Button>
					</>
				)
			}
		>
			<p className="m-0 font-mono text-[9.5px] uppercase tracking-[0.08em] text-muted-foreground">
				{jobId
					? "Follow the offboarding job to its durable result"
					: `Step ${step} of 3 · ${step === 1 ? "Material handling" : step === 2 ? "Impact preview" : "Confirm"}`}
			</p>
			{jobId ? (
				<TrackedJob id={jobId} />
			) : step === 1 ? (
				<>
					<p className="m-0 settings-row-description">
						Authorship is preserved when ownership is transferred. All active sessions and API keys will be revoked.
					</p>
					<Field label="Material handling" htmlFor="offboard-mode">
						<NativeSelect
							id="offboard-mode"
							value={mode}
							onChange={(event) => {
								setMode(event.target.value);
								setPlan(null);
							}}
						>
							<option value="keep">Keep evidence and ownership</option>
							<option value="transfer">Transfer agent ownership</option>
							<option value="purge">Purge authored material</option>
						</NativeSelect>
					</Field>
					{mode === "transfer" && (
						<Field label="New agent owner" htmlFor="offboard-transfer">
							<NativeSelect
								id="offboard-transfer"
								value={transferTo}
								onChange={(event) => setTransferTo(event.target.value)}
							>
								<option value="">Select a person</option>
								{users
									.filter((person) => person.id !== user.id && person.status === "active")
									.map((person) => (
										<option key={person.id} value={person.id}>
											{person.displayName}
										</option>
									))}
							</NativeSelect>
						</Field>
					)}
				</>
			) : step === 2 && plan ? (
				<>
					<OffboardingImpact plan={plan} />
					<OwnedAgentsNotice plan={plan} />
					{plan.ownedAgents && plan.ownedAgents.length > 0 && (
						<dl className="m-0 flex flex-col">
							{plan.ownedAgents.map((agent) => (
								<div key={agent.id} className="flex h-9 items-center justify-between border-b text-small last:border-0">
									<dt className="text-[var(--home-secondary)]">{agent.name}</dt>
									<dd className="m-0 text-[var(--home-title)]">{agent.transferTo?.displayName ?? "Unchanged"}</dd>
								</div>
							))}
						</dl>
					)}
					<p className="m-0 settings-row-description">
						{mode === "transfer"
							? `Personal agents transfer to ${destination}. Authorship stays with ${user.displayName}.`
							: mode === "purge"
								? "Authored evidence and its derived state will be purged. Existing agent ownership is unchanged."
								: "Evidence and agent ownership stay in place. The deactivated person can no longer act as their agents."}{" "}
						API keys and active sessions are revoked, never transferred.
					</p>
				</>
			) : (
				<>
					<p className="m-0 settings-row-description">
						Offboarding prevents {user.displayName} from signing in. Revoked keys and sessions cannot be restored.
					</p>
					<Field label={`Type ${user.displayName} to confirm`} htmlFor="offboard-confirm">
						<Input
							id="offboard-confirm"
							value={typed}
							autoComplete="off"
							onChange={(event) => setTyped(event.target.value)}
						/>
					</Field>
				</>
			)}
			<ErrorLine error={error} />
		</FormDialog>
	);
}
