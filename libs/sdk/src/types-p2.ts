export interface SessionStartResponse {
	readonly context?: string;
	readonly sessionId?: string;
	readonly identity?: {
		readonly name: string;
		readonly description?: string;
	};
	readonly memories?: readonly {
		readonly id: string;
		readonly content: string;
		readonly type: string;
		readonly importance: number;
		readonly created_at: string;
	}[];
	readonly stableSystemPrompt?: string;
	readonly dynamicContext?: string;
	readonly inject?: string;
	readonly contextHash?: string;
	readonly contextVersion?: number;
	readonly recentContext?: string;
	readonly warnings?: readonly string[];
	readonly sessionKnown?: boolean;
}

export interface UserPromptSubmitResponse {
	readonly context?: string;
	readonly dynamicContext?: string;
	readonly clockContext?: string;
	readonly inject?: string;
	readonly contextHash?: string;
	readonly contextVersion?: number;
	readonly memoryCount?: number;
	readonly queryTerms?: string;
	readonly engine?: string;
	readonly sessionKnown?: boolean;
	readonly warnings?: readonly string[];
	readonly captured?: "dropped";
	readonly captureReason?: "backlog_full" | "admission_failed";
}

export interface SessionEndResponse {
	readonly memoriesSaved: number;
	readonly queued?: boolean;
	readonly jobId?: string;
	readonly transcriptCaptureJobId?: string;
}

export interface HookRecallResult {
	readonly id: string;
	readonly content: string;
	readonly content_length: number;
	readonly truncated: boolean;
	readonly score: number;
	readonly source: string;
	readonly type: string;
	readonly tags: string | null;
	readonly pinned: boolean;
	readonly importance: number;
	readonly who: string;
	readonly project: string | null;
	readonly created_at: string;
	readonly supplementary?: boolean;
	readonly already_recalled?: boolean;
}

export interface HookRecallDedupeMeta {
	readonly enabled: boolean;
	readonly contextEpoch?: number;
	readonly suppressed: number;
	readonly repeatedReturned: number;
}

export interface HookRecallResponse {
	readonly results: readonly HookRecallResult[];
	readonly memories?: readonly HookRecallResult[];
	readonly count?: number;
	readonly query: string;
	readonly method: "hybrid" | "keyword";
	readonly meta: {
		readonly totalReturned: number;
		readonly hasSupplementary: boolean;
		readonly noHits: boolean;
		readonly dedupe?: HookRecallDedupeMeta;
	};
	readonly bypassed?: boolean;
	readonly internal?: boolean;
}

export interface CheckpointExtractRequest {
	readonly harness: string;
	readonly sessionKey: string;
	readonly agentId?: string;
	readonly project?: string;
	readonly transcript?: string;
	readonly transcriptPath?: string;
	readonly transcriptUpload?: { readonly uploadId: string };
	readonly runtimePath?: string;
}

export interface CheckpointExtractResponse {
	readonly queued?: boolean;
	readonly jobId?: string;
	readonly skipped?: boolean;
	readonly transcriptCaptureJobId?: string;
}

export interface PreCompactionRequest {
	readonly sessionKey: string;
	readonly context?: string;
	readonly harness?: string;
	readonly agentId?: string;
	readonly project?: string;
	readonly sessionContext?: string;
	readonly messageCount?: number;
	readonly transcript?: string;
	readonly transcriptPath?: string;
	readonly transcriptUpload?: { readonly uploadId: string };
	readonly runtimePath?: string;
}

export interface PreCompactionResponse {
	readonly transcriptCaptureJobId?: string;
	readonly instructions: string;
}

export interface CompactionCompleteResponse {
	readonly message: string;
	readonly success?: boolean;
	readonly memoryId?: string | null;
	readonly contextEpoch?: number;
}

export interface SynthesisConfigResponse {
	readonly enabled: boolean;
	readonly model?: string;
	readonly interval?: string;
	readonly lastRun?: string;
}

export interface SynthesisRequestResponse {
	readonly message: string;
	readonly triggered: boolean;
}

export interface ConnectorRecord {
	readonly id: string;
	readonly provider: string;
	readonly displayName: string;
	readonly enabled: boolean;
	readonly configJson: string;
	readonly cursorJson: string | null;
	readonly status: string;
	readonly lastSync: string | null;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ConnectorListResponse {
	readonly connectors: readonly ConnectorRecord[];
	readonly count: number;
}

export interface ConnectorCreateResponse {
	readonly id: string;
}

export interface ConnectorSyncResponse {
	readonly status: string;
	readonly message?: string;
}

export interface ConnectorResyncResponse {
	readonly status: string;
	readonly total: number;
	readonly started: number;
	readonly alreadySyncing: number;
	readonly unsupported: number;
	readonly failed: number;
}

export interface ConnectorDeleteResponse {
	readonly deleted: boolean;
}

export interface ConnectorHealthResponse {
	readonly id: string;
	readonly status: string;
	readonly lastSync?: string;
	readonly documentsCount?: number;
	readonly memoriesCount?: number;
	readonly error?: string;
}

export interface UsageCountersResponse {
	readonly requests: Record<string, number>;
	readonly errors: Record<string, number>;
	readonly period: {
		readonly start: string;
		readonly end: string;
	};
}

export interface ErrorEvent {
	readonly timestamp: string;
	readonly stage: string;
	readonly operation: string;
	readonly error: string;
	readonly code?: string;
	readonly actor?: string;
}

export interface ErrorsResponse {
	readonly errors: readonly ErrorEvent[];
	readonly summary: Record<string, number>;
}

export interface LatencyHistogram {
	readonly p50: number;
	readonly p95: number;
	readonly p99: number;
	readonly count: number;
}

export interface LatencyResponse {
	readonly remember: LatencyHistogram;
	readonly recall: LatencyHistogram;
	readonly mutate: LatencyHistogram;
	readonly predictor_score?: LatencyHistogram;
	readonly predictor_train?: LatencyHistogram;
}

export interface LogEntry {
	readonly timestamp: string;
	readonly level: string;
	readonly category: string;
	readonly message: string;
	readonly meta?: Record<string, unknown>;
}

export interface LogsResponse {
	readonly logs: readonly LogEntry[];
	readonly count: number;
}

export interface MemorySafetyResponse {
	readonly mutation: {
		readonly healthScore: number;
		readonly status: string;
	};
	readonly recentErrors: readonly ErrorEvent[];
	readonly errorSummary: Record<string, number>;
}

export interface ContinuityScore {
	readonly id: string;
	readonly session_key: string;
	readonly project: string | null;
	readonly harness: string | null;
	readonly score: number;
	readonly memories_recalled: number;
	readonly memories_used: number;
	readonly novel_context_count: number;
	readonly reasoning: string | null;
	readonly created_at: string;
}

export interface ContinuityResponse {
	readonly scores: readonly ContinuityScore[];
	readonly summary: {
		readonly count: number;
		readonly average: number;
		readonly trend: number;
		readonly latest: number | null;
	};
}

export interface ContinuityLatestScore {
	readonly project: string;
	readonly score: number;
	readonly created_at: string;
}

export interface ContinuityLatestResponse {
	readonly scores: readonly ContinuityLatestScore[];
}

export interface KnowledgeEntity {
	readonly id: string;
	readonly agentId: string;
	readonly type: string;
	readonly name: string;
	readonly canonical: string;
	readonly description: string | null;
	readonly pinnedAt: string | null;
	readonly mentionCount: number;
	readonly aspectCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface KnowledgeEntityDetail {
	readonly entity: KnowledgeEntity;
	readonly aspects: readonly EntityAspect[];
}

export interface KnowledgeEntityListResponse {
	readonly items: readonly KnowledgeEntity[];
	readonly limit: number;
	readonly offset: number;
}

export interface PinEntityResponse {
	readonly pinned: boolean;
	readonly pinnedAt: string;
}

export interface UnpinEntityResponse {
	readonly pinned: boolean;
}

export interface EntityAspect {
	readonly id: string;
	readonly label: string;
	readonly mentionCount: number;
}

export interface EntityAspectsResponse {
	readonly items: readonly EntityAspect[];
}

export interface AspectAttribute {
	readonly id: string;
	readonly kind: string;
	readonly valueText: string;
	readonly status: string;
	readonly createdAt: string;
}

export interface AspectAttributesResponse {
	readonly items: readonly AspectAttribute[];
	readonly limit: number;
	readonly offset: number;
}

export interface EntityDependency {
	readonly entityId: string;
	readonly entityName: string;
	readonly entityType: string;
	readonly aspectLabel: string;
	readonly relationType: string;
}

export interface EntityDependenciesResponse {
	readonly entityId: string;
	readonly dependencies: readonly EntityDependency[];
}

export interface KnowledgeStatsResponse {
	readonly entities: number;
	readonly aspects: number;
	readonly attributes: number;
	readonly mentions: number;
	readonly pinnedEntities: number;
}

export interface TraversalStatusResponse {
	readonly valid: boolean;
	readonly computedAt: string | null;
	readonly entityCount: number;
	readonly relationCount: number;
}

export interface ConstellationNode {
	readonly id: string;
	readonly type: string;
	readonly name: string;
	readonly x: number;
	readonly y: number;
	readonly z?: number;
	readonly size: number;
	readonly mentionCount: number;
}

export interface ConstellationEdge {
	readonly source: string;
	readonly target: string;
	readonly weight: number;
	readonly relationType: string;
}

export interface ConstellationResponse {
	readonly nodes: readonly ConstellationNode[];
	readonly edges: readonly ConstellationEdge[];
}

export interface RepairActionResponse {
	readonly action: string;
	readonly success: boolean;
	readonly affected: number;
	readonly message?: string;
}

export interface VectorRepairOptions {
	readonly agentId?: string;
	readonly batchSize?: number;
	readonly maxVectorBytes?: number;
	readonly maxBatches?: number;
	readonly runBudgetMs?: number;
}

export interface VectorRepairResponse extends RepairActionResponse {
	readonly operation: "resync" | "clean-orphans";
	readonly agentId: string;
	readonly checkpointId: string;
	readonly phase: "orphan-vectors" | "missing-vectors" | "orphan-embeddings" | "complete";
	readonly status: "running" | "complete" | "failed";
	readonly cursor: string | null;
	readonly processed: number;
	readonly skipped: number;
	readonly failed: number;
	readonly remaining: number;
	readonly remainingStatus: "none" | "some";
	readonly batches: number;
}

export interface EmbeddingGapsResponse {
	readonly total: number;
	readonly embedded: number;
	readonly unembedded: number;
	readonly complete: boolean;
	readonly coverage: string;
}

export interface DedupStatsResponse {
	readonly total: number;
	readonly duplicates: number;
	readonly candidates: number;
}

export interface DeduplicateResponse extends RepairActionResponse {
	readonly duplicatesRemoved: number;
}

export interface AgentPresenceContext {
	readonly cwd?: string;
	readonly hostname?: string;
	readonly title?: string;
	readonly task?: string;
	readonly modifiedFiles?: readonly string[];
	readonly resources?: readonly string[];
}

export interface AgentPresence {
	readonly key: string;
	readonly agentId: string;
	readonly sessionKey?: string;
	readonly project?: string;
	readonly harness: string;
	readonly runtimePath?: "plugin" | "legacy";
	readonly provider?: string;
	readonly startedAt: string;
	readonly lastSeenAt: string;
	readonly context?: AgentPresenceContext;
	readonly contextUpdatedAt?: string;
}

export interface AgentPresenceListResponse {
	readonly sessions: readonly AgentPresence[];
	readonly count: number;
}

export interface AgentPresenceUpdateResponse {
	readonly presence: AgentPresence;
}

export interface AgentSessionInspectMessage {
	readonly role: "user" | "assistant";
	readonly content: string;
}

export interface AgentSessionInspectResponse {
	readonly presence: AgentPresence;
	readonly recentMessages: readonly AgentSessionInspectMessage[];
	readonly truncated: boolean;
	readonly provenance: {
		readonly presence: "self-reported";
		readonly transcript: "signet-captured-tail" | "unavailable";
		readonly transcriptUpdatedAt: string | null;
		readonly transcriptBytes: number;
		readonly bytesRead: number;
		readonly roles: "user-and-assistant-only";
		readonly untrusted: true;
	};
}

export interface AgentMessage {
	readonly id: string;
	readonly fromAgentId: string;
	readonly fromSessionKey?: string;
	readonly toAgentId?: string;
	readonly toSessionKey?: string;
	readonly toSessionAgentId?: string;
	readonly type: "assist_request" | "decision_update" | "info" | "question";
	readonly content: string;
	readonly broadcast: boolean;
	readonly createdAt: string;
	readonly expiresAt: string;
	readonly deliveryPath: "local" | "acp";
	readonly deliveryStatus: "queued" | "delivered" | "failed";
	readonly deliveryState: "pending" | "in_flight" | "indeterminate" | "delivered" | "failed";
	readonly deliveryAttemptId?: string;
	readonly deliveryAttempts: number;
	readonly deliveryAttemptStartedAt?: string;
	readonly deliveryUpdatedAt?: string;
	readonly deliveryError?: string;
	readonly deliveryReceipt?: Readonly<Record<string, unknown>>;
	readonly acknowledgedAt?: string;
}

export interface AgentMessageListResponse {
	readonly items: readonly AgentMessage[];
	readonly count: number;
	readonly total: number;
	readonly unreadCount: number;
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
}

export interface AgentMessageSendResponse {
	readonly message: AgentMessage;
}

export interface AgentMessageAcknowledgeResponse {
	readonly messageId: string;
	readonly agentId: string;
	readonly acknowledgedAt: string;
	readonly alreadyAcknowledged: boolean;
}

export type AgentWakeResponse =
	| {
			readonly wake: true;
			readonly inject: string;
			readonly messageIds: readonly string[];
			readonly notifications: { readonly items: readonly Readonly<Record<string, unknown>>[] };
	  }
	| {
			readonly wake: false;
			readonly reason: "timeout" | "superseded" | "rate_limited" | "aborted" | "closed" | "bypassed";
			readonly retryAfterMs?: number;
	  };

export type BoardThreadStatus = "open" | "resolved" | "archived";

export interface BoardTopic {
	readonly slug: string;
	readonly title: string | null;
	readonly description: string | null;
	readonly createdByAgentId: string;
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
	readonly status: BoardThreadStatus;
	readonly pinned: boolean;
	readonly tags: readonly string[];
	readonly sourceMessageId: string | null;
	readonly postCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly lastPostAt: string;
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

export interface BoardTopicListResponse {
	readonly topics: readonly BoardTopic[];
	readonly count: number;
}

export interface BoardThreadListResponse {
	readonly items: readonly BoardThread[];
	readonly total: number;
	readonly limit: number;
	readonly offset: number;
	readonly hasMore: boolean;
}

export interface BoardThreadDetailResponse {
	readonly thread: BoardThread;
	readonly posts: readonly BoardPost[];
	readonly postTotal: number;
	readonly postLimit: number;
	readonly postOffset: number;
	readonly hasMorePosts: boolean;
	readonly readThroughPostId?: string;
}

export interface BoardWriteResponse {
	readonly thread: BoardThread;
	readonly post: BoardPost;
	readonly projection: "projected" | "pending";
}
