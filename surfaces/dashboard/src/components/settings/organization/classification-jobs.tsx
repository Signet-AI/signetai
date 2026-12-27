import { useEffect, useRef, useState } from "react";
import { StatusLabel } from "@/components/dashboard/heading";
import {
	classificationJobAction,
	classificationJobFailure,
	jobLabel,
	runClassificationJobAction,
} from "@/components/organization/job";
import { SettingsGroup } from "@/components/settings/controls";
import { ItemCell, relativeTime, SettingsItem, SettingsRows } from "@/components/settings/rows";
import { Button } from "@/components/ui/button";
import { getJSONResult } from "@/lib/api";
import {
	type ClassificationJob,
	type OrganizationClassification,
	type OrganizationJob,
	terminalJob,
} from "@/lib/organization";
import { usePanelQuery } from "@/lib/use-panel-query";
import { QueryPanel } from "./shared";

const PAGE_SIZE = 20;
const REFRESH_MS = 3000;
const IDLE_REFRESH_MS = 15_000;

interface JobPage {
	readonly jobs: readonly ClassificationJob[];
	readonly nextCursor: string | null;
}

interface JobListProps {
	readonly classifications: readonly OrganizationClassification[];
	readonly canManage: boolean;
	readonly seesAll: boolean;
}

function jobTitle(job: ClassificationJob, classifications: readonly OrganizationClassification[]): string {
	if (job.classification_id === null) return "Update access";
	const name = classifications.find((item) => item.id === job.classification_id)?.name ?? "classification";
	return `${job.kind === "unclassify" ? "Remove" : "Apply"} ${name}`;
}

export function ClassificationJobs(props: JobListProps) {
	const [cursors, setCursors] = useState<readonly string[]>([""]);
	const cursor = cursors.at(-1) ?? "";
	return (
		<SettingsGroup title="Jobs" suffix="· unfinished and failed" aria-label="Classification jobs">
			<JobList
				key={cursor}
				{...props}
				cursor={cursor}
				onPrevious={cursors.length > 1 ? () => setCursors(cursors.slice(0, -1)) : null}
				onNext={(next) => setCursors([...cursors, next])}
			/>
		</SettingsGroup>
	);
}

function JobList({
	classifications,
	canManage,
	seesAll,
	cursor,
	onPrevious,
	onNext,
}: JobListProps & {
	readonly cursor: string;
	readonly onPrevious: (() => void) | null;
	readonly onNext: (cursor: string) => void;
}) {
	const [finished, setFinished] = useState<readonly ClassificationJob[]>([]);
	const shown = useRef<readonly ClassificationJob[]>([]);
	const { result, refresh } = usePanelQuery<JobPage>(
		`/api/classifications/jobs?limit=${PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
	);
	const page = result?.data ?? null;
	useEffect(() => {
		if (!page) return;
		const gone = shown.current.filter((job) => !page.jobs.some((item) => item.id === job.id));
		shown.current = page.jobs;
		for (const job of gone)
			void getJSONResult<OrganizationJob>(`/api/org/jobs/${encodeURIComponent(job.id)}`, undefined, true).then(
				({ data }) => {
					if (data?.status !== "complete" && data?.status !== "cancelled") return;
					const done = { ...job, status: data.status, progress_json: data.progress_json, error: data.error };
					setFinished((current) => [done, ...current.filter((item) => item.id !== job.id)].slice(0, PAGE_SIZE));
				},
			);
	}, [page]);
	useEffect(() => {
		if (!result) return;
		const active = result.data?.jobs.some((job) => !terminalJob(job.status));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = () => {
			if (document.visibilityState !== "hidden") timer = setTimeout(refresh, active ? REFRESH_MS : IDLE_REFRESH_MS);
		};
		const onVisibility = () => {
			clearTimeout(timer);
			if (document.visibilityState !== "hidden") refresh();
		};
		schedule();
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [result, refresh]);
	return (
		<QueryPanel result={result} onRetry={refresh}>
			{(data) => (
				<>
					<SettingsRows
						label="Classification jobs"
						empty={
							seesAll
								? "No unfinished or failed jobs."
								: "No unfinished or failed jobs that you started. Administrators see everyone's jobs."
						}
					>
						{[...data.jobs, ...finished.filter((job) => !data.jobs.some((item) => item.id === job.id))].map((job) => (
							<JobRow
								key={job.id}
								job={job}
								title={jobTitle(job, classifications)}
								canManage={canManage}
								onChanged={refresh}
							/>
						))}
					</SettingsRows>
					{(onPrevious || data.nextCursor) && (
						<div className="flex justify-end gap-2">
							<Button variant="ghost" size="compact" disabled={!onPrevious} onClick={() => onPrevious?.()}>
								Previous page
							</Button>
							<Button
								variant="ghost"
								size="compact"
								disabled={!data.nextCursor}
								onClick={() => data.nextCursor && onNext(data.nextCursor)}
							>
								Next page
							</Button>
						</div>
					)}
				</>
			)}
		</QueryPanel>
	);
}

function JobRow({
	job,
	title,
	canManage,
	onChanged,
}: {
	readonly job: ClassificationJob;
	readonly title: string;
	readonly canManage: boolean;
	readonly onChanged: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const action = canManage ? classificationJobAction(job) : null;
	const failure = classificationJobFailure(job);
	const label = jobLabel(job);
	const run = async () => {
		setBusy(true);
		setError(await runClassificationJobAction(job.id));
		setBusy(false);
		onChanged();
	};
	return (
		<SettingsItem
			title={title}
			meta={
				<>
					<span className="max-sm:whitespace-normal max-sm:wrap-anywhere">
						Requested {relativeTime(job.created_at)}
						{job.target_kind && job.target_id && (
							<>
								{" "}
								· {job.target_kind} <span className="font-mono">{job.target_id}</span>
							</>
						)}
						{failure && job.error && (
							<>
								{" "}
								· <span className="font-mono">{job.error}</span>
							</>
						)}
					</span>
					{failure && <span className="block whitespace-normal">{failure}</span>}
					{error && (
						<span role="alert" className="block whitespace-normal text-destructive">
							{error}
						</span>
					)}
				</>
			}
			cells={
				<ItemCell width={100}>
					<StatusLabel tone={label.tone}>{label.text}</StatusLabel>
				</ItemCell>
			}
			actions={
				<div className="flex w-20 justify-end">
					{action && (
						<Button
							variant="outline"
							size="compact"
							aria-label={`${action}: ${title}`}
							disabled={busy}
							onClick={() => void run()}
						>
							{action}
						</Button>
					)}
				</div>
			}
		/>
	);
}
