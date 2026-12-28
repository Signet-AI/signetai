import { expect, test } from "bun:test";
import { domainParentCall, type DomainParentOperation, type DomainWriteHeader } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteBoardThreadInTx } from "../../../daemon/src/agents/board/board";
import { finalizeDreamingPassInDb } from "../../../daemon/src/dreaming/passes/dreaming";
import { currentClassificationFixture } from "../../../daemon/src/memory/classifications/test-support/classification-fixture.test";
import { WriteProject } from "../../../daemon/src/memory/write-project";
import { applyOntologyOperationBatchInTx } from "../../../daemon/src/ontology/proposals/proposals";
import { purgeSourceOwnedRowsInTx } from "../../../daemon/src/sources/lifecycle/purge-tx";
import {
	commitCompactionSummaryInTx,
	deleteSessionTranscriptInTx,
} from "../../../daemon/src/transcripts/store/session-transcripts";
import { normalizeAndHashContent } from "../../../daemon/src/recall/text/content-normalization";
import { txAnswerReflection } from "../../../daemon/src/workers/reflection-owner";

import { unwiredParent } from "./domain-registry-fixture";

const now = "2026-12-27T00:00:00.000Z";
const author = { userId: null, credential: "system" };
const header: DomainWriteHeader = {
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope: { agentId: "default", project: null, compartmentId: null, sessionKey: null } },
	requestId: "parent",
	now,
	deadlineMs: 1000,
};
const page = { limit: 2, cursor: null };
type Db = ReturnType<typeof currentClassificationFixture>;

function proveRollback<Op extends DomainParentOperation["op"]>(
	db: Db,
	read: () => unknown,
	parent: () => void,
	op: Op,
	input: Extract<DomainParentOperation, { op: Op }>["input"],
	kernel: string,
	admission = header,
): void {
	if (!unwiredParent(db, op)) return;
	const before = read();
	expect(() =>
		db
			.transaction(() => {
				parent();
				expect(read()).not.toEqual(before);
				domainParentCall(db, op, admission, input);
			})
			.immediate(),
	).toThrow(expect.objectContaining({ code: "UNSUPPORTED", message: expect.stringContaining(kernel) }));
	expect(read()).toEqual(before);
}

test.each([
	[
		{
			op: "memory.applySemanticEffect",
			input: { kind: "archive", attributeId: "attribute", memory: { id: "m", version: 1 } },
		},
		"apply_proposal_effect",
	],
	[
		{
			op: "memory.insert",
			input: {
				id: "attr",
				contentHash: "semantic-attribute:attr",
				author: { userId: null, credential: "system" },
				evidence: [{ kind: "attribute", id: "attribute" }],
				input: { content: "evidence" },
			},
		},
		"insert_memory",
	],
	[
		{
			op: "memory.historyAppend",
			input: {
				memoryId: "m",
				event: "created",
				oldContent: null,
				newContent: "evidence",
				reason: null,
				changedBy: "source label",
			},
		},
		"append_history",
	],
	[{ op: "lineage.link", input: { memoryId: "m", premises: [] } }, "link_premises"],
	[{ op: "lineage.temporal", input: { memoryId: "m", time: { occurredAt: now } } }, "write_temporal"],
] satisfies ReadonlyArray<readonly [DomainParentOperation, string]>)(
	"proposal rolls back when %s refuses",
	(operation, kernel) => {
		const db = currentClassificationFixture();
		try {
			proveRollback(
				db,
				() => db.prepare("SELECT id FROM entities WHERE name='Parent proposal'").all(),
				() => {
					applyOntologyOperationBatchInTx(db, {
						agentId: "default",
						actor: "operator",
						author,
						operations: [{ operation: "create_entity", payload: { name: "Parent proposal", entity_type: "project" } }],
					});
				},
				operation.op,
				operation.input,
				kernel,
			);
		} finally {
			db.close();
		}
	},
);

test("the reflection answer calls its native kernel on the same owner transaction", () => {
	const db = currentClassificationFixture();
	try {
		db.exec("INSERT INTO daily_reflections(id,agent_id,date) VALUES('reflection','default','2026-12-27')");
		const input = {
			id: "reflection",
			sourceAgentId: "default",
			agentId: "default",
			memoryId: "reflection-answer",
			answer: "Scoped answer",
			now,
			author,
		};
		proveRollback(
			db,
			() => db.prepare("SELECT answer FROM daily_reflections WHERE id='reflection'").get(),
			() => {
				expect(txAnswerReflection(db, input)).toBe(true);
			},
			"memory.answerReflection",
			{
				reflectionId: input.id,
				sourceAgentId: input.sourceAgentId,
				memoryId: input.memoryId,
				answer: input.answer,
				author,
			},
			"memory.answerReflection",
		);
	} finally {
		db.close();
	}
});

test("the compaction transaction admits its native binding without a nested commit", () => {
	const db = currentClassificationFixture();
	try {
		const input = { author, summaryId: "compaction", summary: "Compaction evidence", harness: "test", capturedAt: now };
		proveRollback(
			db,
			() => db.prepare("SELECT id FROM memories WHERE id='compaction'").all(),
			() => {
				expect(
					commitCompactionSummaryInTx(db, {
						...input,
						agentId: "default",
						sessionKey: null,
						project: WriteProject.fromSource(null).toOwnerMessage(),
						now,
					}),
				).toBe(true);
			},
			"memory.commitCompaction",
			{ input },
			"memory.commitCompaction",
		);
	} finally {
		db.close();
	}
});

test("native chunk commit rolls back with its document parent transaction", () => {
	const db = currentClassificationFixture();
	try {
		db.prepare(
			"INSERT INTO documents(id,source_type,agent_id,status,chunk_count,created_at,updated_at) VALUES ('doc','text','default','indexing',1,?,?)",
		).run(now, now);
		db.prepare(
			"INSERT INTO memory_jobs(id,document_id,job_type,status,lease_token,lease_generation,lease_expires_at,created_at,updated_at) VALUES ('job','doc','document_ingest','leased','lease',1,?,?,?)",
		).run("2026-12-27T00:01:00.000Z", now, now);
		const content = "A document chunk";
		const { contentHash } = normalizeAndHashContent(content);
		const link = db.prepare("SELECT memory_id FROM document_memories WHERE document_id='doc'");
		const apply = () =>
			domainParentCall(
				db,
				"job.applyDocumentChunk",
				{
					...header,
					actor: {
						kind: "continuation",
						continuation: {
							kind: "document",
							lease: { jobId: "job", targetId: "doc", generation: 1, leaseToken: "lease" },
						},
					},
				},
				{ input: { ordinal: 0, startOffset: 0, endOffset: content.length, content, contentHash, embedding: null } },
			);
		expect(() =>
			db
				.transaction(() => {
					const revision = apply();
					expect(link.all()).toEqual([{ memory_id: revision.id }]);
					throw new Error("abort document transaction");
				})
				.immediate(),
		).toThrow("abort document transaction");
		expect(link.all()).toEqual([]);
		expect(db.prepare("SELECT id FROM memories WHERE source_id='doc'").all()).toEqual([]);
		const revision = db.transaction(apply).immediate();
		expect(link.all()).toEqual([{ memory_id: revision.id }]);
	} finally {
		db.close();
	}
});

test.each([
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
] satisfies ReadonlyArray<readonly [DomainParentOperation, string]>)(
	"Dreaming rolls back when %s refuses",
	(operation, kernel) => {
		const db = currentClassificationFixture();
		try {
			db.exec(
				"INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key,compartment_id) VALUES('pass','default','incremental-hygiene','running','default',NULL)",
			);
			proveRollback(
				db,
				() => db.prepare("SELECT status FROM dreaming_passes WHERE id='pass'").get(),
				() => {
					finalizeDreamingPassInDb(db, {
						passId: "pass",
						mode: "incremental-hygiene",
						agentId: "default",
						scopes: ["default"],
						transcriptManifestEntries: [],
						tokensConsumed: null,
						inputTokens: null,
						outputTokens: null,
						cacheReadTokens: null,
						cacheCreationTokens: null,
						peakContextTokens: null,
						totalCost: null,
						applied: 0,
						failed: 0,
						summary: "done",
						rejectedEvidence: [],
						memoryHeadCommitInput: null,
						hasBacklogByScope: [],
						nextWatermarkByScope: [],
					});
				},
				operation.op,
				operation.input,
				kernel,
			);
		} finally {
			db.close();
		}
	},
);

test.each([
	[{ op: "lineage.deleteSource", input: { sourceId: "src", generation: 1, page } }, "delete_source_lineage"],
	[{ op: "memory.purge", input: { id: "m", version: 1 } }, "purge_memory"],
	[{ op: "memory.purgeCold", input: { id: "m", version: 1 } }, "purge_cold_memory"],
	[{ op: "job.purgeDocument", input: { documentId: "doc", generation: 1, page } }, "purge_document"],
] satisfies ReadonlyArray<readonly [DomainParentOperation, string]>)(
	"source purge rolls back when %s refuses",
	(operation, kernel) => {
		const db = currentClassificationFixture();
		try {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_purge','Purge'); INSERT INTO classification_assignments VALUES('source','src','default','cls_purge','carol','now')",
			);
			proveRollback(
				db,
				() => db.prepare("SELECT classification_id FROM classification_assignments WHERE target_id='src'").all(),
				() => {
					purgeSourceOwnedRowsInTx(db, { sourceId: "src", agentId: "default" });
				},
				operation.op,
				operation.input,
				kernel,
			);
		} finally {
			db.close();
		}
	},
);

test.each([
	[{ op: "lineage.detachTranscript", input: { sessionKey: "session", generation: 1, page } }, "detach_transcript"],
	[{ op: "lineage.purgeSummary", input: { summaryId: "summary" } }, "purge_summary"],
	[{ op: "head.unlinkThread", input: { kind: "summary", id: "summary" } }, "unlink_thread"],
	[{ op: "capture.purgeSession", input: { sessionKey: "session", generation: 1, page } }, "purge_capture_session"],
] satisfies ReadonlyArray<readonly [DomainParentOperation, string]>)(
	"transcript deletion rolls back when %s refuses",
	(operation, kernel) => {
		const db = currentClassificationFixture();
		const basePath = mkdtempSync(join(tmpdir(), "domain-transcript-parent-"));
		try {
			db.prepare(
				"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,completed_at) VALUES('session','User: scoped text','default',?,?)",
			).run(now, now);
			proveRollback(
				db,
				() => db.prepare("SELECT generation FROM session_transcript_deletions WHERE session_key='session'").all(),
				() => {
					const result = deleteSessionTranscriptInTx(
						db,
						{ agentId: "default", sessionKey: "session", basePath, hard: true, changedBy: "operator" },
						basePath,
						Date.now() + 1000,
					);
					expect(result).toMatchObject({ status: "pending" });
				},
				operation.op,
				operation.input,
				kernel,
			);
		} finally {
			db.close();
			rmSync(basePath, { force: true, recursive: true });
		}
	},
);

test("board deletion can call its native projection cancellation", () => {
	const db = currentClassificationFixture();
	try {
		db.prepare(
			"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES ('thread','topic','Topic','default',?,?,?)",
		).run(now, now, now);
		db.prepare(
			"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) VALUES ('post',1,'thread','default','text',?)",
		).run(now);
		const remove = db.transaction(() =>
			deleteBoardThreadInTx(db, "thread", { kind: "local" }, "board-delete", now, 1000),
		);
		db.exec(
			"CREATE TRIGGER block_board_delete BEFORE DELETE ON board_threads BEGIN SELECT RAISE(ABORT,'blocked deletion'); END",
		);
		expect(() => remove.immediate()).toThrow("blocked deletion");
		expect(db.prepare("SELECT lease_generation FROM board_posts WHERE id='post'").get()).toEqual({
			lease_generation: 0,
		});
		db.exec("DROP TRIGGER block_board_delete");
		expect(remove.immediate()).toEqual({ status: "deleted", deletedPosts: 1 });
	} finally {
		db.close();
	}
});
