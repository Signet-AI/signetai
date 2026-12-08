import { useCallback, useMemo, useState } from "react";
import { Plus } from "@/components/mingcute-icons";
import { StatusLabel } from "@/components/dashboard/heading";
import { SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import {
	ErrorLine,
	GroupHead,
	SettingsHeader,
	SettingsItem,
	SettingsRows,
	SettingsToolbar,
	formatDate,
	relativeTime,
} from "@/components/settings/rows";
import { TrackedJob } from "@/components/organization/job";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Field, Input, NativeSelect, SearchField } from "@/components/ui/field";
import type { OrganizationAgent, OrganizationKey } from "@/lib/organization";
import { useSession, useWhoami } from "@/lib/session";
import { getDesktopBridge } from "@/lib/desktop";
import { usePanelQuery } from "@/lib/use-panel-query";
import { PersonalKeysGroup } from "./account";
import { OrgQuery, SecretReveal, sendJSON } from "./shared";

const SHARED_PRESETS = [
	{ value: "read", label: "Read only", permissions: ["recall"] },
	{
		value: "write",
		label: "Read and write memories",
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents"],
	},
] as const;
const SHARED_EXPIRY = [
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "180", label: "180 days" },
	{ value: "365", label: "1 year" },
] as const;

export function sharedKeyPresets(permissions: readonly string[]) {
	return SHARED_PRESETS.map((preset) => ({
		...preset,
		permissions: preset.permissions.filter((permission) => permissions.includes(permission)),
	})).filter((preset) => preset.permissions.length > 0);
}

export function SharedKeyDialog({
	open,
	onClose,
	agents,
	permissions,
}: {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly agents: readonly OrganizationAgent[];
	readonly permissions: readonly string[];
}) {
	const presets = sharedKeyPresets(permissions);
	const [agentId, setAgentId] = useState("");
	const [name, setName] = useState("");
	const [access, setAccess] = useState("");
	const [expiry, setExpiry] = useState("90");
	const [secret, setSecret] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const agent = agentId || agents[0]?.id || "";
	const preset = presets.find((item) => item.value === access) ?? presets[0];
	const close = () => {
		setSecret(null);
		setError(null);
		setName("");
		onClose();
	};
	const issue = async () => {
		if (!preset) return;
		setBusy(true);
		setError(null);
		const result = await sendJSON<{ secret: string }>("/api/auth/api-keys", "POST", {
			kind: "shared",
			name: name.trim(),
			agentId: agent,
			permissions: preset.permissions,
			expiresAt: new Date(Date.now() + Number(expiry) * 86_400_000).toISOString(),
		});
		setBusy(false);
		setError(result.error);
		setSecret(result.data?.secret ?? null);
	};
	const desktop = Boolean(getDesktopBridge());
	return (
		<FormDialog
			open={open}
			title="Issue a shared-agent key"
			onClose={close}
			busy={busy}
			onSubmit={() => void issue()}
			footer={
				secret || desktop ? (
					<DialogActions cancel="Close" onCancel={close} />
				) : (
					<DialogActions
						onCancel={close}
						busy={busy}
						disabled={!name.trim() || !agent || !preset}
						submit={busy ? "Issuing…" : "Issue key"}
					/>
				)
			}
		>
			{desktop ? (
				<p className="m-0 settings-row-description">Create keys from the browser dashboard or the CLI</p>
			) : secret ? (
				<SecretReveal title="Copy this key now. It will not be shown again." value={secret} label="Shared key" />
			) : (
				<>
					<p className="m-0 settings-row-description">
						For bots and CI. Only administrators and team owners can issue these keys.
					</p>
					<Field label="Key name" htmlFor="shared-key-name">
						<Input
							id="shared-key-name"
							value={name}
							maxLength={128}
							autoFocus
							onChange={(event) => setName(event.target.value)}
						/>
					</Field>
					<Field label="Shared agent" htmlFor="shared-key-agent">
						<NativeSelect id="shared-key-agent" value={agent} onChange={(event) => setAgentId(event.target.value)}>
							{agents.length === 0 && <option value="">No team agents yet</option>}
							{agents.map((item) => (
								<option key={item.id} value={item.id}>
									{item.name}
								</option>
							))}
						</NativeSelect>
					</Field>
					<div className="grid gap-3 sm:grid-cols-2">
						<Field label="Access" htmlFor="shared-key-access">
							<NativeSelect
								id="shared-key-access"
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
						<Field label="Expires" htmlFor="shared-key-expiry">
							<NativeSelect id="shared-key-expiry" value={expiry} onChange={(event) => setExpiry(event.target.value)}>
								{SHARED_EXPIRY.map((item) => (
									<option key={item.value} value={item.value}>
										{item.label}
									</option>
								))}
							</NativeSelect>
						</Field>
					</div>
				</>
			)}
			<ErrorLine error={error} />
		</FormDialog>
	);
}

export function ApiKeysPage({ title, description }: { readonly title: string; readonly description: string }) {
	const whoami = useWhoami();
	const [creating, setCreating] = useState(false);
	const desktop = Boolean(getDesktopBridge());
	return (
		<>
			<SettingsHeader
				title={title}
				description={description}
				action={
					desktop ? undefined : (
						<Button size="compact" onClick={() => setCreating(true)}>
							<Plus aria-hidden="true" /> Create key
						</Button>
					)
				}
			/>
			{desktop && <p className="settings-description mb-4">Create keys from the browser dashboard or the CLI</p>}
			<PersonalKeysGroup creating={creating} onCreatingChange={setCreating} />
			{whoami?.user.role === "admin" && <AllKeysGroup organization={whoami.organization.name} />}
		</>
	);
}

function AllKeysGroup({ organization }: { readonly organization: string }) {
	const session = useSession();
	const permissions = session.kind === "signed-in" ? (session.permissions ?? []) : [];
	const [person, setPerson] = useState("");
	const [agent, setAgent] = useState("");
	const [harness, setHarness] = useState("");
	const [search, setSearch] = useState("");
	const [issuing, setIssuing] = useState(false);
	const [revoking, setRevoking] = useState<readonly OrganizationKey[] | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const people = usePanelQuery<{ users: readonly { id: string; display_name: string }[] }>("/api/org/users");
	const agents = usePanelQuery<{ agents: readonly OrganizationAgent[] }>("/api/agents");
	const all = usePanelQuery<{ keys: readonly OrganizationKey[] }>("/api/org/keys");
	const [listVersion, setListVersion] = useState(0);
	const refreshAll = all.refresh;
	const refreshKeys = useCallback(() => {
		refreshAll();
		setListVersion((value) => value + 1);
	}, [refreshAll]);
	const harnesses = useMemo(
		() => [...new Set((all.result?.data?.keys ?? []).flatMap((key) => (key.harness ? [key.harness] : [])))].sort(),
		[all.result],
	);
	const query = new URLSearchParams(
		Object.entries({ userId: person, agentId: agent, harness }).filter(([, value]) => Boolean(value)),
	);
	const personName = (id: string | null) =>
		people.result?.data?.users.find((user) => user.id === id)?.display_name ?? (id ? "Person" : "Unassigned");
	const agentName = (id: string | null) =>
		agents.result?.data?.agents.find((item) => item.id === id)?.name ?? (id ? "Agent" : "Any agent");
	const revoke = async (keys: readonly OrganizationKey[]) => {
		setRevoking(null);
		setError(null);
		const result = await sendJSON<{ jobId: string }>("/api/org/keys/revoke", "POST", {
			ids: keys.map((key) => key.id),
		});
		setError(result.error);
		setJobId(result.data?.jobId ?? null);
	};
	return (
		<SettingsGroup aria-label="All keys">
			<GroupHead
				label={`All keys in ${organization}`}
				action={
					<Button variant="outline" size="compact" onClick={() => setIssuing(true)}>
						Issue shared-agent key
					</Button>
				}
			/>
			<SettingsToolbar>
				<SearchField
					aria-label="Search keys"
					placeholder="Search keys"
					value={search}
					onChange={(event) => setSearch(event.target.value)}
				/>
				<NativeSelect aria-label="Person" value={person} onChange={(event) => setPerson(event.target.value)}>
					<option value="">All people</option>
					{people.result?.data?.users.map((user) => (
						<option key={user.id} value={user.id}>
							{user.display_name}
						</option>
					))}
				</NativeSelect>
				<NativeSelect aria-label="Agent" value={agent} onChange={(event) => setAgent(event.target.value)}>
					<option value="">All agents</option>
					{agents.result?.data?.agents.map((item) => (
						<option key={item.id} value={item.id}>
							{item.name}
						</option>
					))}
				</NativeSelect>
				<NativeSelect aria-label="Harness" value={harness} onChange={(event) => setHarness(event.target.value)}>
					<option value="">All harnesses</option>
					{harnesses.map((item) => (
						<option key={item} value={item}>
							{item}
						</option>
					))}
				</NativeSelect>
			</SettingsToolbar>
			{jobId && <TrackedJob id={jobId} onComplete={refreshKeys} />}
			<ErrorLine error={error} />
			<OrgQuery<{ keys: readonly OrganizationKey[] }>
				key={`${jobId ?? "keys"}:${listVersion}`}
				path={`/api/org/keys?${query}`}
				empty={(data) => data.keys.length === 0}
				emptyMessage="No keys match these filters."
			>
				{(data) => {
					const needle = search.trim().toLowerCase();
					const rows = data.keys.filter((key) =>
						`${key.name} ${key.prefix} ${personName(key.user_id)}`.toLowerCase().includes(needle),
					);
					const active = rows.filter((key) => !key.revoked_at);
					return (
						<>
							<SettingsRows label="All keys" empty="No keys match this search.">
								{rows.map((key) => (
									<SettingsItem
										key={key.id}
										title={
											<>
												{key.name}{" "}
												<span className="font-mono text-small font-normal text-muted-foreground">{key.prefix}</span>
											</>
										}
										meta={[
											personName(key.user_id),
											key.harness ?? "Script",
											agentName(key.agent_id),
											`last used ${relativeTime(key.last_used_at)}`,
											`expires ${formatDate(key.expires_at)}`,
										].join(" · ")}
										actions={
											key.revoked_at ? (
												<StatusLabel tone="neutral">Revoked</StatusLabel>
											) : (
												<Button variant="outline" size="compact" onClick={() => setRevoking([key])}>
													Revoke
												</Button>
											)
										}
									/>
								))}
							</SettingsRows>
							{active.length > 1 && (
								<div className="flex justify-end pt-2">
									<Button variant="ghost" size="compact" onClick={() => setRevoking(active)}>
										Revoke all {active.length} shown
									</Button>
								</div>
							)}
						</>
					);
				}}
			</OrgQuery>
			<SharedKeyDialog
				open={issuing}
				onClose={() => {
					setIssuing(false);
					refreshKeys();
				}}
				agents={(agents.result?.data?.agents ?? []).filter((item) => item.kind === "team" && !item.archivedAt)}
				permissions={permissions}
			/>
			<ConfirmationDialog
				open={revoking !== null}
				onOpenChange={(open) => {
					if (!open) setRevoking(null);
				}}
				title={revoking?.length === 1 ? `Revoke ${revoking[0]?.name}?` : `Revoke ${revoking?.length ?? 0} keys?`}
				description="Revoked keys stop working on their next request. This cannot be undone."
				actions={
					<>
						<Button variant="outline" onClick={() => setRevoking(null)}>
							Cancel
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								if (revoking) void revoke(revoking);
							}}
						>
							Revoke
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}
