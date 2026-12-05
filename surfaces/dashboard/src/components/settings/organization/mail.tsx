import { useState } from "react";
import { SettingInput, SettingRow, SettingSelect, SettingsGroup, SettingValue } from "@/components/settings/controls";
import { ErrorLine, SettingsHeader } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { Switch } from "@/components/ui/switch";
import { OrgQuery, sendJSON } from "./shared";

export interface EmailPreset {
	readonly id: string;
	readonly label: string;
	readonly host: string;
	readonly port: number;
	readonly security: string;
	readonly username: string | null;
	readonly passwordLabel: string;
	readonly hint: string;
	readonly docsUrl: string | null;
}

export interface EmailStatus {
	readonly configured: boolean;
	readonly presets: readonly EmailPreset[];
	readonly publicUrl: string | null;
	readonly outbox: { readonly queued: number; readonly failedLastWeek: number };
	readonly settings: {
		readonly preset: string;
		readonly host: string;
		readonly port: number;
		readonly security: string;
		readonly username: string | null;
		readonly passwordSet: boolean;
		readonly fromName: string;
		readonly fromAddress: string;
		readonly replyTo: string | null;
		readonly passwordReset: boolean;
	} | null;
}

const SECURITY = [
	{ value: "tls", label: "TLS" },
	{ value: "starttls", label: "STARTTLS" },
	{ value: "none", label: "None (this machine only)" },
];

export function EmailPage({ title, description }: { readonly title: string; readonly description: string }) {
	return (
		<OrgQuery<EmailStatus> path="/api/org/email">
			{(status, refresh) => (
				<>
					<SettingsHeader title={title} description={description} />
					<EmailContent key={JSON.stringify(status.settings)} status={status} refresh={refresh} />
				</>
			)}
		</OrgQuery>
	);
}

export function emailStatusLine(status: EmailStatus): string {
	if (!status.configured) return "Not set up. Invitations are shared as links you copy.";
	const parts = [`Sending from ${status.settings?.fromAddress ?? "—"}`];
	if (status.outbox.queued) parts.push(`${status.outbox.queued} queued`);
	if (status.outbox.failedLastWeek) parts.push(`${status.outbox.failedLastWeek} failed this week`);
	return parts.join(" · ");
}

function bareHost(host: string): string {
	const lower = host.trim().toLowerCase();
	return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

export function smtpPasswordRequired(
	current: EmailStatus["settings"],
	form: { readonly host: string; readonly port: number; readonly security: string; readonly username: string },
): boolean {
	const username = form.username.trim();
	if (!username) return false;
	if (!current?.passwordSet) return true;
	return (
		bareHost(current.host) !== bareHost(form.host) ||
		current.port !== form.port ||
		current.security !== form.security ||
		current.username !== username
	);
}

function EmailContent({ status, refresh }: { readonly status: EmailStatus; readonly refresh: () => void }) {
	const current = status.settings;
	const fallback = status.presets.find((preset) => preset.id === "resend") ?? status.presets[0];
	const [presetId, setPresetId] = useState(current?.preset ?? fallback?.id ?? "other");
	const preset = status.presets.find((entry) => entry.id === presetId) ?? fallback;
	const [host, setHost] = useState(current?.host ?? preset?.host ?? "");
	const [port, setPort] = useState(String(current?.port ?? preset?.port ?? 587));
	const [security, setSecurity] = useState(current?.security ?? preset?.security ?? "starttls");
	const [username, setUsername] = useState(current?.username ?? preset?.username ?? "");
	const [password, setPassword] = useState("");
	const [fromName, setFromName] = useState(current?.fromName ?? "Signet");
	const [fromAddress, setFromAddress] = useState(current?.fromAddress ?? "");
	const [replyTo, setReplyTo] = useState(current?.replyTo ?? "");
	const [passwordReset, setPasswordReset] = useState(current?.passwordReset ?? true);
	const [busy, setBusy] = useState<"save" | "test" | "disable" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [confirmDisable, setConfirmDisable] = useState(false);
	const choosePreset = (id: string) => {
		const next = status.presets.find((entry) => entry.id === id);
		if (!next) return;
		setPresetId(next.id);
		setHost(next.host);
		setPort(String(next.port));
		setSecurity(next.security);
		setUsername(next.username ?? "");
		setPassword("");
	};
	const portNumber = Number(port);
	const needsPassword = smtpPasswordRequired(current, { host, port: portNumber, security, username });
	const valid =
		Boolean(host.trim()) &&
		Number.isInteger(portNumber) &&
		portNumber > 0 &&
		portNumber < 65536 &&
		Boolean(fromName.trim()) &&
		/^\S+@\S+\.\S+$/.test(fromAddress.trim()) &&
		(!needsPassword || Boolean(password));
	const save = async () => {
		setBusy("save");
		setError(null);
		setNotice(null);
		const result = await sendJSON<EmailStatus>("/api/org/email", "PUT", {
			preset: presetId,
			host: host.trim(),
			port: portNumber,
			security,
			username: username.trim() || null,
			...(password ? { password } : {}),
			fromName: fromName.trim(),
			fromAddress: fromAddress.trim(),
			replyTo: replyTo.trim() || null,
			passwordReset,
		});
		setBusy(null);
		setError(result.error);
		if (result.data) {
			setPassword("");
			setNotice("Email settings saved.");
			refresh();
		}
	};
	const test = async () => {
		setBusy("test");
		setError(null);
		setNotice(null);
		const result = await sendJSON<{ sent: boolean; to: string }>("/api/org/email/test", "POST", {});
		setBusy(null);
		if (result.data?.sent) setNotice(`Test email sent to ${result.data.to}.`);
		else setError(result.error ? `Test email failed: ${result.error}` : "Test email failed.");
	};
	const disable = async () => {
		setConfirmDisable(false);
		setBusy("disable");
		setError(null);
		const result = await sendJSON<{ cancelledMessages: number }>("/api/org/email", "DELETE");
		setBusy(null);
		setError(result.error);
		if (result.data) refresh();
	};
	return (
		<>
			<SettingsGroup title="Status">
				<SettingRow
					title="Email delivery"
					desc="Signet emails invitation links and password reset links. Without email, you copy invitation links yourself."
				>
					<SettingValue value={status.configured ? "On" : "Off"} />
				</SettingRow>
				<p className="m-0 settings-row-description" role="status">
					{emailStatusLine(status)}
				</p>
				{!status.publicUrl && (
					<p className="m-0 settings-row-description">
						Emailed links need a public URL. Until you set one in Settings &gt; Devices &gt; Remote access, invitations
						aren't emailed (you copy the link instead) and “Forgot password?” stays hidden.
					</p>
				)}
			</SettingsGroup>
			<SettingsGroup title="Email service">
				<SettingRow title="Provider" desc={preset?.hint}>
					<SettingSelect
						value={presetId}
						onChange={(value) => value && choosePreset(value)}
						options={status.presets.map((entry) => ({ value: entry.id, label: entry.label }))}
					/>
				</SettingRow>
				{preset?.docsUrl && (
					<p className="m-0 settings-row-description">
						Verify your sending domain (SPF and DKIM) with your provider first.{" "}
						<a href={preset.docsUrl} target="_blank" rel="noreferrer" className="underline underline-offset-2">
							{preset.label} SMTP setup
						</a>
					</p>
				)}
			</SettingsGroup>
			<SettingsGroup title="Server">
				<SettingRow title="Host">
					<SettingInput label="Host" value={host} onChange={setHost} placeholder="smtp.example.com" />
				</SettingRow>
				<SettingRow title="Port">
					<SettingInput label="Port" value={port} onChange={setPort} type="number" />
				</SettingRow>
				<SettingRow title="Security" desc="TLS for port 465, STARTTLS for 587.">
					<SettingSelect value={security} onChange={(value) => value && setSecurity(value)} options={SECURITY} />
				</SettingRow>
				<SettingRow title="Username" desc="Leave empty if the server doesn't ask you to sign in.">
					<SettingInput label="Username" value={username} onChange={setUsername} />
				</SettingRow>
				<SettingRow
					title={preset?.passwordLabel ?? "Password"}
					desc={
						current?.passwordSet && !needsPassword
							? "Stored in Signet Secrets. Leave empty to keep it."
							: "Stored in Signet Secrets, never in your settings or logs."
					}
				>
					<SettingInput
						label={preset?.passwordLabel ?? "Password"}
						type="password"
						value={password}
						onChange={setPassword}
						placeholder={current?.passwordSet && !needsPassword ? "••••••••" : undefined}
					/>
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup title="Sender">
				<SettingRow title="Sender name" desc="Shown as who the email is from.">
					<SettingInput label="Sender name" value={fromName} onChange={setFromName} />
				</SettingRow>
				<SettingRow title="From address" desc="An address on a domain your provider has verified.">
					<SettingInput
						label="From address"
						type="email"
						value={fromAddress}
						onChange={setFromAddress}
						placeholder="signet@example.com"
					/>
				</SettingRow>
				<SettingRow title="Reply-to" desc="Optional. Where replies go.">
					<SettingInput label="Reply-to" type="email" value={replyTo} onChange={setReplyTo} />
				</SettingRow>
			</SettingsGroup>
			<SettingsGroup title="Password reset">
				<SettingRow
					title="Reset forgotten passwords by email"
					desc="Adds “Forgot password?” to sign-in. Links work once and expire in 30 minutes."
				>
					<Switch
						checked={passwordReset}
						onCheckedChange={setPasswordReset}
						aria-label="Reset forgotten passwords by email"
					/>
				</SettingRow>
			</SettingsGroup>
			<div className="flex flex-wrap items-center justify-end gap-3 pt-4">
				<ErrorLine error={error} />
				{notice && (
					<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
						{notice}
					</p>
				)}
				{status.configured && (
					<>
						<Button variant="ghost" size="compact" disabled={busy !== null} onClick={() => setConfirmDisable(true)}>
							Turn off email
						</Button>
						<Button variant="outline" size="compact" disabled={busy !== null} onClick={() => void test()}>
							{busy === "test" ? "Sending…" : "Send test email"}
						</Button>
					</>
				)}
				<Button size="compact" disabled={busy !== null || !valid} onClick={() => void save()}>
					{busy === "save" ? "Saving…" : status.configured ? "Save changes" : "Turn on email"}
				</Button>
			</div>
			<ConfirmationDialog
				open={confirmDisable}
				onOpenChange={setConfirmDisable}
				title="Turn off email?"
				description="Queued emails are cancelled and the stored password is removed from Signet Secrets. Invitations go back to copied links."
				actions={
					<>
						<Button variant="outline" onClick={() => setConfirmDisable(false)}>
							Cancel
						</Button>
						<Button variant="destructive" onClick={() => void disable()}>
							Turn off email
						</Button>
					</>
				}
			/>
		</>
	);
}
