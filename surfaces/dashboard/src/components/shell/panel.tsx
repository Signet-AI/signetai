import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { LoadingRows } from "@/components/ui/skeleton";
import type { ApiReadResult } from "@/lib/api";
import { requestRenewal, useSession } from "@/lib/session";
import { PanelEpoch } from "@/lib/use-panel-query";

export type PanelState = "loading" | "empty" | "signed-out" | "forbidden" | "degraded" | "ready";

export function panelState<T>(result: ApiReadResult<T> | null, empty: boolean): PanelState {
	if (result === null) return "loading";
	if (result.status === 401) return "signed-out";
	if (result.status === 403) return "forbidden";
	if (result.error || result.data === null) return "degraded";
	return empty ? "empty" : "ready";
}

export function Panel<T>({
	result,
	empty = false,
	emptyMessage = "Nothing here yet.",
	onRetry,
	children,
}: {
	readonly result: ApiReadResult<T> | null;
	readonly empty?: boolean;
	readonly emptyMessage?: string;
	readonly onRetry?: () => void;
	readonly children: (data: T) => ReactNode;
}) {
	const renewing = useSession().kind === "signed-out";
	const state = panelState(result, empty);
	if (state === "loading") return <LoadingRows label="Loading" rows={2} />;
	if (state === "ready" && result?.data !== null && result?.data !== undefined)
		return <PanelEpoch.Provider value={result}>{children(result.data)}</PanelEpoch.Provider>;
	if (state === "empty")
		return (
			<p role="status" data-panel-state={state} className="m-0 py-2 text-small text-muted-foreground">
				{emptyMessage}
			</p>
		);
	const [title, detail] =
		state === "signed-out"
			? renewing
				? ["Paused until you sign in.", "Your place and unsaved input are kept."]
				: ["Sign in again to continue.", "Your place and unsaved input are kept."]
			: state === "forbidden"
				? [result?.error ?? "Ask a team owner for access.", null]
				: ["Updates unavailable.", result?.error ?? "The instance could not be reached."];
	return (
		<div
			role="status"
			data-panel-state={state}
			className="flex items-center justify-between gap-4 rounded-lg border border-dashed px-4 py-3"
		>
			<div className="min-w-0">
				<p className="m-0 text-body font-medium">{title}</p>
				{detail && <p className="m-0 mt-0.5 text-small text-muted-foreground">{detail}</p>}
			</div>
			{state === "signed-out" && !renewing && (
				<Button variant="outline" size="compact" onClick={requestRenewal}>
					Sign in
				</Button>
			)}
			{state === "degraded" && onRetry && (
				<Button variant="outline" size="compact" onClick={onRetry}>
					Retry
				</Button>
			)}
		</div>
	);
}
