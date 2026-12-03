import { DISPLAY_NAME_HELP, USERNAME_HELP, usernameProblem } from "@signet/core/username";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { StatusLabel, type StatusTone } from "@/components/dashboard/heading";
import { Button } from "@/components/ui/button";
import { CopyButton } from "@/components/ui/copy-button";
import { Field, Input } from "@/components/ui/field";
import { type ApiReadResult, getJSONResult } from "@/lib/api";
import { SettingRow, SettingsGroup } from "./controls";

export const CONVERT_COMMAND = "signet org convert";
export const ORGANIZATION_CONVERT_AVAILABLE = true;
const POLL_MS = 1500;
const MIN_PASSWORD = 12;

const CHANGES = [
	"Saves a snapshot of this workspace before anything changes.",
	"Creates your administrator account and a new, empty organization memory.",
	"Keeps everything you already have private to you. Nobody you invite can see it unless you share it.",
	"Keeps your connected harnesses capturing as you, without reinstalling them.",
	"Switches Signet to organization mode while it keeps running. Nothing needs a restart.",
];

export interface BrowserGrant {
	readonly csrf: string;
	readonly suggestedUsername: string;
	readonly suggestedDisplayName: string;
}
export interface LabelingAgent {
	readonly agentId: string;
	readonly status: string;
	readonly labeled: number;
	readonly error: string | null;
}
export interface ConversionStatus {
	readonly jobId: string;
	readonly status: string;
	readonly phase: string;
	readonly mode: string;
	readonly modeApplied: boolean;
	readonly revertAvailable?: boolean;
	readonly snapshot?: string | null;
	readonly error: string | null;
	readonly labeling: {
		readonly done: boolean;
		readonly pending?: number;
		readonly failed?: number;
		readonly complete?: number;
		readonly errors?: readonly string[];
		readonly agents?: readonly LabelingAgent[];
	};
}
type Step = "snapshot" | "account" | "mode" | "labeling";
type StepState = "waiting" | "running" | "done" | "failed";
export interface ConversionInput {
	readonly organizationName: string;
	readonly username: string;
	readonly displayName: string;
	readonly password: string;
}

export function sendConversion<T>(
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<ApiReadResult<T>> {
	return getJSONResult<T>(path, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

export function labelingTone(agent: LabelingAgent): StatusTone {
	if (agent.status === "complete") return "ok";
	if (agent.status === "failed") return "error";
	return "neutral";
}

export function labelingText(agent: LabelingAgent): string {
	if (agent.status === "complete") return `Done · ${agent.labeled} labeled`;
	if (agent.status === "failed") return `Failed${agent.error ? `: ${agent.error}` : ""}`;
	if (agent.status === "pending") return "Waiting";
	return `Labeling · ${agent.labeled} so far`;
}

export function LabelingRows({
	status,
	onRetry,
	retrying,
}: {
	readonly status: ConversionStatus;
	readonly onRetry?: () => void;
	readonly retrying?: boolean;
}) {
	const agents = status.labeling.agents ?? [];
	const failed = (status.labeling.failed ?? 0) > 0;
	return (
		<div className="flex flex-col">
			{agents.map((agent) => (
				<div key={agent.agentId} className="settings-list-row flex items-center justify-between gap-4">
					<span className="min-w-0 truncate font-mono text-small">{agent.agentId}</span>
					<StatusLabel tone={labelingTone(agent)}>{labelingText(agent)}</StatusLabel>
				</div>
			))}
			{failed && onRetry && (
				<div className="flex items-center gap-3 pt-2">
					<Button size="compact" variant="outline" disabled={retrying} onClick={onRetry}>
						{retrying ? "Retrying…" : "Retry labeling"}
					</Button>
					<p className="m-0 settings-row-description">
						Nothing is visible to anyone else meanwhile, and invitations stay closed until labeling finishes.
					</p>
				</div>
			)}
		</div>
	);
}

function StepRow({ title, state, detail }: { title: string; state: StepState; detail?: string }) {
	const tone: StatusTone = state === "done" ? "ok" : state === "failed" ? "error" : "neutral";
	const label =
		state === "done" ? "Done" : state === "failed" ? "Failed" : state === "running" ? "In progress" : "Waiting";
	return (
		<SettingRow title={title} desc={detail}>
			<StatusLabel tone={tone}>{label}</StatusLabel>
		</SettingRow>
	);
}

export function ConvertForm({
	grant,
	busy,
	error,
	onSubmit,
}: {
	readonly grant: BrowserGrant;
	readonly busy: boolean;
	readonly error: string | null;
	readonly onSubmit: (input: ConversionInput) => void;
}) {
	const [organizationName, setOrganizationName] = useState(
		grant.suggestedDisplayName ? `${grant.suggestedDisplayName}'s Signet` : "",
	);
	const [username, setUsername] = useState(grant.suggestedUsername);
	const [displayName, setDisplayName] = useState(grant.suggestedDisplayName);
	const [password, setPassword] = useState("");
	const [confirm, setConfirm] = useState("");
	const [touched, setTouched] = useState(false);
	const usernameError = usernameProblem(username.trim());
	const passwordError =
		password.length > 0 && password.length < MIN_PASSWORD ? `Use at least ${MIN_PASSWORD} characters.` : null;
	const confirmError = confirm.length > 0 && confirm !== password ? "The passwords don't match." : null;
	const ready = Boolean(
		organizationName.trim() &&
			displayName.trim() &&
			!usernameError &&
			password.length >= MIN_PASSWORD &&
			confirm === password,
	);
	const showUsernameError = Boolean(usernameError && (touched || username.length > 0));
	const submit = (event: FormEvent) => {
		event.preventDefault();
		setTouched(true);
		if (!ready) return;
		onSubmit({
			organizationName: organizationName.trim(),
			username: username.trim(),
			displayName: displayName.trim(),
			password,
		});
	};
	return (
		<form className="grid gap-3 pt-1 sm:grid-cols-2" onSubmit={submit} aria-label="Your administrator account">
			<div className="sm:col-span-2">
				<Field label="Organization name" htmlFor="convert-org-name" hint="Shown at sign-in and in invitations.">
					<Input
						id="convert-org-name"
						value={organizationName}
						maxLength={128}
						onChange={(event) => setOrganizationName(event.target.value)}
						required
					/>
				</Field>
			</div>
			<Field
				label="Username"
				htmlFor="convert-username"
				hint={showUsernameError ? <span className="text-destructive">{usernameError}</span> : USERNAME_HELP}
			>
				<Input
					id="convert-username"
					value={username}
					autoComplete="username"
					autoCapitalize="none"
					spellCheck={false}
					maxLength={64}
					aria-invalid={showUsernameError ? true : undefined}
					onBlur={() => setTouched(true)}
					onChange={(event) => setUsername(event.target.value)}
					required
				/>
			</Field>
			<Field label="Display name" htmlFor="convert-display-name" hint={DISPLAY_NAME_HELP}>
				<Input
					id="convert-display-name"
					value={displayName}
					autoComplete="name"
					maxLength={128}
					onChange={(event) => setDisplayName(event.target.value)}
					required
				/>
			</Field>
			<Field
				label="Password"
				htmlFor="convert-password"
				hint={passwordError ? <span className="text-destructive">{passwordError}</span> : "12 or more characters."}
			>
				<Input
					id="convert-password"
					type="password"
					autoComplete="new-password"
					value={password}
					aria-invalid={passwordError ? true : undefined}
					onChange={(event) => setPassword(event.target.value)}
					required
				/>
			</Field>
			<Field
				label="Repeat password"
				htmlFor="convert-confirm"
				hint={confirmError ? <span className="text-destructive">{confirmError}</span> : undefined}
			>
				<Input
					id="convert-confirm"
					type="password"
					autoComplete="new-password"
					value={confirm}
					aria-invalid={confirmError ? true : undefined}
					onChange={(event) => setConfirm(event.target.value)}
					required
				/>
			</Field>
			{error && (
				<p role="alert" className="m-0 text-small text-destructive sm:col-span-2">
					{error}
				</p>
			)}
			<div className="sm:col-span-2">
				<Button type="submit" size="compact" disabled={busy || (touched && !ready)}>
					{busy ? "Converting…" : "Convert to an organization"}
				</Button>
			</div>
		</form>
	);
}

export interface Progress {
	readonly steps: Record<Step, StepState>;
	readonly snapshot: string | null;
	readonly status: ConversionStatus | null;
	readonly error: string | null;
}

export const IDLE_PROGRESS: Progress = {
	steps: { snapshot: "waiting", account: "waiting", mode: "waiting", labeling: "waiting" },
	snapshot: null,
	status: null,
	error: null,
};

export function conversionSettled(status: ConversionStatus): boolean {
	return status.phase === "complete" || status.labeling.done;
}

export function ConversionProgress({
	progress,
	onRetry,
	retrying,
	onContinue,
}: {
	readonly progress: Progress;
	readonly onRetry: () => void;
	readonly retrying: boolean;
	readonly onContinue: () => void;
}) {
	const status = progress.status;
	const done = status ? conversionSettled(status) : false;
	return (
		<>
			<SettingsGroup title="Converting" aria-live="polite">
				<StepRow
					title="Save a snapshot"
					state={progress.steps.snapshot}
					detail={progress.snapshot ? `Saved to ${progress.snapshot}` : "A copy of this workspace you can restore."}
				/>
				<StepRow
					title="Create your administrator account"
					state={progress.steps.account}
					detail="Your existing memory becomes private to you."
				/>
				<StepRow
					title="Switch to organization mode"
					state={progress.steps.mode}
					detail="Signet keeps running; sign-in turns on."
				/>
				<StepRow
					title="Label your memory as private"
					state={progress.steps.labeling}
					detail="One pass per agent. Invitations open when it finishes."
				/>
				{status?.labeling.agents && status.labeling.agents.length > 0 && (
					<LabelingRows status={status} onRetry={onRetry} retrying={retrying} />
				)}
				{progress.error && (
					<p role="alert" className="m-0 pt-2 text-small text-destructive">
						{progress.error}
					</p>
				)}
			</SettingsGroup>
			{done && (
				<SettingsGroup title="Ready">
					<SettingRow
						title="Your organization is ready"
						desc="You're signed in as its administrator. Next, invite your team."
					>
						<Button size="compact" onClick={onContinue}>
							Continue
						</Button>
					</SettingRow>
				</SettingsGroup>
			)}
		</>
	);
}

export function progressSteps(status: ConversionStatus): Progress["steps"] {
	const labeling: StepState = conversionSettled(status)
		? "done"
		: (status.labeling.failed ?? 0) > 0
			? "failed"
			: "running";
	return { snapshot: "done", account: "done", mode: status.modeApplied ? "done" : "failed", labeling };
}

export function OrganizationConvertSlot({
	reload = () => window.location.assign("/"),
}: {
	readonly reload?: () => void;
}) {
	const [grant, setGrant] = useState<ApiReadResult<BrowserGrant> | null>(null);
	const [running, setRunning] = useState(false);
	const [retrying, setRetrying] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [progress, setProgress] = useState<Progress>(IDLE_PROGRESS);
	const [jobId, setJobId] = useState<string | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		let active = true;
		void getJSONResult<BrowserGrant>("/api/org/convert/browser").then((result) => {
			if (active) setGrant(result);
		});
		return () => {
			active = false;
			if (timer.current) clearTimeout(timer.current);
		};
	}, []);

	const poll = useCallback((id: string) => {
		void getJSONResult<ConversionStatus>(`/api/org/convert/${encodeURIComponent(id)}`).then((result) => {
			const status = result.data;
			if (!status) {
				setProgress((current) => ({ ...current, error: result.error ?? "Conversion status is unavailable." }));
				timer.current = setTimeout(() => poll(id), POLL_MS * 2);
				return;
			}
			setProgress((current) => ({ ...current, status, steps: progressSteps(status), error: null }));
			if (!conversionSettled(status) && (status.labeling.failed ?? 0) === 0)
				timer.current = setTimeout(() => poll(id), POLL_MS);
		});
	}, []);

	const start = async (input: ConversionInput) => {
		if (!grant?.data) return;
		const csrf = { "x-signet-convert-csrf": grant.data.csrf };
		setRunning(true);
		setFormError(null);
		setProgress({ ...IDLE_PROGRESS, steps: { ...IDLE_PROGRESS.steps, snapshot: "running" } });
		const prepared = await sendConversion<{ jobId: string; setupToken: string; snapshot: string }>(
			"/api/org/convert/prepare",
			{},
			csrf,
		);
		if (!prepared.data) {
			setRunning(false);
			setProgress(IDLE_PROGRESS);
			setFormError(prepared.error ?? "The snapshot could not be saved. Nothing changed.");
			return;
		}
		const { jobId: id, setupToken, snapshot } = prepared.data;
		setJobId(id);
		setProgress((current) => ({
			...current,
			snapshot,
			steps: { ...current.steps, snapshot: "done", account: "running", mode: "running" },
		}));
		const committed = await sendConversion<{ modeApplied: boolean }>(
			`/api/org/convert/${encodeURIComponent(id)}/commit`,
			{
				setupToken,
				organizationName: input.organizationName,
				admin: { username: input.username, displayName: input.displayName, password: input.password },
			},
			csrf,
		);
		if (!committed.data) {
			setRunning(false);
			setProgress(IDLE_PROGRESS);
			setFormError(committed.error ?? "The organization was not created. Your snapshot is kept; nothing else changed.");
			return;
		}
		const modeApplied = committed.data.modeApplied;
		setProgress((current) => ({
			...current,
			steps: { ...current.steps, account: "done", mode: modeApplied ? "done" : "failed", labeling: "running" },
		}));
		poll(id);
	};

	const retry = async () => {
		if (!jobId) return;
		setRetrying(true);
		const result = await sendConversion<ConversionStatus>(
			`/api/org/convert/${encodeURIComponent(jobId)}/labeling/retry`,
			{},
		);
		setRetrying(false);
		if (!result.data) {
			setProgress((current) => ({ ...current, error: result.error ?? "Labeling could not be retried." }));
			return;
		}
		poll(jobId);
	};

	if (running)
		return (
			<ConversionProgress progress={progress} onRetry={() => void retry()} retrying={retrying} onContinue={reload} />
		);

	return (
		<div className="flex flex-col">
			<SettingsGroup title="Turn this Signet into an organization">
				<p className="m-0 settings-row-description">
					Invite people to share an organization memory while your own memory stays private.
				</p>
				<ol className="m-0 flex list-decimal flex-col gap-1 py-2 pl-5 text-small text-muted-foreground">
					{CHANGES.map((change) => (
						<li key={change}>{change}</li>
					))}
				</ol>
			</SettingsGroup>
			<SettingsGroup title="Your administrator account">
				{grant === null ? (
					<p className="m-0 settings-row-description">Loading…</p>
				) : grant.data ? (
					<ConvertForm grant={grant.data} busy={running} error={formError} onSubmit={(input) => void start(input)} />
				) : (
					<p className="m-0 settings-row-description">
						{grant.status === 403
							? "Converting is only possible from a browser on the machine that runs Signet. Open the dashboard there, or run the command below in a terminal on that machine."
							: (grant.error ?? "Conversion is unavailable right now.")}
					</p>
				)}
			</SettingsGroup>
			<SettingsGroup title="From a terminal">
				<SettingRow title="Convert" desc="Runs the same conversion and asks the same questions.">
					<div className="flex items-center gap-1">
						<code className="ui-value settings-control">{CONVERT_COMMAND}</code>
						<CopyButton value={CONVERT_COMMAND} label="Command" />
					</div>
				</SettingRow>
				<p className="m-0 pb-2 settings-row-description">
					Changed your mind later? While you are still the only person in the organization, return to personal mode from
					Settings › General or with signet org convert --revert. Your memory, including anything captured after
					converting, stays.
				</p>
			</SettingsGroup>
		</div>
	);
}
