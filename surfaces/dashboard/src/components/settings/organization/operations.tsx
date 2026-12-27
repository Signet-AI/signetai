import { type FormEvent, useState } from "react";
import { StatusLabel } from "@/components/dashboard/heading";
import { SettingRow, SettingsGroup } from "@/components/settings/controls";
import { ErrorLine } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { CopyButton } from "@/components/ui/copy-button";
import { Field, Input, NativeSelect } from "@/components/ui/field";
import { downloadOrganizationExport } from "@/lib/organization-export";
import { sendJSON } from "./shared";

export const PASSWORD_RESET_COMMAND = "signet org password reset";
export const REMOTE_FEATURE_COMMAND = "signet org remote-features allow <feature>";
const MIN_PASSWORD = 12;

export function HostCommand({ command, label }: { readonly command: string; readonly label: string }) {
	return (
		<div className="flex items-center gap-1">
			<code className="ui-value settings-control">{command}</code>
			<CopyButton value={command} label={label} />
		</div>
	);
}

export function ChangePasswordGroup() {
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [repeat, setRepeat] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const short = next.length > 0 && next.length < MIN_PASSWORD;
	const mismatch = repeat.length > 0 && repeat !== next;
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (short || mismatch || !current || !next) return;
		setBusy(true);
		setError(null);
		setDone(null);
		const result = await sendJSON<{ revokedSessions: number }>("/api/auth/password", "POST", {
			currentPassword: current,
			password: next,
		});
		setBusy(false);
		if (!result.data) {
			setError(result.error ?? "Your password was not changed.");
			return;
		}
		setCurrent("");
		setNext("");
		setRepeat("");
		const ended = result.data.revokedSessions;
		setDone(
			`Password changed.${ended > 0 ? ` Signed out ${ended} other session${ended === 1 ? "" : "s"}, including the CLI and desktop app on your devices.` : ""} API keys still work.`,
		);
	};
	return (
		<SettingsGroup title="Password">
			<p className="m-0 settings-row-description">
				Changing it signs you out everywhere else: other browsers, and the CLI and desktop app on your devices. API keys
				are separate and keep working; revoke them under <a href="#settings/api-keys">API keys</a>.
			</p>
			<form
				className="grid gap-3 pt-1 sm:grid-cols-3"
				onSubmit={(event) => void submit(event)}
				aria-label="Change password"
			>
				<Field label="Current password" htmlFor="password-current">
					<Input
						id="password-current"
						type="password"
						autoComplete="current-password"
						value={current}
						onChange={(event) => setCurrent(event.target.value)}
						required
					/>
				</Field>
				<Field
					label="New password"
					htmlFor="password-new"
					hint={
						short ? <span className="text-destructive">Use at least 12 characters.</span> : "12 or more characters."
					}
				>
					<Input
						id="password-new"
						type="password"
						autoComplete="new-password"
						value={next}
						aria-invalid={short ? true : undefined}
						onChange={(event) => setNext(event.target.value)}
						required
					/>
				</Field>
				<Field
					label="Repeat new password"
					htmlFor="password-repeat"
					hint={mismatch ? <span className="text-destructive">The passwords don't match.</span> : undefined}
				>
					<Input
						id="password-repeat"
						type="password"
						autoComplete="new-password"
						value={repeat}
						aria-invalid={mismatch ? true : undefined}
						onChange={(event) => setRepeat(event.target.value)}
						required
					/>
				</Field>
				<div className="flex items-center gap-3 sm:col-span-3">
					<Button type="submit" size="compact" disabled={busy || short || mismatch || !current || !next}>
						{busy ? "Changing…" : "Change password"}
					</Button>
					{error && (
						<p role="alert" className="m-0 text-small text-destructive">
							{error}
						</p>
					)}
					{done && (
						<p role="status" className="m-0 text-small text-[var(--home-secondary)]">
							{done}
						</p>
					)}
				</div>
			</form>
			<SettingRow
				title="Forgot your password?"
				desc="While you are the only person in the organization, reset it on the machine that runs Signet. It works only over that machine's private socket, so it can't be done from a browser."
			>
				<HostCommand command={PASSWORD_RESET_COMMAND} label="Command" />
			</SettingRow>
		</SettingsGroup>
	);
}

interface Doctor {
	readonly status: string;
	readonly serverTime: string;
	readonly diagnostics: { readonly database: string; readonly content: string };
}
interface Capabilities {
	readonly restart: boolean;
	readonly supervisor: { readonly kind: string } | null;
}
const JOBS = [
	{ value: "embed.audit", label: "Audit embeddings" },
	{ value: "embed.backfill", label: "Backfill missing embeddings" },
	{ value: "queue.requeue", label: "Requeue failed pipeline jobs" },
	{ value: "queue.prune", label: "Prune finished pipeline jobs" },
] as const;

export function DiagnosticsGroup({ capabilities }: { readonly capabilities: Capabilities | null }) {
	const [doctor, setDoctor] = useState<Doctor | null>(null);
	const [job, setJob] = useState<string>(JOBS[0].value);
	const [dryRun, setDryRun] = useState(true);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		setMessage(null);
		await work();
		setBusy(false);
	};
	const check = () =>
		run(async () => {
			const result = await sendJSON<Doctor>("/api/org/operator/doctor", "GET");
			if (result.data) setDoctor(result.data);
			else setError(result.error ?? "The check did not run.");
		});
	const start = () =>
		run(async () => {
			const result = await sendJSON<{ jobId: string }>("/api/org/operator/jobs", "POST", {
				action: job,
				options: { dryRun, maxBatch: 20 },
			});
			if (result.data) setMessage(`Accepted as ${result.data.jobId}. Accepted is not finished; follow it in Audit.`);
			else setError(result.error ?? "The job was not accepted.");
		});
	const restart = () =>
		run(async () => {
			setConfirming(false);
			const result = await sendJSON<{ jobId: string }>("/api/org/operator/restart", "POST", {});
			if (result.data)
				setMessage(`Restart requested (${result.data.jobId}). The dashboard reconnects when Signet is back.`);
			else setError(result.error ?? "The restart was not requested.");
		});
	return (
		<SettingsGroup title="Diagnostics">
			<SettingRow
				title="Check this instance"
				desc={
					doctor
						? `Database ${doctor.diagnostics.database} · checked ${new Date(doctor.serverTime).toLocaleTimeString()}`
						: "Same check as signet doctor."
				}
			>
				<div className="flex items-center gap-2">
					{doctor && (
						<StatusLabel tone={doctor.status === "healthy" ? "ok" : "warn"}>
							{doctor.status === "healthy" ? "Healthy" : "Degraded"}
						</StatusLabel>
					)}
					<Button size="compact" variant="outline" disabled={busy} onClick={() => void check()}>
						Run check
					</Button>
				</div>
			</SettingRow>
			<SettingRow
				title="Maintenance job"
				desc="Bounded and audited. Preview is the default; turn it off to apply changes."
			>
				<div className="flex flex-wrap items-center gap-2">
					<NativeSelect aria-label="Maintenance job" value={job} onChange={(event) => setJob(event.target.value)}>
						{JOBS.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</NativeSelect>
					<label className="flex items-center gap-1 text-small">
						<input type="checkbox" checked={dryRun} onChange={(event) => setDryRun(event.target.checked)} />
						Preview only
					</label>
					<Button size="compact" variant="outline" disabled={busy} onClick={() => void start()}>
						Start
					</Button>
				</div>
			</SettingRow>
			<SettingRow
				title="Restart Signet"
				desc={
					capabilities?.restart
						? `Asks ${capabilities.supervisor?.kind ?? "the service manager"} to restart the daemon.`
						: "This daemon isn't run by a service manager Signet can verify, so it can't restart itself. Restart it on the machine that runs it."
				}
			>
				<Button
					size="compact"
					variant="outline"
					disabled={busy || !capabilities?.restart}
					onClick={() => setConfirming(true)}
				>
					Restart
				</Button>
			</SettingRow>
			{(message || error) && (
				<p
					role={error ? "alert" : "status"}
					className={`m-0 pb-2 text-small ${error ? "text-destructive" : "text-muted-foreground"}`}
				>
					{error ?? message}
				</p>
			)}
			<ConfirmationDialog
				open={confirming}
				onOpenChange={setConfirming}
				title="Restart Signet?"
				description="Harnesses and the dashboard lose their connection for a few seconds while the daemon restarts."
				actions={
					<>
						<Button variant="ghost" onClick={() => setConfirming(false)}>
							Cancel
						</Button>
						<Button variant="destructive" onClick={() => void restart()}>
							Restart
						</Button>
					</>
				}
			/>
		</SettingsGroup>
	);
}

export function ExportGroup() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const download = async () => {
		setBusy(true);
		setError(await downloadOrganizationExport());
		setBusy(false);
	};
	return (
		<SettingsGroup title="Export">
			<SettingRow
				title="Export the organization's evidence"
				desc="Every memory, transcript and artifact as newline-delimited JSON, the same stream signet export --org --all writes."
			>
				<Button size="compact" variant="outline" disabled={busy} onClick={() => void download()}>
					{busy ? "Preparing…" : "Download"}
				</Button>
			</SettingRow>
			<ErrorLine error={error} />
		</SettingsGroup>
	);
}
