import { ClassifyAction } from "@/components/organization/classifications";
import { useAttribution } from "@/components/shell/attribution";
import { SectionHeading } from "@/components/dashboard/heading";
import { timeAgo } from "@/components/home/recent-memories";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { LoadingRows } from "@/components/ui/skeleton";
import { getJSONResult } from "@/lib/api";
import { useAgentContext } from "@/lib/agent-context";
import { useWhoami } from "@/lib/session";
import { useAsync } from "@/lib/use-async";
import { useScrollEnd } from "@/lib/use-scroll-end";

interface SessionRecord {
	readonly sessionKey: string;
	readonly agentId: string;
	readonly harness: string;
	readonly project?: string | null;
	readonly createdAt?: string;
	readonly updatedAt?: string;
	readonly speakerUserId?: string | null;
	readonly authorUserId?: string | null;
}

export function harnessLabel(harness: string): string {
	return harness.replace(/[-_]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function HomeSessions() {
	const whoami = useWhoami();
	const agentId = useAgentContext();
	const describe = useAttribution();
	const scroll = useScrollEnd<HTMLDivElement>();
	const sessions = useAsync(
		() => getJSONResult<{ sessions: readonly SessionRecord[]; count: number }>("/api/sessions"),
		{
			key: whoami ? `organization-sessions:${agentId ?? ""}` : undefined,
			deps: [agentId],
			intervalMs: 30_000,
		},
	);
	if (!whoami) return null;
	const result = sessions.data;
	const rows = result?.data?.sessions ?? [];
	const failed = !sessions.loading && (result === null || Boolean(result?.error));
	return (
		<section className="home-sessions flex flex-col" aria-labelledby="home-sessions-title">
			<SectionHeading
				id="home-sessions-title"
				title="Sessions"
				meta={
					<span role="status" className="text-meta tabular-nums text-muted-foreground">
						{sessions.loading && !result ? "loading…" : failed ? "unavailable" : rows.length}
					</span>
				}
			/>
			<div className="mt-2">
				{sessions.loading && !result ? (
					<LoadingRows label="Loading sessions…" rows={2} />
				) : failed ? (
					<div className="flex min-h-[64px] items-center justify-center gap-2 text-meta text-muted-foreground">
						<span>{result?.error ?? "Unable to load sessions."}</span>
						<button type="button" className="home-text-action" onClick={() => void sessions.refresh()}>
							Retry
						</button>
					</div>
				) : rows.length === 0 ? (
					<div className="grid min-h-[64px] place-items-center text-center text-meta text-muted-foreground">
						No captured sessions yet.
					</div>
				) : (
					<div
						ref={scroll.ref}
						onScroll={scroll.onScroll}
						data-at-end={scroll.atEnd}
						className="home-recent-list flex flex-col"
					>
						{rows.map((session) => (
							<SessionRow
								key={`${session.agentId}:${session.sessionKey}`}
								session={session}
								attribution={
									describe?.({
										authorUserId: session.speakerUserId ?? session.authorUserId,
										agentId: session.agentId,
									}) ?? null
								}
							/>
						))}
					</div>
				)}
			</div>
		</section>
	);
}

function SessionRow({ session, attribution }: { session: SessionRecord; attribution: string | null }) {
	const title = `${harnessLabel(session.harness)} session`;
	const at = session.updatedAt ?? session.createdAt;
	return (
		<Dialog>
			<DialogTrigger asChild>
				<button type="button" className="home-memory-row home-memory-summary w-full text-left">
					<div className="min-w-0 flex-1">
						<p className="m-0 line-clamp-1 text-body leading-[1.35] text-foreground">
							{title}
							{session.project ? <span className="text-muted-foreground"> · {session.project}</span> : null}
						</p>
						<div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-meta tabular-nums text-muted-foreground">
							{attribution && (
								<>
									<span className="truncate">{attribution}</span>
									<span aria-hidden="true">·</span>
								</>
							)}
							{at && <span className="shrink-0">{timeAgo(at)}</span>}
						</div>
					</div>
				</button>
			</DialogTrigger>
			<DialogContent className="home-memory-reader">
				<DialogTitle className="text-body font-medium">{title}</DialogTitle>
				<DialogDescription className="text-meta tabular-nums">
					<span className="block">
						{[attribution, session.project].filter(Boolean).join(" · ") || "Captured session"}
					</span>
					<span className="mt-1 block font-mono">{session.sessionKey}</span>
				</DialogDescription>
				<SessionTranscript session={session} />
				<div className="flex justify-end">
					<ClassifyAction target={{ kind: "session", id: session.sessionKey, agentId: session.agentId }} />
				</div>
			</DialogContent>
		</Dialog>
	);
}

function SessionTranscript({ session }: { session: SessionRecord }) {
	const transcript = useAsync(
		() =>
			getJSONResult<{ content?: string }>(
				`/api/sessions/${encodeURIComponent(session.sessionKey)}/transcript?agent_id=${encodeURIComponent(session.agentId)}`,
			),
		{ deps: [session.agentId, session.sessionKey] },
	);
	const result = transcript.data;
	return (
		<div className="min-h-0 overflow-y-auto whitespace-pre-wrap break-words text-small leading-relaxed">
			{transcript.loading && !result
				? "Loading transcript…"
				: result?.error
					? result.error
					: (result?.data?.content ?? "Transcript content unavailable.")}
		</div>
	);
}
