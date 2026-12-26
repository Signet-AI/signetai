import { useEffect, useState } from "react";
import { StatusLabel, type StatusTone } from "@/components/dashboard/heading";
import { Button } from "@/components/ui/button";
import { getJSONResult } from "@/lib/api";
import { type OrganizationJob, terminalJob } from "@/lib/organization";

const LABELS: Readonly<Record<OrganizationJob["status"], { readonly text: string; readonly tone: StatusTone }>> = {
	complete: { text: "Completed", tone: "ok" },
	pending: { text: "Queued", tone: "neutral" },
	running: { text: "In progress…", tone: "neutral" },
	failed: { text: "Failed", tone: "error" },
	cancelled: { text: "Cancelled", tone: "warn" },
};

const REPAIR_KINDS = new Set(["unclassify", "recompute", "supersede-audience-repair", "supersede-restore"]);

function cancelling(job: OrganizationJob): boolean {
	return job.kind === "classify-cancelling" || job.progress_json?.includes('"cancelling":true') === true;
}

function classificationJobAction(job: OrganizationJob): "Cancel job" | "Retry job" | null {
	if (job.status === "failed" && (REPAIR_KINDS.has(job.kind) || cancelling(job))) return "Retry job";
	if (job.kind !== "classify" && job.kind !== "classify-preparing") return null;
	if (cancelling(job) || job.status === "complete" || job.status === "cancelled") return null;
	return "Cancel job";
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
		const result = await getJSONResult(`/api/classifications/jobs/${encodeURIComponent(id)}/cancel`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		setActionError(result.error);
		setBusy(false);
		if (!result.error) setAttempt((value) => value + 1);
	};
	const label = job ? LABELS[job.status] : { text: "Checking progress…", tone: "neutral" as const };
	const message = actionError ?? error ?? job?.error ?? null;
	return (
		<section aria-label="Tracked job" className="settings-reveal">
			<div className="flex items-center justify-between gap-3">
				<p className="m-0 text-body font-medium text-[var(--home-title)]">Tracked job</p>
				<p role="status" data-job-status={job?.status ?? "checking"} className="m-0">
					<StatusLabel tone={label.tone}>{label.text}</StatusLabel>
				</p>
			</div>
			<p className="m-0 break-all font-mono text-[11px] text-[var(--home-meta)]">Job reference: {id}</p>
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
