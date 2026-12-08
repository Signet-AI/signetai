import { SectionAction, SectionHeading } from "@/components/dashboard/heading";
import { CheckCircle, CircleIcon } from "@/components/mingcute-icons";
import type { SetupChecklistModel } from "@/lib/setup-checklist";

export function SetupChecklist({ title, items, onDismiss }: SetupChecklistModel) {
	if (items.length === 0) return null;
	const done = items.filter((item) => item.done).length;
	return (
		<section className="home-attention home-checklist" aria-labelledby="home-checklist-title">
			<SectionHeading
				id="home-checklist-title"
				title={title}
				actions={
					<span className="text-meta tabular-nums text-muted-foreground">
						{done} of {items.length} done
					</span>
				}
			/>
			<ul className="home-checklist-list">
				{items.map((item) => (
					<li key={item.id} className="home-checklist-row" data-done={item.done}>
						<span className="home-checklist-state">
							{item.done ? <CheckCircle aria-hidden="true" /> : <CircleIcon aria-hidden="true" />}
							<span className="sr-only">{item.done ? "Done" : "Not done"}</span>
						</span>
						<div className="min-w-0">
							<p className="home-checklist-title">{item.title}</p>
							<p className="home-attention-detail">{item.summary}</p>
						</div>
						<SectionAction aria-label={`${item.actionLabel ?? "Open"} ${item.title}`} onClick={item.onOpen}>
							{item.actionLabel ?? "Open"}
						</SectionAction>
					</li>
				))}
			</ul>
			{onDismiss && (
				<button type="button" className="home-text-action home-checklist-dismiss" onClick={onDismiss}>
					Dismiss
				</button>
			)}
		</section>
	);
}
