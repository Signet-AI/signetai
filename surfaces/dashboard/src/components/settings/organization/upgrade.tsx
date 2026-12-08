import { type ReactNode, useEffect, useRef, useState } from "react";
import { StatusLabel, type StatusTone } from "@/components/dashboard/heading";
import { GroupLabel, SettingRow, SettingsGroup } from "@/components/settings/controls";
import { FormDialog } from "@/components/settings/form-dialog";
import { ErrorLine, SettingsItem, SettingsRows } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { Field, Input, NativeSelect } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { type ApiReadResult, getJSONResult } from "@/lib/api";
import {
	type UpgradeInventory,
	type UpgradeJob,
	upgradeDeadline,
	upgradeDeadlineInput,
} from "@/lib/organization-upgrade";
import { usePanelQuery } from "@/lib/use-panel-query";
import { QueryPanel } from "./shared";

const STATUS_TONE: Readonly<Record<UpgradeJob["status"], StatusTone>> = {
	pending: "neutral",
	running: "neutral",
	complete: "ok",
	failed: "error",
	cancelled: "warn",
};

export function OrganizationUpgrade({ onUpdated }: { readonly onUpdated: () => void }) {
	const { result, refresh } = usePanelQuery<UpgradeInventory>("/api/org/upgrade");
	const [open, setOpen] = useState(false);
	const [selected, setSelected] = useState<UpgradeJob | undefined>();
	const inventory = result?.data;
	if (
		result &&
		!result.error &&
		inventory &&
		inventory.agents.length === 0 &&
		inventory.keys.length === 0 &&
		inventory.jobs.length === 0
	)
		return null;
	const close = () => {
		setOpen(false);
		refresh();
		onUpdated();
	};
	return (
		<SettingsGroup aria-label="Upgrade a team-mode workspace">
			<GroupLabel>Upgrade a team-mode workspace</GroupLabel>
			<QueryPanel result={result} onRetry={refresh}>
				{(data) => (
					<>
						<SettingRow
							title={`${data.agents.length} legacy ${data.agents.length === 1 ? "agent" : "agents"} · ${data.keys.length} unowned ${data.keys.length === 1 ? "key" : "keys"}`}
							desc={
								data.legacyKeyDeadline
									? `Unassigned keys stop working after ${new Date(data.legacyKeyDeadline).toLocaleString()}. Nothing changes before you confirm.`
									: "Review existing agent ownership, unowned keys, and the legacy-key deadline. Nothing changes before you confirm."
							}
						>
							<Button
								variant="outline"
								size="compact"
								onClick={() => {
									setSelected(undefined);
									setOpen(true);
								}}
							>
								Review upgrade
							</Button>
						</SettingRow>
						{data.jobs.length > 0 && (
							<SettingsRows label="Upgrade jobs">
								{data.jobs.map((job) => (
									<SettingsItem
										key={job.id}
										dense
										title={job.phase === "draft" ? "Draft upgrade" : "Upgrade job"}
										cells={<StatusLabel tone={STATUS_TONE[job.status]}>{job.status}</StatusLabel>}
										openLabel={`Open ${job.phase === "draft" ? "draft" : "upgrade job"}`}
										onOpen={() => {
											setSelected(job);
											setOpen(true);
										}}
									/>
								))}
							</SettingsRows>
						)}
						<FormDialog open={open} title="Upgrade a team-mode workspace" onClose={close} size="wide" bare>
							{open && (
								<UpgradeWizard key={selected?.id ?? "new"} inventory={data} initialJob={selected} onClose={close} />
							)}
						</FormDialog>
					</>
				)}
			</QueryPanel>
		</SettingsGroup>
	);
}

function Step({
	title,
	description,
	children,
	footer,
}: {
	readonly title: string;
	readonly description?: string;
	readonly children: ReactNode;
	readonly footer: ReactNode;
}) {
	return (
		<>
			<section aria-label={title} className="cs-body">
				<div>
					<p className="m-0 text-body font-medium text-[var(--home-title)]">{title}</p>
					{description && <p className="m-0 settings-row-description">{description}</p>}
				</div>
				{children}
			</section>
			<footer className="cs-foot">{footer}</footer>
		</>
	);
}

export function UpgradeWizard({
	inventory,
	initialJob,
	onClose,
}: {
	readonly inventory: UpgradeInventory;
	readonly initialJob?: UpgradeJob;
	readonly onClose: () => void;
}) {
	const [step, setStep] = useState(initialJob?.phase === "draft" ? 3 : 0);
	const [job, setJob] = useState(initialJob ?? null);
	const [mappings, setMappings] = useState<Readonly<Record<string, string>>>(() =>
		Object.fromEntries(
			initialJob?.preview.agents.map((agent) => [
				agent.agentId,
				agent.kind === "personal"
					? `user:${agent.ownerUserId}`
					: agent.kind === "team"
						? `team:${agent.ownerGroupId}`
						: "organization",
			]) ?? [],
		),
	);
	const [keys, setKeys] = useState<Readonly<Record<string, string>>>(() =>
		Object.fromEntries(
			initialJob?.preview.keys.map((key) => [
				key.id,
				key.action === "assign" ? `user:${key.userId}` : key.action === "revoke" ? "revoke" : "later",
			]) ?? [],
		),
	);
	const [deadline, setDeadline] = useState(() =>
		upgradeDeadlineInput(initialJob?.preview.legacyKeyDeadline ?? inventory.legacyKeyDeadline),
	);
	const [reviewed, setReviewed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [poll, setPoll] = useState<ApiReadResult<UpgradeJob> | null>(null);
	const [retry, setRetry] = useState(0);
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	useEffect(() => {
		if (job?.status !== "running") return;
		const abort = new AbortController();
		let pending = false;
		let forbidden = false;
		const read = async () => {
			if (pending || forbidden) return;
			pending = true;
			const result = await getJSONResult<UpgradeJob>(`/api/org/upgrade/${encodeURIComponent(job.id)}`, {
				signal: abort.signal,
			});
			pending = false;
			if (abort.signal.aborted) return;
			setPoll(result);
			if (result.data) setJob(result.data);
			if (result.status === 401 || result.status === 403) forbidden = true;
		};
		void read();
		const timer = setInterval(() => void read(), 500);
		return () => {
			abort.abort();
			clearInterval(timer);
		};
	}, [job?.id, job?.status, retry]);
	const send = async (path: string, method: string, body: unknown) => {
		if (busy) return;
		const abort = new AbortController();
		request.current = abort;
		setBusy(true);
		setError(null);
		const result = await getJSONResult<UpgradeJob>(path, {
			method,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: abort.signal,
		});
		if (abort.signal.aborted) return;
		setBusy(false);
		if (result.data) {
			setJob(result.data);
			setStep(3);
			setReviewed(false);
			if (result.data.status === "running") setRetry((value) => value + 1);
		} else setError(result.error ?? "The operation was not accepted. No completion is being reported.");
	};
	const preview = async () => {
		const date = upgradeDeadline(deadline);
		if (!date) {
			setError("Enter a valid legacy-key deadline.");
			return;
		}
		const agents = inventory.agents.flatMap<{
			agentId: string;
			kind: "personal" | "team";
			ownerUserId?: string;
			ownerGroupId?: string;
		}>((agent) => {
			const target = mappings[agent.id] ?? "organization";
			if (target.startsWith("user:"))
				return [{ agentId: agent.id, kind: "personal", ownerUserId: target.slice(5), ownerGroupId: undefined }];
			if (target.startsWith("team:"))
				return [{ agentId: agent.id, kind: "team", ownerGroupId: target.slice(5), ownerUserId: undefined }];
			return [];
		});
		const actions = inventory.keys.flatMap<{ id: string; action: "assign" | "revoke"; userId?: string }>((key) => {
			const target = keys[key.id] ?? "later";
			if (target.startsWith("user:")) return [{ id: key.id, action: "assign", userId: target.slice(5) }];
			if (target === "revoke") return [{ id: key.id, action: "revoke", userId: undefined }];
			return [];
		});
		const plan = { mappings: agents, keys: actions, legacyKeyDeadline: date };
		if (job?.phase === "draft")
			await send(`/api/org/upgrade/${encodeURIComponent(job.id)}`, "PUT", { revision: job.revision, plan });
		else await send("/api/org/upgrade/preview", "POST", plan);
	};
	const control = (action: "confirm" | "cancel" | "resume") => {
		if (!job || (action === "confirm" && !reviewed)) return;
		void send(`/api/org/upgrade/${encodeURIComponent(job.id)}/${action}`, "POST", { revision: job.revision });
	};
	const applied = job && job.phase !== "draft";
	const close = (
		<Button type="button" variant="ghost" size="compact" onClick={onClose}>
			Close upgrade
		</Button>
	);
	const errorLine = <ErrorLine error={error} />;
	if (applied)
		return (
			<Step
				title={
					job.phase === "complete" ? "Upgrade complete" : job.phase === "cancelled" ? "Draft cancelled" : "Upgrade job"
				}
				footer={
					<>
						{job.phase === "applying" && (
							<Button variant="outline" size="compact" disabled={busy} onClick={() => control("resume")}>
								Retry continuation
							</Button>
						)}
						{close}
					</>
				}
			>
				<StatusLabel tone={STATUS_TONE[job.status]}>{job.status}</StatusLabel>
				<p className="m-0 settings-row-description">
					{job.completedSteps} of {job.totalSteps} ownership, key, and deadline steps are durably complete. These are
					configuration steps, not memory counts.
				</p>
				{job.status === "running" && (
					<p role="status" className="m-0 settings-row-description">
						Accepted and running. Closing this screen does not cancel the job. The daemon resumes committed progress
						after a restart.
					</p>
				)}
				{job.error && (
					<p role="alert" className="m-0 text-small text-destructive">
						Upgrade stopped: {job.error}. Completed steps are retained. Resolve the conflict, then resume the same
						reviewed plan.
					</p>
				)}
				{poll?.error && (
					<QueryPanel result={poll} onRetry={() => setRetry((value) => value + 1)}>
						{() => null}
					</QueryPanel>
				)}
				{errorLine}
			</Step>
		);
	if (step === 0)
		return (
			<Step
				title="Map existing agents"
				description="Map each existing agent to a person, a team, or organization memory. Unmapped agents fall back to the organization."
				footer={
					<>
						{close}
						<Button size="compact" onClick={() => setStep(1)}>
							Continue
						</Button>
					</>
				}
			>
				<div className="flex flex-col">
					{inventory.agents.map((agent) => (
						<SettingRow key={agent.id} title={agent.name}>
							<NativeSelect
								aria-label={agent.name}
								className="settings-control"
								value={mappings[agent.id] ?? "organization"}
								onChange={(event) => {
									const value = event.target.value;
									setMappings((previous) => ({ ...previous, [agent.id]: value }));
								}}
							>
								<option value="organization">Organization memory — default fallback</option>
								{inventory.users.map((user) => (
									<option key={user.id} value={`user:${user.id}`}>
										Person: {user.name}
									</option>
								))}
								{inventory.groups.map((group) => (
									<option key={group.id} value={`team:${group.id}`}>
										Team: {group.name}
									</option>
								))}
							</NativeSelect>
						</SettingRow>
					))}
				</div>
				{inventory.agents.length === 0 && (
					<p className="m-0 settings-row-description">
						No legacy agents need mapping. You can still manage unowned keys and the deadline.
					</p>
				)}
				<p className="m-0 settings-row-description">
					Original agent IDs, evidence, authorship, classifications, and citations are retained. This does not invent
					author users or replace your users' existing default personal agents.
				</p>
				{errorLine}
			</Step>
		);
	if (step === 1)
		return (
			<Step
				title="Unowned API keys"
				description="Assign each existing key to a person, revoke it, or leave it unassigned until the explicit deadline."
				footer={
					<>
						<Button variant="ghost" size="compact" onClick={() => setStep(0)}>
							Back
						</Button>
						<Button size="compact" onClick={() => setStep(2)}>
							Continue
						</Button>
					</>
				}
			>
				<div className="flex flex-col">
					{inventory.keys.map((key) => (
						<SettingRow
							key={key.id}
							title={
								<>
									{key.name}{" "}
									<span className="font-mono text-small font-normal text-muted-foreground">{key.prefix}</span>
								</>
							}
						>
							<NativeSelect
								aria-label={`Owner for ${key.name}`}
								className="settings-control"
								value={keys[key.id] ?? "later"}
								onChange={(event) => {
									const value = event.target.value;
									setKeys((previous) => ({ ...previous, [key.id]: value }));
								}}
							>
								<option value="later">Assign later — deadline applies</option>
								<option value="revoke">Revoke on confirmation</option>
								{inventory.users.map((user) => (
									<option key={user.id} value={`user:${user.id}`}>
										{user.name}
									</option>
								))}
							</NativeSelect>
						</SettingRow>
					))}
				</div>
				{inventory.keys.length === 0 && <p className="m-0 settings-row-description">No unowned legacy keys remain.</p>}
				<p className="m-0 settings-row-description">
					Assigned keys retain their existing permissions and bindings, bounded by the assigned user's access.
					Revocation takes effect on the next request.
				</p>
				{errorLine}
			</Step>
		);
	if (step === 2)
		return (
			<Step
				title="Legacy key deadline"
				description="After this exact deadline, the daemon rejects every remaining unassigned legacy key."
				footer={
					<>
						<Button variant="ghost" size="compact" onClick={() => setStep(1)}>
							Back
						</Button>
						<Button size="compact" disabled={busy || !upgradeDeadline(deadline)} onClick={() => void preview()}>
							Review dry run
						</Button>
					</>
				}
			>
				<Field label="Legacy key deadline" htmlFor="upgrade-deadline" hint="Your local time.">
					<Input
						id="upgrade-deadline"
						type="datetime-local"
						value={deadline}
						onChange={(event) => setDeadline(event.target.value)}
					/>
				</Field>
				{upgradeDeadline(deadline) && new Date(deadline).getTime() <= Date.now() && (
					<p role="alert" className="m-0 text-small text-destructive">
						This deadline has passed. Remaining unassigned keys will be rejected immediately when the upgrade completes.
					</p>
				)}
				<p className="m-0 settings-row-description">
					Assigning or revoking keys is explicit. The bootstrap administrator password is not disabled by this upgrade.
				</p>
				{errorLine}
			</Step>
		);
	if (!job) return null;
	return (
		<Step
			title="Review upgrade"
			description="This is the daemon's saved dry run. You can change any mapping or cancel before confirmation. Confirmation applies this exact revision."
			footer={
				<>
					<Button
						variant="ghost"
						size="compact"
						className="mr-auto"
						disabled={busy}
						onClick={() => {
							setReviewed(false);
							setStep(0);
						}}
					>
						Back to edit
					</Button>
					<Button variant="outline" size="compact" disabled={busy} onClick={() => control("cancel")}>
						Cancel draft
					</Button>
					<Button size="compact" disabled={busy || !reviewed} onClick={() => control("confirm")}>
						Confirm upgrade
					</Button>
				</>
			}
		>
			<SettingsRows label="Agent mappings">
				{job.preview.agents.map((agent) => (
					<SettingsItem
						key={agent.agentId}
						dense
						title={agent.name}
						meta={
							agent.kind === "personal"
								? (inventory.users.find((user) => user.id === agent.ownerUserId)?.name ?? "Person unavailable")
								: agent.kind === "team"
									? (inventory.groups.find((group) => group.id === agent.ownerGroupId)?.name ?? "Team unavailable")
									: "Organization memory"
						}
						cells={agent.fallback ? <StatusLabel tone="warn">Unmapped — organization fallback</StatusLabel> : undefined}
					/>
				))}
				{job.preview.keys.map((key) => (
					<SettingsItem
						key={key.id}
						dense
						title={
							<>
								{key.name} <span className="font-mono text-small font-normal text-muted-foreground">{key.prefix}</span>
							</>
						}
						meta={
							key.action === "assign"
								? (inventory.users.find((user) => user.id === key.userId)?.name ?? "Person unavailable")
								: key.action === "revoke"
									? "Revoke"
									: "Keep unassigned until deadline"
						}
					/>
				))}
			</SettingsRows>
			<p className="m-0 settings-row-description">
				Legacy key deadline: {new Date(job.preview.legacyKeyDeadline).toLocaleString()}.{" "}
				{job.preview.retainedStorePolicy}
			</p>
			<SettingRow title="I reviewed the exact mappings, key actions, and deadline.">
				<Switch checked={reviewed} onCheckedChange={setReviewed} aria-label="I reviewed the upgrade" />
			</SettingRow>
			{errorLine}
		</Step>
	);
}
