import { PageHeading, SectionAction, SectionHeading, type StatusTone } from "@/components/dashboard/heading";
import { DailyBrief } from "@/components/home/daily-brief";
import { HomeAgentsPanel } from "@/components/home/agents";
import { HomeConnectorsPanel, connectorIssue } from "@/components/home/connectors";
import { ActivityHeatmap, type DayBucket, type KpiData, KpiFooter, useDateString } from "@/components/home/kpi";
import { HomeRecentMemories } from "@/components/home/recent-memories";
import { HomeSecretsPanel } from "@/components/home/secrets";
import { HomeSessions, harnessLabel } from "@/components/home/sessions";
import { SetupChecklist } from "@/components/home/setup-checklist";
import { SetupRow } from "@/components/home/setup-row";
import { contextAgentDisplayName } from "@/components/shell/agent-switcher";
import { useOrganizationAgents } from "@/components/shell/attribution";
import { type HarnessConnector, type SignetSource, api, getJSONResult, viewsAllAgents } from "@/lib/api";
import { type Whoami, useSession, useWhoami } from "@/lib/session";
import { useSetupChecklist } from "@/lib/setup-checklist";
import {
	STUCK_CAPTURE_DETAIL,
	type TranscriptCaptureCounts,
	WAITING_CAPTURE_DETAIL,
	stuckCaptureTitle,
	stuckSessionCount,
	DROPPED_CAPTURE_DETAIL,
	droppedCaptureCount,
	droppedCaptureTitle,
	sumCaptureCounts,
	waitingCaptureCount,
	waitingCaptureTitle,
} from "@/lib/transcript-capture";
import { useView } from "@/lib/view-context";
import { useAsync } from "@/lib/use-async";
import { cn } from "@/lib/utils";
import { HomeSourcesPanel, sourceIssue } from "@/components/home/sources";
import { useEffect, useMemo, useState } from "react";

type DaemonStatusQuery = ReturnType<typeof useDaemonStatus>;

function useDaemonStatus() {
	return useAsync(() => api.getStatus(), { key: "status", intervalMs: 30000 });
}

export function HomeView() {
	const whoami = useWhoami();
	const status = useDaemonStatus();
	const stats = useAsync(() => api.getKnowledgeStats(), { key: "knowledge-stats", intervalMs: 30000 }).data;
	const sourcesQuery = useAsync(() => api.getSources(), { key: "sources", intervalMs: 30000 });
	const memoryScope = viewsAllAgents(useSession()) ? "all" : "own";
	const timeline = useAsync(() => api.getMemoryTimeline(new Date().getTimezoneOffset()), {
		key: `timeline:${new Date().getTimezoneOffset()}:${memoryScope}`,
	}).data;
	const today = useDateString(new Date().toLocaleDateString("en-US"));

	const kpis: KpiData[] = useMemo(() => {
		const totalMemories = timeline?.totalMemories;
		return [
			{
				label: "Memories",
				value: totalMemories?.toLocaleString() ?? "—",
				sub: "stored",
			},
			{ label: "Ontology nodes", value: stats?.entityCount?.toLocaleString() ?? "—", sub: "indexed" },
		];
	}, [timeline, stats?.entityCount]);
	const days: DayBucket[] = useMemo(() => {
		if (timeline?.dailyBuckets?.length) {
			return timeline.dailyBuckets.map((bucket) => ({ date: bucket.date, count: bucket.memoriesAdded }));
		}
		return Array.from({ length: 252 }, (_, index) => ({ date: `d${index}`, count: 0 }));
	}, [timeline]);

	return (
		<div className="home-dashboard">
			<div className="home-workspace">
				<section className="home-today" aria-labelledby="today-title">
					<PageHeading id="today-title" title="Today" description={today} />
					<DailyBrief agentId={status.data?.agentId} agentSettled={!status.loading} />
					<HomeRecentMemories />
					{whoami && <HomeSessions />}
					<div className="home-activity">
						<ActivityHeatmap days={days} heading={<SectionHeading title="Activity" />} />
					</div>
				</section>

				{whoami ? (
					<OrganizationSystem whoami={whoami} status={status} sourcesQuery={sourcesQuery} />
				) : (
					<LocalSystem status={status} sourcesQuery={sourcesQuery} />
				)}
			</div>

			<KpiFooter cards={kpis} />
		</div>
	);
}

type SourcesQuery = ReturnType<typeof useAsync<Awaited<ReturnType<typeof api.getSources>>>>;

function LocalSystem({ status, sourcesQuery }: { status: DaemonStatusQuery; sourcesQuery: SourcesQuery }) {
	const sources = sourcesQuery.data?.sources;
	const harnessesQuery = useAsync(() => api.getHarnesses(), { key: "harnesses", intervalMs: 30000 });
	const connectionRecord = harnessesQuery.data?.data?.configuredHarnesses;
	const [lastConnected, setLastConnected] = useState(false);
	const [sourceFocus, setSourceFocus] = useState<{ id: string; at: number } | null>(null);
	const connected = harnessesQuery.data?.data ? (connectionRecord?.length ?? 0) > 0 : lastConnected;
	useEffect(() => {
		if (harnessesQuery.data?.data) setLastConnected((connectionRecord?.length ?? 0) > 0);
		else if (harnessesQuery.error && harnessesQuery.data === null) setLastConnected(false);
	}, [harnessesQuery.data, harnessesQuery.error, connectionRecord]);

	return (
		<section className="home-system" aria-labelledby="system-title">
			<PageHeading id="system-title" title="System" level="h2" description="Your knowledge, agents, and connections." />
			<NeedsAttention
				setupNeeded={!connected}
				waitingForProvider={status.data?.dreaming?.enabled === true && status.data.dreaming.blockedBy === "no_provider"}
				stuckCaptures={{
					count: stuckSessionCount(status.data?.transcripts?.capture),
					action: "Logs",
					section: "logs",
				}}
				waitingCaptures={waitingCaptureCount(status.data?.transcripts?.capture)}
				droppedCaptures={droppedCaptureCount(status.data?.transcripts?.capture)}
				sources={sources}
				connectors={harnessesQuery.data?.error ? undefined : harnessesQuery.data?.data?.connectors}
				onShowSource={(id) => setSourceFocus({ id, at: Date.now() })}
				onSourcesChanged={sourcesQuery.refresh}
			/>
			<div className="home-setup-list">
				<HomeSourcesPanel
					sources={sources}
					loading={sourcesQuery.loading && sources === undefined}
					onRefresh={sourcesQuery.refresh}
					focus={sourceFocus}
				/>
				<HomeConnectorsPanel result={harnessesQuery.data} loading={harnessesQuery.loading} />
				<HomeAgentsPanel activeAgentId={status.data?.agentId} />
				<HomeSecretsPanel />
			</div>
		</section>
	);
}

interface ConnectorKey {
	readonly harness: string | null;
	readonly revoked_at: string | null;
	readonly last_used_at: string | null;
}

interface DeviceRecord {
	readonly keys: readonly ConnectorKey[];
}

function OrganizationSystem({
	whoami,
	status,
	sourcesQuery,
}: {
	whoami: Whoami;
	status: DaemonStatusQuery;
	sourcesQuery: SourcesQuery;
}) {
	const { openSettings } = useView();
	const sources = sourcesQuery.data?.sources;
	const [sourceFocus, setSourceFocus] = useState<{ id: string; at: number } | null>(null);
	const [connected, setConnected] = useState(false);
	const keys = useAsync(
		async () => (await getJSONResult<{ keys: readonly ConnectorKey[] }>("/api/auth/connector-keys")).data?.keys ?? null,
		{ key: "connector-keys", intervalMs: connected ? 60_000 : 5_000 },
	);
	const devices = useAsync(
		async () => (await getJSONResult<{ devices: readonly DeviceRecord[] }>("/api/auth/devices")).data?.devices ?? null,
		{ key: "auth-devices", intervalMs: 30_000 },
	);
	const agents = useOrganizationAgents();
	const checklist = useSetupChecklist();
	const liveKeys = (keys.data ?? []).filter((key) => !key.revoked_at);
	const harnessConnected = liveKeys.some((key) => key.last_used_at);
	useEffect(() => {
		if (harnessConnected) setConnected(true);
	}, [harnessConnected]);
	const deviceKeys = (devices.data ?? []).flatMap((device) => device.keys).filter((key) => !key.revoked_at);
	const harnesses = Array.from(new Set(deviceKeys.flatMap((key) => (key.harness ? [harnessLabel(key.harness)] : []))));
	const actingAgents = (agents ?? []).filter((agent) => agent.canActAs && !agent.archivedAt);
	const admin = whoami.user.role === "admin";
	const captureAgents = actingAgents.map((agent) => agent.id);
	const capture = useAsync(
		async () =>
			admin && captureAgents.length > 0
				? sumCaptureCounts(
						await Promise.all(
							captureAgents.map(
								async (agentId) =>
									(
										await getJSONResult<{ capture?: TranscriptCaptureCounts }>(
											`/api/diagnostics/transcripts?agentId=${encodeURIComponent(agentId)}`,
										)
									).data?.capture ?? null,
							),
						),
					)
				: null,
		{ key: `transcript-capture:${admin ? captureAgents.join(",") : "none"}`, intervalMs: 60_000 },
	);
	const captureCounts = admin ? capture.data : status.data?.transcripts?.capture;

	return (
		<section className="home-system" aria-labelledby="system-title">
			<PageHeading id="system-title" title="System" level="h2" description="Your knowledge, agents, and connections." />
			{checklist && <SetupChecklist {...checklist} />}
			<NeedsAttention
				setupNeeded={keys.data !== null && !harnessConnected}
				setupItem={{
					title: "Connect a harness",
					detail:
						liveKeys.length > 0
							? "Waiting for your first connection. This updates as soon as a harness uses its key."
							: "Connect Claude Code, Codex, or another harness so your work reaches your organization’s memory.",
					action: "Connect",
					onAction: () => openSettings("devices"),
				}}
				waitingForProvider={status.data?.dreaming?.enabled === true && status.data.dreaming.blockedBy === "no_provider"}
				stuckCaptures={{
					count: stuckSessionCount(captureCounts),
					...(admin ? { action: "Details", section: "health" } : {}),
				}}
				waitingCaptures={waitingCaptureCount(captureCounts)}
				droppedCaptures={droppedCaptureCount(captureCounts)}
				sources={sources}
				onShowSource={(id) => setSourceFocus({ id, at: Date.now() })}
				onSourcesChanged={sourcesQuery.refresh}
			/>
			<div className="home-setup-list">
				<HomeSourcesPanel
					sources={sources}
					loading={sourcesQuery.loading && sources === undefined}
					onRefresh={sourcesQuery.refresh}
					focus={sourceFocus}
				/>
				<section className="home-setup-group" aria-labelledby="org-system-devices">
					<SetupRow
						id="org-system-devices"
						label="Devices"
						summary={
							devices.loading && !devices.data
								? "Loading…"
								: devices.data === null
									? "Unavailable"
									: harnesses.join(", ") || "No connected harnesses"
						}
						count={devices.data ? deviceKeys.length : undefined}
						onOpen={() => openSettings("devices")}
					/>
				</section>
				<section className="home-setup-group" aria-labelledby="org-system-agents">
					<SetupRow
						id="org-system-agents"
						label="Agents"
						summary={
							agents === null
								? "Loading…"
								: actingAgents.map((agent) => contextAgentDisplayName(agent, whoami.organization.name)).join(", ") ||
									"No available agents"
						}
						count={agents ? actingAgents.length : undefined}
						onOpen={() => openSettings("teams")}
					/>
				</section>
				<HomeSecretsPanel />
			</div>
		</section>
	);
}
interface SetupAttention {
	readonly title: string;
	readonly detail: string;
	readonly action: string;
	readonly onAction: () => void;
}

function NeedsAttention({
	setupNeeded,
	setupItem,
	waitingForProvider,
	stuckCaptures,
	waitingCaptures = 0,
	droppedCaptures = 0,
	sources,
	connectors,
	onShowSource,
	onSourcesChanged,
}: {
	setupNeeded: boolean;
	setupItem?: SetupAttention;
	waitingForProvider: boolean;
	stuckCaptures: { readonly count: number; readonly action?: string; readonly section?: "logs" | "health" };
	waitingCaptures?: number;
	droppedCaptures?: number;
	sources?: readonly SignetSource[];
	connectors?: readonly HarnessConnector[];
	onShowSource: (id: string) => void;
	onSourcesChanged: () => void;
}) {
	const { openSettings, setView } = useView();
	const proposals = useAsync(() => api.getOntologyProposals("pending", 20), {
		key: "proposals:pending:20",
		intervalMs: 15000,
	});
	const suggestions = proposals.data?.items ?? [];
	const sourceIssues = (sources ?? []).flatMap((source) => {
		const issue = sourceIssue(source);
		return issue?.actionable ? [{ source, issue }] : [];
	});
	const connectorIssues = (connectors ?? []).flatMap((connector) => {
		const issue = connectorIssue(connector);
		return issue ? [{ connector, issue }] : [];
	});
	const proposalsFailed = !proposals.loading && proposals.data === null;
	const captureSection = stuckCaptures.section;
	const captureAction = captureSection ? () => openSettings(captureSection) : undefined;
	const count =
		(setupNeeded ? 1 : 0) +
		(waitingForProvider ? 1 : 0) +
		(stuckCaptures.count > 0 ? 1 : 0) +
		(waitingCaptures > 0 ? 1 : 0) +
		(droppedCaptures > 0 ? 1 : 0) +
		sourceIssues.length +
		connectorIssues.length +
		suggestions.length +
		(proposalsFailed ? 1 : 0);
	if (count === 0) return null;

	return (
		<section className="home-attention" aria-labelledby="home-attention-title">
			<SectionHeading
				id="home-attention-title"
				title="Needs attention"
				meta={<span className="text-meta tabular-nums text-muted-foreground">{count}</span>}
			/>
			<ul className="home-attention-list">
				{setupNeeded && (
					<AttentionItem
						tone="neutral"
						title={setupItem?.title ?? "Set up your memory connection"}
						detail={setupItem?.detail ?? "Connect an agent so Signet can capture and recall your work."}
						action={setupItem?.action ?? "Set up"}
						onAction={setupItem?.onAction ?? (() => setView("setup"))}
					/>
				)}
				{waitingForProvider && (
					<AttentionItem
						tone="warn"
						title="Memory is paused until you connect a provider"
						detail="Dreaming needs a model to organize what Signet captures. It starts on its own once one is connected."
						action="Connect"
						onAction={() => openSettings("inference")}
					/>
				)}
				{stuckCaptures.count > 0 && (
					<AttentionItem
						tone="warn"
						title={stuckCaptureTitle(stuckCaptures.count)}
						detail={STUCK_CAPTURE_DETAIL}
						action={stuckCaptures.action}
						onAction={captureAction}
					/>
				)}
				{droppedCaptures > 0 && (
					<AttentionItem
						tone="warn"
						title={droppedCaptureTitle(droppedCaptures)}
						detail={DROPPED_CAPTURE_DETAIL}
						action={stuckCaptures.action}
						onAction={captureAction}
					/>
				)}
				{waitingCaptures > 0 && (
					<AttentionItem
						tone="warn"
						title={waitingCaptureTitle(waitingCaptures)}
						detail={WAITING_CAPTURE_DETAIL}
						action={stuckCaptures.action}
						onAction={captureAction}
					/>
				)}
				{sourceIssues.map(({ source, issue }) =>
					issue.fix === "reindex" ? (
						<AttentionItem
							key={source.id}
							tone={issue.tone}
							title={`${source.name}: ${issue.title}`}
							detail={issue.detail}
							action="Re-index"
							pendingLabel="Re-indexing…"
							doneLabel="Re-index requested. Health updates when the sync finishes."
							onRun={async () => {
								const result = await api.reindexSource(source.id);
								if (result.ok) onSourcesChanged();
								return result;
							}}
						/>
					) : (
						<AttentionItem
							key={source.id}
							tone={issue.tone}
							title={`${source.name}: ${issue.title}`}
							detail={issue.detail}
							action="Details"
							onAction={() => onShowSource(source.id)}
						/>
					),
				)}
				{connectorIssues.map(({ connector, issue }) => (
					<AttentionItem
						key={connector.id}
						tone={issue.tone}
						title={`${connector.displayName}: ${issue.label.toLowerCase()}`}
						detail={
							issue.label === "Sign in needed"
								? "Its credentials expired or were never set. Sign in again from Connectors."
								: "Its last health check reported a problem. Open Connectors to see the check and repair it."
						}
						action={issue.label === "Sign in needed" ? "Sign in" : "Open"}
						onAction={() => openSettings("connectors")}
					/>
				))}
				{proposalsFailed && (
					<AttentionItem
						tone="neutral"
						title="Review suggestions couldn't be loaded"
						detail="The daemon didn't answer the request. Retrying usually works once it's reachable."
						action="Retry"
						onAction={() => void proposals.refresh()}
					/>
				)}
			</ul>
			{suggestions.length > 0 && (
				<div className="home-attention-suggestions">
					<h3 id="review-suggestions-title" className="m-0 text-small font-medium text-muted-foreground">
						Suggestions from dreaming · {suggestions.length}
					</h3>
					<div className="flex flex-col">
						{suggestions.map((proposal, index) => (
							<ReviewProposalRow
								key={proposal.id}
								proposal={proposal}
								last={index === suggestions.length - 1}
								onSettled={proposals.refresh}
							/>
						))}
					</div>
				</div>
			)}
		</section>
	);
}

function AttentionItem({
	tone,
	title,
	detail,
	action,
	pendingLabel,
	doneLabel,
	onAction,
	onRun,
}: {
	tone: StatusTone;
	title: string;
	detail?: string;
	action?: string;
	pendingLabel?: string;
	doneLabel?: string;
	onAction?: () => void;
	onRun?: () => Promise<{ ok: boolean; error?: string }>;
}) {
	const [state, setState] = useState<"idle" | "pending" | "done">("idle");
	const [error, setError] = useState<string | null>(null);
	const run = async () => {
		if (!onRun) return onAction?.();
		setState("pending");
		setError(null);
		const result = await onRun();
		setState(result.ok ? "done" : "idle");
		if (!result.ok) setError(result.error ?? "That didn't work. Try again.");
	};
	return (
		<li className="home-attention-item">
			<span className="dashboard-status" data-tone={tone}>
				<span className="dashboard-status-dot" aria-hidden="true" />
			</span>
			<div className="min-w-0 flex-1">
				<p className="m-0 text-body text-foreground">{title}</p>
				{state === "done" && doneLabel ? (
					<p role="status" className="home-attention-detail">
						{doneLabel}
					</p>
				) : (
					detail && <p className="home-attention-detail">{detail}</p>
				)}
				{error && (
					<p role="alert" className="home-attention-detail text-destructive">
						{error}
					</p>
				)}
			</div>
			{state !== "done" && action && (
				<SectionAction disabled={state === "pending"} onClick={() => void run()}>
					{state === "pending" ? (pendingLabel ?? action) : action}
				</SectionAction>
			)}
		</li>
	);
}

function ReviewProposalRow({
	proposal,
	last,
	onSettled,
}: {
	proposal: import("@/lib/api").OntologyProposal;
	last: boolean;
	onSettled: () => void;
}) {
	const [busy, setBusy] = useState<"apply" | "reject" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [secondary, primary] = proposalActions(proposal.operation);
	const text = proposal.rationale.trim() || proposalFallback(proposal.operation);

	const settle = async (action: "apply" | "reject") => {
		setBusy(action);
		setError(null);
		const result =
			action === "apply"
				? await api.applyOntologyProposal(proposal.id)
				: await api.rejectOntologyProposal(proposal.id, "Rejected from dashboard review");
		setBusy(null);
		if (!result.ok) {
			setError(result.error ?? "Unable to update this suggestion. Try again.");
			return;
		}
		onSettled();
	};

	return (
		<div
			className={cn(
				"grid min-h-[50px] grid-cols-[minmax(0,1fr)_168px] items-center gap-4 py-1",
				!last && "border-b border-border",
			)}
		>
			<div className="min-w-0 text-body leading-[1.4]">
				<div>{text}</div>
				{error && <div className="mt-1 text-meta tabular-nums text-destructive">{error}</div>}
			</div>
			<div className="flex justify-end gap-1.5">
				<ReviewActionButton
					label={secondary}
					busy={busy === "reject"}
					disabled={busy !== null}
					onClick={() => void settle("reject")}
				/>
				<ReviewActionButton
					label={primary}
					primary
					busy={busy === "apply"}
					disabled={busy !== null}
					onClick={() => void settle("apply")}
				/>
			</div>
		</div>
	);
}

function ReviewActionButton({
	label,
	primary = false,
	busy,
	disabled,
	onClick,
}: {
	label: string;
	primary?: boolean;
	busy: boolean;
	disabled: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className={cn(
				"h-7 min-w-[68px] whitespace-nowrap rounded-full border px-3 text-small font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
				primary ? "border-primary bg-primary text-primary-foreground" : "home-review-secondary-action",
			)}
		>
			{busy ? "…" : label}
		</button>
	);
}

function proposalActions(operation: string): readonly [string, string] {
	if (operation === "merge_entities" || operation === "merge_aspects") return ["Discard", "Merge"];
	if (operation === "create_link" || operation === "update_link") return ["Skip", "Link"];
	if (operation === "create_entity") return ["Discard", "Create"];
	return ["Discard", "Confirm"];
}

function proposalFallback(operation: string): string {
	if (operation === "merge_entities") return "Dreaming found entities that may be duplicates. Merge them?";
	if (operation === "merge_aspects") return "Dreaming found aspects that may describe the same domain. Merge them?";
	if (operation === "create_link" || operation === "update_link")
		return "Dreaming found a relationship that may belong in the ontology. Link them?";
	if (operation === "create_entity")
		return "Dreaming found a durable entity that may belong in the ontology. Create it?";
	return "Dreaming found an ontology change that needs your confirmation.";
}
