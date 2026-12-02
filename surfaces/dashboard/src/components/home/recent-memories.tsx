import { ClassifyAction } from "@/components/organization/classifications";
import { AuthorFilter, FilterSelect, FilterToolbar } from "@/components/organization/filters";
import type { LookupPerson } from "@/components/settings/organization/person-picker";
import { ClassificationBadges, type DescribeAttribution, useAttribution } from "@/components/shell/attribution";
import { TextPageControls } from "@/components/dashboard/pagination";
import { LoadingRows } from "@/components/ui/skeleton";
import { SectionHeading } from "@/components/dashboard/heading";
import { SearchField } from "@/components/ui/field";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { api, getJSONResult, type Memory, viewsAllAgents } from "@/lib/api";
import { useAgentContext } from "@/lib/agent-context";
import type { OrganizationClassification, OrganizationGroup } from "@/lib/organization";
import { type Whoami, useSession, useWhoami } from "@/lib/session";
import { useAsync } from "@/lib/use-async";
import { cn } from "@/lib/utils";
import { useEffect, useMemo, useState } from "react";
import { useScrollEnd } from "@/lib/use-scroll-end";

const TYPE_TINTS: Record<string, string> = {
	decision: "home-type-decision",
	issue: "home-type-issue",
	learning: "home-type-learning",
};
const PAGE = 20;

interface OrganizationFilters {
	readonly author: string;
	readonly team: string;
	readonly classification: string;
}
const NO_FILTERS: OrganizationFilters = { author: "", team: "", classification: "" };

export function HomeRecentMemories() {
	const whoami = useWhoami();
	const agentId = useAgentContext();
	const [query, setQuery] = useState("");
	const [sourceFilter, setSourceFilter] = useState("all");
	const [filters, setFilters] = useState<OrganizationFilters>(NO_FILTERS);
	const [offset, setOffset] = useState(0);
	const describe = useAttribution();
	const trimmedQuery = query.trim();
	const memoryScope = viewsAllAgents(useSession()) ? "all" : "own";
	const filtered = Boolean(filters.author || filters.team || filters.classification || offset);
	useEffect(() => {
		if (agentId) setOffset(0);
	}, [agentId]);
	const memoriesQuery = useAsync(
		async () => {
			try {
				if (whoami && filtered) {
					const result = await api.getMemories({ limit: PAGE, offset, ...filters });
					const needle = trimmedQuery.toLowerCase();
					return {
						memories: result
							? result.memories.filter((memory) => !needle || memory.content.toLowerCase().includes(needle))
							: null,
						total: result?.stats.total ?? null,
						query: trimmedQuery,
					};
				}
				if (trimmedQuery) {
					const result = await api.searchMemories(trimmedQuery, 20);
					return { memories: result?.memories ?? null, total: null, query: trimmedQuery };
				}
				const result = await api.getMemories({ limit: 20 });
				return { memories: result?.memories ?? null, total: result?.stats?.total ?? null, query: trimmedQuery };
			} catch {
				return { memories: null, total: null, query: trimmedQuery };
			}
		},
		{
			key: whoami
				? `recent-memories:${memoryScope}:${trimmedQuery}:${filters.author}:${filters.team}:${filters.classification}:${offset}`
				: `recent-memories:${memoryScope}:${trimmedQuery}`,
			deps: [trimmedQuery, filters, offset],
			intervalMs: 30_000,
		},
	);
	const memories = memoriesQuery.data?.memories ?? [];
	const sourceOptions = useMemo(
		() =>
			Array.from(
				new Set([
					...memories.map((memory) => memory.source_type ?? "agent"),
					...(sourceFilter === "all" ? [] : [sourceFilter]),
				]),
			).sort(),
		[memories, sourceFilter],
	);
	const visibleMemories =
		sourceFilter === "all" ? memories : memories.filter((memory) => (memory.source_type ?? "agent") === sourceFilter);
	const scroll = useScrollEnd<HTMLDivElement>();
	const searching = memoriesQuery.loading || memoriesQuery.data?.query !== trimmedQuery;
	const failed = !searching && memoriesQuery.data?.memories === null;
	const meta = searching
		? trimmedQuery
			? "searching…"
			: "loading…"
		: failed
			? "unavailable"
			: `${visibleMemories.length} ${trimmedQuery ? (visibleMemories.length === 1 ? "match" : "matches") : "latest"}`;
	const total = whoami && !trimmedQuery ? (memoriesQuery.data?.total ?? 0) : 0;
	const changeFilters = (next: Partial<OrganizationFilters>) => {
		setFilters((current) => ({ ...current, ...next }));
		setOffset(0);
	};

	return (
		<section className="home-recent group flex flex-col" aria-labelledby="recent-memories-title">
			<SectionHeading
				id="recent-memories-title"
				title="Recently saved"
				className="shrink-0"
				meta={
					<span role="status" className="text-meta tabular-nums text-muted-foreground">
						{meta}
					</span>
				}
			/>

			<div className="mt-3 flex shrink-0 items-center gap-2">
				<SearchField
					className="min-w-0 flex-1"
					aria-label="Search saved memories"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder="Search saved memories…"
				/>
				{whoami ? (
					<OrganizationMemoryFilters whoami={whoami} filters={filters} memories={memories} onChange={changeFilters} />
				) : (
					<Select value={sourceFilter} onValueChange={setSourceFilter}>
						<SelectTrigger className="home-source-filter" aria-label="Filter memories by source">
							<SelectValue />
						</SelectTrigger>
						<SelectContent className="home-source-options" position="popper" align="end" sideOffset={4}>
							<SelectItem value="all">All sources</SelectItem>
							{sourceOptions.map((source) => (
								<SelectItem key={source} value={source}>
									{sourceLabel(source)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				)}
			</div>

			<div className="mt-2">
				<div aria-busy={searching}>
					{memoriesQuery.loading && memoriesQuery.data === null ? (
						<LoadingRows label="Loading memories…" rows={4} />
					) : failed ? (
						<div className="flex min-h-[84px] items-center justify-center gap-2 text-meta text-muted-foreground">
							<span>{trimmedQuery ? "Unable to search saved memories." : "Unable to load saved memories."}</span>
							<button type="button" className="home-text-action" onClick={() => void memoriesQuery.refresh()}>
								Retry
							</button>
						</div>
					) : visibleMemories.length === 0 ? (
						<div className="grid min-h-[84px] place-items-center text-center text-meta text-muted-foreground">
							{searching
								? "Searching…"
								: trimmedQuery
									? `No saved memories match “${trimmedQuery}”.`
									: sourceFilter !== "all"
										? "No saved memories from this source."
										: whoami && filtered
											? "No saved memories match these filters."
											: "No saved memories yet."}
						</div>
					) : (
						<div
							ref={scroll.ref}
							onScroll={scroll.onScroll}
							data-at-end={scroll.atEnd}
							className="home-recent-list flex flex-col"
						>
							{visibleMemories.map((memory) => (
								<RecentMemoryRow key={memory.id} memory={memory} describe={describe} />
							))}
						</div>
					)}
				</div>
				{total > PAGE && (
					<TextPageControls
						className="home-recent-pages"
						page={Math.floor(offset / PAGE)}
						pages={Math.ceil(total / PAGE)}
						onPage={(page) => setOffset(page * PAGE)}
					/>
				)}
			</div>
		</section>
	);
}

function OrganizationMemoryFilters({
	whoami,
	filters,
	memories,
	onChange,
}: {
	whoami: Whoami;
	filters: OrganizationFilters;
	memories: readonly Memory[];
	onChange: (next: Partial<OrganizationFilters>) => void;
}) {
	const [person, setPerson] = useState<LookupPerson | null>(null);
	const groups = useAsync(
		async () => (await getJSONResult<{ groups: readonly OrganizationGroup[] }>("/api/org/groups")).data?.groups ?? null,
		{ key: "organization-groups", intervalMs: 60_000 },
	).data;
	const definitions = useAsync(
		async () => (await getJSONResult<readonly OrganizationClassification[]>("/api/classifications")).data ?? null,
		{ key: "organization-classifications", intervalMs: 60_000 },
	).data;
	const readable = (definitions ?? []).filter(
		(definition) =>
			!definition.archived_at &&
			(!whoami.user.compliance ||
				definition.audience?.some((principal) =>
					principal.kind === "user"
						? principal.id === whoami.user.id
						: whoami.user.groups.some((group) => group.id === principal.id),
				)),
	);
	const authorIds = Array.from(
		new Set([
			whoami.user.id,
			...memories.flatMap((memory) => (memory.authorUserId ? [memory.authorUserId] : [])),
			...(person ? [person.id] : []),
		]),
	);
	return (
		<FilterToolbar active={[filters.author, filters.team, filters.classification].filter(Boolean).length}>
			<AuthorFilter
				value={filters.author}
				remote={whoami.user.role === "admin" || whoami.user.compliance}
				options={[
					{ value: "", label: "All authors" },
					...authorIds.map((id) => ({
						value: id,
						label: id === whoami.user.id ? "You" : person?.id === id ? person.displayName : "Another person",
						unavailable: id !== whoami.user.id && person?.id !== id,
					})),
				]}
				onChange={(value, selected) => {
					if (selected) setPerson(selected);
					onChange({ author: value });
				}}
			/>
			<FilterSelect
				label="Team"
				value={filters.team}
				onChange={(team) => onChange({ team })}
				options={[
					{ value: "", label: "All teams" },
					...(groups ?? []).map((group) => ({ value: group.id, label: group.name })),
				]}
			/>
			<FilterSelect
				label="Classification"
				value={filters.classification}
				onChange={(classification) => onChange({ classification })}
				options={[
					{ value: "", label: "All classifications" },
					...readable.map((definition) => ({ value: definition.id, label: definition.name })),
				]}
			/>
		</FilterToolbar>
	);
}

function RecentMemoryRow({ memory, describe }: { memory: Memory; describe: DescribeAttribution | null }) {
	const kind = memory.source_type ?? "agent";
	const attribution = describe?.({ authorUserId: memory.authorUserId, agentId: memory.agent_id });
	const classifications = memory.classifications ?? [];
	const title = memory.content.trim().split(/(?<=[.!?])\s+/)[0] || memory.content;
	return (
		<Dialog>
			<DialogTrigger asChild>
				<button type="button" className="home-memory-row home-memory-summary group/memory w-full text-left">
					<div className="min-w-0 flex-1">
						<p className="m-0 line-clamp-1 text-body leading-[1.35] text-foreground">{title}</p>
						<div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-meta tabular-nums text-muted-foreground">
							{attribution && (
								<>
									<span className="truncate">{attribution}</span>
									<span aria-hidden="true">·</span>
								</>
							)}
							<span className="shrink-0">{timeAgo(memory.created_at)}</span>
							<span aria-hidden="true">·</span>
							<span className={cn("shrink-0", TYPE_TINTS[memory.type] ?? "text-muted-foreground")}>
								{memory.type || sourceLabel(kind)}
							</span>
							{memory.who && memory.who !== "dreaming" && !describe && (
								<>
									<span aria-hidden="true">·</span>
									<span className="truncate">via {memory.who}</span>
								</>
							)}
							{classifications.length > 0 && (
								<ClassificationBadges
									classifications={classifications}
									audienceIds={new Set(classifications.map((label) => label.id))}
								/>
							)}
						</div>
					</div>
				</button>
			</DialogTrigger>
			<DialogContent className="home-memory-reader">
				<DialogTitle className="text-body font-medium">Saved memory</DialogTitle>
				<DialogDescription className="text-meta tabular-nums">
					<span className="block">
						{attribution ?? `via ${memory.who || sourceLabel(kind)}`} · {sourceLabel(kind)} · {memory.type || "memory"}
					</span>
					<time className="mt-1 block" dateTime={memory.created_at}>
						Saved {new Date(memory.created_at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" })}
					</time>
				</DialogDescription>
				<div className="min-h-0 overflow-y-auto whitespace-pre-wrap break-words text-title leading-relaxed">
					{memory.content}
				</div>
				{memory.agent_id && (
					<div className="flex justify-end">
						<ClassifyAction target={{ kind: "memory", id: memory.id, agentId: memory.agent_id }} />
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}

function sourceLabel(sourceType: string): string {
	return sourceType.replace(/[-_]/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function timeAgo(iso: string): string {
	const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}
