import { DiagnosticsGroup, ExportGroup, HostCommand, REMOTE_FEATURE_COMMAND } from "./operations";
import { useState } from "react";
import { StatusLabel } from "@/components/dashboard/heading";
import { agentDisplayName } from "@/components/organization/controls";
import { GroupLabel, SettingRow, SettingSelect, SettingValue, SettingsGroup } from "@/components/settings/controls";
import {
	ErrorLine,
	Initials,
	ItemCell,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
	formatDateTime,
} from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { Input, NativeSelect, SearchField } from "@/components/ui/field";
import { dashboardFetch } from "@/lib/api";
import type { OrganizationAgent, OrganizationGroup, OrganizationSettings, OrganizationUser } from "@/lib/organization";
import { useWhoami } from "@/lib/session";
import {
	STUCK_CAPTURE_DETAIL,
	type TranscriptCaptureCounts,
	stuckCaptureTitle,
	stuckSessionCount,
} from "@/lib/transcript-capture";
import { usePanelQuery } from "@/lib/use-panel-query";
import { type AccessExplanation, type ActAsRow, actAsReason, memoryAbility, roleCopy } from "@/lib/organization-access";
import { roleLabel } from "./account";
import { AccessAnswer } from "./agents";
import { permissionLabel } from "./people";
import { type LookupPerson, PersonPicker } from "./person-picker";
import { OrgQuery, type RemoteHostFeatures, sendJSON } from "./shared";

export interface EffectiveAccess {
	readonly user: OrganizationUser;
	readonly role: string;
	readonly permissions: readonly string[];
	readonly groups: readonly string[];
	readonly teams?: readonly { id: string; name: string; role: string; managedBy: string }[];
	readonly actAs: readonly ActAsRow[];
	readonly readableClassifications: readonly { id: string; name: string; why?: string }[];
}

export function AccessPage({ title, description }: { readonly title: string; readonly description: string }) {
	const [person, setPerson] = useState<LookupPerson | null>(null);
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<PersonPicker label="Find a person" onSelect={setPerson} onSearch={() => setPerson(null)} />
			{person && (
				<div className="pt-6">
					<OrgQuery<EffectiveAccess> path={`/api/org/access/${encodeURIComponent(person.id)}`}>
						{(access) => (
							<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
								{(groups) => (
									<OrgQuery<{ agents: readonly OrganizationAgent[] }> path="/api/agents">
										{(agents) => <AccessContent access={access} groups={groups.groups} agents={agents.agents} />}
									</OrgQuery>
								)}
							</OrgQuery>
						)}
					</OrgQuery>
				</div>
			)}
		</>
	);
}

export function AccessContent({
	access,
	groups = [],
	agents = [],
}: {
	access: EffectiveAccess;
	groups?: readonly OrganizationGroup[];
	agents?: readonly OrganizationAgent[];
}) {
	const whoami = useWhoami();
	const organizationAgentId = whoami?.organization.agentId ?? null;
	const organizationName = whoami?.organization.name ?? "the organization";
	const [agentId, setAgentId] = useState("");
	const teams = access.groups.map((id) => groups.find((group) => group.id === id)?.name ?? "Team").join(", ");
	const name = (id: string) =>
		agentDisplayName(
			agents.find((item) => item.id === id),
			organizationAgentId,
		);
	return (
		<>
			<SettingsGroup aria-label={access.user.displayName}>
				<div className="flex items-center gap-3 pb-2">
					<Initials name={access.user.displayName} />
					<div className="min-w-0">
						<p className="m-0 text-body font-medium text-[var(--home-title)]">{access.user.displayName}</p>
						<p className="m-0 text-small text-[var(--home-secondary)]">{access.user.email ?? access.user.username}</p>
					</div>
				</div>
				<SettingRow title="Role" desc={roleCopy(access.role)}>
					<SettingValue value={roleLabel(access.role)} />
				</SettingRow>
				<SettingRow title="Teams" desc="Teams decide which shared agents someone can use.">
					<SettingValue value={teams || "None"} />
				</SettingRow>
				<SettingRow title="Can do" desc={access.permissions.map(permissionLabel).join(", ") || "Nothing"}>
					<SettingValue value={memoryAbility(access.permissions)} />
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup aria-label="Check one agent">
				<GroupLabel>Check one agent</GroupLabel>
				<NativeSelect aria-label="Agent to check" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
					<option value="">Choose an agent</option>
					{agents.map((agent) => (
						<option key={agent.id} value={agent.id}>
							{name(agent.id)}
						</option>
					))}
				</NativeSelect>
				{agentId && (
					<OrgQuery<AccessExplanation>
						path={`/api/org/access/${encodeURIComponent(access.user.id)}/agents/${encodeURIComponent(agentId)}`}
					>
						{(explanation) => <AccessAnswer explanation={explanation} />}
					</OrgQuery>
				)}
			</SettingsGroup>
			<SettingsGroup aria-label="Agents they can use">
				<GroupLabel suffix={`· ${access.actAs.length}`}>Agents they can use</GroupLabel>
				<SettingsRows label="Agents they can use" empty="No agents available.">
					{access.actAs.map((row) => (
						<SettingsItem
							key={row.agentId}
							dense
							title={name(row.agentId)}
							meta={
								row.kind === "organization"
									? "Organization agent"
									: row.kind === "team"
										? "Team agent"
										: "Personal agent"
							}
							cells={<ItemCell width={290}>{actAsReason(row, organizationName)}</ItemCell>}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<SettingsGroup aria-label="Classifications they can see">
				<GroupLabel>Classifications they can see</GroupLabel>
				<SettingsRows label="Readable classifications" empty="No classifications you can see.">
					{access.readableClassifications.map((item) => (
						<SettingsItem key={item.id} dense title={item.name} meta={item.why ?? "Audience membership"} />
					))}
				</SettingsRows>
			</SettingsGroup>
		</>
	);
}

export interface AuditEvent {
	readonly id: string;
	readonly at: string;
	readonly actor_user_id: string | null;
	readonly action: string;
	readonly target_kind: string | null;
	readonly target_id: string | null;
	readonly outcome: string;
}
export interface AuditPage {
	readonly events: readonly AuditEvent[];
	readonly nextCursor: string | null;
}

const AUDIT_RANGES = [
	{ value: "", label: "All time", days: 0 },
	{ value: "1", label: "Last 24 hours", days: 1 },
	{ value: "7", label: "Last 7 days", days: 7 },
	{ value: "30", label: "Last 30 days", days: 30 },
	{ value: "90", label: "Last 90 days", days: 90 },
] as const;
const RETENTION_DAYS = [30, 90, 180, 365, 730, 1825, 3650];

function auditOutcome(outcome: string): string {
	if (outcome === "ok" || outcome === "success") return "Succeeded";
	if (outcome === "denied") return "Denied";
	if (outcome === "error" || outcome === "failed") return "Failed";
	return outcome.charAt(0).toUpperCase() + outcome.slice(1);
}

function auditAction(action: string): string {
	const text = action.replaceAll(".", " ").replaceAll("_", " ");
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export function AuditPageView({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const admin = whoami?.user.role === "admin";
	const [actor, setActor] = useState("");
	const [action, setAction] = useState("");
	const [range, setRange] = useState("");
	const [more, setMore] = useState(false);
	const [targetKind, setTargetKind] = useState("");
	const [targetId, setTargetId] = useState("");
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [cursor, setCursor] = useState("");
	const [history, setHistory] = useState<readonly string[]>([]);
	const [exportError, setExportError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const people = usePanelQuery<{ users: readonly { id: string; display_name: string }[] }>(
		admin ? "/api/org/users" : null,
	);
	const days = AUDIT_RANGES.find((item) => item.value === range)?.days ?? 0;
	const [since] = useState(() => Date.now());
	const filters = new URLSearchParams(
		Object.entries({
			actor,
			action: action.trim(),
			targetKind: targetKind.trim(),
			targetId: targetId.trim(),
			since: from
				? new Date(`${from}T00:00:00`).toISOString()
				: days
					? new Date(since - days * 86_400_000).toISOString()
					: "",
			until: to ? new Date(`${to}T23:59:59.999`).toISOString() : "",
		}).filter(([, value]) => Boolean(value)),
	);
	const pageQuery = new URLSearchParams(filters);
	if (cursor) pageQuery.set("cursor", cursor);
	const resetPage = () => {
		setCursor("");
		setHistory([]);
	};
	const name = (id: string | null) =>
		id === whoami?.user.id
			? (whoami?.user.displayName ?? "You")
			: (people.result?.data?.users.find((person) => person.id === id)?.display_name ?? (id ? "Person" : "System"));
	const exportAudit = async () => {
		setBusy(true);
		setExportError(null);
		try {
			const response = await dashboardFetch(`/api/org/audit/export?${filters}`, {
				headers: { Accept: "application/x-ndjson" },
			});
			if (!response.ok) {
				setExportError(`Audit export failed (${response.status}).`);
				return;
			}
			const blob = await response.blob();
			if (blob.size > 64 * 1024 * 1024) {
				setExportError("Audit export exceeded 64 MiB. Narrow the time range.");
				return;
			}
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = "signet-audit.ndjson";
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch {
			setExportError("Audit export unavailable. Retry or narrow the time range.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<SettingsToolbar
				end={
					<>
						<Button variant="ghost" size="compact" aria-expanded={more} onClick={() => setMore(!more)}>
							{more ? "Fewer filters" : "More filters"}
						</Button>
						<Button variant="outline" size="compact" disabled={busy} onClick={() => void exportAudit()}>
							Export NDJSON
						</Button>
					</>
				}
			>
				<SearchField
					aria-label="Filter by action"
					placeholder="Filter by action, like auth.login"
					value={action}
					onChange={(event) => {
						setAction(event.target.value);
						resetPage();
					}}
				/>
				{admin && (
					<NativeSelect
						aria-label="Person"
						value={actor}
						onChange={(event) => {
							setActor(event.target.value);
							resetPage();
						}}
					>
						<option value="">Everyone</option>
						{people.result?.data?.users.map((person) => (
							<option key={person.id} value={person.id}>
								{person.display_name}
							</option>
						))}
					</NativeSelect>
				)}
				<NativeSelect
					aria-label="Time range"
					value={range}
					onChange={(event) => {
						setRange(event.target.value);
						resetPage();
					}}
				>
					{AUDIT_RANGES.map((item) => (
						<option key={item.value} value={item.value}>
							{item.label}
						</option>
					))}
				</NativeSelect>
			</SettingsToolbar>
			{more && (
				<SettingsToolbar>
					<Input
						aria-label="Target kind"
						placeholder="Target kind, like user"
						className="w-[150px] flex-none"
						value={targetKind}
						onChange={(event) => {
							setTargetKind(event.target.value);
							resetPage();
						}}
					/>
					<Input
						aria-label="Target ID"
						placeholder="Target ID"
						className="min-w-[120px] flex-1 font-mono"
						value={targetId}
						onChange={(event) => {
							setTargetId(event.target.value);
							resetPage();
						}}
					/>
					<Input
						aria-label="From date"
						type="date"
						className="w-[140px] flex-none"
						value={from}
						onChange={(event) => {
							setFrom(event.target.value);
							resetPage();
						}}
					/>
					<Input
						aria-label="To date"
						type="date"
						className="w-[140px] flex-none"
						value={to}
						onChange={(event) => {
							setTo(event.target.value);
							resetPage();
						}}
					/>
				</SettingsToolbar>
			)}
			<ErrorLine error={exportError} />
			<SettingsGroup aria-label="Audit events">
				<OrgQuery<AuditPage>
					path={`/api/org/audit?${pageQuery}`}
					empty={(data) => data.events.length === 0}
					emptyMessage="No events match these filters."
				>
					{(page) => (
						<>
							<SettingsRows label="Audit events">
								{page.events.map((event) => (
									<SettingsItem
										key={event.id}
										dense
										title={auditAction(event.action)}
										meta={`${name(event.actor_user_id)} · ${event.target_kind ?? "Instance"}${event.target_id ? ` ${event.target_id}` : ""}`}
										cells={
											<>
												<ItemCell width={150} optional align="right">
													{formatDateTime(event.at)}
												</ItemCell>
												<ItemCell width={96} align="right">
													<StatusLabel
														tone={
															event.outcome === "success" || event.outcome === "ok"
																? "ok"
																: event.outcome === "denied"
																	? "warn"
																	: "neutral"
														}
													>
														{auditOutcome(event.outcome)}
													</StatusLabel>
												</ItemCell>
											</>
										}
									/>
								))}
							</SettingsRows>
							{(history.length > 0 || page.nextCursor) && (
								<div className="flex justify-end gap-2 pt-2">
									<Button
										variant="ghost"
										size="compact"
										disabled={!history.length}
										onClick={() => {
											setCursor(history.at(-1) ?? "");
											setHistory(history.slice(0, -1));
										}}
									>
										Previous page
									</Button>
									<Button
										variant="ghost"
										size="compact"
										disabled={!page.nextCursor}
										onClick={() => {
											if (page.nextCursor) {
												setHistory([...history, cursor]);
												setCursor(page.nextCursor);
											}
										}}
									>
										Next page
									</Button>
								</div>
							)}
						</>
					)}
				</OrgQuery>
			</SettingsGroup>
			{admin && (
				<OrgQuery<OrganizationSettings> path="/api/org/settings">
					{(settings, refresh) => (
						<AuditRetention key={settings.auditRetentionDays} days={settings.auditRetentionDays} refresh={refresh} />
					)}
				</OrgQuery>
			)}
		</>
	);
}

function AuditRetention({ days, refresh }: { readonly days: number; readonly refresh: () => void }) {
	const [value, setValue] = useState(String(days));
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const options = (
		RETENTION_DAYS.includes(days) ? RETENTION_DAYS : [...RETENTION_DAYS, days].sort((a, b) => a - b)
	).map((item) => ({
		value: String(item),
		label: item % 365 === 0 ? (item === 365 ? "1 year" : `${item / 365} years`) : `${item} days`,
	}));
	const save = async () => {
		setBusy(true);
		const result = await sendJSON("/api/org/settings", "PATCH", { auditRetentionDays: Number(value) });
		setBusy(false);
		setError(result.error);
		if (result.data) refresh();
	};
	return (
		<SettingsGroup title="Retention">
			<SettingRow
				title="Keep audit events for"
				desc="The daemon removes older events on its own schedule. Saving does not mean cleanup has already run."
			>
				<SettingSelect value={value} onChange={(next) => setValue(next || value)} options={options} />
			</SettingRow>
			<div className="flex items-center justify-end gap-3 pt-2">
				<ErrorLine error={error} />
				<Button size="compact" disabled={busy || value === String(days)} onClick={() => void save()}>
					Save retention
				</Button>
			</div>
		</SettingsGroup>
	);
}

const FEATURE_LABELS: Readonly<Record<string, string>> = {
	"sources.github": "GitHub sources",
	"sources.filesystem": "Folder sources and connectors",
	"sources.discord": "Discord sources",
	"git.sync": "Git sync",
	"plugins.manage": "Plugins",
	"secrets.providers": "Secret providers",
	"inference.local": "Model routing and local inference",
	"harness.repair": "Harness repair",
	"config.apply": "Configuration changes",
	"skills.manage": "Skills",
	"graphiq.manage": "GraphIQ",
	"daemon.update": "Daemon updates",
};

export function RemoteHostFeaturesContent({ features }: RemoteHostFeatures) {
	return (
		<SettingsGroup aria-label="Server tasks">
			<GroupLabel>Server tasks</GroupLabel>
			<SettingRow
				title="Change what's allowed remotely"
				desc="Only on the machine that runs Signet, over its private socket, so a remote session can't widen its own reach. Use allow or deny with a feature name below."
			>
				<HostCommand command={REMOTE_FEATURE_COMMAND} label="Command" />
			</SettingRow>
			<SettingsRows label="Server tasks">
				{features.map(({ name, allowed }) => (
					<SettingsItem
						key={name}
						dense
						title={FEATURE_LABELS[name] ?? name}
						meta={<code className="font-mono">{name}</code>}
						cells={
							<StatusLabel tone={allowed ? "ok" : "neutral"}>
								{allowed ? "Allowed remotely" : "Server only"}
							</StatusLabel>
						}
					/>
				))}
			</SettingsRows>
			<p className="m-0 pt-2 settings-row-description">
				Arbitrary commands, server-path imports, and transcript-path reads remain server only.
			</p>
		</SettingsGroup>
	);
}

export function HealthPage({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	return (
		<>
			<SettingsHeader title={title} description={description} />
			<OrgQuery<Record<string, unknown>> path="/api/status">{(status) => <HealthContent status={status} />}</OrgQuery>
			<OrgQuery<{ readonly capture: TranscriptCaptureCounts }> path="/api/diagnostics/transcripts">
				{(diagnostics) => <TranscriptCaptureContent capture={diagnostics.capture} />}
			</OrgQuery>
			{whoami?.user.role === "admin" && (
				<>
					<OrgQuery<RemoteHostFeatures> path="/api/org/remote-features">
						{(policy) => <RemoteHostFeaturesContent features={policy.features} />}
					</OrgQuery>
					<OrgQuery<{
						readonly restart: boolean;
						readonly supervisor: { readonly kind: string } | null;
					}> path="/api/org/operator/capabilities">
						{(capabilities) => <DiagnosticsGroup capabilities={capabilities} />}
					</OrgQuery>
					<ExportGroup />
				</>
			)}
		</>
	);
}

export function TranscriptCaptureContent({ capture }: { readonly capture: TranscriptCaptureCounts }) {
	const stuck = stuckSessionCount(capture);
	const quarantined = typeof capture.quarantined === "number" ? capture.quarantined : 0;
	return (
		<SettingsGroup aria-label="Transcript capture">
			<GroupLabel>Transcript capture</GroupLabel>
			<SettingRow title="Stuck sessions" desc={stuck > 0 ? STUCK_CAPTURE_DETAIL : undefined}>
				<StatusLabel tone={stuck > 0 ? "warn" : "ok"}>
					{stuck > 0 ? stuckCaptureTitle(stuck) : "No stuck sessions"}
				</StatusLabel>
			</SettingRow>
			<SettingRow
				title="Quarantined captures"
				desc="Captures that crashed the daemon twice wait for an operator retry."
			>
				<StatusLabel tone={quarantined > 0 ? "warn" : "ok"}>{`${quarantined} quarantined`}</StatusLabel>
			</SettingRow>
		</SettingsGroup>
	);
}

export function HealthContent({ status }: { status: Record<string, unknown> }) {
	const auth = typeof status.auth === "object" && status.auth !== null ? status.auth : {};
	const proxy = Reflect.get(auth, "hybridProxyDetected") === true;
	return (
		<SettingsGroup aria-label="Instance">
			<GroupLabel>Instance</GroupLabel>
			{proxy && (
				<p role="alert" className="m-0 text-small text-destructive">
					Hybrid mode detected behind a proxy. Loopback trust is disabled for forwarded requests.
				</p>
			)}
			<SettingRow title="Connection" desc="Daemon-reported status.">
				<StatusLabel tone="ok">Connected</StatusLabel>
			</SettingRow>
			<SettingRow title="Version">
				<SettingValue value={typeof status.version === "string" ? status.version : "Unavailable"} />
			</SettingRow>
			<SettingRow title="Capacity" desc="Missing capacity metrics are unavailable, not healthy.">
				<SettingValue value="Unavailable" />
			</SettingRow>
		</SettingsGroup>
	);
}
