import { useState } from "react";
import { AddSecretDialog } from "@/components/secrets/add-secret-dialog";
import { SettingInput, SettingRow, SettingSelect, SettingsGroup } from "@/components/settings/controls";
import { DialogActions, FormDialog } from "@/components/settings/form-dialog";
import { ErrorLine, GroupHead, SettingsHeader, SettingsItem, SettingsRows } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { Field, Input, NativeSelect } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import type { OrganizationGroup, OrganizationSettings } from "@/lib/organization";
import { useAsync } from "@/lib/use-async";
import { CommandBlock, OrgQuery, sendJSON } from "./shared";

const HOUR = 3600;
const DAY = 86_400;
export const SESSION_DURATIONS = [HOUR, 8 * HOUR, 12 * HOUR, DAY, 7 * DAY, 14 * DAY, 30 * DAY, 90 * DAY];
export const CONNECTOR_DURATIONS = [7 * DAY, 30 * DAY, 90 * DAY, 180 * DAY, 365 * DAY];

export function humanDuration(seconds: number): string {
	if (seconds % DAY === 0) {
		const days = seconds / DAY;
		if (days === 365) return "1 year";
		if (days % 7 === 0 && days < 30) return days === 7 ? "1 week" : `${days / 7} weeks`;
		return days === 1 ? "1 day" : `${days} days`;
	}
	if (seconds % HOUR === 0) return seconds === HOUR ? "1 hour" : `${seconds / HOUR} hours`;
	if (seconds % 60 === 0) return seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
	return `${seconds} seconds`;
}

export function durationOptions(choices: readonly number[], current: number) {
	const values = choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b);
	return values.map((value) => ({ value: String(value), label: humanDuration(value) }));
}

export function SecurityPage({ title, description }: { readonly title: string; readonly description: string }) {
	return (
		<OrgQuery<OrganizationSettings> path="/api/org/settings">
			{(settings, refresh) => (
				<OrgQuery<{ groups: readonly OrganizationGroup[] }> path="/api/org/groups">
					{(groups) => (
						<>
							<SettingsHeader title={title} description={description} />
							<SecurityContent
								key={JSON.stringify(settings)}
								settings={settings}
								groups={groups.groups}
								refresh={refresh}
							/>
						</>
					)}
				</OrgQuery>
			)}
		</OrgQuery>
	);
}

function SecurityContent({
	settings,
	groups,
	refresh,
}: {
	readonly settings: OrganizationSettings;
	readonly groups: readonly OrganizationGroup[];
	readonly refresh: () => void;
}) {
	const secrets = useAsync(() => api.getSecrets(), { key: "secrets" });
	const [issuer, setIssuer] = useState(settings.oidc?.issuer ?? "");
	const [clientId, setClientId] = useState(settings.oidc?.clientId ?? "");
	const [secretRef, setSecretRef] = useState(settings.oidc?.clientSecretRef ?? "");
	const [groupClaim, setGroupClaim] = useState(settings.oidc?.groupClaim ?? "groups");
	const [domains, setDomains] = useState(settings.oidc?.allowedDomains.join(", ") ?? "");
	const [mapping, setMapping] = useState(settings.oidc?.groupMap ?? {});
	const [passwordLogin, setPasswordLogin] = useState(settings.passwordLogin);
	const [requireSso, setRequireSso] = useState(settings.requireSso);
	const [sessionTtl, setSessionTtl] = useState(String(settings.sessionTtlSeconds));
	const [connectorTtl, setConnectorTtl] = useState(String(settings.connectorKeyTtlSeconds));
	const [mappingOpen, setMappingOpen] = useState(false);
	const [mappingName, setMappingName] = useState("");
	const [mappingGroup, setMappingGroup] = useState("");
	const [addingSecret, setAddingSecret] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [saved, setSaved] = useState(false);
	const redirectUri = `${settings.publicUrl ?? window.location.origin}/api/auth/sso/callback`;
	const secretNames = secrets.data?.secrets ?? [];
	const save = async () => {
		setBusy(true);
		setSaved(false);
		const result = await sendJSON<OrganizationSettings>("/api/org/settings", "PATCH", {
			passwordLogin,
			requireSso,
			sessionTtlSeconds: Number(sessionTtl),
			connectorKeyTtlSeconds: Number(connectorTtl),
			oidc: issuer
				? {
						issuer,
						clientId,
						clientSecretRef: secretRef || undefined,
						scopes: settings.oidc?.scopes ?? ["openid", "profile", "email"],
						groupClaim,
						groupMap: mapping,
						allowedDomains: domains
							.split(",")
							.map((value) => value.trim())
							.filter(Boolean),
					}
				: null,
		});
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setSaved(true);
			refresh();
		}
	};
	return (
		<>
			<SettingsGroup aria-label="Single sign-on">
				<GroupHead
					label="Single sign-on (OIDC)"
					action={
						<Button variant="ghost" size="compact" onClick={() => setAddingSecret(true)}>
							Add a secret…
						</Button>
					}
				/>
				<SettingRow title="Issuer" desc="Your identity provider's OpenID Connect issuer URL.">
					<SettingInput
						label="Issuer"
						value={issuer}
						onChange={setIssuer}
						placeholder="https://login.example.com"
						type="url"
					/>
				</SettingRow>
				<SettingRow title="Client ID">
					<SettingInput label="Client ID" value={clientId} onChange={setClientId} />
				</SettingRow>
				<SettingRow title="Client secret" desc="Stored in Secrets. Only its name is kept here.">
					<SettingSelect
						value={secretRef}
						onChange={setSecretRef}
						placeholder="Choose a secret"
						options={[...new Set([...secretNames, ...(secretRef ? [secretRef] : [])])].map((name) => ({
							value: name,
							label: name,
						}))}
					/>
				</SettingRow>
				<SettingRow title="Group claim" desc="The ID token claim that lists a person's groups.">
					<SettingInput label="Group claim" value={groupClaim} onChange={setGroupClaim} />
				</SettingRow>
				<SettingRow
					title="Allowed email domains"
					desc="Comma-separated. Only these domains can sign in, and their people can join without an invitation. Leave empty to admit only linked accounts and invited people."
				>
					<SettingInput label="Allowed email domains" value={domains} onChange={setDomains} placeholder="example.com" />
				</SettingRow>
				<div className="flex flex-col gap-2 pt-2">
					<p className="m-0 settings-row-title">Redirect URI</p>
					<CommandBlock command={redirectUri} label="Redirect URI" />
				</div>
			</SettingsGroup>
			<SettingsGroup aria-label="Group mapping">
				<GroupHead
					label="Identity-provider group mapping"
					action={
						<Button variant="outline" size="compact" onClick={() => setMappingOpen(true)}>
							Add mapping
						</Button>
					}
				/>
				<SettingsRows label="Group mappings" empty="No groups are mapped. Teams are managed in Signet.">
					{Object.entries(mapping).map(([name, groupId]) => (
						<SettingsItem
							key={name}
							dense
							title={name}
							meta={`→ ${groups.find((group) => group.id === groupId)?.name ?? groupId}`}
							actions={
								<Button
									variant="ghost"
									size="compact"
									className="settings-quiet-action"
									onClick={() =>
										setMapping(Object.fromEntries(Object.entries(mapping).filter(([key]) => key !== name)))
									}
								>
									Remove
								</Button>
							}
						/>
					))}
				</SettingsRows>
			</SettingsGroup>
			<SettingsGroup title="Sign-in methods">
				<SettingRow title="Password sign-in" desc="Allow people to sign in with a username and password.">
					<Switch checked={passwordLogin} onCheckedChange={setPasswordLogin} aria-label="Password sign-in" />
				</SettingRow>
				<SettingRow
					title="Require single sign-on"
					desc="People sign in through your identity provider instead of a password."
				>
					<Switch checked={requireSso} onCheckedChange={setRequireSso} aria-label="Require single sign-on" />
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup title="Sessions">
				<SettingRow title="Browser session length" desc="How long people stay signed in to the dashboard.">
					<SettingSelect
						value={sessionTtl}
						onChange={(value) => setSessionTtl(value || sessionTtl)}
						options={durationOptions(SESSION_DURATIONS, settings.sessionTtlSeconds)}
					/>
				</SettingRow>
				<SettingRow title="Connector key lifetime" desc="How long a device's harness connection lasts before renewal.">
					<SettingSelect
						value={connectorTtl}
						onChange={(value) => setConnectorTtl(value || connectorTtl)}
						options={durationOptions(CONNECTOR_DURATIONS, settings.connectorKeyTtlSeconds)}
					/>
				</SettingRow>
			</SettingsGroup>
			<div className="flex items-center justify-end gap-3 pt-4">
				<ErrorLine error={error} />
				{saved && (
					<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
						Security settings saved.
					</p>
				)}
				<Button size="compact" disabled={busy || (Boolean(issuer) && !clientId)} onClick={() => void save()}>
					{busy ? "Saving…" : "Save changes"}
				</Button>
			</div>
			<FormDialog
				open={mappingOpen}
				title="Map an identity-provider group"
				onClose={() => setMappingOpen(false)}
				onSubmit={() => {
					setMapping({ ...mapping, [mappingName.trim()]: mappingGroup });
					setMappingName("");
					setMappingOpen(false);
				}}
				footer={
					<DialogActions
						onCancel={() => setMappingOpen(false)}
						disabled={!mappingName.trim() || !mappingGroup}
						submit="Add mapping"
					/>
				}
			>
				<Field label="Identity-provider group" htmlFor="idp-group">
					<Input
						id="idp-group"
						value={mappingName}
						autoFocus
						onChange={(event) => setMappingName(event.target.value)}
					/>
				</Field>
				<Field label="Signet team" htmlFor="idp-team">
					<NativeSelect id="idp-team" value={mappingGroup} onChange={(event) => setMappingGroup(event.target.value)}>
						<option value="">Select team</option>
						{groups.map((group) => (
							<option key={group.id} value={group.id}>
								{group.name}
							</option>
						))}
					</NativeSelect>
				</Field>
				<p className="m-0 settings-row-description">Mappings take effect when you save changes.</p>
			</FormDialog>
			<AddSecretDialog
				open={addingSecret}
				onClose={() => setAddingSecret(false)}
				onAdded={() => void secrets.refresh()}
			/>
		</>
	);
}
