import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	coreOperationMutates,
	domainCall,
	domainParentCall,
	type DomainParentOperation,
	type DomainWriteHeader,
	open,
	type DomainCommand,
	type DomainOperation,
	type DomainReadHeader,
	type DomainScope,
	type DomainActor,
	type IsolationPrincipal,
	type DomainTarget,
	type DomainRequests,
} from "@signet/core-binding";
import { pack } from "msgpackr/pack";
import { unwiredDomain, unwiredParent } from "./domain-registry-fixture";

const now = "2026-12-27T00:00:00.000Z";
const expiresAt = "2026-12-27T00:01:00.000Z";
const principal = { kind: "local" } satisfies IsolationPrincipal;
const scope = { agentId: "other", project: null, compartmentId: null, sessionKey: null } satisfies DomainScope;
const agent = { kind: "agent", scope } satisfies DomainTarget;
const actor = { kind: "principal", principal } satisfies DomainActor;
const workspace = { kind: "workspace" } satisfies DomainTarget;
const scheduler = { kind: "scheduler" } satisfies DomainActor;
const mutation = { requestId: "freeze", now, deadlineMs: 1_000, actor, target: agent };
const read = {
	reader: { now, principal, requestedReach: { kind: "own", agentId: scope.agentId }, projects: null },
	target: scope,
} satisfies DomainReadHeader;
const lease = { jobId: "job", leaseToken: "lease", generation: 1, targetId: "doc" };
const docActor = { kind: "continuation", continuation: { kind: "document", lease } } satisfies DomainActor;
const hintActor = {
	kind: "continuation",
	continuation: { kind: "hints", lease: { ...lease, jobId: "hint", targetId: "memory" } },
} satisfies DomainActor;
const captureActor = {
	kind: "continuation",
	continuation: {
		kind: "capture",
		lifecycleToken: "lifecycle",
		source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
		lease: { ...lease, jobId: "capture", targetId: "source" },
	},
} satisfies DomainActor;
const boardActor = {
	kind: "continuation",
	continuation: { kind: "board", lease: { ...lease, jobId: "post", targetId: "thread" } },
} satisfies DomainActor;
const memory = { id: "memory", version: 1 };
const audit = { actor: "operator", actorType: "operator", reason: "repair" } as const;
const localAuthor = { userId: null, credential: "local" };
const input = {
	content: "evidence",
	memoryType: null,
	tags: [],
	importance: null,
	pinned: null,
	visibility: null,
	createdAt: null,
	reviewAfter: null,
	sourceId: null,
	sourceType: null,
	idempotencyKey: null,
	who: null,
	why: null,
	time: null,
	hints: [],
	structured: null,
	metadata: null,
	scope: null,
	sourcePath: null,
	runtimePath: null,
};
const prepared = {
	input: {
		agentId: "other",
		harness: "codex",
		sessionId: "session",
		sessionKey: null,
		project: null,
		transcript: "evidence",
		basePath: "/workspace",
		workspaceRoots: [],
		capturedAt: now,
		endedAt: null,
	},
	source: null,
	sourceIdentity: "source",
	sourceSha256: null,
	id: "capture",
	createdAt: now,
	maxAttempts: 3,
};
const page = { limit: 1, cursor: null };
const boardArtifact = {
	author: localAuthor,
	sourcePath: "post",
	sourceParentPath: "thread",
	sourceExternalId: "post",
	sourceMtimeMs: 1,
	capturedAt: now,
	content: "body",
	sourceMeta: {
		threadId: "thread",
		postId: "post",
		topic: "topic",
		authorAgentId: "other",
		authorSessionKey: null,
		authorHarness: null,
		replyToPostId: null,
		sourceMessageId: null,
	},
};

const cases = [
	{
		op: "memory.remember",
		payload: {
			...mutation,
			input: { input, maxContentChars: 4000, chunkTargetChars: 600, transcript: null, supersede: null },
		},
	},
	{
		op: "memory.modify",
		payload: {
			...mutation,
			input: {
				memory: memory,
				reason: "new content",
				changedBy: "history label",
				patch: { content: "new", tags: null },
			},
		},
	},
	{ op: "memory.forget", payload: { ...mutation, input: { memory, reason: "remove", changedBy: "history label" } } },
	{
		op: "memory.recover",
		payload: { ...mutation, input: { memory, reason: "restore", changedBy: "history label", retentionWindowMs: 1000 } },
	},
	{
		op: "memory.supersede",
		payload: {
			...mutation,
			input: { memoryId: memory.id, supersededBy: "replacement", reason: null, changedBy: "history label" },
		},
	},
	{ op: "memory.recordAccess", payload: { ...mutation, input: { memoryIds: [] } } },
	{ op: "memory.applyEmbedding", payload: { ...mutation, input: { items: [] } } },
	{ op: "memory.deduplicate", payload: { ...mutation, input: { keeper: memory, duplicates: [], audit } } },
	{ op: "memory.forgetStaleBatch", payload: { ...mutation, input: { memoryIds: [], audit } } },
	{ op: "memory.setEmbeddingModel", payload: { ...mutation, input: { memories: [], model: null } } },
	{ op: "memory.retireLegacyExtraction", payload: { ...mutation, input: { page: page } } },
	{
		op: "memory.answerReflection",
		payload: {
			...mutation,
			input: { reflectionId: "value", sourceAgentId: "other", memoryId: "answer", author: localAuthor, answer: "text" },
		},
	},
	{ op: "lineage.invalidate", payload: { ...mutation, input: { evidence: { kind: "memory", id: "memory" } } } },
	{ op: "lineage.recordSessionCandidates", payload: { ...mutation, input: { candidates: [], injectedIds: [] } } },
	{ op: "lineage.trackFts", payload: { ...mutation, input: { memoryIds: [] } } },
	{ op: "lineage.sessionFeedback", payload: { ...mutation, input: { feedback: { memory: 0.5 } } } },
	{
		op: "recall.claim",
		payload: {
			...mutation,
			input: {
				reader: read.reader,
				sessionKey: "session",
				items: [],
				surface: "test",
				mode: "direct",
				includeRecalled: false,
			},
		},
	},
	{
		op: "recall.advanceEpoch",
		payload: { ...mutation, input: { sessionKey: "session", reason: "test", sourceRef: null } },
	},
	{
		op: "recall.recordSearchObservation",
		payload: {
			...mutation,
			input: {
				route: "test",
				sessionKey: null,
				project: null,
				query: "query",
				keywordQuery: null,
				filtersJson: "{}",
				method: "hybrid",
				topScore: null,
				noHits: true,
				durationMs: 1,
				timingsJson: "{}",
				resultsJson: "[]",
				results: [],
				cutoff: now,
			},
		},
	},
	{ op: "recall.check", payload: { ...read, input: { sessionKey: "session", itemIds: [], includeRecalled: false } } },
	{ op: "recall.ledgerRead", payload: { ...read, input: { sessionKey: "session", before: null, limit: 1 } } },
	{
		op: "recall.temporal",
		payload: {
			...read,
			input: {
				intent: {
					mode: "timeline",
					source: "query",
					originalQuery: "2026-08-01",
					contentQuery: "",
					start: "2026-08-01T00:00:00.000Z",
					end: "2026-08-02T00:00:00.000Z",
					facets: ["captured"],
				},
				filters: {},
				hasScopeFilter: false,
				transcriptEvidence: true,
				limit: 10,
				delivered: [],
			},
		},
	},
	{
		op: "memory.saveAggregate",
		payload: {
			...mutation,
			input: {
				query: "value",
				input,
				sourceUses: [],
				key: "key",
				contentHash: "hash",
				normalizedContent: "answer",
				scope: read.reader,
				author: localAuthor,
			},
		},
	},
	{
		op: "memory.commitCompaction",
		payload: {
			...mutation,
			input: {
				input: {
					summaryId: "summary",
					capturedAt: now,
					summary: "text",
					harness: "codex",
					author: localAuthor,
				},
			},
		},
	},
	{
		op: "memory.purgeAuthoredPage",
		payload: { ...mutation, input: { authorUserId: null, classificationId: null, page: page } },
	},
	{
		op: "head.commit",
		payload: { ...mutation, input: { input: { passId: "pass", entries: [] } } },
	},
	{ op: "head.read", payload: { ...read, input: { revision: null, passId: null } } },
	{ op: "head.inspect", payload: { ...read, input: { content: "evidence" } } },
	{ op: "head.publicationPlan", payload: { ...read, input: { revision: null } } },
	{ op: "head.ackPublication", payload: { ...mutation, input: { revision: 1, contentHash: "value" } } },
	{ op: "agent.setArchived", payload: { ...mutation, input: { archived: false } } },
	{ op: "agent.archiveAndRemove", payload: { ...mutation, input: { changedBy: "operator" } } },
	{ op: "agent.purgeBegin", payload: { ...mutation, input: { jobId: "value", removeRoster: false } } },
	{ op: "agent.purgeNext", payload: { ...mutation, input: { jobId: "value", generation: 1, page: page } } },
	{ op: "agent.purgeFinish", payload: { ...mutation, input: { jobId: "value", generation: 1, removedArtifacts: [] } } },
	{ op: "agent.purgeFail", payload: { ...mutation, input: { jobId: "value", generation: 1, reason: "value" } } },
	{ op: "agent.purgeStatus", payload: { ...read, input: { jobId: "value" } } },
	{
		op: "memory.retentionPage",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { cutoff: now, phase: "history", page } },
	},
	{
		op: "job.admitDocument",
		payload: {
			...mutation,
			input: {
				input: {
					id: "doc",
					source: { sourceType: "text", url: null, content: "text" },
					title: null,
					connectorId: null,
					contentType: null,
					metadataJson: null,
					author: localAuthor,
					writeScope: { agentId: "other", sessionKey: null, sourceId: "doc" },
					scope: read.reader,
				},
			},
		},
	},
	{
		op: "job.leaseDocument",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { lease: { token: "token", expiresAt } } },
	},
	{ op: "job.advanceDocument", payload: { ...mutation, actor: docActor, input: { stage: { kind: "fetching" } } } },
	{
		op: "job.applyDocumentChunk",
		payload: {
			...mutation,
			actor: docActor,
			input: {
				input: { ordinal: 1, startOffset: 0, endOffset: 4, content: "text", contentHash: "hash", embedding: null },
			},
		},
	},
	{
		op: "job.settleDocument",
		payload: { ...mutation, actor: docActor, input: { outcome: { kind: "completed", chunkCount: 1, memoryCount: 1 } } },
	},
	{
		op: "job.deleteDocument",
		payload: { ...mutation, input: { documentId: "value", reason: "obsolete document", changedBy: "document-api" } },
	},
	{ op: "job.enqueueHints", payload: { ...mutation, input: { memory: memory, attemptCap: 1 } } },
	{
		op: "job.leaseHints",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { lease: { token: "token", expiresAt } } },
	},
	{ op: "job.renewHints", payload: { ...mutation, actor: hintActor, input: { expiresAt: "value" } } },
	{ op: "job.settleHints", payload: { ...mutation, actor: hintActor, input: { hints: [] } } },
	{ op: "job.releaseHints", payload: { ...mutation, actor: hintActor, input: { reason: "value" } } },
	{ op: "job.failHints", payload: { ...mutation, actor: hintActor, input: { reason: "value" } } },
	{ op: "job.recoverHints", payload: { ...mutation, actor: scheduler, target: workspace, input: { page: page } } },
	{ op: "job.cancel", payload: { ...mutation, input: { audit, kind: "documentIngest", page } } },
	{ op: "job.requeue", payload: { ...mutation, input: { audit, kind: "documentIngest", page } } },
	{ op: "job.prune", payload: { ...mutation, input: { audit, kind: "documentIngest", cutoff: "value", page } } },
	{
		op: "job.leaseBoardProjection",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { lease: { token: "token", expiresAt } } },
	},
	{
		op: "job.applyBoardRecipient",
		payload: { ...mutation, actor: boardActor, input: { recipientAgentId: "value", artifact: boardArtifact } },
	},
	{
		op: "job.settleBoardProjection",
		payload: { ...mutation, actor: boardActor, input: { outcome: { kind: "completed" } } },
	},
	{
		op: "job.recoverBoardProjections",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { page: page } },
	},
	{
		op: "capture.lease",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { lease: { token: "token", expiresAt } } },
	},
	{ op: "capture.enqueue", payload: { ...mutation, input: { prepared } } },
	{ op: "capture.enqueueHook", payload: { ...mutation, input: { prepared } } },
	{
		op: "capture.recordLivePrompt",
		payload: {
			...mutation,
			input: {
				input: {
					author: { userId: null, credential: "local" },
					basePath: "/workspace",
					harness: "codex",
					userMessage: "text",
				},
			},
		},
	},
	{ op: "capture.promote", payload: { ...mutation, actor: scheduler, target: workspace, input: { page: page } } },
	{
		op: "capture.scheduleLiveIndex",
		payload: { ...mutation, input: { activityAt: now, harness: "codex", answered: true } },
	},
	{ op: "capture.dropConflictingTurn", payload: { ...mutation, input: { jobId: "capture" } } },
	{ op: "capture.recover", payload: { ...mutation, actor: scheduler, target: workspace, input: { page: page } } },
	{ op: "capture.settleUpload", payload: { ...mutation, actor: scheduler, target: workspace, input: { page: page } } },
	{ op: "capture.requeueQuarantined", payload: { ...mutation, input: { page, dryRun: false, maxBatch: 1 } } },
	{ op: "capture.retryDead", payload: { ...mutation, input: { jobId: "value", expectedReason: "value" } } },
	{
		op: "capture.finish",
		payload: {
			...mutation,
			actor: captureActor,
			target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
			input: {
				outcome: {
					auditPath: null,
					sourceFormat: null,
					sourceSha256: "hash",
					sourceSizeBytes: null,
					sourceMtimeMs: null,
					supersedesLiveIndex: false,
				},
			},
		},
	},
	{
		op: "capture.fail",
		payload: {
			...mutation,
			actor: captureActor,
			target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
			input: { error: "failed", terminal: false },
		},
	},
	{
		op: "capture.release",
		payload: {
			...mutation,
			actor: captureActor,
			target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
			input: { reason: "value", retryAt: "value" },
		},
	},
	{
		op: "capture.drop",
		payload: {
			...mutation,
			actor: captureActor,
			target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
			input: { reason: "value" },
		},
	},
	{
		op: "capture.defer",
		payload: {
			...mutation,
			actor: captureActor,
			target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
			input: { reason: "value", retryAt: "value" },
		},
	},
	{
		op: "capture.scrub",
		payload: { ...mutation, actor: scheduler, target: workspace, input: { cutoff: "value", page: page } },
	},
] satisfies readonly DomainCommand[];

function fixture() {
	const handle = open(":memory:", { now, networkFilesystem: false });
	const db = handle.connection();
	db.exec(`INSERT INTO documents(id, source_type, agent_id, created_at, updated_at) VALUES ('doc','text','other','${now}','${now}');
        INSERT INTO memories(id, content, agent_id, created_at, updated_at) VALUES ('memory','evidence','other','${now}','${now}');
        INSERT INTO memory_jobs(id, document_id, job_type, status, lease_token, lease_generation, lease_expires_at, created_at, updated_at)
            VALUES ('job','doc','document_ingest','leased','lease',1,'${expiresAt}','${now}','${now}');
        INSERT INTO memory_jobs(id, memory_id, job_type, status, lease_token, lease_generation, lease_expires_at, created_at, updated_at)
            VALUES ('hint','memory','prospective_index','leased','lease',1,'${expiresAt}','${now}','${now}');
        INSERT INTO transcript_capture_jobs(id, agent_id, harness, session_id, session_key, transcript, source_identity, status, lease_token, lease_generation, lease_expires_at, lifecycle_token, captured_at, created_at, updated_at)
            VALUES ('capture','other','codex','session','session','evidence','source','processing','lease',1,'${expiresAt}','lifecycle','${now}','${now}','${now}');
        INSERT INTO board_threads(id, topic_slug, title, author_agent_id, created_at, updated_at, last_post_at)
            VALUES ('thread','topic','title','other','${now}','${now}','${now}');
        INSERT INTO board_posts(id, seq, thread_id, author_agent_id, body, created_at, lease_token, lease_generation, lease_expires_at)
            VALUES ('post',1,'thread','other','body','${now}','lease',1,'${expiresAt}');`);
	return handle;
}

test.each([
	[
		"head.commit",
		{
			input: {
				passId: "pass",
				entries: [
					{
						entryId: "e",
						text: "entry",
						support: [{ sourceRef: "memory:memory", quote: "evidence", annotation: "discard me" }],
					},
				],
			},
		},
	],
	[
		"memory.modify",
		{ memory: { id: "memory" }, reason: "changed", changedBy: "history label", patch: { content: "updated" } },
	],
	["memory.forget", { memory: { id: "memory" }, reason: "removed", changedBy: "history label", force: true }],
	[
		"memory.recover",
		{ memory: { id: "memory" }, reason: "restored", changedBy: "history label", retentionWindowMs: 1000 },
	],
	[
		"lineage.recordSessionCandidates",
		{
			injectedIds: ["memory"],
			candidates: [
				{
					id: "memory",
					effScore: 0.75,
					source: "ka_traversal_pinned",
					entitySlot: 1,
					aspectSlot: 2,
					isConstraint: 1,
					structuralDensity: 0.4,
					pathJson: null,
				},
			],
		},
	],
	["lineage.sessionFeedback", { feedback: { memory: 0.7, ignored: -0.5 } }],
	[
		"capture.enqueue",
		{
			prepared: {
				input: {
					agentId: "other",
					harness: "codex",
					sessionId: "session",
					sessionKey: null,
					project: null,
					transcript: "body",
					basePath: "/workspace",
					workspaceRoots: ["/project"],
					capturedAt: now,
					endedAt: null,
					expectedSourceSha256: "hash",
					uploadBytes: 4,
				},
				source: { path: "/project/log", sizeBytes: 4, mtimeMs: 2 },
				sourceIdentity: "source",
				sourceSha256: "hash",
				id: "job",
				createdAt: now,
				maxAttempts: 3,
				canonicalBase: true,
				preserveFinalizedHistory: false,
				snapshotBaseId: "base",
				comparison: { headUploadId: "base", headGeneration: 2, prefixSha256: null, prefixBytes: 0, result: "extends" },
			},
		},
	],
	[
		"capture.recordLivePrompt",
		{
			input: {
				author: { userId: null, credential: "local" },
				basePath: "/workspace",
				harness: "codex",
				userMessage: "user",
				lastAssistantMessage: "assistant",
			},
		},
	],
] as const)("binding accepts current producer fields for %s", (op, input) => {
	const handle = fixture();
	try {
		if (!unwiredDomain(handle, op)) return;
		expect(() => handle.call(op, { ...mutation, operation: { op, input } }, mutation.requestId)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED" }),
		);
	} finally {
		handle.close();
	}
});

test.each([
	[
		"memory.answerReflection",
		{
			reflectionId: "reflection",
			sourceAgentId: "other",
			memoryId: "answer",
			author: { userId: null, credential: "local" },
			answer: "text",
		},
	],
	[
		"memory.commitCompaction",
		{
			input: { summaryId: "summary", author: { userId: null, credential: "local" }, summary: "text", harness: "codex" },
		},
	],
	[
		"job.admitDocument",
		{
			input: {
				id: "doc",
				source: { sourceType: "url", url: "https://example.test/doc", content: null },
				title: "doc",
				connectorId: null,
				contentType: null,
				metadataJson: null,
				author: { userId: null, credential: "local" },
				writeScope: { agentId: "other", sessionKey: null, sourceId: "doc" },
				scope: read.reader,
			},
		},
	],
	["capture.scheduleLiveIndex", { harness: "codex", answered: true, activityAt: now }],
	["capture.dropConflictingTurn", { jobId: "capture" }],
] as const)("binding accepts additional owner inputs for %s", (op, input) => {
	const handle = fixture();
	try {
		if (!unwiredDomain(handle, op)) return;
		expect(() => handle.call(op, { ...mutation, operation: { op, input } }, mutation.requestId)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED" }),
		);
	} finally {
		handle.close();
	}
});

test.each([
	[
		"memory.remember",
		{
			input: { content: "text", structured: { hints: ["example prompt"] }, time: { occurredAt: now }, tags: null },
			maxContentChars: 1800,
			chunkTargetChars: 600,
		},
	],
	[
		"job.requeue",
		{
			page,
			audit: { actor: "operator", actorType: "operator", reason: "replay" },
			filter: {
				dryRun: true,
				ids: ["job"],
				tables: ["memory"],
				olderThanMs: 1000,
				errorPattern: "stale",
				maxBatch: 20,
			},
		},
	],
	[
		"capture.requeueQuarantined",
		{
			page,
			dryRun: true,
			maxBatch: 2,
			ids: ["capture"],
			projects: ["/project"],
			olderThan: now,
			errorPattern: "crashed",
		},
	],
] as const)("binding preserves optional remember and repair selectors for %s", (op, input) => {
	const handle = fixture();
	try {
		if (!unwiredDomain(handle, op)) return;
		expect(() => handle.call(op, { ...mutation, operation: { op, input } }, mutation.requestId)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED" }),
		);
	} finally {
		handle.close();
	}
});

test.each([
	[
		"memory.deduplicate",
		{
			keeper: { id: "memory" },
			duplicates: [],
			audit: { actor: "operator", actorType: "operator", reason: "duplicates" },
		},
	],
	[
		"memory.forgetStaleBatch",
		{
			memoryIds: ["memory"],
			audit: { actor: "operator", actorType: "operator", reason: "stale" },
			maxConfidence: 0.1,
			maxAccessDays: 30,
		},
	],
	[
		"memory.saveAggregate",
		{
			query: "topic",
			input: { content: "answer" },
			sourceUses: [{ sourceKind: "memory", sourceId: "memory", sourcePath: null }],
			key: "key",
			contentHash: "hash",
			normalizedContent: "answer",
			scope: read.reader,
			author: { credential: "local", userId: null },
		},
	],
] as const)("binding preserves explicit audit and evidence for %s", (op, input) => {
	const handle = fixture();
	try {
		if (!unwiredDomain(handle, op)) return;
		expect(() => handle.call(op, { ...mutation, operation: { op, input } }, mutation.requestId)).toThrow(
			expect.objectContaining({ code: "UNSUPPORTED" }),
		);
	} finally {
		handle.close();
	}
});

test("a lane-registered read is advertised and returns only its target's purge status", () => {
	const handle = fixture();
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agent_purge_progress(job_id,agent_id,generation,phase,updated_at) VALUES (?,?,?,?,?)").run(
			"purge",
			scope.agentId,
			1,
			"fenced",
			now,
		);
		const op = "agent.purgeStatus";
		const request = {
			...read,
			reader: { ...read.reader, requestedReach: { kind: "all" } },
			input: { jobId: "purge" },
		} satisfies DomainRequests[typeof op];
		expect(handle.call<unknown[]>("operations", {})).toContainEqual({
			name: op,
			mutating: false,
			ownerKind: "operator_job",
		});
		expect(unwiredDomain(handle, op)).toBe(false);
		handle
			.connection()
			.exec(
				"INSERT INTO agent_purge_artifacts(job_id,generation,artifact_key,kind,path) VALUES ('purge',1,'pending','source','/fixture/pending')",
			);
		expect(domainCall(handle, op, request)).toEqual({
			jobId: "purge",
			phase: "fenced",
			generation: 1,
			cursor: null,
			error: null,
		});
		expect(domainCall(handle, op, { ...request, target: { ...scope, agentId: "different" } })).toBeNull();
	} finally {
		handle.close();
	}
});

const compoundCases = [
	[
		{ op: "memory.applySemanticEffect", input: { kind: "archive", attributeId: "attribute", memory } },
		"apply_proposal_effect",
	],
	[
		{
			op: "memory.answerReflection",
			input: {
				reflectionId: "reflection",
				sourceAgentId: "other",
				memoryId: "answer",
				author: localAuthor,
				answer: "text",
			},
		},
		"memory.answerReflection",
	],
	[
		{
			op: "memory.insert",
			input: {
				id: memory.id,
				author: localAuthor,
				evidence: [{ kind: "attribute", id: "attr" }],
				contentHash: "semantic-attribute:attr",
				input,
			},
		},
		"insert_memory",
	],
	[
		{
			op: "memory.historyAppend",
			input: {
				memoryId: memory.id,
				event: "created",
				oldContent: null,
				newContent: "body",
				reason: null,
				changedBy: "source label",
				author: localAuthor,
				passId: "pass",
				sessionId: "session",
				requestId: "audit-request",
				actorType: "dreaming",
				metadata: '{"source": "fixture"}',
			},
		},
		"append_history",
	],
	[
		{
			op: "memory.commitCompaction",
			input: {
				input: {
					summaryId: "summary",
					capturedAt: now,
					summary: "text",
					harness: "codex",
					author: localAuthor,
				},
			},
		},
		"memory.commitCompaction",
	],
	[{ op: "lineage.link", input: { memoryId: memory.id, premises: [] } }, "link_premises"],
	[
		{
			op: "lineage.temporal",
			input: {
				memoryId: memory.id,
				time: { sourceCreatedAt: null, occurredAt: null, validFrom: null, validUntil: null, observedAt: null },
			},
		},
		"write_temporal",
	],
	[
		{ op: "lineage.deleteSource", input: { sourceId: "source", generation: "source-generation", page } },
		"delete_source_lineage",
	],
	[{ op: "lineage.detachTranscript", input: { sessionKey: "session", generation: 1, page } }, "detach_transcript"],
	[{ op: "memory.purge", input: memory }, "purge_memory"],
	[{ op: "memory.purgeCold", input: memory }, "purge_cold_memory"],
	[{ op: "lineage.purgeSummary", input: { summaryId: "summary" } }, "purge_summary"],
	[{ op: "head.finalizeDreaming", input: { head: null, threads: [] } }, "finalize_dreaming_heads"],
	[
		{
			op: "head.upsertThread",
			input: {
				threadKey: "thread",
				node: { kind: "summary", id: "summary" },
				label: "topic",
				summary: "text",
				latestAt: now,
				authorUserId: null,
			},
		},
		"upsert_thread",
	],
	[{ op: "head.unlinkThread", input: { kind: "summary", id: "summary" } }, "unlink_thread"],
	[
		{
			op: "job.applyDocumentChunk",
			input: {
				input: { ordinal: 1, startOffset: 0, endOffset: 4, content: "text", contentHash: "hash", embedding: null },
			},
		},
		"job.applyDocumentChunk",
	],
	[{ op: "job.purgeDocument", input: { documentId: "doc", generation: 1, page } }, "purge_document"],
	[{ op: "job.cancelBoardProjection", input: { threadId: "thread", postIds: ["post"] } }, "cancel_board_projection"],
	[{ op: "capture.purgeSession", input: { sessionKey: "session", generation: 1, page } }, "purge_capture_session"],
] satisfies ReadonlyArray<readonly [DomainParentOperation, string]>;

test.each(compoundCases)(
	"the binding calls parent kernel %s only within its existing transaction",
	(operation, kernel) => {
		const handle = fixture();
		try {
			const db = handle.connection();
			const header: DomainWriteHeader = {
				...mutation,
				actor: operation.op === "job.applyDocumentChunk" ? docActor : actor,
			};
			const run = () => domainParentCall(db, operation.op, header, operation.input);
			expect(run).toThrow(
				expect.objectContaining({
					code: "INVALID_REQUEST",
					message: expect.stringContaining("active parent transaction"),
				}),
			);
			if (!unwiredParent(db, operation.op)) return;
			const parent = () => {
				db.exec("BEGIN IMMEDIATE");
				try {
					db.exec("UPDATE transcript_capture_jobs SET status='dropped' WHERE id='capture'");
					run();
					db.exec("COMMIT");
				} finally {
					if (db.inTransaction) db.exec("ROLLBACK");
				}
			};
			expect(parent).toThrow(
				expect.objectContaining({ code: "UNSUPPORTED", message: expect.stringContaining(kernel) }),
			);
			expect(db.prepare("SELECT status FROM transcript_capture_jobs WHERE id='capture'").get()).toEqual({
				status: "processing",
			});
			expect(db.prepare("SELECT request_id FROM core_request_results").all()).toEqual([]);
		} finally {
			handle.close();
		}
	},
);

test("every frozen domain operation reaches its typed stub through the native binding", () => {
	const handle = fixture();
	try {
		const complete: Exclude<DomainOperation, (typeof cases)[number]["op"]> extends never ? true : false = true;
		expect(complete).toBe(true);
		for (const { op, payload } of cases) {
			expect(coreOperationMutates(op)).toBe("requestId" in payload);
			if (!unwiredDomain(handle, op)) continue;
			expect(() => domainCall(handle, op, payload)).toThrow(
				expect.objectContaining({ code: "UNSUPPORTED", message: expect.stringContaining(op) }),
			);
		}
		expect(handle.connection().prepare("SELECT request_id FROM core_request_results").all()).toEqual([]);
	} finally {
		handle.close();
	}
});

function receiptFingerprint(op: string, identity: object): string {
	const canonical = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(canonical);
		if (!value || typeof value !== "object") return value;
		return new Map(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonical(Reflect.get(value, key))]),
		);
	};
	return createHash("sha256")
		.update(op)
		.update(pack(canonical(identity)))
		.digest("hex");
}

test.each(["live", "expired", "reallocated", "purging", "wrong scope", "old body"])(
	"capture lease receipt is checked before rehydration: %s",
	(state) => {
		const handle = fixture();
		try {
			const db = handle.connection();
			const op = "capture.lease";
			if (state === "live" && !unwiredDomain(handle, op)) return;
			const requestId = "leased-capture";
			const input = { lease: { token: "lease", expiresAt } };
			const target =
				state === "wrong scope" ? ({ kind: "agent", scope: { ...scope, agentId: "me" } } as const) : workspace;
			const identity = { requestId, actor: scheduler, target, operation: { op, input } };
			const witness = { scope: { ...scope, sessionKey: "session" }, continuation: captureActor.continuation };
			db.prepare(
				"INSERT INTO core_request_results(request_id,op,fingerprint,result,epoch,committed_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run(
				requestId,
				op,
				receiptFingerprint(op, identity),
				pack(
					state === "old body"
						? {
								scope: witness.scope,
								lease: captureActor.continuation.lease,
								capture: { transcript: "SECRET EVIDENCE" },
							}
						: witness,
				),
				handle.epoch,
				now,
			);
			if (state === "reallocated") db.exec("UPDATE transcript_capture_jobs SET lease_generation=2 WHERE id='capture'");
			if (state === "purging") {
				db.prepare(
					"INSERT INTO agent_purge_progress(job_id,agent_id,generation,phase,updated_at) VALUES (?,?,?,?,?)",
				).run("purge", scope.agentId, 1, "fenced", now);
			}
			expect(() =>
				domainCall(handle, op, {
					requestId,
					now: state === "expired" ? expiresAt : now,
					deadlineMs: 1000,
					actor: scheduler,
					target,
					input,
				}),
			).toThrow(expect.objectContaining({ code: state === "live" ? "UNSUPPORTED" : "AUTHORITY_CHANGED" }));
		} finally {
			handle.close();
		}
	},
);

test("a capture continuation cannot commit a changed source generation using an otherwise live lease", () => {
	const handle = fixture();
	try {
		const db = handle.connection();
		db.exec("UPDATE transcript_capture_jobs SET source_sha256='changed' WHERE id='capture'");
		expect(() =>
			domainCall(handle, "capture.finish", {
				...mutation,
				actor: captureActor,
				target: { kind: "agent", scope: { ...scope, sessionKey: "session" } },
				input: {
					outcome: {
						auditPath: null,
						sourceFormat: null,
						sourceSha256: "finished",
						sourceSizeBytes: null,
						sourceMtimeMs: null,
					},
				},
			}),
		).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
	} finally {
		handle.close();
	}
});

test("the same request can replay its own committed document settlement after consuming the lease", () => {
	const handle = fixture();
	try {
		const db = handle.connection();
		const op = "job.settleDocument";
		const payload = {
			...mutation,
			actor: docActor,
			input: { outcome: { kind: "completed", chunkCount: 1, memoryCount: 1 } },
		} satisfies DomainRequests[typeof op];
		const identity = {
			requestId: payload.requestId,
			actor: docActor,
			target: payload.target,
			operation: { op, input: payload.input },
		};
		const result = { jobId: "job", status: "completed", nextAttemptAt: null, reason: null } as const;
		db.prepare(
			"INSERT INTO core_request_results(request_id,op,fingerprint,result,epoch,committed_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run(payload.requestId, op, receiptFingerprint(op, identity), pack(result), handle.epoch, now);
		db.exec(
			"UPDATE memory_jobs SET status='completed',lease_token=NULL,lease_expires_at=NULL,settled_request_id='freeze' WHERE id='job'; UPDATE documents SET status='done' WHERE id='doc'",
		);
		expect(domainCall(handle, op, { ...payload, now: expiresAt })).toEqual(result);
		expect(() => domainCall(handle, op, { ...payload, requestId: "not-the-settlement" })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		db.exec("UPDATE memory_jobs SET lease_generation=2 WHERE id='job'");
		expect(() => domainCall(handle, op, payload)).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
	} finally {
		handle.close();
	}
});

test.each(cases.filter(({ op }) => op === "capture.drop" || op === "capture.finish"))(
	"$op replays a removed job only before the session generation changes",
	({ op, payload }) => {
		if (!("requestId" in payload)) throw new Error(`Expected a capture settlement for ${op}`);
		const handle = fixture();
		try {
			const db = handle.connection();
			const reply = 1;
			const identity = {
				requestId: payload.requestId,
				actor: payload.actor,
				target: payload.target,
				operation: { op, input: payload.input },
			};
			db.prepare(
				"INSERT INTO core_request_results(request_id,op,fingerprint,result,epoch,committed_at) VALUES (?,?,?,?,?,?)",
			).run(
				payload.requestId,
				op,
				receiptFingerprint(op, identity),
				pack({ sessionGeneration: 0, reply }),
				handle.epoch,
				now,
			);
			db.exec("DELETE FROM transcript_capture_jobs WHERE id='capture'");
			expect(domainCall(handle, op, { ...payload, now: expiresAt })).toBe(reply);
			expect(() => domainCall(handle, op, { ...payload, requestId: "not-settled" })).toThrow(
				expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
			);
			db.prepare(
				"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark) VALUES (?,?,?,?)",
			).run("other", "session", 1, now);
			expect(() => domainCall(handle, op, payload)).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		} finally {
			handle.close();
		}
	},
);

test("lease type, generation, live destination and deadline are checked before the durable receipt", () => {
	const handle = fixture();
	const call = (override: Partial<DomainRequests["job.advanceDocument"]>) =>
		domainCall(handle, "job.advanceDocument", {
			...mutation,
			actor: docActor,
			input: { stage: { kind: "fetching" } },
			...override,
		});
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO core_request_results (request_id,op,fingerprint,result,epoch,committed_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("freeze", "job.advanceDocument", "another fingerprint", pack({ changed: 1 }), handle.epoch, now);
		expect(() => call({})).toThrow(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
		expect(() => call({ actor: hintActor })).toThrow(expect.objectContaining({ code: "invalid_job" }));
		expect(() => call({ actor: scheduler })).toThrow(expect.objectContaining({ code: "permission" }));
		expect(() => call({ now: expiresAt })).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(() => call({ target: { kind: "agent", scope: { ...scope, project: "/wrong" } } })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		expect(() => call({ target: { kind: "agent", scope: { ...scope, compartmentId: 99 } } })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		expect(() => call({ target: { kind: "agent", scope: { ...scope, agentId: "sibling" } } })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		db.exec("UPDATE memory_jobs SET lease_generation=2 WHERE id='job'");
		expect(() => call({})).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(() =>
			domainCall(
				handle,
				"job.advanceDocument",
				{ ...mutation, actor: docActor, input: { stage: { kind: "fetching" } } },
				{ grantedMs: 50, waitedMs: 50 },
			),
		).toThrow(expect.objectContaining({ code: "DEADLINE" }));
		expect(() =>
			handle.call(
				"job.advanceDocument",
				{
					...mutation,
					actor: docActor,
					operation: { op: "job.advanceDocument", input: { stage: { kind: "fetching" } } },
				},
				"mismatched",
			),
		).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
	} finally {
		handle.close();
	}
});
