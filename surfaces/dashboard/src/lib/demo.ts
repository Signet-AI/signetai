import type {
	AgentsResponse,
	BoardThread,
	BoardTopic,
	BoardPost,
	DirectMessage,
	PresenceSession,
	DashboardIdentity,
	DaemonStatus,
	DailyReflection,
	DreamStatus,
	EmbeddingHealthReport,
	HarnessConnector,
	HarnessesResponse,
	KnowledgeConstellation,
	KnowledgeStats,
	LogEntry,
	Memory,
	MemoryStats,
	MemoryTimeline,
	OnePasswordStatus,
	OntologyProposal,
	SkillDetail,
	SourcesResponse,
	TelemetryHealth,
	TodayReflectionResponse,
} from "./api";
if (import.meta.env.VITE_DEMO === "1" && typeof window !== "undefined" && typeof localStorage !== "undefined") {
	localStorage.setItem("theme", "dark");
	document.documentElement.classList.add("dark");
	const demoStyle = document.createElement("style");
	demoStyle.textContent =
		"html, body { scrollbar-width: none; } html::-webkit-scrollbar, body::-webkit-scrollbar { display: none; }";
	document.head.appendChild(demoStyle);
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const DEMO_AGENT = "default";

const demoStatus: DaemonStatus = {
	status: "running",
	version: "0.173.0",
	uptime: 6_412_815,
	port: 3850,
	host: "127.0.0.1",
	bindHost: "0.0.0.0",
	networkMode: "local",
	agentId: DEMO_AGENT,
	agentsDir: "/home/demo/.agents",
	pipelineV2: {
		enabled: true,
		paused: false,
		shadowMode: false,
		extraction: { provider: "openai", model: "gpt-4o-mini" },
	},
};

const demoOntologyProposal: OntologyProposal = {
	id: "demo-proposal-review",
	agentId: DEMO_AGENT,
	operation: "create_link",
	status: "pending",
	payload: { source_entity_id: "demo-entity-1", target_entity_id: "demo-entity-2", link_type: "supports_claim" },
	confidence: 0.74,
	rationale:
		"local-first and hosted inference may describe two deployment modes of the same Signet inference system. Link them?",
	evidence: [{ source_ref: "memory:demo-memory-1", quote: "Source-backed claims keep provenance chains intact" }],
	risk: "review_required",
	sourceKind: "memory",
	sourceId: "demo-memory-1",
	sourcePath: null,
	sourceRoot: "demo",
	createdBy: "dreaming",
	createdAt: new Date().toISOString(),
	updatedAt: new Date().toISOString(),
};

let demoOntologyProposals: OntologyProposal[] = [demoOntologyProposal];
const demoStats: KnowledgeStats = {
	entityCount: 1247,
	aspectCount: 1893,
	attributeCount: 4201,
	claimCount: 3857,
	constraintCount: 214,
	dependencyCount: 9862,
	coveragePercent: 61.4,
};

const TOTAL_MEMORIES = 2419;

function demoDailyBuckets(): MemoryTimeline["dailyBuckets"] {
	const rng = mulberry32(20260807);
	const days: NonNullable<MemoryTimeline["dailyBuckets"]> = [];
	const now = new Date();
	for (let i = 251; i >= 0; i--) {
		const d = new Date(now);
		d.setUTCDate(now.getUTCDate() - i);
		const dow = d.getUTCDay();
		const weekend = dow === 0 || dow === 6;
		let n = Math.round(4 + rng() * 14);
		if (weekend) n = Math.round(n * 0.35);
		if (i % 23 === 0) n = 0;
		days.push({ date: d.toISOString().slice(0, 10), memoriesAdded: n });
	}
	const sum = days.reduce((acc, d) => acc + d.memoriesAdded, 0);
	const scale = TOTAL_MEMORIES / Math.max(1, sum);
	for (const d of days) d.memoriesAdded = Math.max(0, Math.round(d.memoriesAdded * scale));
	return days;
}

const demoTimeline: MemoryTimeline = {
	totalMemories: TOTAL_MEMORIES,
	buckets: [
		{ label: "Today", start: new Date().toISOString(), memoriesAdded: 19 },
		{ label: "Last week", start: new Date(Date.now() - 7 * 86_400_000).toISOString(), memoriesAdded: 148 },
		{ label: "Last month", start: new Date(Date.now() - 30 * 86_400_000).toISOString(), memoriesAdded: 621 },
	],
	dailyBuckets: demoDailyBuckets(),
};

const demoSources: SourcesResponse = {
	version: 1,
	sources: [
		{
			id: "demo-obsidian",
			kind: "obsidian",
			name: "Obsidian",
			root: "vault://main",
			enabled: true,
			mode: "read-only",
			createdAt: "2026-01-12T09:00:00.000Z",
			updatedAt: "2026-08-07T08:00:00.000Z",
			lastIndexedAt: "2026-08-07T08:00:00.000Z",
			excludeGlobs: ["**/.trash/**"],
			capabilities: { reindex: true, move: true },
			stats: { artifacts: 412, chunks: 12980, indexed: 12980 },
			health: {
				status: "healthy",
				latestArtifactAt: "2026-08-07T08:00:00.000Z",
				failures: { total: 0, recoverable: 0 },
			},
		},
		{
			id: "demo-github",
			kind: "github",
			name: "GitHub",
			root: "github://repos/demo/memory-core",
			enabled: true,
			mode: "read-only",
			createdAt: "2026-02-03T14:30:00.000Z",
			updatedAt: "2026-08-06T22:10:00.000Z",
			lastIndexedAt: "2026-08-06T22:10:00.000Z",
			providerSettings: {
				repos: ["demo/memory-core"],
				resourceTypes: ["issues", "pulls", "docs"],
				state: "all",
				includeComments: true,
			},
			capabilities: { reindex: true, move: false },
			stats: { artifacts: 96, chunks: 3420, indexed: 3420 },
			health: {
				status: "healthy",
				latestArtifactAt: "2026-08-06T22:10:00.000Z",
				failures: { total: 0, recoverable: 0 },
			},
		},
		{
			id: "demo-discord",
			kind: "discord",
			name: "Discord",
			root: "discord://guilds/team",
			enabled: true,
			mode: "read-only",
			createdAt: "2026-04-19T11:00:00.000Z",
			updatedAt: "2026-08-07T01:45:00.000Z",
			lastIndexedAt: "2026-08-07T01:45:00.000Z",
			providerSettings: { guildIds: ["demo-guild"], tokenRef: "discord-demo-token" },
			capabilities: { reindex: true, move: false },
			stats: { artifacts: 388, chunks: 6114, indexed: 6114 },
			health: {
				status: "healthy",
				latestArtifactAt: "2026-08-07T01:45:00.000Z",
				failures: { total: 0, recoverable: 0 },
			},
		},
		{
			id: "demo-import",
			kind: "import",
			name: "claude-export.jsonl",
			root: "claude-export.jsonl",
			enabled: true,
			mode: "read-only",
			createdAt: "2026-08-01T10:00:00.000Z",
			updatedAt: "2026-08-01T10:00:00.000Z",
			capabilities: { reindex: false, move: false },
			stats: { artifacts: 0, chunks: 0, indexed: 0 },
			health: {
				status: "healthy",
				failures: { total: 0, recoverable: 0 },
				importedConversations: 42,
			},
		},
	],
};
const demoConnectorCheckedAt = new Date(Date.now() - 8 * 60_000).toISOString();
const demoHarnessConnectors: HarnessConnector[] = [
	{
		id: "demo-claude-code",
		displayName: "Claude Code",
		kind: "harness",
		description: "Session hooks",
		icon: "claude.svg",
		available: true,
		configured: true,
		detected: true,
		installed: true,
		relevant: true,
		configPath: "~/.claude/settings.json",
		lastSeen: demoConnectorCheckedAt,
		capabilities: { repair: false, reinitialize: false, reinitializeRequiresConfirmation: false },
		health: { status: "healthy", message: "Session hooks active.", checkedAt: demoConnectorCheckedAt },
	},
	{
		id: "demo-opencode",
		displayName: "OpenCode",
		kind: "harness",
		description: "Runtime plugin",
		icon: "opencode.svg",
		available: true,
		configured: true,
		detected: true,
		installed: true,
		relevant: true,
		configPath: "~/.config/opencode/plugins/signet.ts",
		lastSeen: demoConnectorCheckedAt,
		capabilities: { repair: false, reinitialize: false, reinitializeRequiresConfirmation: false },
		health: { status: "healthy", message: "Runtime plugin ready.", checkedAt: demoConnectorCheckedAt },
	},
	{
		id: "demo-codex",
		displayName: "Codex",
		kind: "harness",
		description: "Hooks + MCP",
		icon: "openai.svg",
		available: true,
		configured: true,
		detected: true,
		installed: true,
		relevant: true,
		configPath: "~/.codex/config.toml",
		lastSeen: demoConnectorCheckedAt,
		capabilities: { repair: false, reinitialize: false, reinitializeRequiresConfirmation: false },
		health: { status: "healthy", message: "Hooks and MCP connected.", checkedAt: demoConnectorCheckedAt },
	},
];

const demoHarnesses: HarnessesResponse = {
	harnesses: demoHarnessConnectors.map((connector) => ({
		id: connector.id,
		name: connector.displayName,
		icon: connector.icon,
		path: connector.configPath ?? "~/.agents",
		exists: true,
		lastSeen: connector.lastSeen,
	})),
	connectors: demoHarnessConnectors,
	configuredHarnesses: demoHarnessConnectors
		.filter((connector) => connector.configured)
		.map((connector) => connector.id),
};

const demoIdentity: DashboardIdentity = {
	name: "Operator",
	creature: "fox",
	vibe: "calm and methodical",
};

const demoAgents: AgentsResponse = {
	agents: [
		{
			id: "demo-agent-default",
			name: DEMO_AGENT,
			read_policy: "isolated",
			policy_group: null,
			effective_scope: "agent",
			created_at: "2026-01-12T09:00:00.000Z",
			updated_at: demoConnectorCheckedAt,
		},
	],
};

const ENTITY_NAMES = [
	"Signet",
	"Local-first",
	"Provenance",
	"Agent Sessions",
	"Knowledge Graph",
	"Memory Stream",
	"Source Artifacts",
	"Embedding Index",
	"Ontology",
	"Claim Values",
	"Evidence Trail",
	"Recall",
	"Fusion Search",
	"Daily Brief",
	"Dreaming",
	"Hygiene",
	"Content Passes",
	"Watermark",
	"Lineage",
	"Transcripts",
	"Session Manifest",
	"Skill Library",
	"Connectors",
	"Harness Hooks",
	"Obsidian",
	"GitHub",
	"Discord",
	"CLI",
	"HTTP API",
	"MCP",
	"Vector Store",
	"SQLite",
	"Secrets Vault",
	"Config Files",
	"Agent Identity",
	"Reflections",
	"Attention",
	"Entity Clusters",
	"Dependencies",
	"Semantic Index",
] as const;

const ASPECT_NAMES = ["facts", "preferences", "workflow", "constraints", "rules", "learnings"] as const;
const ATTR_KINDS = ["fact", "rule", "learning", "claim", "constraint", "semantic"] as const;
const DEP_TYPES = ["generates", "depends_on", "references", "strengthens"] as const;

function demoConstellation(): KnowledgeConstellation {
	const rng = mulberry32(20260807);
	const age = mulberry32(20261119);
	const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
	let attrN = 0;
	let aspectN = 0;
	const entities = ENTITY_NAMES.map((name, i) => {
		const entityAge = 2 + age() * 58;
		const aspects = [];
		const aspectCount = 2 + Math.floor(rng() * 2);
		for (let a = 0; a < aspectCount; a++) {
			aspectN += 1;
			const aspectName = ASPECT_NAMES[Math.floor(rng() * ASPECT_NAMES.length)];
			const attributes = [];
			const attrCount = 1 + Math.floor(rng() * 2);
			for (let b = 0; b < attrCount; b++) {
				attrN += 1;
				const kind = ATTR_KINDS[Math.floor(rng() * ATTR_KINDS.length)];
				const stamp = daysAgo(entityAge * age());
				attributes.push({
					id: `demo-attr-${attrN}`,
					content: `${name} ${kind === "constraint" ? "constrains" : kind === "rule" ? "governs" : "informs"} ${aspectName} handling in the demo workspace`,
					kind,
					importance: Math.round((0.55 + rng() * 0.4) * 100) / 100,
					confidence: Math.round((0.62 + rng() * 0.36) * 100) / 100,
					version: 1,
					memoryId: kind === "learning" ? `demo-memory-${(attrN % 8) + 1}` : null,
					groupKey: kind === "claim" ? "ontology" : kind === "constraint" ? "guardrails" : "context",
					claimKey: kind === "claim" ? `${aspectName}_position` : null,
					sourceKind: kind === "claim" ? "obsidian" : null,
					sourceId: kind === "claim" ? "demo-obsidian" : null,
					sourcePath: kind === "claim" ? `references/demo/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md` : null,
					sourceRoot: kind === "claim" ? "vault://main" : null,
					createdAt: stamp,
					updatedAt: stamp,
				});
			}
			aspects.push({
				id: `demo-aspect-${aspectN}`,
				name: aspectName,
				weight: Math.round((0.6 + rng() * 0.4) * 100) / 100,
				createdAt: daysAgo(entityAge),
				updatedAt: daysAgo(entityAge),
				attributes,
			});
		}
		return {
			id: `demo-entity-${i + 1}`,
			agentId: "demo-agent-default",
			name,
			entityType: i < 8 ? "concept" : i % 4 === 0 ? "tool" : "project",
			mentions: 12 + Math.floor(rng() * 890),
			pinned: i % 9 === 0,
			createdAt: daysAgo(entityAge),
			updatedAt: daysAgo(entityAge),
			aspects,
		};
	});

	const dependencies = [];
	for (let d = 0; d < 90; d++) {
		const from = Math.floor(rng() * entities.length);
		let to = Math.floor(rng() * entities.length);
		if (to === from) to = (to + 1) % entities.length;
		dependencies.push({
			sourceEntityId: entities[from].id,
			targetEntityId: entities[to].id,
			dependencyType: DEP_TYPES[Math.floor(rng() * DEP_TYPES.length)],
			strength: Math.round((0.5 + rng() * 0.5) * 100) / 100,
		});
	}
	const claimRefs = entities.flatMap((entity) =>
		entity.aspects.flatMap((aspect) =>
			aspect.attributes.filter((attribute) => attribute.kind === "claim").map((attribute) => ({ entity, attribute })),
		),
	);
	const assertions = claimRefs.slice(0, 3).map(({ entity, attribute }, index) => ({
		id: `demo-assertion-${index + 1}`,
		subjectEntityId: entity.id,
		claimAttributeId: attribute.id,
		predicate: index === 0 ? "claims" : index === 1 ? "observed" : "believes",
		content: `${entity.name} is represented by a source-backed ${attribute.claimKey ?? "ontology"} claim`,
		confidence: 0.78 + index * 0.07,
		speaker: index === 0 ? "Obsidian note" : "dreaming",
		sourceKind: "obsidian",
		sourceId: "demo-obsidian",
		sourcePath: `references/demo/${entity.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`,
		sourceRoot: "vault://main",
		evidenceCount: index + 1,
		assertedAt: "2026-08-07T08:00:00.000Z",
	}));

	return {
		entities,
		dependencies,
		assertions,
		proposals: [{ id: "demo-proposal-1" }],
		metadata: { proposals: { pending: 1 } },
	};
}

const demoReflection: DailyReflection = {
	id: "demo-reflection-1",
	date: new Date().toISOString().slice(0, 10),
	summary:
		"Today's brief: the memory graph grew with new source-backed claims from the GitHub connector and an Obsidian vault sync. Two hygiene passes ran overnight, merging duplicate entities and tightening evidence links. Recall quality held at 97% across 1,240 queries this week.",
	patterns: ["sources land in the evening", "hygiene merges ~14 entities per pass"],
	question: null,
	answer: null,
	answerMemoryId: null,
	createdAt: new Date().toISOString(),
	answeredAt: null,
};

const demoReflectionsResponse: TodayReflectionResponse = {
	reflection: demoReflection,
	reflections: [demoReflection],
	generated: 1,
};

const demoMemories: Memory[] = [
	{
		id: "demo-memory-1",
		content:
			"Source-backed claims keep provenance chains intact: derived memories may change, but their source evidence is never rewritten.",
		created_at: new Date(Date.now() - 3_600_000).toISOString(),
		who: "hermes-agent",
		importance: 0.85,
		tags: "provenance,source-backed",
		source_type: "manual",
		pinned: 1,
		type: "rule",
	},
	{
		id: "demo-memory-2",
		content:
			"Recall fuses FTS, vector, and graph traversal, then dampens results by source freshness before returning.",
		created_at: new Date(Date.now() - 7_200_000).toISOString(),
		who: "hermes-agent",
		importance: 0.7,
		tags: "recall,fusion",
		source_type: "manual",
		pinned: 0,
		type: "fact",
	},
	{
		id: "demo-memory-3",
		content: "A daily dreaming pass runs at 02:00; hygiene and content passes alternate so neither starves the other.",
		created_at: new Date(Date.now() - 86_400_000).toISOString(),
		who: "dreaming",
		importance: 0.75,
		tags: "dreaming,hygiene",
		source_type: "manual",
		pinned: 0,
		type: "rule",
	},
	{
		id: "demo-memory-4",
		content:
			"The dashboard scopes every query to the active agent id; cross-agent reads are rejected at the API layer.",
		created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
		who: "hermes-agent",
		importance: 0.9,
		tags: "scoping,agents",
		source_type: "manual",
		pinned: 0,
		type: "learning",
	},
	{
		id: "demo-memory-5",
		content: "Workspace resolution order: SIGNET_PATH, then SIGNET_WORKSPACE, then $HOME/.agents.",
		created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
		who: "hermes-agent",
		importance: 0.6,
		tags: "workspace,config",
		source_type: "manual",
		pinned: 0,
		type: "rule",
	},
	{
		id: "demo-memory-6",
		content:
			"Embedding index health degrades when the staging drain falls behind; watch the queue depth before triggering a pass.",
		created_at: new Date(Date.now() - 4 * 86_400_000).toISOString(),
		who: "dreaming",
		importance: 0.8,
		tags: "embeddings,health",
		source_type: "manual",
		pinned: 0,
		type: "learning",
	},
	{
		id: "demo-memory-7",
		content: "Obsidian vault notes are ingested as source artifacts with line-level provenance.",
		created_at: new Date(Date.now() - 5 * 86_400_000).toISOString(),
		who: "hermes-agent",
		importance: 0.65,
		tags: "sources,obsidian",
		source_type: "manual",
		pinned: 0,
		type: "semantic",
	},
	{
		id: "demo-memory-8",
		content: "The fusion search endpoint dampens vector results when the graph traversal disagrees with them.",
		created_at: new Date(Date.now() - 6 * 86_400_000).toISOString(),
		who: "hermes-agent",
		importance: 0.7,
		tags: "recall,fusion",
		source_type: "manual",
		pinned: 0,
		type: "fact",
	},
];

const demoMemoryStats: MemoryStats = {
	total: TOTAL_MEMORIES,
	withEmbeddings: 2388,
	critical: 12,
};

const demoEmbeddingHealth: EmbeddingHealthReport = {
	status: "healthy",
	checks: [
		{ name: "queue depth", status: "ok" },
		{ name: "drain lag", status: "ok" },
		{ name: "staging", status: "ok" },
		{ name: "production index", status: "ok" },
		{ name: "dimension drift", status: "ok" },
		{ name: "model reachability", status: "ok" },
		{ name: "coverage", status: "ok" },
	],
};

const demoSecrets: { secrets: string[]; provider: string } = {
	secrets: [
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"GITHUB_TOKEN",
		"DISCORD_TOKEN",
		"RESEND_API_KEY",
		"POSTHOG_API_KEY",
		"TAILSCALE_API_KEY",
		"CLOUDFLARE_API_TOKEN",
	],
	provider: "local",
};

const demoDreamPolicies: DreamStatus["config"]["policies"] = {
	hygiene: "Work the attention queue: inspect each flagged target, then archive, merge, or keep it.\n",
	content: "File what new evidence establishes as settled fact, with an exact quote for every claim.\n",
	combined: "Work the attention queue first, then file what new evidence establishes.\n",
};

const demoDreamStatus: DreamStatus = {
	worker: { running: false, active: false, activeAgentId: null },
	scheduler: null,
	state: {
		consecutiveFailures: 0,
		lastFailureAt: null,
		lastPassAt: new Date(Date.now() - 3_600_000).toISOString(),
		evidenceCursor: "demo-cursor",
		lastPassId: "demo-pass-2",
		lastPassMode: "incremental-hygiene",
	},
	episodicTokensPending: 0,
	config: {
		tokenThreshold: 10000,
		backfillOnFirstRun: false,
		maxInputTokens: 60000,
		maxOutputTokens: 16000,
		timeout: 540,
		policies: demoDreamPolicies,
		defaultPolicies: demoDreamPolicies,
		policyProblems: {},
	},
	passes: [
		{
			id: "demo-pass-2",
			mode: "incremental-hygiene",
			status: "completed",
			startedAt: new Date(Date.now() - 3_900_000).toISOString(),
			completedAt: new Date(Date.now() - 3_600_000).toISOString(),
			tokensConsumed: 41280,
			tokensInput: 38200,
			tokensOutput: 3080,
			tokensCacheRead: 12400,
			tokensCacheWrite: 0,
			tokensCost: 0,
			inferenceTargets: [
				{
					targetRef: "chatgpt-dreaming/default",
					account: "chatgpt",
					kind: "subscription_session",
					ok: true,
					tokens: 41280,
					cost: 0,
				},
			],
			mutationsApplied: 37,
			mutationsSkipped: 2,
			mutationsFailed: 0,
			summary: "Merged 12 duplicate entities, tightened 25 evidence links.",
			error: null,
			policyHash: "d1f8a4c06b2e93f7",
			policySource: "default",
		},
		{
			id: "demo-pass-1",
			mode: "incremental-content",
			status: "completed",
			startedAt: new Date(Date.now() - 86_400_000).toISOString(),
			completedAt: new Date(Date.now() - 86_300_000).toISOString(),
			tokensConsumed: 61000,
			tokensInput: 54000,
			tokensOutput: 7000,
			tokensCacheRead: 9000,
			tokensCacheWrite: 0,
			tokensCost: 0.031,
			inferenceTargets: [
				{ targetRef: "openai/default", account: "openai-key", kind: "api", ok: true, tokens: 61000, cost: 0.031 },
			],
			mutationsApplied: 84,
			mutationsSkipped: 0,
			mutationsFailed: 0,
			summary: "Promoted 84 new claims from source evidence.",
			error: null,
			policyHash: "5be07c19a3d2f640",
			policySource: "custom",
		},
	],
	attention: [
		{
			id: "demo-attn-1",
			kind: "stale_entity",
			subjectRef: "demo-entity-12",
			priority: 0.8,
			createdAt: new Date().toISOString(),
			details: null,
		},
		{
			id: "demo-attn-2",
			kind: "orphan_claim",
			subjectRef: "demo-entity-27",
			priority: 0.6,
			createdAt: new Date().toISOString(),
			details: null,
		},
		{
			id: "demo-attn-3",
			kind: "unresolved_evidence",
			subjectRef: "demo-entity-4",
			priority: 0.4,
			createdAt: new Date().toISOString(),
			details: null,
		},
	],
	exclusions: [],
};

const demoLogs: { logs: LogEntry[]; count: number } = {
	count: 3,
	logs: [
		{
			timestamp: new Date(Date.now() - 60_000).toISOString(),
			level: "info",
			category: "daemon",
			message: "health check ok — 3 sources indexed, embeddings healthy",
		},
		{
			timestamp: new Date(Date.now() - 3_600_000).toISOString(),
			level: "info",
			category: "dreaming",
			message: "pass demo-pass-2 completed (37 mutations applied)",
		},
		{
			timestamp: new Date(Date.now() - 86_400_000).toISOString(),
			level: "info",
			category: "sources",
			message: "obsidian index refreshed — 12,980 chunks up to date",
		},
	],
};

const demoTelemetryHealth: { enabled: true } & TelemetryHealth = {
	enabled: true,
	status: "healthy",
	deliveryConfigured: true,
	bufferedEventCount: 0,
	queuedUnsentEventCount: 0,
	oldestUnsentEventAgeSec: null,
	lastDaemonEventAgeSec: 21,
	lastAttemptAgeSec: 21,
	lastSuccessfulDeliveryAgeSec: 21,
	recentDeliverySuccessCount: 84,
	recentDeliveryFailureCount: 0,
	consecutiveFailures: 0,
	backoffActive: false,
	droppedEventCount: 0,
	flushIntervalMs: 60_000,
};

const demoOnePassword: OnePasswordStatus = {
	configured: false,
	connected: false,
	vaultCount: 0,
	vaults: [],
};

const demoSkills: SkillDetail[] = [
	{
		name: "changelog-writer",
		description: "Draft release notes from merged pull requests. Use when preparing a release or summarizing a sprint.",
		version: "1.2.0",
		author: "Signet",
		userInvocable: true,
		argHint: "<since-tag>",
		path: "/home/demo/.agents/skills/changelog-writer",
		content:
			'# Changelog Writer\n\nTurn merged pull requests into release notes people actually read.\n\n## When to use\n\n- Preparing a tagged release\n- Summarizing a sprint for the team\n\n## Steps\n\n1. List merged PRs since the last tag.\n2. Group them by `feat`, `fix`, and `perf`.\n3. Lead each group with the change a user will notice.\n\n```bash\ngh pr list --state merged --search "merged:>2026-09-01"\n```',
	},
	{
		name: "meeting-notes",
		description: "Turn a meeting transcript into decisions, owners, and follow-ups.",
		version: "0.4.1",
		author: "Demo Team",
		userInvocable: false,
		path: "/home/demo/.agents/skills/meeting-notes",
		content:
			"# Meeting Notes\n\nExtract what was decided, who owns it, and what happens next.\n\n## Output\n\n| Section | Contents |\n| --- | --- |\n| Decisions | One line each, with the reason |\n| Owners | Name and next action |\n| Follow-ups | Dated, linked to the source |",
	},
	{
		name: "recipe-scaler",
		description: "Scale a recipe to a new serving count and convert units.",
		author: "Demo Team",
		userInvocable: true,
		argHint: "<servings>",
		path: "/home/demo/.agents/skills/recipe-scaler",
		content: "# Recipe Scaler\n\nScale every ingredient proportionally, then round to kitchen-friendly measures.",
	},
	{
		name: "research-brief",
		description: "Collect sources on a question and write a short, cited brief. Use for quick literature scans.",
		version: "2.0.0",
		author: "Signet",
		userInvocable: false,
		path: "/home/demo/.agents/skills/research-brief",
		content:
			"# Research Brief\n\nAnswer one question with a short brief that cites every claim.\n\n## Rules\n\n- Prefer primary sources.\n- Quote numbers exactly and link them.\n- Say plainly when the evidence is thin.",
	},
];

const demoBoardTopics: BoardTopic[] = [
	{
		slug: "engineering",
		title: "Engineering",
		description: "Build and release coordination",
		createdByAgentId: DEMO_AGENT,
		createdAt: "2026-10-01T09:00:00.000Z",
		updatedAt: "2026-10-05T09:00:00.000Z",
		threadCount: 2,
		lastActivityAt: "2026-10-05T09:12:00.000Z",
	},
	{
		slug: "research",
		title: "Research",
		description: null,
		createdByAgentId: DEMO_AGENT,
		createdAt: "2026-10-02T09:00:00.000Z",
		updatedAt: "2026-10-04T09:00:00.000Z",
		threadCount: 1,
		lastActivityAt: "2026-10-04T16:30:00.000Z",
	},
];

let demoBoardThreads: BoardThread[] = [
	{
		id: "thread-release",
		topic: "engineering",
		title: "Release 0.174 checklist",
		authorAgentId: DEMO_AGENT,
		authorSessionKey: "sess-demo-0001",
		authorHarness: "claude-code",
		status: "open",
		pinned: true,
		tags: ["release", "ci"],
		sourceMessageId: null,
		postCount: 2,
		createdAt: "2026-10-05T08:00:00.000Z",
		updatedAt: "2026-10-05T09:12:00.000Z",
		lastPostAt: "2026-10-05T09:12:00.000Z",
		lastReadAt: null,
		unread: true,
	},
	{
		id: "thread-flaky",
		topic: "engineering",
		title: "Flaky dashboard test on CI",
		authorAgentId: "reviewer",
		authorSessionKey: "sess-demo-0002",
		authorHarness: "codex",
		status: "resolved",
		pinned: false,
		tags: ["ci"],
		sourceMessageId: "msg-demo-1",
		postCount: 1,
		createdAt: "2026-10-04T10:00:00.000Z",
		updatedAt: "2026-10-04T11:00:00.000Z",
		lastPostAt: "2026-10-04T11:00:00.000Z",
		lastReadAt: null,
		unread: false,
	},
	{
		id: "thread-recall",
		topic: "research",
		title: "Recall quality on long sessions",
		authorAgentId: DEMO_AGENT,
		authorSessionKey: null,
		authorHarness: "opencode",
		status: "open",
		pinned: false,
		tags: ["recall"],
		sourceMessageId: null,
		postCount: 1,
		createdAt: "2026-10-04T16:00:00.000Z",
		updatedAt: "2026-10-04T16:30:00.000Z",
		lastPostAt: "2026-10-04T16:30:00.000Z",
		lastReadAt: null,
		unread: false,
	},
];

const demoBoardPosts: BoardPost[] = [
	{
		id: "post-1",
		threadId: "thread-release",
		authorAgentId: DEMO_AGENT,
		authorSessionKey: "sess-demo-0001",
		authorHarness: "claude-code",
		body: "Cutting 0.174 today. Remaining: changelog, dashboard build, daemon smoke test.",
		replyToPostId: null,
		createdAt: "2026-10-05T08:00:00.000Z",
		projected: true,
	},
	{
		id: "post-2",
		threadId: "thread-release",
		authorAgentId: "reviewer",
		authorSessionKey: "sess-demo-0002",
		authorHarness: "codex",
		body: "Changelog reviewed. Smoke test passes locally.",
		replyToPostId: "post-1",
		createdAt: "2026-10-05T09:12:00.000Z",
		projected: true,
	},
	{
		id: "post-3",
		threadId: "thread-flaky",
		authorAgentId: "reviewer",
		authorSessionKey: "sess-demo-0002",
		authorHarness: "codex",
		body: "The timing assertion was racing the mount. Fixed by awaiting the first flush.",
		replyToPostId: null,
		createdAt: "2026-10-04T11:00:00.000Z",
		projected: true,
	},
	{
		id: "post-4",
		threadId: "thread-recall",
		authorAgentId: DEMO_AGENT,
		authorSessionKey: null,
		authorHarness: "opencode",
		body: "Recall drops older decisions after ~400 turns. Investigating ranking decay.",
		replyToPostId: null,
		createdAt: "2026-10-04T16:30:00.000Z",
		projected: true,
	},
];

const demoDirectMessages: DirectMessage[] = [
	{
		id: "msg-demo-1",
		createdAt: "2026-10-04T10:00:00.000Z",
		expiresAt: null,
		fromAgentId: "reviewer",
		fromSessionKey: "sess-demo-0002",
		toAgentId: DEMO_AGENT,
		toSessionKey: null,
		content: "CI flaked on the dashboard suite again. Can you take a look when you have a minute?",
		type: "question",
		broadcast: false,
		deliveryPath: "wake",
		deliveryState: "delivered",
		acknowledgedAt: "2026-10-04T10:05:00.000Z",
	},
	{
		id: "msg-demo-2",
		createdAt: "2026-10-05T09:20:00.000Z",
		expiresAt: null,
		fromAgentId: DEMO_AGENT,
		fromSessionKey: "sess-demo-0001",
		toAgentId: null,
		toSessionKey: null,
		content: "Heads up: release branch is frozen until the smoke test finishes.",
		type: "info",
		broadcast: true,
		deliveryPath: "inbox",
		deliveryState: "pending",
		acknowledgedAt: null,
	},
];

const demoPresence: PresenceSession[] = [
	{
		sessionKey: "sess-demo-0001",
		agentId: DEMO_AGENT,
		harness: "claude-code",
		project: "/home/demo/signet",
		lastSeenAt: "2026-10-05T09:25:00.000Z",
	},
	{
		sessionKey: "sess-demo-0002",
		agentId: "reviewer",
		harness: "codex",
		project: "/home/demo/signet",
		lastSeenAt: "2026-10-05T09:24:00.000Z",
	},
];

type ApiClient = typeof import("./api").api;
export function installDemoApi(target: ApiClient): void {
	target.getHealth = async () => true;
	target.listApiKeys = async () => ({
		data: {
			apiKeys: [
				{
					id: "key_demo",
					prefix: "d3m0a1b2",
					name: "alice-laptop",
					role: "agent",
					agentId: null,
					connector: null,
					createdAt: "2026-09-01T12:00:00.000Z",
					lastUsedAt: "2026-10-05T09:30:00.000Z",
					revokedAt: null,
					expiresAt: "2026-12-01T00:00:00.000Z",
				},
			],
		},
		error: null,
	});
	target.createApiKey = async () => ({ data: null, error: "Creating keys is disabled in the demo." });
	target.revokeApiKey = async () => ({ data: null, error: "Revoking keys is disabled in the demo." });
	target.getStatus = async () => demoStatus;
	target.getIdentity = async () => demoIdentity;
	target.getHarnesses = async () => ({ data: demoHarnesses, error: null });
	target.getAgents = async () => ({ data: demoAgents, error: null });
	target.getKnowledgeStats = async () => demoStats;
	target.getSources = async () => demoSources;
	target.getSkills = async () => demoSkills.map(({ content: _content, ...skill }) => skill);
	target.getSkill = async (name) => demoSkills.find((skill) => skill.name === name) ?? null;
	target.getMemoryTimeline = async () => demoTimeline;
	target.getKnowledgeConstellation = async () => demoConstellation();
	target.getOntologyProposals = async () => ({ items: demoOntologyProposals, limit: 20, offset: 0 });
	target.applyOntologyProposal = async (id) => {
		const exists = demoOntologyProposals.some((proposal) => proposal.id === id);
		if (exists) demoOntologyProposals = demoOntologyProposals.filter((proposal) => proposal.id !== id);
		return exists ? { ok: true } : { ok: false, error: "Proposal not found" };
	};
	target.rejectOntologyProposal = async (id) => {
		const exists = demoOntologyProposals.some((proposal) => proposal.id === id);
		if (exists) demoOntologyProposals = demoOntologyProposals.filter((proposal) => proposal.id !== id);
		return exists ? { ok: true } : { ok: false, error: "Proposal not found" };
	};
	target.getTodayReflections = async () => demoReflectionsResponse;
	target.generateReflections = async () => demoReflectionsResponse;
	target.answerReflection = async () => ({ success: true, memoryId: "demo-memory-answer" });
	target.getSecrets = async () => demoSecrets;
	target.getDreamStatus = async () => demoDreamStatus;
	target.getDreamPassPolicy = async (passId) => {
		const pass = demoDreamStatus.passes.find((candidate) => candidate.id === passId);
		if (!pass?.policyHash || !pass.policySource) return { agentId: "default", passId, policy: null };
		const text =
			pass.policySource === "default"
				? demoDreamPolicies.hygiene
				: "File claims only for decisions, shipped changes, and stable preferences.\nSkip advice and open questions.";
		return { agentId: "default", passId, policy: { hash: pass.policyHash, source: pass.policySource, text } };
	};
	target.getMemories = async () => ({ memories: demoMemories, stats: demoMemoryStats });
	target.searchMemories = async (q, limit = 20) => {
		const needle = q.trim().toLowerCase();
		const hits = demoMemories.filter(
			(m) =>
				needle.length === 0 ||
				m.content.toLowerCase().includes(needle) ||
				m.type.toLowerCase().includes(needle) ||
				String(m.tags ?? "")
					.toLowerCase()
					.includes(needle),
		);
		return { memories: hits.slice(0, limit) };
	};
	target.getEmbeddingHealth = async () => demoEmbeddingHealth;
	target.updateMemory = async () => ({ ok: true });
	target.deleteMemory = async () => ({ ok: true });
	target.reindexSource = async () => ({ ok: true });
	target.removeSource = async () => ({ ok: true, removal: "removed" });
	target.moveSource = async () => ({ ok: true });
	target.addSource = async () => ({ ok: true });
	target.pickDirectory = async () => ({ ok: false, unavailable: true });
	target.getSourceSnapshot = async () => null;
	target.getLogs = async () => demoLogs;
	target.getTelemetryHealth = async () => demoTelemetryHealth;
	target.getConfigFiles = async () => [];
	target.getOnePasswordStatus = async () => demoOnePassword;
	target.getBoardTopics = async () => ({ topics: demoBoardTopics, count: demoBoardTopics.length });
	target.getBoardThreads = async (query = {}) => {
		const items = demoBoardThreads.filter(
			(thread) =>
				(!query.topic || thread.topic === query.topic) &&
				(!query.tag || thread.tags.includes(query.tag)) &&
				(query.status === "all" ? true : thread.status === (query.status ?? "open")),
		);
		return { items, total: items.length, limit: query.limit ?? 50, offset: 0, hasMore: false };
	};
	target.getBoardThread = async (id) => {
		const thread = demoBoardThreads.find((item) => item.id === id);
		if (!thread) return null;
		const posts = demoBoardPosts.filter((post) => post.threadId === id);
		return { thread, posts, postTotal: posts.length, postLimit: 200, postOffset: 0, hasMorePosts: false };
	};
	target.updateBoardThread = async (id, patch) => {
		const current = demoBoardThreads.find((item) => item.id === id);
		if (!current) return { data: null, error: "Thread not found" };
		const thread: BoardThread = { ...current, ...patch, tags: patch.tags ?? current.tags };
		demoBoardThreads = demoBoardThreads.map((item) => (item.id === id ? thread : item));
		return { data: { thread }, error: null };
	};
	target.deleteBoardThread = async (id) => {
		demoBoardThreads = demoBoardThreads.filter((item) => item.id !== id);
		return { data: { threadId: id, deletedPosts: 0 }, error: null };
	};
	target.getDirectMessages = async () => ({
		items: demoDirectMessages,
		total: demoDirectMessages.length,
		unreadCount: demoDirectMessages.filter((item) => !item.acknowledgedAt).length,
		hasMore: false,
	});
	target.getPresence = async () => ({ sessions: demoPresence });
}
