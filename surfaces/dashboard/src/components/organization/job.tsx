import { useEffect, useState } from "react";
import { StatusLabel, type StatusTone } from "@/components/dashboard/heading";
import { Button } from "@/components/ui/button";
import { getJSONResult } from "@/lib/api";
import { type OrganizationJob, terminalJob } from "@/lib/organization";

const LABELS: Readonly<Record<OrganizationJob["status"], { readonly text: string; readonly tone: StatusTone }>> = {
	complete: { text: "Completed", tone: "ok" },
	incomplete: { text: "Incomplete", tone: "warn" },
	pending: { text: "Queued", tone: "neutral" },
	running: { text: "In progress…", tone: "neutral" },
	failed: { text: "Failed", tone: "error" },
	cancelled: { text: "Cancelled", tone: "warn" },
};

const REPAIR_KINDS = new Set(["recompute", "supersede-audience-repair", "supersede-restore"]);
const APPLY_KINDS = new Set(["classify", "classify-preparing", "classify-cancelling"]);

function cancelling(job: OrganizationJob): boolean {
	return job.kind === "classify-cancelling" || job.progress_json?.includes('"cancelling":true') === true;
}

export function classificationJobAction(job: OrganizationJob): "Cancel job" | "Retry job" | null {
	if (job.status === "failed" && (job.kind === "unclassify" || REPAIR_KINDS.has(job.kind) || cancelling(job)))
		return "Retry job";
	if (job.kind !== "classify" && job.kind !== "classify-preparing") return null;
	if (cancelling(job) || job.status === "complete" || job.status === "cancelled") return null;
	return "Cancel job";
}

export function jobLabel(job: OrganizationJob): { readonly text: string; readonly tone: StatusTone } {
	return cancelling(job) && !terminalJob(job.status) ? { text: "Cancelling…", tone: "neutral" } : LABELS[job.status];
}

export function classificationJobFailure(job: OrganizationJob): string | null {
	if (job.status !== "failed") return null;
	if (job.kind === "unclassify")
		return "The classification was not fully removed, so access is still limited. Retry job continues the removal.";
	if (REPAIR_KINDS.has(job.kind))
		return "Access was not fully updated after a classification change. Retry job continues the update.";
	if (!APPLY_KINDS.has(job.kind)) return null;
	return cancelling(job)
		? "The cancellation did not finish, so access is still limited. Retry job continues undoing the classification."
		: "The classification was not fully applied, and access stays limited. Cancel job undoes it.";
}

export async function runClassificationJobAction(id: string): Promise<string | null> {
	const result = await getJSONResult(`/api/classifications/jobs/${encodeURIComponent(id)}/cancel`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: "{}",
	});
	return result.error === "job_not_pending"
		? "This job can't be changed right now. It may have finished, or another job for the same agent is still running."
		: result.error;
}

function incompleteReason(job: OrganizationJob | null): string | null {
	if (job?.status !== "incomplete") return null;
	return job.progress_json?.includes("hidden_material_remains")
		? "Some of this person's material is in a classification you are not in. Ask someone in its audience to purge it there."
		: "Some of this person's material was not removed.";
}

export function TrackedJob({ id, onComplete }: { id: string; onComplete?: () => void }) {
	const [job, setJob] = useState<OrganizationJob | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	useEffect(() => {
		let alive = true;
		let polls = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const controller = new AbortController();
		const poll = async () => {
			const result = await getJSONResult<OrganizationJob>(
				`/api/org/jobs/${encodeURIComponent(id)}`,
				{ signal: controller.signal },
				true,
			);
			if (!alive) return;
			setError(result.error ? `${result.error} (status attempt ${attempt + 1})` : null);
			if (!result.data) return;
			polls++;
			if (polls >= 400 && !terminalJob(result.data.status)) {
				setError("Tracking paused after ten minutes. The job may still be running. Retry to check its durable status.");
				setJob(result.data);
				return;
			}
			setJob(result.data);
			if (result.data.status === "complete") onComplete?.();
			if (!terminalJob(result.data.status)) timer = setTimeout(() => void poll(), 1500);
		};
		void poll();
		return () => {
			alive = false;
			controller.abort();
			if (timer) clearTimeout(timer);
		};
	}, [id, attempt, onComplete]);
	const action = job ? classificationJobAction(job) : null;
	const cancel = async () => {
		setBusy(true);
		const failure = await runClassificationJobAction(id);
		setActionError(failure);
		setBusy(false);
		if (!failure) setAttempt((value) => value + 1);
	};
	const label = job ? jobLabel(job) : { text: "Checking progress…", tone: "neutral" as const };
	const failure = job ? classificationJobFailure(job) : null;
	const message = actionError ?? error ?? failure ?? job?.error ?? incompleteReason(job);
	return (
		<section aria-label="Tracked job" className="settings-reveal">
			<div className="flex items-center justify-between gap-3">
				<p className="m-0 text-body font-medium text-[var(--home-title)]">Tracked job</p>
				<p role="status" data-job-status={job?.status ?? "checking"} className="m-0">
					<StatusLabel tone={label.tone}>{label.text}</StatusLabel>
				</p>
			</div>
			<p className="m-0 break-all font-mono text-[11px] text-[var(--home-meta)]">
				Job reference: {id}
				{failure && job?.error && ` · ${job.error}`}
			</p>
			{message && (
				<p role="alert" className="m-0 text-small text-destructive">
					{message}
				</p>
			)}
			{action && (
				<div>
					<Button variant="outline" size="compact" disabled={busy} onClick={() => void cancel()}>
						{action}
					</Button>
				</div>
			)}
			{error && (
				<div>
					<Button variant="outline" size="compact" onClick={() => setAttempt((value) => value + 1)}>
						Retry job status
					</Button>
				</div>
			)}
		</section>
	);
}
