import { dashboardQueryCache } from "./query-cache";
import { selectedAgentId } from "./agent-context";
import { installDemoApi } from "./demo";
import { getDesktopBridge } from "./desktop";
import { onboardingPreviewFetch, installOnboardingPreview } from "./onboarding-preview";
import { type Session, authHeaders, can, currentSession, noteUnauthorized, sessionFetch } from "./session";
import type { TranscriptCaptureCounts } from "./transcript-capture";
import type { SourceRemovalResponse } from "@signet/core";

type SourceRemoval = SourceRemovalResponse["removal"];

export const onboardingPreview = import.meta.env.DEV && import.meta.env.VITE_ONBOARDING_PREVIEW === true;

const API_BASE = "";

const READ_ONLY_POSTS = new Set(["/api/inference/explain", "/api/inference/execute"]);

function invalidateMutation(path: string): void {
	const resources = path.startsWith("/api/auth/api-keys")
		? ["api-keys"]
		: path.includes("/harnesses/")
			? ["harnesses", "status", "identity", "agent-list"]
			: path.includes("/secrets")
				? ["secrets", "inference-"]
				: path.includes("/inference/")
					? ["inference-"]
					: /\/(sources|memory|memories|knowledge|ontology|dream|reflections)(?:\/|\?|$)/.test(path)
						? [
								"sources",
								"source-import",
								"protection",
								"knowledge-stats",
								"constellation",
								"recent-memories",
								"timeline",
								"proposals",
								"dream-",
							]
						: null;
	dashboardQueryCache.invalidate(
		resources ? (key) => resources.some((resource) => key.includes(`:${resource}`)) : undefined,
	);
}

function agentReadPath(path: string): string {
	const agentId = selectedAgentId();
	if (
		!agentId ||
		!/^\/api\/(?:status|memory|memories|knowledge|ontology|dream|reflections|sessions|sources|analytics)(?:[/?]|$)/.test(
			path,
		)
	)
		return path;
	const url = new URL(path, "http://dashboard.invalid");
	url.searchParams.delete("agent_id");
	url.searchParams.set("agentId", agentId);
	return `${url.pathname}${url.search}`;
}

export async function dashboardFetch(path: string, init?: RequestInit): Promise<Response> {
	if (onboardingPreview) return onboardingPreviewFetch(path, init);
	const method = init?.method?.toUpperCase() ?? "GET";
	if (method === "GET") path = agentReadPath(path);
	const accept = new Headers(init?.headers).get("accept") ?? "";
	const isEventStream = accept.includes("text/event-stream");
	const deadline = method === "GET" && !isEventStream ? AbortSignal.timeout(20_000) : undefined;
	const signal = init?.signal && deadline ? AbortSignal.any([init.signal, deadline]) : (init?.signal ?? deadline);
	const response = await sessionFetch(path, { ...init, signal });
	if (response.status === 401) {
		noteUnauthorized();
		dashboardQueryCache.clear(false);
	} else if (response.ok && method !== "GET" && !READ_ONLY_POSTS.has(path)) invalidateMutation(path);
	return response;
}

async function getJSON<T>(path: string, init?: RequestInit): Promise<T | null> {
	return (await getJSONResult<T>(path, init)).data;
}

export type ApiKeyRole = "admin" | "operator" | "agent" | "readonly";

export interface ApiKeyRecord {
	readonly id: string;
	readonly prefix: string;
	readonly name: string;
	readonly role: ApiKeyRole;
	readonly agentId: string | null;
	readonly connector: string | null;
	readonly createdAt: string;
	readonly lastUsedAt: string | null;
	readonly revokedAt: string | null;
	readonly expiresAt: string | null;
}

export interface CreatedApiKey extends ApiKeyRecord {
	readonly key: string;
}

export interface ApiKeyInput {
	readonly name: string;
	readonly role: ApiKeyRole;
	readonly agentId?: string;
	readonly expiresAt?: string;
}

export interface ApiReadResult<T> {
	readonly data: T | null;
	readonly error: string | null;
	readonly details?: unknown;
	readonly status?: number;
	readonly reason?: string;
}

function describeForbidden(reason: string): string {
	if (reason === "org_policy") return "Your organization’s policy does not allow this action. Ask an administrator.";
	if (reason === "not_owner") return "Ask the owner of this device, key, or team for access.";
	if (reason === "agent_not_permitted" || reason === "agent_binding_conflict")
		return "Choose an agent you own or one of your teams’ agents.";
	if (reason === "csrf") return "Your browser session protection is out of date. Sign in again before retrying.";
	const permission = /lacks '([a-z]+)' permission/.exec(reason)?.[1];
	if (permission) return `Requires the ${permission} permission.`;
	const scope = /scope restricted to (\w+) '([^']+)'/.exec(reason);
	if (scope) return `Your credential is limited to ${scope[1]} ${scope[2]}.`;
	return reason;
}

export async function getJSONResult<T>(
	path: string,
	init?: RequestInit,
	ownsErrorField = false,
): Promise<ApiReadResult<T>> {
	try {
		const res = await dashboardFetch(`${API_BASE}${path}`, {
			...init,
			headers: { Accept: "application/json", ...authHeaders(), ...(init?.headers ?? {}) },
		});
		const body = (await res.json().catch(() => null)) as { error?: unknown; details?: unknown } | T | null;
		const errorBody = typeof body === "object" && body !== null && "error" in body && body.error != null;
		if (!res.ok || (errorBody && !ownsErrorField)) {
			const reason =
				typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
					? body.error
					: `request failed (${res.status})`;
			const retryAfter = Number(res.headers.get("Retry-After"));
			const error =
				res.status === 403
					? typeof body === "object" && body !== null && "required" in body && typeof body.required === "string"
						? body.required
						: describeForbidden(reason)
					: res.status === 429
						? Number.isFinite(retryAfter) && retryAfter > 0
							? `Too many requests. Try again in ${retryAfter}s.`
							: "Too many requests. Try again shortly."
						: reason;
			const details = typeof body === "object" && body !== null && "details" in body ? body.details : undefined;
			const code =
				typeof body === "object" && body !== null && "reason" in body && typeof body.reason === "string"
					? body.reason
					: undefined;
			return { data: null, error, details, status: res.status, ...(code ? { reason: code } : {}) };
		}
		return { data: body as T, error: null };
	} catch {
		return { data: null, error: "request failed", status: 0 };
	}
}
let constellation: { readonly path: string; readonly etag: string; readonly data: KnowledgeConstellation } | undefined;
async function getConstellation(path: string): Promise<KnowledgeConstellation | null> {
	path = agentReadPath(path);
	const known = constellation?.path === path ? constellation : undefined;
	const res = await dashboardFetch(`${API_BASE}${path}`, {
		cache: "no-store",
		headers: { Accept: "application/json", ...authHeaders(), ...(known ? { "If-None-Match": known.etag } : {}) },
	});
	if (res.status === 304 && known) return known.data;
	if (!res.ok) return null;
	const body: unknown = await res.json();
	if (typeof body !== "object" || body === null || "error" in body || !("entities" in body)) return null;
	const data = body as KnowledgeConstellation;
	const tag = res.headers.get("ETag");
	constellation = tag ? { path, etag: tag, data } : undefined;
	return data;
}

async function postJSON<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T | null> {
	return getJSON<T>(path, {
		method: "POST",
		signal,
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
}

async function postJSONResult<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<ApiReadResult<T>> {
	return getJSONResult<T>(path, {
		method: "POST",
		signal,
		headers: body ? { "Content-Type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
	});
}
async function mutateJSON<T extends { error?: string }>(
	path: string,
	method: "POST" | "DELETE",
	body?: unknown,
	signal?: AbortSignal,
): Promise<{ ok: boolean; data: T | null }> {
	try {
		const res = await dashboardFetch(`${API_BASE}${path}`, {
			method,
			signal,
			headers: {
				Accept: "application/json",
				...authHeaders(),
				...(body ? { "Content-Type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		const data = (await res.json().catch(() => null)) as T | null;
		return { ok: res.ok, data };
	} catch {
		return { ok: false, data: null };
	}
}

async function sourceOperation(path: string, method: string, body?: object): Promise<{ ok: boolean; error?: string }> {
	try {
		const res = await dashboardFetch(`${API_BASE}${path}`, {
			method,
			headers: { "Content-Type": "application/json", ...authHeaders() },
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		if (res.ok) return { ok: true };
		const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
		return { ok: false, error: errBody?.error ?? `HTTP ${res.status}` };
	} catch {
		return { ok: false, error: "daemon unreachable" };
	}
}

function agentQuery(agentId: string | undefined): string {
	return agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
}

async function postSourceImport(
	agentId: string,
	files: readonly File[],
	duplicateMode: "skip" | "replace" | "reimport" = "skip",
	classificationId?: string,
): Promise<ApiReadResult<SourceImportJob>> {
	const descriptors = files.map((file) => ({ id: crypto.randomUUID(), name: file.name }));
	try {
		const res = await dashboardFetch(`${API_BASE}/api/sources/imports?agentId=${encodeURIComponent(agentId)}`, {
			method: "POST",
			signal: AbortSignal.timeout(30_000),
			headers: { "Content-Type": "application/json", Accept: "application/json", ...authHeaders() },
			body: JSON.stringify({ schemaId: "signet-export", duplicateMode, files: descriptors, classificationId }),
		});
		const body = await res.json().catch(() => null);
		return res.ok
			? { data: body as SourceImportJob, error: null }
			: { data: null, error: typeof body?.error === "string" ? body.error : `request failed (${res.status})` };
	} catch {
		return { data: null, error: "request failed" };
	}
}

export interface ConfigFile {
	name: string;
	content: string;
	size: number;
}

export interface AssistantModelSelection {
	readonly targetRef: string;
	readonly model: string;
}
export interface AssistantModelOption extends AssistantModelSelection {
	readonly name: string;
	readonly provider: string;
	readonly account: string;
}

export interface CatalogModel {
	id: string;
	name: string;
	contextWindow: number;
	input: readonly string[];
	reasoning: boolean;
}

export interface OAuthProviderMeta {
	readonly id: string;
	readonly name: string;
	readonly usesCallbackServer: boolean;
}

export interface OAuthProviderStatus extends OAuthProviderMeta {
	readonly connected: boolean;
	readonly error?: string;
}

export interface InferenceCatalog {
	providers: readonly string[];
	models: Record<string, CatalogModel[]>;
	recommendedModels?: Record<string, string>;
	modelErrors: Record<string, string>;
	modelAccess?: Record<string, { state: "listed"; models: string[] } | { state: "unverified"; reason: string }>;
	oauthProviders: readonly OAuthProviderStatus[];
	acpxAgents: readonly string[];
}
export interface InferenceStatus {
	enabled?: boolean;
	source?: string;
	defaultPolicy?: string;
	policies?: string[];
	taskClasses?: string[];
	targetRefs?: string[];
	workloadBindings?: Record<string, string | undefined>;
	configIssues?: Array<{ severity: "error" | "warning"; field: string; ref: string; message: string }>;
	runtimeSnapshot?: {
		targets?: Record<string, { available?: boolean; unavailableReason?: string } | undefined>;
	};
	modelAccess?: Record<string, { state: "listed" | "not_listed" | "unverified"; model: string; reason?: string }>;
	recentFailures?: Record<string, { at: string; error: string }>;
}

export interface InferenceRouteDecision {
	policyId: string;
	mode: string;
	taskClass: string;
	targetRef: string;
	fallbackTargetRefs: string[];
}

export interface InferenceProbeResult {
	readonly text: string;
	readonly decision: InferenceRouteDecision;
	readonly attempts: readonly { readonly targetRef: string; readonly ok: boolean }[];
}

export type OAuthLoginEvent =
	| { readonly type: "session"; readonly sessionId: string; readonly providerId: string }
	| { readonly type: "auth"; readonly url: string; readonly instructions?: string }
	| {
			readonly type: "device_code";
			readonly userCode: string;
			readonly verificationUri: string;
			readonly intervalSeconds?: number;
			readonly expiresInSeconds?: number;
	  }
	| {
			readonly type: "prompt";
			readonly responseId: string;
			readonly message: string;
			readonly placeholder?: string;
			readonly allowEmpty?: boolean;
	  }
	| {
			readonly type: "select";
			readonly responseId: string;
			readonly message: string;
			readonly options: ReadonlyArray<{ readonly id: string; readonly label: string }>;
	  }
	| { readonly type: "manual_code"; readonly responseId: string; readonly message: string }
	| { readonly type: "progress"; readonly message: string }
	| { readonly type: "connected" }
	| { readonly type: "error"; readonly error: string }
	| { readonly type: "done" };

export interface OAuthLoginHandle {
	readonly sessionId: string | null;
	onEvent: (handler: (event: OAuthLoginEvent) => void) => void;
	onError: (handler: (message: string) => void) => void;
	close: () => void;
}

export interface SaveConfigResult {
	readonly ok: boolean;
	readonly status: number;
	readonly error?: string;
}

export interface LogEntry {
	timestamp: string;
	level: "debug" | "info" | "warn" | "error";
	category: string;
	message: string;
	data?: Record<string, unknown>;
}

export interface TelemetryHealth {
	status: "healthy" | "degraded" | "local-only";
	deliveryConfigured: boolean;
	bufferedEventCount: number;
	queuedUnsentEventCount: number;
	oldestUnsentEventAgeSec: number | null;
	lastDaemonEventAgeSec: number | null;
	lastAttemptAgeSec: number | null;
	lastSuccessfulDeliveryAgeSec: number | null;
	recentDeliverySuccessCount: number;
	recentDeliveryFailureCount: number;
	consecutiveFailures: number;
	backoffActive: boolean;
	droppedEventCount: number;
	flushIntervalMs: number;
}

export type TelemetryHealthResponse = { enabled: false } | ({ enabled: true } & TelemetryHealth);
export interface OnePasswordVault {
	id: string;
	name: string;
}

export interface OnePasswordStatus {
	configured: boolean;
	connected: boolean;
	vaultCount?: number;
	vaults: OnePasswordVault[];
	error?: string;
}

export interface OnePasswordResult {
	success: boolean;
	error?: string;
	vaultCount?: number;
	vaults?: OnePasswordVault[];
	importedCount?: number;
	skippedCount?: number;
	errorCount?: number;
}

export interface DaemonStatus {
	telemetryDisabledByEnv?: boolean;
	status: string;
	version: string;
	uptime: number;
	port: number;
	host: string;
	bindHost: string;
	networkMode: string;
	agentId: string;
	agentsDir: string;
	pipelineV2?: {
		enabled: boolean;
		paused: boolean;
		shadowMode: boolean;
		mutationsFrozen?: boolean;
		graph?: { enabled?: boolean };
		autonomous?: {
			enabled?: boolean;
			frozen?: boolean;
			maintenanceMode?: "execute" | "observe";
		};
		extraction?: { provider?: string; model?: string };
	};
	dreaming?: {
		enabled: boolean;
		workerRunning: boolean;
		blockedBy?: "disabled" | "paused" | "frozen" | "no_provider" | null;
	};
	transcripts?: { capture?: TranscriptCaptureCounts };
}

export interface DashboardIdentity {
	name: string;
	creature: string;
	vibe: string;
}

export interface KnowledgeStats {
	entityCount: number;
	aspectCount: number;
	attributeCount: number;
	claimCount: number;
	constraintCount: number;
	dependencyCount: number;
	coveragePercent: number;
}

export interface KnowledgeConstellation {
	entities: Array<{
		id: string;
		agentId: string;
		name: string;
		entityType: string;
		mentions: number;
		pinned: boolean;
		sourceId?: string | null;
		sourceKind?: string | null;
		sourcePath?: string | null;
		createdAt?: string | null;
		updatedAt?: string | null;
		aspects: Array<{
			id: string;
			name: string;
			weight: number;
			createdAt?: string | null;
			updatedAt?: string | null;
			attributes: Array<{
				id: string;
				content: string;
				kind: string;
				importance: number;
				confidence: number;
				version: number;
				memoryId: string | null;
				groupKey: string | null;
				claimKey: string | null;
				sourceKind: string | null;
				sourceId: string | null;
				sourcePath: string | null;
				sourceRoot: string | null;
				createdAt?: string | null;
				updatedAt?: string | null;
			}>;
		}>;
	}>;
	dependencies: Array<{
		sourceEntityId: string;
		targetEntityId: string;
		dependencyType: string;
		strength: number;
	}>;
	assertions: Array<{
		id: string;
		subjectEntityId: string;
		claimAttributeId: string | null;
		predicate: string;
		content: string;
		confidence: number;
		speaker: string | null;
		sourceKind: string | null;
		sourceId: string | null;
		sourcePath: string | null;
		sourceRoot: string | null;
		evidenceCount: number;
		assertedAt: string;
	}>;
	proposals: Array<{ id: string }>;
	metadata: {
		proposals: { pending: number };
		truncated?: Partial<Record<"entities" | "aspects" | "attributes" | "dependencies" | "assertions", boolean>>;
		dreaming?: {
			episodicTokensPending: number | null;
			episodicBacklogProbe?: KnowledgeConstellationBacklogProbe | null;
		};
	};
}

export interface KnowledgeConstellationBacklogProbe {
	readonly kind: "exact" | "threshold-reached" | "indeterminate";
}

export interface OntologyProposal {
	id: string;
	agentId: string;
	operation: string;
	status: "pending" | "applied" | "rejected" | "failed";
	payload: Record<string, unknown>;
	confidence: number;
	rationale: string;
	evidence: readonly unknown[];
	risk: string | null;
	sourceKind: string | null;
	sourceId: string | null;
	sourcePath: string | null;
	sourceRoot: string | null;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
}

export interface MemoryStats {
	total: number;
	withEmbeddings: number;
	critical: number;
}

export interface Memory {
	id: string;
	content: string;
	created_at: string;
	who: string;
	importance: number;
	tags: string | string[] | null;
	source_type?: string | null;
	pinned: 0 | 1;
	type: string;
	agent_id?: string;
	authorUserId?: string | null;
	classifications?: readonly { readonly id: string; readonly name: string }[];
}

export interface MemoryTimelineBucket {
	label: string;
	start: string;
	memoriesAdded: number;
}

export interface MemoryTimeline {
	totalMemories: number;
	buckets: MemoryTimelineBucket[];
	dailyBuckets?: Array<{ date: string; memoriesAdded: number }>;
}

export interface EmbeddingHealthReport {
	status: "healthy" | "degraded" | "unhealthy";
	checks: Array<{
		name: string;
		status: "ok" | "warn" | "fail";
		detail?: Record<string, unknown>;
	}>;
}

export interface SourceStats {
	artifacts: number;
	chunks: number;
	indexed: number;
}

export interface SourceHealth {
	status: "healthy" | "degraded" | "unhealthy" | "empty" | "unknown";
	error?: string;
	latestArtifactAt?: string | null;
	failures?: { total: number; recoverable: number };
	checkpoints?: { total: number; partial: number; stale: number };
	purge?: { deletedArtifacts: number; retainedArtifacts?: number; orphanChunks: number };
	semantic?: {
		entities: number;
		aspects: number;
		attributes: number;
		dependencies: number;
		communities: number;
		total: number;
		documentEntityId: string | null;
	};
	importExtraction?: {
		documentEntityId: string | null;
	};
	importedConversations?: number;
	permission?: {
		status: "clear" | "denied";
		issues: Array<{ path: string; guidance: string }>;
	};
}

export interface SignetSource {
	id: string;
	kind: string;
	name: string;
	root: string;
	enabled: boolean;
	mode: string;
	createdAt: string;
	updatedAt: string;
	disabledReason?: string | null;
	lastIndexedAt?: string | null;
	stats?: SourceStats;
	health?: SourceHealth;
	indexJob?: SourceIndexJob | null;
	excludeGlobs?: string[];
	providerSettings?: Record<string, unknown> | null;
	capabilities?: { readonly reindex: boolean; readonly move: boolean };
}
export interface SourceIndexJob {
	readonly id: string;
	readonly sourceId: string;
	readonly status: "queued" | "running" | "complete" | "paused" | "error";
	readonly queuedAt: string;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly scanned?: number;
	readonly total?: number;
	readonly indexed?: number;
	readonly currentPath?: string;
	readonly pauseReason?: string;
	readonly error?: string;
}

export interface SourceImportJob {
	readonly id: string;
	readonly jobId?: string;
	readonly agent_id?: string;
	readonly kind: "import";
	readonly schema_id?: string;
	readonly state: string;
	readonly total?: number;
	readonly imported?: number;
	readonly duplicate?: number;
	readonly rejected?: number;
	readonly pending?: number;
	readonly files?: readonly SourceImportFile[];
}
export interface SourceImportFile {
	readonly upload_offset?: number;
	readonly upload_generation?: number;
	readonly upload_digest?: string;
	readonly upload_size?: number | null;
	readonly id: string;
	readonly name?: string;
	readonly state?: string;
	readonly size_bytes?: number;
	readonly content_hash?: string;
	readonly checkpoint_byte_offset?: number;
}
export interface SourceImportsResponse {
	readonly imports: readonly SourceImportJob[];
}

export type DashboardProtectionReport = import("@signet/core").ProtectionStatus;
export interface SourcesResponse {
	version: number;
	sources: SignetSource[];
}

export type HarnessConnectorHealthStatus = "healthy" | "degraded" | "unhealthy" | "needs-auth" | "unknown";

export interface HarnessConnectorHealth {
	status: HarnessConnectorHealthStatus;
	message: string;
	checkedAt: string;
}

export interface HarnessConnectorCapabilities {
	repair: boolean;
	reinitialize: boolean;
	reinitializeRequiresConfirmation: boolean;
}

export interface HarnessConnector {
	inspectionStatus?: "complete" | "unavailable";
	id: string;
	displayName: string;
	kind: "harness";
	description: string;
	icon: string | null;
	available: boolean;
	configured: boolean;
	detected: boolean;
	installed: boolean;
	relevant: boolean;
	configPath: string | null;
	lastSeen: string | null;
	capabilities: HarnessConnectorCapabilities;
	health: HarnessConnectorHealth;
}

export interface HarnessSummary {
	id: string;
	name: string;
	icon: string | null;
	path: string;
	exists: boolean;
	lastSeen: string | null;
}

export interface HarnessesResponse {
	readonly harnesses: readonly HarnessSummary[];
	readonly connectors: readonly HarnessConnector[];
	readonly configuredHarnesses: readonly string[];
}

export interface HarnessActionResponse {
	readonly success: boolean;
	readonly id: string;
	readonly action: "repair" | "reinitialize";
	readonly message?: string;
	readonly warnings?: readonly string[];
}

export interface Skill {
	readonly name: string;
	readonly description: string;
	readonly version?: string;
	readonly author?: string;
	readonly userInvocable: boolean;
	readonly argHint?: string;
	readonly path?: string;
}

export interface SkillDetail extends Skill {
	readonly content: string;
}

function readSkill(value: unknown): Skill | null {
	if (!value || typeof value !== "object") return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.name !== "string" || raw.name.length === 0) return null;
	const text = (key: string) => (typeof raw[key] === "string" && raw[key] ? (raw[key] as string) : undefined);
	return {
		name: raw.name,
		description: text("description") ?? "",
		version: text("version"),
		author: text("author") ?? text("maintainer"),
		userInvocable: raw.user_invocable === true,
		argHint: text("arg_hint"),
		path: text("path"),
	};
}

export interface Agent {
	id: string;
	name: string;
	read_policy: "isolated" | "shared" | "group";
	policy_group: string | null;
	effective_scope?: "agent" | "global" | "group";
	created_at: string;
	updated_at: string;
}

export interface AgentsResponse {
	agents: Agent[];
}

export interface ImportSourcesResponse {
	imported: number;
	failed: number;
	files: ReadonlyArray<
		| {
				fileName: string;
				status: "imported";
				sourceId: string;
				format: string;
				duplicate: boolean;
				extraction?: {
					documentEntityId: string | null;
				};
		  }
		| {
				fileName: string;
				status: "duplicate";
				sourceId: string;
				extraction?: {
					documentEntityId: string | null;
				};
		  }
		| { fileName: string; status: "failed"; error: string }
	>;
}
export interface DailyReflection {
	id: string;
	date: string;
	summary: string;
	patterns: string[];
	question: string | null;
	answer: string | null;
	answerMemoryId: string | null;
	createdAt: string;
	answeredAt: string | null;
}

export interface TodayReflectionResponse {
	reflection: DailyReflection | null;
	reflections?: DailyReflection[];
	generated?: number;
	message?: string;
	error?: string;
	reason?: string;
}

export interface ContinuityScore {
	project: string;
	score: number;
	created_at: string;
}

export interface HomeGreeting {
	greeting: string;
	cachedAt: string;
}

export interface DreamInferenceTarget {
	readonly targetRef: string;
	readonly account: string | null;
	readonly kind: string | null;
	readonly ok: boolean;
	readonly running?: true;
	readonly tokens: number | null;
	readonly cost: number | null;
}

export interface DreamPass {
	id: string;
	mode: string;
	status: "running" | "completed" | "failed";
	startedAt: string | null;
	completedAt: string | null;
	tokensConsumed: number | null;
	tokensInput: number | null;
	tokensOutput: number | null;
	tokensCacheRead: number | null;
	tokensCacheWrite: number | null;
	tokensCost: number | null;
	inferenceTargets: readonly DreamInferenceTarget[] | null;
	mutationsApplied: number | null;
	mutationsSkipped: number | null;
	mutationsFailed: number | null;
	summary: string | null;
	error: string | null;
	policyHash: string | null;
	policySource: "default" | "custom" | null;
	agentId?: string;
	team?: { readonly id: string; readonly name: string } | null;
	classifications?: readonly { readonly id: string; readonly name: string }[];
}

export interface DreamPassPolicy {
	hash: string;
	source: "default" | "custom";
	text: string;
}

export interface DreamAttention {
	id: string;
	kind: string;
	subjectRef: string | null;
	priority: number | null;
	createdAt: string | null;
	details: Record<string, unknown> | null;
}

export interface DreamToolCall {
	id: string;
	passId: string;
	sequence: number;
	toolCallId: string | null;
	toolName: string;
	input: Record<string, unknown> | null;
	output: Record<string, unknown> | null;
	success: number;
	latencyMs: number;
	createdAt: string | null;
}

export interface DreamQuality {
	agentId: string;
	citationCoverage: {
		totalClaimValues: number;
		valuesWithResolvedEpisodicQuote: number;
		unaddressableClaimValues: number;
		unresolvedClaimPaths: number;
		rate: number;
	};
	graphGarbageRate: {
		totalEntities: number;
		garbageEntities: number;
		rate: number;
		examples: ReadonlyArray<{ id: string; name: string; reason: string }>;
	};
}

export type DreamPassType = "hygiene" | "content" | "combined";
export type DreamPolicies = Readonly<Record<DreamPassType, string>>;

export interface DreamStatus {
	worker: { running: boolean; active: boolean; activeAgentId: string | null };
	scheduler: {
		status: "idle" | "deferred";
		reason: "queue_pressure" | "system_pressure" | null;
		checkedAt: string | null;
	} | null;
	state: {
		consecutiveFailures: number;
		lastFailureAt: string | null;
		lastPassAt: string | null;
		evidenceCursor: string | null;
		lastPassId: string | null;
		lastPassMode: string | null;
	};
	episodicTokensPending: number | null;
	config: {
		tokenThreshold: number;
		backfillOnFirstRun: boolean;
		maxInputTokens: number;
		maxOutputTokens: number | null;
		timeout: number;
		policies: DreamPolicies;
		defaultPolicies: DreamPolicies;
		policyProblems: Readonly<Record<string, string>>;
	};
	passes: DreamPass[];
	attention: DreamAttention[];
	exclusions: ReadonlyArray<{ sourceKind: string; sourceId: string; reason: string }>;
}

export type BoardStatus = "open" | "resolved" | "archived";
export type BoardStatusFilter = BoardStatus | "all";

export interface BoardTopic {
	readonly slug: string;
	readonly title: string;
	readonly description: string | null;
	readonly createdByAgentId: string | null;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly threadCount: number;
	readonly lastActivityAt: string | null;
}

export interface BoardThread {
	readonly id: string;
	readonly topic: string;
	readonly title: string;
	readonly authorAgentId: string;
	readonly authorSessionKey: string | null;
	readonly authorHarness: string | null;
	readonly status: BoardStatus;
	readonly pinned: boolean;
	readonly tags: readonly string[];
	readonly sourceMessageId: string | null;
	readonly postCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastPostAt: string | null;
	readonly lastReadAt: string | null;
	readonly unread: boolean;
}

export interface BoardPost {
	readonly id: string;
	readonly threadId: string;
	readonly authorAgentId: string;
	readonly authorSessionKey: string | null;
	readonly authorHarness: string | null;
	readonly body: string;
	readonly replyToPostId: string | null;
	readonly createdAt: string;
	readonly projected: boolean;
}

export interface BoardThreadList {
	readonly items: readonly BoardThread[];
	readonly total: number;
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
}

export interface BoardThreadDetail {
	readonly thread: BoardThread;
	readonly posts: readonly BoardPost[];
	readonly postTotal: number;
	readonly postLimit: number;
	readonly postOffset: number;
	readonly hasMorePosts: boolean;
}

export interface BoardThreadQuery {
	readonly topic?: string;
	readonly tag?: string;
	readonly status?: BoardStatusFilter;
	readonly limit?: number;
	readonly offset?: number;
}

export interface BoardThreadPatch {
	readonly status?: BoardStatus;
	readonly pinned?: boolean;
	readonly tags?: readonly string[];
	readonly title?: string;
}

export interface BoardStreamEvent {
	readonly type: string;
	readonly action?: "thread_created" | "post_created" | "thread_updated" | "thread_deleted";
	readonly threadId?: string;
	readonly topic?: string;
	readonly threadAuthorAgentId?: string;
	readonly postId?: string;
	readonly timestamp?: string;
}

export interface DirectMessage {
	readonly id: string;
	readonly createdAt: string;
	readonly expiresAt: string | null;
	readonly fromAgentId: string;
	readonly fromSessionKey: string | null;
	readonly toAgentId: string | null;
	readonly toSessionKey: string | null;
	readonly toSessionAgentId?: string | null;
	readonly content: string;
	readonly type: string;
	readonly broadcast: boolean;
	readonly deliveryPath: string | null;
	readonly deliveryState: string | null;
	readonly acknowledgedAt: string | null;
}

export interface DirectMessageList {
	readonly items: readonly DirectMessage[];
	readonly total: number;
	readonly unreadCount: number;
	readonly hasMore: boolean;
}

export interface PresenceSession {
	readonly sessionKey: string;
	readonly agentId: string;
	readonly harness: string | null;
	readonly project: string | null;
	readonly context?: { readonly task?: string; readonly title?: string; readonly cwd?: string };
	readonly lastSeenAt: string;
}

export interface PresenceResponse {
	readonly sessions: readonly PresenceSession[];
}

function boardThreadQuery(query: BoardThreadQuery): string {
	const params = new URLSearchParams({ scope: "all" });
	if (query.topic) params.set("topic", query.topic);
	if (query.tag) params.set("tag", query.tag);
	if (query.status) params.set("status", query.status);
	if (query.limit !== undefined) params.set("limit", String(query.limit));
	if (query.offset !== undefined) params.set("offset", String(query.offset));
	return params.toString();
}

export async function streamBoardEvents(
	onEvent: (event: BoardStreamEvent) => void,
	signal: AbortSignal,
	onOpen?: () => void,
): Promise<void> {
	const response = await dashboardFetch("/api/board/stream?scope=all", {
		signal,
		headers: { Accept: "text/event-stream", ...authHeaders() },
	});
	if (!response.ok || !response.body) throw new Error(`Board stream unavailable (${response.status})`);
	onOpen?.();
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { value, done } = await reader.read();
			buffer += decoder.decode(value, { stream: !done });
			if (buffer.length > 1024 * 1024) throw new Error("Board event limit exceeded");
			let boundary = buffer.indexOf("\n\n");
			while (boundary >= 0) {
				const frame = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const data = frame
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (data) {
					try {
						const parsed: unknown = JSON.parse(data);
						if (typeof parsed === "object" && parsed !== null && "type" in parsed) {
							onEvent(parsed as BoardStreamEvent);
						}
					} catch {}
				}
				boundary = buffer.indexOf("\n\n");
			}
			if (done) break;
		}
	} finally {
		await reader.cancel().catch(() => {});
	}
}

export function viewsAllAgents(session: Session): boolean {
	if (session.kind === "checking" || session.kind === "unreachable") return false;
	if (session.kind === "signed-out" && !session.renewal) return false;
	return can(session, "admin");
}

function memoryViewAgent(requested: string | undefined): string | undefined {
	return requested ?? (viewsAllAgents(currentSession()) ? "all" : undefined);
}

export const api = {
	getStatus: () => getJSON<DaemonStatus>("/api/status"),
	getIdentity: () => getJSON<DashboardIdentity>("/api/identity"),
	connectHarness: (id: string, signal?: AbortSignal) =>
		postJSONResult<{ success: boolean; kept?: readonly string[] }>(
			`/api/harnesses/${encodeURIComponent(id)}/connect`,
			undefined,
			signal,
		),
	disconnectHarness: (id: string) =>
		postJSONResult<{ success: boolean; kept?: readonly string[] }>(
			`/api/harnesses/${encodeURIComponent(id)}/disconnect`,
			{},
		),
	getHarnesses: () => getJSONResult<HarnessesResponse>("/api/harnesses"),
	getHarnessHealth: (id: string) => getJSONResult<HarnessConnector>(`/api/harnesses/${encodeURIComponent(id)}/health`),
	repairHarness: (id: string) =>
		postJSONResult<HarnessActionResponse>(`/api/harnesses/${encodeURIComponent(id)}/repair`),
	reinitializeHarness: (id: string) =>
		postJSONResult<HarnessActionResponse>(`/api/harnesses/${encodeURIComponent(id)}/reinitialize`, { confirm: true }),
	getAgents: () => getJSONResult<AgentsResponse>("/api/agents"),
	updateAgentScope: async (
		name: string,
		memory: "isolated" | "shared" | "group",
		group?: string,
	): Promise<ApiReadResult<Agent>> => {
		return getJSONResult<Agent>(`/api/agents/${encodeURIComponent(name)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ memory, group: memory === "group" ? group : null }),
		});
	},
	getHealth: async (): Promise<boolean> => {
		try {
			return (await dashboardFetch(`${API_BASE}/health`)).ok;
		} catch {
			return false;
		}
	},
	getDreamStatus: () => getJSON<DreamStatus>("/api/dream/status"),
	getDreamPassTools: (passId: string) =>
		getJSON<{ agentId: string; passId: string; items: DreamToolCall[] }>(
			`/api/dream/passes/${encodeURIComponent(passId)}/tools`,
		),
	getDreamPassPolicy: (passId: string) =>
		getJSON<{ agentId: string; passId: string; policy: DreamPassPolicy | null }>(
			`/api/dream/passes/${encodeURIComponent(passId)}/policy`,
		),
	getBoardTopics: () => getJSON<{ topics: BoardTopic[]; count: number }>("/api/board/topics?scope=all"),
	getBoardThreads: (query: BoardThreadQuery = {}) =>
		getJSON<BoardThreadList>(`/api/board/threads?${boardThreadQuery(query)}`),
	getBoardThread: (id: string, opts: { limit?: number; offset?: number } = {}) => {
		const params = new URLSearchParams({ scope: "all" });
		if (opts.limit !== undefined) params.set("limit", String(opts.limit));
		if (opts.offset !== undefined) params.set("offset", String(opts.offset));
		return getJSON<BoardThreadDetail>(`/api/board/threads/${encodeURIComponent(id)}?${params.toString()}`);
	},
	updateBoardThread: (id: string, patch: BoardThreadPatch) =>
		getJSONResult<{ thread: BoardThread }>(`/api/board/threads/${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: "all", ...patch }),
		}),
	deleteBoardThread: (id: string) =>
		getJSONResult<{ threadId: string; deletedPosts: number }>(
			`/api/board/threads/${encodeURIComponent(id)}?scope=all`,
			{ method: "DELETE" },
		),
	getDirectMessages: (limit = 50, offset = 0) =>
		getJSON<DirectMessageList>(`/api/cross-agent/messages?scope=all&limit=${limit}&offset=${offset}&order=desc`),
	getPresence: () => getJSON<PresenceResponse>("/api/cross-agent/presence?scope=all&include_self=true"),
	getDreamQuality: () => getJSON<DreamQuality>("/api/dream/quality"),
	triggerDream: async (mode: "incremental" | "compact" = "incremental") => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/dream/trigger`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ mode }),
			});
			const data = (await res.json().catch(() => null)) as {
				accepted?: boolean;
				passId?: string;
				error?: string;
			} | null;
			return {
				ok: res.ok,
				status: res.status,
				passId: data?.passId ?? null,
				error: data?.error ?? (res.ok ? null : `HTTP ${res.status}`),
			};
		} catch {
			return { ok: false, status: 0, passId: null, error: "daemon unreachable" };
		}
	},
	getMemories: (
		opts: {
			limit?: number;
			offset?: number;
			type?: string;
			agentId?: string;
			author?: string;
			team?: string;
			classification?: string;
		} = {},
	) => {
		const p = new URLSearchParams();
		const agentId = memoryViewAgent(opts.agentId);
		if (agentId) p.set("agentId", agentId);
		if (opts.limit) p.set("limit", String(opts.limit));
		if (opts.offset) p.set("offset", String(opts.offset));
		if (opts.type) p.set("type", opts.type);
		if (opts.author) p.set("author", opts.author);
		if (opts.team) p.set("team", opts.team);
		if (opts.classification) p.set("classification", opts.classification);
		const qs = p.toString();
		return getJSON<{ memories: Memory[]; stats: MemoryStats }>(`/api/memories${qs ? `?${qs}` : ""}`);
	},
	getSkills: async (): Promise<readonly Skill[] | null> => {
		const result = await getJSONResult<{ skills?: unknown; error?: unknown }>("/api/skills");
		const data = result.data;
		if (result.error || typeof data?.error === "string" || !Array.isArray(data?.skills)) return null;
		return data.skills
			.map(readSkill)
			.filter((skill): skill is Skill => skill !== null)
			.sort((a, b) => a.name.localeCompare(b.name));
	},
	getSkill: async (name: string): Promise<SkillDetail | null> => {
		const result = await getJSONResult<Record<string, unknown>>(`/api/skills/${encodeURIComponent(name)}`);
		const skill = readSkill(result.data);
		const content = result.data?.content;
		return skill && typeof content === "string" ? { ...skill, content } : null;
	},
	getMemoryTimeline: (tzOffset = 0, requestedAgentId?: string) => {
		const p = new URLSearchParams({ tzOffset: String(tzOffset) });
		const agentId = memoryViewAgent(requestedAgentId);
		if (agentId) p.set("agentId", agentId);
		return getJSON<MemoryTimeline>(`/api/memory/timeline?${p}`);
	},
	getEmbeddingHealth: () => getJSON<EmbeddingHealthReport>("/api/embeddings/health"),
	searchMemories: async (
		q: string,
		limit = 20,
		filters: { type?: string; tags?: string[]; agentId?: string } = {},
	): Promise<{ memories: Memory[] } | null> => {
		const params = new URLSearchParams({ q, limit: String(limit) });
		const agentId = memoryViewAgent(filters.agentId);
		if (agentId) params.set("agentId", agentId);
		if (filters.type) params.set("type", filters.type);
		if (filters.tags?.length) params.set("tags", filters.tags.join(","));
		const result = await getJSON<{ results?: Memory[] }>(`/memory/search?${params}`);
		return result ? { memories: result.results ?? [] } : null;
	},
	updateMemory: async (
		id: string,
		patch: { pinned?: boolean; content?: string; type?: string; tags?: string[] | null; importance?: number },
		reason: string,
	): Promise<{ ok: boolean; error?: string }> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/memory/${encodeURIComponent(id)}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ ...patch, reason }),
			});
			if (res.ok) return { ok: true };
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			return { ok: false, error: body?.error ?? `HTTP ${res.status}` };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	deleteMemory: async (id: string, reason: string): Promise<{ ok: boolean; error?: string }> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/memory/${encodeURIComponent(id)}`, {
				method: "DELETE",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ reason }),
			});
			if (res.ok) return { ok: true };
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			return { ok: false, error: body?.error ?? `HTTP ${res.status}` };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	getTodayReflections: (agentId?: string) => {
		const q = agentId && agentId !== "default" ? `?agentId=${encodeURIComponent(agentId)}` : "";
		return getJSON<TodayReflectionResponse>(`/api/reflections/today${q}`);
	},
	generateReflections: async (agentId: string | undefined, count?: number): Promise<TodayReflectionResponse> => {
		const agentQ = agentId && agentId !== "default" ? `?agentId=${encodeURIComponent(agentId)}` : "";
		const sep = agentQ ? "&" : "?";
		const countQ = count === undefined ? "" : `${sep}count=${count}`;
		try {
			const res = await dashboardFetch(`${API_BASE}/api/reflections/generate${agentQ}${countQ}`, {
				method: "POST",
				headers: authHeaders(),
			});
			if (!res.ok) {
				const body = (await res.json().catch(() => null)) as { error?: string; reason?: string } | null;
				return {
					reflection: null,
					reflections: [],
					error: body?.error ?? "Failed to generate Daily Brief",
					...(body?.reason ? { reason: body.reason } : {}),
				};
			}
			return (await res.json()) as TodayReflectionResponse;
		} catch {
			return { reflection: null, reflections: [], error: "Failed to reach the daemon" };
		}
	},
	answerReflection: async (
		id: string,
		answer: string,
		agentId?: string,
	): Promise<{ success: boolean; memoryId?: string; error?: string }> => {
		const q = agentId && agentId !== "default" ? `?agentId=${encodeURIComponent(agentId)}` : "";
		try {
			const res = await dashboardFetch(`${API_BASE}/api/reflections/${encodeURIComponent(id)}/answer${q}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ answer: answer.trim() }),
			});
			const data = (await res.json().catch(() => null)) as { memoryId?: string; error?: string } | null;
			if (!res.ok) return { success: false, error: data?.error ?? "Request failed" };
			return { success: true, memoryId: data?.memoryId };
		} catch {
			return { success: false, error: "daemon unreachable" };
		}
	},
	getKnowledgeStats: () => getJSON<KnowledgeStats>("/api/knowledge/stats"),
	getKnowledgeConstellation: (limit = 48, dependencyLimit = 160, agentId?: string, maxAttributes = 1000) =>
		getConstellation(
			`/api/knowledge/constellation?limit=${limit}&max_aspects_per_entity=25&max_attributes_per_aspect=250&max_attributes=${maxAttributes}&assertion_limit=1000&dependency_limit=${dependencyLimit}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ""}`,
		),
	getOntologyProposals: (status: "pending" | "applied" | "rejected" | "failed" = "pending", limit = 20) =>
		getJSON<{ items: OntologyProposal[]; limit: number; offset: number }>(
			`/api/ontology/proposals?status=${status}&limit=${limit}`,
		),
	applyOntologyProposal: async (id: string): Promise<{ ok: boolean; error?: string }> => {
		const { ok, data } = await mutateJSON<{ error?: string }>(
			`/api/ontology/proposals/${encodeURIComponent(id)}/apply`,
			"POST",
		);
		return { ok, error: ok ? undefined : (data?.error ?? "Failed to apply proposal") };
	},
	rejectOntologyProposal: async (id: string, reason?: string): Promise<{ ok: boolean; error?: string }> => {
		const { ok, data } = await mutateJSON<{ error?: string }>(
			`/api/ontology/proposals/${encodeURIComponent(id)}/reject`,
			"POST",
			reason ? { reason } : undefined,
		);
		return { ok, error: ok ? undefined : (data?.error ?? "Failed to reject proposal") };
	},
	getSources: () => getJSON<SourcesResponse>("/api/sources"),
	getProtection: () => getJSONResult<DashboardProtectionReport>("/api/protection"),
	getSourceImports: (agentId?: string) =>
		getJSONResult<SourceImportsResponse>(`/api/sources/imports${agentQuery(agentId)}`),
	getSourceImport: (jobId: string, agentId?: string) =>
		getJSONResult<{ job: SourceImportJob; files: SourceImportFile[] }>(
			`/api/sources/imports/${encodeURIComponent(jobId)}${agentQuery(agentId)}`,
		),
	createSourceImport: (
		agentId: string,
		files: readonly File[],
		duplicateMode: "skip" | "replace" | "reimport" = "skip",
		classificationId?: string,
	) => postSourceImport(agentId, files, duplicateMode, classificationId),
	uploadSourceImportFile: async (
		agentId: string,
		jobId: string,
		fileId: string,
		file: File,
	): Promise<ApiReadResult<unknown>> => {
		try {
			const base = `${API_BASE}/api/sources/imports/${encodeURIComponent(jobId)}`;
			const query = `?agentId=${encodeURIComponent(agentId)}`;
			const getStatus = () => getJSONResult<{ files: SourceImportFile[] }>(`${base}${query}`);
			const getStatusWithRetry = async () => {
				for (let attempt = 0; ; attempt++) {
					const result = await getStatus();
					if (!result.error || attempt === 3 || ![0, 408, 429, 503].includes(result.status ?? 0)) return result;
					await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
				}
			};
			const status = await getStatusWithRetry();
			if (status.error) return { data: null, error: status.error };
			const slot = status.data?.files.find((entry) => entry.id === fileId);
			if (
				!slot ||
				typeof slot.upload_offset !== "number" ||
				typeof slot.upload_generation !== "number" ||
				typeof slot.upload_digest !== "string"
			)
				return { data: null, error: "Upload state is unavailable" };
			if (slot.state === "ready" || slot.state === "completed") return { data: slot, error: null };
			if (slot.upload_size != null && slot.upload_size !== file.size)
				return { data: null, error: "File size differs from the retained upload" };
			const path = `${base}/files/${encodeURIComponent(fileId)}`;
			const hash = async (bytes: ArrayBuffer): Promise<string> =>
				Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
			let chain = "";
			for (let offset = 0; offset < file.size; ) {
				const end = Math.min(
					offset + 1024 * 1024,
					file.size,
					offset < slot.upload_offset ? slot.upload_offset : Infinity,
				);
				const bytes = await file.slice(offset, end).arrayBuffer();
				const previousChain = chain;
				for (let cursor = 0; cursor < bytes.byteLength; cursor += 64 * 1024) {
					const part = bytes.slice(cursor, cursor + 64 * 1024);
					chain = await hash(new TextEncoder().encode(`${chain}:${await hash(part)}:${part.byteLength}`).buffer);
				}
				if (offset < slot.upload_offset) {
					if (end === slot.upload_offset && chain !== slot.upload_digest)
						return { data: null, error: "File prefix differs from the retained upload" };
				} else {
					for (let attempt = 0; ; attempt++) {
						const response = await dashboardFetch(`${path}${query}`, {
							method: "PATCH",
							signal: AbortSignal.timeout(60_000),
							headers: {
								...authHeaders(),
								"upload-length": String(file.size),
								"upload-offset": String(offset),
								"upload-generation": String(slot.upload_generation),
								"upload-checksum": await hash(bytes),
							},
							body: bytes,
						}).catch(() => null);
						const result = await response?.json();
						if (response?.ok) break;
						if (attempt === 3 || (response && ![408, 429, 503].includes(response.status)))
							return { data: null, error: result?.error ?? "Upload failed" };
						await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
						const status = await getStatusWithRetry();
						if (status.error) return { data: null, error: status.error };
						const current = status.data?.files.find((entry) => entry.id === fileId);
						if (
							!current ||
							current.upload_generation !== slot.upload_generation ||
							current.upload_size !== file.size ||
							!(
								(current.upload_offset === offset && current.upload_digest === previousChain) ||
								(current.upload_offset === end && current.upload_digest === chain)
							)
						)
							return { data: null, error: "Upload changed while retrying; resume after verifying the retained prefix" };
					}
				}
				offset = end;
			}
			const finalizePath = `${path}${file.size === 0 ? "" : "/finalize"}${query}`;
			const finalizeOptions: Omit<RequestInit, "signal"> = {
				method: file.size === 0 ? "PUT" : "POST",
				headers: {
					...authHeaders(),
					"upload-generation": String(slot.upload_generation),
					"upload-length": String(file.size),
				},
			};
			for (let attempt = 0; ; attempt++) {
				const response = await dashboardFetch(finalizePath, {
					...finalizeOptions,
					signal: AbortSignal.timeout(15 * 60_000),
				}).catch(() => null);
				const result = await response?.json().catch(() => null);
				if (response?.ok) return { data: result, error: null };
				const retryable = !response || [408, 429, 503].includes(response.status);
				if (attempt === 3 || !retryable) return { data: null, error: result?.error ?? "Finalization failed" };
				await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
				const currentStatus = await getStatusWithRetry();
				if (currentStatus.error) return { data: null, error: currentStatus.error };
				const current = currentStatus.data?.files.find((entry) => entry.id === fileId);
				if (!current) return { data: null, error: "Upload state is unavailable" };
				if (current.state === "ready" || current.state === "completed") return { data: current, error: null };
				if (
					current.upload_generation !== slot.upload_generation ||
					current.upload_size !== file.size ||
					current.upload_offset !== file.size
				)
					return { data: null, error: "Upload changed while finalizing; resume after verifying the retained prefix" };
			}
		} catch (error) {
			return { data: null, error: error instanceof Error ? error.message : "Upload failed" };
		}
	},
	controlSourceImport: (jobId: string, action: "start" | "pause" | "resume" | "retry" | "cancel", agentId?: string) =>
		postJSON<{ jobId: string; control: string; changed: boolean }>(
			`/api/sources/imports/${encodeURIComponent(jobId)}/${action}${agentQuery(agentId)}`,
			undefined,
			AbortSignal.timeout(30_000),
		),
	getSourceImportRejections: (jobId: string, agentId?: string) =>
		getJSON<{ jobId: string; rejections: readonly unknown[] }>(
			`/api/sources/imports/${encodeURIComponent(jobId)}/rejections${agentQuery(agentId)}`,
		),
	getSourceImportReconciliation: (jobId: string, agentId?: string) =>
		getJSON<{ jobId: string; reconciliation: readonly unknown[] }>(
			`/api/sources/imports/${encodeURIComponent(jobId)}/reconciliation${agentQuery(agentId)}`,
		),
	importSources: async (
		files: readonly File[],
		duplicateMode: "skip" | "replace" | "reimport" = "skip",
		paths: readonly string[] = [],
		options?: { readonly agentId: string; readonly classificationId?: string },
	): Promise<{ ok: boolean; data?: ImportSourcesResponse; error?: string }> => {
		try {
			const form = new FormData();
			for (const file of files) form.append("files", file, file.name);
			for (const path of paths) form.append("paths", path);
			form.set("duplicateMode", duplicateMode);
			if (options?.classificationId) form.set("classificationId", options.classificationId);
			const res = await dashboardFetch(`${API_BASE}/api/sources/import${agentQuery(options?.agentId)}`, {
				method: "POST",
				headers: authHeaders(),
				body: form,
			});
			const data = (await res.json().catch(() => null)) as (ImportSourcesResponse & { error?: string }) | null;
			return { ok: res.ok || res.status === 207, data: data ?? undefined, error: data?.error };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	pickFiles: async (): Promise<{ ok: boolean; paths?: string[]; unavailable?: boolean; error?: string }> => {
		const desktop = getDesktopBridge();
		if (desktop?.pickFiles) {
			try {
				const paths = await desktop.pickFiles({ title: "Choose files to import" });
				return { ok: true, paths: paths ? [...paths] : [] };
			} catch {
				return { ok: false, error: "desktop file picker failed" };
			}
		}
		try {
			const res = await dashboardFetch(`${API_BASE}/api/sources/pick-files`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ title: "Choose files to import" }),
			});
			const body = (await res.json().catch(() => null)) as { paths?: string[]; error?: string } | null;
			if (res.status === 501) return { ok: false, unavailable: true, error: body?.error };
			return res.ok && Array.isArray(body?.paths) ? { ok: true, paths: body.paths } : { ok: false, error: body?.error };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	reindexSource: (id: string): Promise<{ ok: boolean; error?: string }> =>
		sourceOperation(`/api/sources/${encodeURIComponent(id)}/reindex`, "POST"),
	moveSource: (id: string, root: string): Promise<{ ok: boolean; error?: string }> =>
		sourceOperation(`/api/sources/${encodeURIComponent(id)}`, "PATCH", { root }),
	removeSource: async (id: string): Promise<{ ok: boolean; removal?: SourceRemoval; error?: string }> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/sources/${encodeURIComponent(id)}`, {
				method: "DELETE",
				headers: authHeaders(),
			});
			const body = (await res.json().catch(() => null)) as Partial<SourceRemovalResponse> & { error?: string };
			if (res.ok && body?.removal) return { ok: true, removal: body.removal };
			return { ok: false, error: body?.error ?? `HTTP ${res.status}` };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	addSource: async (kind: string, body: unknown): Promise<{ ok: boolean; error?: string }> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/sources/${kind}`, {
				method: "POST",
				signal: AbortSignal.timeout(30_000),
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify(body),
			});
			if (res.ok) return { ok: true };
			const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
			return { ok: false, error: errBody?.error ?? `HTTP ${res.status}` };
		} catch {
			return { ok: false, error: "daemon unreachable" };
		}
	},
	pickDirectory: async (): Promise<{ ok: boolean; path?: string; unavailable?: boolean }> => {
		const desktop = getDesktopBridge();
		if (desktop?.pickDirectory) {
			try {
				const path = await desktop.pickDirectory({ title: "Choose your vault folder" });
				return path ? { ok: true, path } : { ok: false };
			} catch {
				return { ok: false };
			}
		}
		try {
			const res = await dashboardFetch(`${API_BASE}/api/sources/pick-directory`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ title: "Choose your vault folder" }),
			});
			if (res.status === 501) return { ok: false, unavailable: true };
			if (!res.ok) return { ok: false };
			const body = (await res.json().catch(() => null)) as { path?: string } | null;
			return body?.path ? { ok: true, path: body.path } : { ok: false };
		} catch {
			return { ok: false };
		}
	},
	getSourceSnapshot: async (id: string): Promise<unknown | null> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/sources/${encodeURIComponent(id)}/snapshot`, {
				headers: authHeaders(),
			});
			if (!res.ok) return null;
			return await res.json();
		} catch {
			return null;
		}
	},
	getHomeGreeting: () => getJSON<HomeGreeting>("/api/home/greeting"),
	getContinuityLatest: () => getJSON<{ scores: ContinuityScore[] }>("/api/analytics/continuity/latest"),
	getSecrets: () => getJSON<{ secrets?: string[]; provider?: string }>("/api/secrets"),
	listApiKeys: () => getJSONResult<{ apiKeys: ApiKeyRecord[] }>("/api/auth/api-keys"),
	createApiKey: (input: ApiKeyInput) =>
		postJSONResult<{ apiKey: CreatedApiKey }>("/api/auth/api-keys", {
			name: input.name,
			role: input.role,
			...(input.agentId ? { agentId: input.agentId, scope: { agent: input.agentId } } : {}),
			...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
		}),
	revokeApiKey: (id: string) =>
		getJSONResult<{ apiKey: ApiKeyRecord }>(`/api/auth/api-keys/${encodeURIComponent(id)}`, { method: "DELETE" }),
	getOnePasswordStatus: async (): Promise<OnePasswordStatus> => {
		const data = await getJSON<Partial<OnePasswordStatus>>("/api/secrets/1password/status");
		return {
			configured: data?.configured === true,
			connected: data?.connected === true,
			vaultCount: typeof data?.vaultCount === "number" ? data.vaultCount : undefined,
			vaults: Array.isArray(data?.vaults) ? data.vaults : [],
			error: typeof data?.error === "string" ? data.error : undefined,
		};
	},
	connectOnePassword: async (token: string): Promise<OnePasswordResult> => {
		const { ok, data } = await mutateJSON<OnePasswordResult>("/api/secrets/1password/connect", "POST", {
			token,
		});
		if (!ok) return { success: false, error: data?.error ?? "Failed to connect 1Password" };
		return { ...data, success: true };
	},
	disconnectOnePassword: async (): Promise<OnePasswordResult> => {
		const { ok, data } = await mutateJSON<OnePasswordResult>("/api/secrets/1password/connect", "DELETE");
		if (!ok) return { success: false, error: data?.error ?? "Failed to disconnect 1Password" };
		return { ...data, success: true };
	},
	listOnePasswordVaults: async (): Promise<OnePasswordVault[]> => {
		const data = await getJSON<{ vaults?: OnePasswordVault[] }>("/api/secrets/1password/vaults");
		return Array.isArray(data?.vaults) ? data.vaults : [];
	},
	importOnePasswordSecrets: async (params: {
		vaults?: string[];
		prefix?: string;
		overwrite?: boolean;
	}): Promise<OnePasswordResult> => {
		const { ok, data } = await mutateJSON<OnePasswordResult>("/api/secrets/1password/import", "POST", params);
		if (!ok) return { success: false, error: data?.error ?? "Failed to import from 1Password" };
		return { ...data, success: true };
	},
	getAssistantModels: (signal?: AbortSignal) =>
		getJSONResult<{ models: readonly AssistantModelOption[] }>("/api/assistant/models", { signal }),
	getInferenceCatalog: async (): Promise<InferenceCatalog | null> => {
		const c = await getJSON<Partial<InferenceCatalog>>("/api/inference/catalog");
		if (!c) return null;
		return {
			providers: c.providers ?? [],
			models: c.models ?? {},
			recommendedModels: c.recommendedModels,
			modelErrors: c.modelErrors ?? {},
			modelAccess: c.modelAccess ?? {},
			oauthProviders: c.oauthProviders ?? [],
			acpxAgents: c.acpxAgents ?? [],
		};
	},
	getInferenceStatus: (refresh = false) =>
		getJSON<InferenceStatus>(`/api/inference/status${refresh ? "?refresh=1" : ""}`),
	getInferenceStatusDetailed: (refresh = false) =>
		getJSONResult<InferenceStatus>(`/api/inference/status${refresh ? "?refresh=1" : ""}`),
	getInferenceDecision: (body: { operation: string; refresh?: boolean }) =>
		getJSONResult<InferenceRouteDecision>("/api/inference/explain", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	executeInferenceProbe: (
		body: {
			operation: string;
			prompt: string;
			maxTokens: number;
			timeoutMs: number;
			refresh: boolean;
		},
		signal?: AbortSignal,
	) => postJSONResult<InferenceProbeResult>("/api/inference/execute", body, signal ?? AbortSignal.timeout(30_000)),
	getConfigFiles: async (): Promise<ConfigFile[]> => {
		const data = await getJSON<{ files?: ConfigFile[] }>("/api/config", { signal: AbortSignal.timeout(10_000) });
		return data?.files ?? [];
	},
	saveConfigFile: async (file: string, content: string): Promise<SaveConfigResult> => {
		try {
			const res = await dashboardFetch(`${API_BASE}/api/config`, {
				method: "POST",
				headers: { "Content-Type": "application/json", ...authHeaders() },
				body: JSON.stringify({ file, content }),
				signal: AbortSignal.timeout(10_000),
			});
			if (res.ok) return { ok: true, status: res.status };
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			return { ok: false, status: res.status, error: body?.error };
		} catch {
			return { ok: false, status: 0, error: "daemon unreachable" };
		}
	},
	putSecret: async (
		name: string,
		value: string,
		signal?: AbortSignal,
		authorizeKeyring = false,
	): Promise<{ ok: boolean; error?: string; authorizationRequired?: boolean }> => {
		const { ok, data } = await mutateJSON<{ error?: string; authorizationRequired?: boolean }>(
			`/api/secrets/${encodeURIComponent(name)}`,
			"POST",
			{ value, ...(authorizeKeyring ? { authorizeKeyring: true } : {}) },
			signal
				? AbortSignal.any([signal, AbortSignal.timeout(authorizeKeyring ? 150_000 : 30_000)])
				: AbortSignal.timeout(authorizeKeyring ? 150_000 : 30_000),
		);
		return {
			ok,
			error: ok ? undefined : (data?.error ?? "Failed to store secret"),
			authorizationRequired: !ok && data?.authorizationRequired === true,
		};
	},
	deleteSecret: async (name: string): Promise<{ ok: boolean; error?: string }> => {
		const { ok, data } = await mutateJSON<{ error?: string }>(`/api/secrets/${encodeURIComponent(name)}`, "DELETE");
		return { ok, error: ok ? undefined : (data?.error ?? "Failed to delete secret") };
	},
	getLogs: (limit = 200) => getJSON<{ logs: LogEntry[]; count: number }>(`/api/logs?limit=${limit}`),
	getTelemetryHealth: () => getJSON<TelemetryHealthResponse>("/api/telemetry/health"),
};
export { postJSON };
export function startOAuthLogin(providerId: string): OAuthLoginHandle {
	const handlers: Array<(event: OAuthLoginEvent) => void> = [];
	const errorHandlers: Array<(message: string) => void> = [];
	const controller = new AbortController();
	let closed = false;
	let capturedSessionId: string | null = null;
	let terminal = false;

	const emitError = (message: string) => {
		if (closed) return;
		for (const h of errorHandlers) h(message);
	};

	const pump = dashboardFetch(`${API_BASE}/api/inference/oauth/login/${encodeURIComponent(providerId)}`, {
		method: "POST",
		headers: { Accept: "text/event-stream", ...authHeaders() },
		signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]),
	})
		.then(async (response) => {
			if (!response.ok || !response.body) {
				let message = `OAuth login failed (HTTP ${response.status})`;
				try {
					const body = (await response.json()) as { error?: string };
					if (body?.error) message = body.error;
				} catch {}
				throw new Error(message);
			}
			capturedSessionId = response.headers.get("X-Signet-OAuth-Session-Id");
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				const frames = buffer.split("\n\n");
				buffer = frames.pop() ?? "";
				for (const frame of frames) {
					const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
					if (!dataLine) continue;
					let event: OAuthLoginEvent;
					try {
						event = JSON.parse(dataLine.slice(6)) as OAuthLoginEvent;
					} catch {
						continue;
					}
					if (event.type === "session") capturedSessionId = event.sessionId;
					if (closed) return;
					if (event.type === "connected" || event.type === "error") terminal = true;
					for (const h of handlers) h(event);
				}
			}
			if (!closed && !terminal) throw new Error("Sign-in ended before the connection was saved. Try again.");
		})
		.catch((error: unknown) => {
			if (closed) return;
			emitError(error instanceof Error ? error.message : "OAuth login stream failed");
		});
	void pump;

	return {
		get sessionId() {
			return capturedSessionId;
		},
		onEvent: (handler) => {
			handlers.push(handler);
		},
		onError: (handler) => {
			errorHandlers.push(handler);
		},
		close: () => {
			closed = true;
			controller.abort();
		},
	};
}

export async function completeOAuthInteraction(sessionId: string, responseId: string, value: string): Promise<boolean> {
	const res = await dashboardFetch(`${API_BASE}/api/inference/oauth/complete`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...authHeaders() },
		body: JSON.stringify({ sessionId, responseId, value }),
		signal: AbortSignal.timeout(10_000),
	});
	return res.ok;
}

export async function disconnectOAuthProvider(providerId: string): Promise<boolean> {
	const res = await dashboardFetch(`${API_BASE}/api/inference/oauth/disconnect/${encodeURIComponent(providerId)}`, {
		method: "POST",
		headers: authHeaders(),
	});
	return res.ok;
}
if (import.meta.env.VITE_DEMO === "1") {
	installDemoApi(api);
}
if (onboardingPreview) installOnboardingPreview(api);

export async function streamAssistantChat(
	messages: readonly import("@signet/core").AssistantChatMessage[],
	onEvent: (event: import("@signet/core").AssistantChatEvent) => void,
	signal: AbortSignal,
	conversationId: string,
	selectedEntityId?: string,
	modelSelection?: AssistantModelSelection,
): Promise<void> {
	const { parseAssistantChatEvent } = await import("@signet/core/assistant-chat");
	const response = await dashboardFetch("/api/assistant/chat", {
		method: "POST",
		signal,
		headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...authHeaders() },
		body: JSON.stringify({
			requestId: crypto.randomUUID(),
			conversationId,
			messages,
			selectedEntityId,
			modelSelection: modelSelection ? { targetRef: modelSelection.targetRef, model: modelSelection.model } : undefined,
		}),
	});
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => null);
		throw new Error(
			typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
				? body.error
				: `Assistant unavailable (${response.status})`,
		);
	}
	if (!response.body) throw new Error("Assistant stream unavailable");
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let finished = false;
	try {
		while (true) {
			const { value, done } = await reader.read();
			buffer += decoder.decode(value, { stream: !done });
			if (buffer.length > 1024 * 1024) throw new Error("Assistant event limit exceeded");
			let boundary = buffer.indexOf("\n\n");
			while (boundary >= 0) {
				const frame = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const data = frame
					.split("\n")
					.filter((line) => line.startsWith("data: "))
					.map((line) => line.slice(6))
					.join("\n");
				if (data) {
					const event = parseAssistantChatEvent(JSON.parse(data));
					onEvent(event);
					if (event.type === "error") throw new Error(event.message);
					if (event.type === "done") finished = true;
				}
				boundary = buffer.indexOf("\n\n");
			}
			if (done) break;
		}
		if (!finished) throw new Error("Assistant stream ended before completion");
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
