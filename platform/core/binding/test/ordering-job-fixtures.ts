import { domainCall, type DomainContinuation, type DomainWriteOperation } from "@signet/core-binding";
import { normalizeAndHashContent } from "../../../daemon/src/recall/text/content-normalization";
import {
	type Context,
	type Fixtures,
	local,
	page,
	payload,
	principal,
	scheduler,
	scope,
	target,
} from "./ordering-domain-fixtures";

export function jobFixtures({ handle, now }: Context): Fixtures {
	const db = handle.connection();
	db.prepare("INSERT OR IGNORE INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'shared',?,?)").run(
		scope.agentId,
		scope.agentId,
		now,
		now,
	);
	const expiresAt = new Date(Date.parse(now) + 60_000).toISOString();
	const lease = (token: string) => ({ lease: { token, expiresAt } });
	const request = (id: string) => ({ requestId: `ordering-seed-${id}`, now, deadlineMs: 5000, target });
	const admit = (id: string) => ({
		input: {
			id,
			source: { sourceType: "text", url: null, content: "stored text" } as const,
			title: null,
			connectorId: null,
			contentType: "text/plain",
			metadataJson: null,
			author: { userId: null, credential: "local" },
			writeScope: { agentId: scope.agentId, sessionKey: null, sourceId: id },
			scope: { principal, now, requestedReach: { kind: "own", agentId: scope.agentId } as const, projects: null },
			attemptCap: 3,
		},
	});
	const doc = (id: string) =>
		domainCall(handle, "job.admitDocument", { ...request(`admit-${id}`), actor: local, input: admit(id) });
	const hints = (id: string) => {
		const memoryId = `ordering-hint-memory-${id}`;
		db.prepare(
			"INSERT INTO memories(id,type,content,agent_id,created_at,updated_at,version) VALUES(?,'fact',?,'fixture',?,?,1)",
		).run(memoryId, memoryId, now, now);
		domainCall(handle, "job.enqueueHints", {
			...request(`hints-${id}`),
			actor: local,
			input: { memory: { id: memoryId, version: 1 }, attemptCap: 3 },
		});
	};
	const board = (id: string) => {
		db.prepare(
			"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES (?,'topic','Fixture','fixture',?,?,?)",
		).run(id, now, now, now);
		db.prepare(
			"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) SELECT ?,COALESCE(MAX(seq),0)+1,?,'fixture','post body',? FROM board_posts",
		).run(id, id, now);
	};
	const repairPage = { limit: 5, cursor: null };
	const repairAudit = { actor: "local", actorType: "operator", reason: "ordering fixture" } as const;
	const repairJob = (id: string) => {
		hints(id);
		const job = db
			.prepare("UPDATE memory_jobs SET status='dead',created_at='2025-01-01T00:00:00Z' WHERE memory_id=? RETURNING id")
			.get(`ordering-hint-memory-${id}`);
		if (typeof job?.id !== "string") throw new Error(`No repair job for ${id}`);
		return { audit: repairAudit, page: repairPage, filter: { ids: [job.id] } };
	};
	const continuing = (operation: DomainWriteOperation, continuation: DomainContinuation) =>
		payload(operation, { kind: "continuation", continuation });
	const documentStep = (operation: DomainWriteOperation) => {
		doc(operation.op);
		const grant = domainCall(handle, "job.leaseDocument", {
			...request(operation.op),
			actor: scheduler,
			input: lease(operation.op),
		});
		if (!grant) throw new Error(`No document grant for ${operation.op}`);
		return continuing(operation, { kind: "document", lease: grant.lease });
	};
	const hintStep = (operation: DomainWriteOperation) => {
		hints(operation.op);
		const grant = domainCall(handle, "job.leaseHints", {
			...request(operation.op),
			actor: scheduler,
			input: lease(operation.op),
		});
		if (!grant) throw new Error(`No hint grant for ${operation.op}`);
		return continuing(operation, { kind: "hints", lease: grant.lease });
	};
	const boardGrant = (id: string) => {
		board(id);
		const grant = domainCall(handle, "job.leaseBoardProjection", {
			...request(id),
			actor: scheduler,
			input: lease(id),
		});
		if (!grant) throw new Error(`No board grant for ${id}`);
		return grant;
	};
	return {
		"memory.retentionPage": () => {
			const id = "ordering-retention";
			hints(id);
			db.prepare("UPDATE memory_jobs SET status='completed',completed_at='2025-01-01T00:00:00Z' WHERE memory_id=?").run(
				`ordering-hint-memory-${id}`,
			);
			return payload({ op: "memory.retentionPage", input: { cutoff: now, phase: "completed_jobs", page } }, scheduler);
		},
		"job.admitDocument": () => payload({ op: "job.admitDocument", input: admit("ordering-doc") }),
		"job.leaseDocument": () => {
			doc("ordering-lease-doc");
			return payload({ op: "job.leaseDocument", input: lease("ordering-lease-doc") }, scheduler);
		},
		"job.advanceDocument": () => documentStep({ op: "job.advanceDocument", input: { stage: { kind: "extracting" } } }),
		"job.applyDocumentChunk": () => {
			const id = "ordering-chunk";
			doc(id);
			const grant = domainCall(handle, "job.leaseDocument", { ...request(id), actor: scheduler, input: lease(id) });
			if (!grant) throw new Error("No document chunk grant");
			const actor = { kind: "continuation", continuation: { kind: "document", lease: grant.lease } } as const;
			const content = "ordering chunk content";
			const { contentHash } = normalizeAndHashContent(content);
			domainCall(handle, "job.advanceDocument", {
				...request(`${id}-indexing`),
				actor,
				input: { stage: { kind: "indexing", rawContent: content, contentHash, chunkCount: 1 } },
			});
			return payload(
				{
					op: "job.applyDocumentChunk",
					input: {
						input: { ordinal: 0, startOffset: 0, endOffset: content.length, content, contentHash, embedding: null },
					},
				},
				actor,
			);
		},
		"job.settleDocument": () =>
			documentStep({
				op: "job.settleDocument",
				input: { outcome: { kind: "failed", reason: "fixture", permanent: true } },
			}),
		"job.deleteDocument": () => {
			const id = "ordering-delete-document";
			doc(id);
			return payload({ op: "job.deleteDocument", input: { documentId: id, changedBy: "local", reason: "fixture" } });
		},
		"job.requeue": () => payload({ op: "job.requeue", input: repairJob("repair-requeue") }),
		"job.cancel": () => payload({ op: "job.cancel", input: repairJob("repair-cancel") }),
		"job.prune": () => payload({ op: "job.prune", input: repairJob("repair-prune") }),
		"job.enqueueHints": () => {
			const id = "ordering-enqueue-hints-memory";
			db.prepare(
				"INSERT INTO memories(id,type,content,agent_id,created_at,updated_at,version) VALUES(?,'fact',?,'fixture',?,?,1)",
			).run(id, id, now, now);
			return payload({ op: "job.enqueueHints", input: { memory: { id, version: 1 }, attemptCap: 3 } });
		},
		"job.leaseHints": () => {
			hints("ordering-lease-hints");
			return payload({ op: "job.leaseHints", input: lease("ordering-lease-hints") }, scheduler);
		},
		"job.renewHints": () =>
			hintStep({ op: "job.renewHints", input: { expiresAt: new Date(Date.parse(now) + 90_000).toISOString() } }),
		"job.settleHints": () => hintStep({ op: "job.settleHints", input: { hints: ["What should I remember?"] } }),
		"job.releaseHints": () => hintStep({ op: "job.releaseHints", input: { reason: "fixture" } }),
		"job.failHints": () => hintStep({ op: "job.failHints", input: { reason: "fixture" } }),
		"job.recoverHints": () => payload({ op: "job.recoverHints", input: { page } }, scheduler),
		"job.leaseBoardProjection": () => {
			board("ordering-lease-board");
			return payload({ op: "job.leaseBoardProjection", input: lease("ordering-lease-board") }, scheduler);
		},
		"job.applyBoardRecipient": () => {
			const grant = boardGrant("ordering-apply-board");
			return continuing(
				{ op: "job.applyBoardRecipient", input: { recipientAgentId: scope.agentId, artifact: grant.artifact } },
				{ kind: "board", lease: grant.lease },
			);
		},
		"job.settleBoardProjection": () =>
			continuing(
				{
					op: "job.settleBoardProjection",
					input: { outcome: { kind: "failed", reason: "fixture", retryAt: expiresAt } },
				},
				{ kind: "board", lease: boardGrant("ordering-settle-board").lease },
			),
		"job.recoverBoardProjections": () => payload({ op: "job.recoverBoardProjections", input: { page } }, scheduler),
	};
}
