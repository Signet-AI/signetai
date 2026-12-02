import { useCallback, useId, useState } from "react";
import { ClassificationBadges } from "@/components/shell/attribution";
import { Panel } from "@/components/shell/panel";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Field, NativeSelect } from "@/components/ui/field";
import { getJSONResult } from "@/lib/api";
import { type ClassificationTarget, classificationImpact, type OrganizationClassification } from "@/lib/organization";
import { useWhoami } from "@/lib/session";
import { usePanelQuery } from "@/lib/use-panel-query";
import { TrackedJob } from "./job";

export function ClassifyAction({ target }: { target: ClassificationTarget }) {
	const [open, setOpen] = useState(false);
	const whoami = useWhoami();
	if (!whoami) return null;
	return (
		<>
			<Button type="button" variant="outline" size="compact" className="self-start" onClick={() => setOpen(true)}>
				Classify…
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
					<DialogHeader>
						<DialogTitle>Classify {target.kind}</DialogTitle>
						<DialogDescription>
							Choose a classification and review its impact before applying. Only its audience can see classified items.
						</DialogDescription>
					</DialogHeader>
					<ClassifyForm
						key={`${target.kind}:${target.agentId}:${target.id}`}
						target={target}
						onClose={() => setOpen(false)}
					/>
				</DialogContent>
			</Dialog>
		</>
	);
}
function ClassifyForm({ target, onClose }: { target: ClassificationTarget; onClose: () => void }) {
	const whoami = useWhoami();
	const [completed, setCompleted] = useState(false);
	const finished = useCallback(() => setCompleted(true), []);
	const classifications = usePanelQuery<readonly OrganizationClassification[]>("/api/classifications");
	const [classificationId, setClassificationId] = useState("");
	const [preview, setPreview] = useState<{ evidence: number; derived: number } | null>(null);
	const [jobId, setJobId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const selectId = useId();
	const execute = async (apply: boolean) => {
		setBusy(true);
		setError(null);
		const path = `/api/classifications/${encodeURIComponent(classificationId)}/${apply ? "apply" : "preview"}`;
		if (apply) {
			const result = await getJSONResult<{ jobId: string }>(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ target }),
			});
			setError(result.error);
			setJobId(result.data?.jobId ?? null);
		} else {
			const result = await getJSONResult<{ evidence: number; derived: number }>(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ target }),
			});
			setError(result.error);
			setPreview(result.data);
		}
		setBusy(false);
	};
	return (
		<>
			{jobId ? (
				<>
					<TrackedJob id={jobId} onComplete={finished} />
					{completed && whoami && (
						<ClassificationBadges
							classifications={(classifications.result?.data ?? []).filter(
								(definition) => definition.id === classificationId,
							)}
							audienceIds={
								new Set(
									(classifications.result?.data ?? [])
										.filter(
											(definition) =>
												!whoami.user.compliance ||
												definition.audience?.some((principal) =>
													principal.kind === "user"
														? principal.id === whoami.user.id
														: whoami.user.groups.some((group) => group.id === principal.id),
												),
										)
										.map((definition) => definition.id),
								)
							}
						/>
					)}
				</>
			) : (
				<>
					<Panel
						result={classifications.result}
						empty={classifications.result?.data?.length === 0}
						emptyMessage="No classifications available."
						onRetry={classifications.refresh}
					>
						{(definitions) => (
							<Field label="Classification" htmlFor={selectId}>
								<NativeSelect
									id={selectId}
									value={classificationId}
									onChange={(event) => {
										setClassificationId(event.target.value);
										setPreview(null);
									}}
								>
									<option value="">Select a classification</option>
									{definitions
										.filter((item) => !item.archived_at)
										.map((item) => (
											<option key={item.id} value={item.id}>
												{item.name}
											</option>
										))}
								</NativeSelect>
							</Field>
						)}
					</Panel>
					{preview && (
						<p role="status" className="text-small">
							{classificationImpact(target.kind, preview.evidence, preview.derived)}
						</p>
					)}
				</>
			)}
			{error && (
				<p role="alert" className="m-0 text-small text-destructive">
					{error}
				</p>
			)}
			<DialogFooter>
				<Button variant="outline" onClick={onClose} disabled={busy}>
					{jobId ? "Close" : "Cancel"}
				</Button>
				{!jobId && (
					<Button variant="default" disabled={busy || !classificationId} onClick={() => void execute(!!preview)}>
						{preview ? "Apply" : "Preview impact"}
					</Button>
				)}
			</DialogFooter>
		</>
	);
}
