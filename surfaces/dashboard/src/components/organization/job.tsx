import { useEffect, useState } from "react";
import { getJSONResult } from "@/lib/api";
import { type OrganizationJob, terminalJob } from "@/lib/organization";
import { StatusLabel, type StatusTone } from "@/components/dashboard/heading";
import { Button } from "@/components/ui/button";

export function TrackedJob({ id, onComplete }: { id: string; onComplete?: () => void }) {
	const [job, setJob] = useState<OrganizationJob | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let alive = true;
		let polls = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const controller = new AbortController();
		const poll = async () => {
			const result = await getJSONResult<OrganizationJob>(`/api/org/jobs/${encodeURIComponent(id)}`, {
				signal: controller.signal,
			});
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
	const label = job
		? job.status === "complete"
			? "Completed"
			: job.status === "pending"
				? "Queued"
				: job.status === "running"
					? "In progress…"
					: job.status === "failed"
						? "Failed"
						: "Cancelled"
		: "Checking progress…";
	const tone: StatusTone =
		job?.status === "complete"
			? "ok"
			: job?.status === "failed"
				? "error"
				: job?.status === "cancelled"
					? "warn"
					: "neutral";
	const message = error ?? job?.error ?? null;
	return (
		<section
			aria-label="Tracked job"
			className="flex min-h-[52px] items-center justify-between gap-6 border-y border-border py-2"
		>
			<div className="min-w-0">
				<p className="m-0 text-body font-medium text-foreground">
					<StatusLabel tone={tone}>
						<span role="status" data-job-status={job?.status ?? "checking"}>
							{label}
						</span>
					</StatusLabel>
				</p>
				<p className="m-0 mt-0.5 break-all font-mono text-meta text-muted-foreground">Job reference: {id}</p>
				{message && (
					<p role="alert" className="m-0 mt-1 text-small text-destructive">
						{message}
					</p>
				)}
			</div>
			{error && (
				<Button variant="outline" size="compact" onClick={() => setAttempt((value) => value + 1)}>
					Retry job status
				</Button>
			)}
		</section>
	);
}
