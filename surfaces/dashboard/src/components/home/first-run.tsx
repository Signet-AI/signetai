import { SectionAction, SectionHeading, type StatusTone } from "@/components/dashboard/heading";
import { CheckCircle } from "@/components/mingcute-icons";

export interface HomeChecklistItem {
	readonly id: string;
	readonly title: string;
	readonly detail: string;
	readonly done: boolean | null;
	readonly action: string;
	readonly onAction: () => void;
}

export interface HomeChecklist {
	readonly id: string;
	readonly title: string;
	readonly items: readonly HomeChecklistItem[];
	readonly onDismiss: () => void;
}

export interface HomeAttentionEntry {
	readonly id: string;
	readonly tone: StatusTone;
	readonly title: string;
	readonly detail: string;
	readonly action: string;
	readonly onAction: () => void;
}

export function HomeSetupChecklist({ checklist }: { readonly checklist: HomeChecklist }) {
	const done = checklist.items.filter((item) => item.done === true).length;
	const titleId = `${checklist.id}-title`;
	return (
		<section className="home-attention" aria-labelledby={titleId}>
			<SectionHeading
				id={titleId}
				title={checklist.title}
				meta={
					<span className="text-meta tabular-nums text-muted-foreground">
						{done} of {checklist.items.length} done
					</span>
				}
			/>
			<ul className="home-attention-list">
				{checklist.items.map((item) => (
					<li key={item.id} className="home-attention-item" data-done={item.done === true}>
						{item.done ? (
							<CheckCircle className="mt-0.5 size-4 shrink-0 text-[var(--success)]" aria-hidden="true" />
						) : (
							<span
								className="mt-0.5 size-4 shrink-0 rounded-full border-[1.5px] border-muted-foreground/60"
								aria-hidden="true"
							/>
						)}
						<div className="min-w-0 flex-1">
							<p className={item.done ? "m-0 text-body text-muted-foreground" : "m-0 text-body text-foreground"}>
								{item.title}
								{item.done && <span className="sr-only"> (done)</span>}
							</p>
							<p className="home-attention-detail">{item.done ? "Done" : item.detail}</p>
						</div>
						<SectionAction onClick={item.onAction}>{item.action}</SectionAction>
					</li>
				))}
			</ul>
			<button
				type="button"
				className="mt-1 mb-1 text-small text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
				onClick={checklist.onDismiss}
			>
				Dismiss
			</button>
		</section>
	);
}

export function HomeAttentionEntries({ entries }: { readonly entries: readonly HomeAttentionEntry[] }) {
	if (!entries.length) return null;
	return (
		<section className="home-attention" aria-labelledby="home-first-run-attention-title">
			<SectionHeading
				id="home-first-run-attention-title"
				title="Needs attention"
				meta={<span className="text-meta tabular-nums text-muted-foreground">{entries.length}</span>}
			/>
			<ul className="home-attention-list">
				{entries.map((entry) => (
					<li key={entry.id} className="home-attention-item">
						<span className="dashboard-status" data-tone={entry.tone}>
							<span className="dashboard-status-dot" aria-hidden="true" />
						</span>
						<div className="min-w-0 flex-1">
							<p className="m-0 text-body text-foreground">{entry.title}</p>
							<p className="home-attention-detail">{entry.detail}</p>
						</div>
						<SectionAction onClick={entry.onAction}>{entry.action}</SectionAction>
					</li>
				))}
			</ul>
		</section>
	);
}
