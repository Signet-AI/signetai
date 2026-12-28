import { expect, test } from "bun:test";
import { domainCall, open } from "@signet/core-binding";

const now = "2026-12-28T00:00:00.000Z";

test("agent purge drains shared-source projections by page without deleting a peer's rows", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare(
			"INSERT INTO agents(id,name,created_at,updated_at) VALUES ('victim','victim',?1,?1),('peer','peer',?1,?1)",
		).run(now);
		for (const agentId of ["victim", "peer"]) {
			for (const path of ["path-a", "path-b"]) {
				db.prepare(`INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,source_id,session_id,session_token,project,captured_at,updated_at)
				            VALUES (?1,?2,'hash','source_obsidian_markdown','shared-source','session','session','shared-project',?3,?3)`).run(
					agentId,
					path,
					now,
				);
				db.prepare("INSERT INTO session_extract_cursors(agent_id,session_key,last_extract_at) VALUES (?,?,?)").run(
					agentId,
					path,
					now,
				);
			}
			db.prepare(`INSERT INTO document_import_jobs(id,agent_id,source_id,author_credential,labels_json,created_at)
			            VALUES (?1||'-import',?1,'shared-source','test','[]',?2)`).run(agentId, now);
		}
		const target = {
			kind: "agent" as const,
			scope: { agentId: "victim", project: null, compartmentId: null, sessionKey: null },
		};
		db.prepare(`INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,source_id,session_id,session_token,captured_at,updated_at)
		            VALUES ('victim','managed-copy','hash','source_import_json_projection','shared-source','session','session',?1,?1)`).run(
			now,
		);
		for (const agentId of ["victim", "peer"]) {
			db.prepare(`INSERT INTO embeddings_staging(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id)
			            VALUES (?1||'-projection',?1||'-hash',zeroblob(4),1,'source_chunk','no-longer-indexed:0','text',?2,?1)`).run(
				agentId,
				now,
			);
			db.prepare(
				"INSERT INTO source_lifecycle_state(agent_id,source_key,source_class,mode) VALUES (?,'shared-source','document','one_shot')",
			).run(agentId);
			db.prepare(
				"INSERT INTO imported_source_lifecycle(id,source_id,agent_id,status,reason,removed_at,created_at,updated_at) VALUES (?1||'-lifecycle','shared-source',?1,'unsupported','source removed',?2,?2,?2)",
			).run(agentId, now);
			db.prepare(
				"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES (?1||'-thread','topic',?1,?1,?2,?2,?2)",
			).run(agentId, now);
			db.prepare(
				"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at,projected_at) VALUES (?1||'-post',?3,?1||'-thread',?1,?1,?2,?2)",
			).run(agentId, now, agentId === "victim" ? 1 : 2);
		}
		const header = { now, deadlineMs: 5000, target };
		const jobId = "source-projections";
		domainCall(core, "agent.purgeBegin", {
			...header,
			actor: { kind: "principal", principal: { kind: "local" } },
			requestId: "begin",
			input: { jobId, removeRoster: true },
		});
		const next = (stage: number, cursor: string | null) =>
			domainCall(core, "agent.purgeNext", {
				...header,
				actor: { kind: "scheduler" },
				requestId: `page-${stage}`,
				input: { jobId, generation: 1, page: { limit: 1, cursor } },
			});
		expect(next(1, null).phase).toBe("transcripts");
		const recovery = "recovery.agentPurgeCheckpoints";
		const principal = { kind: "workspaceMaintenance", operatorId: "test-recovery", local: true };
		expect(core.call(recovery, { principal })).toEqual([{ agentId: "victim", jobId, generation: 1, cursor: null }]);
		expect(() => core.call(recovery, { principal: { ...principal, local: false } })).toThrow();
		expect(next(2, null).phase).toBe("authoredEvidence");
		expect(next(3, null).phase).toBe("sources");
		const rows = () =>
			db.prepare("SELECT agent_id,source_path FROM memory_artifacts ORDER BY agent_id,source_path").all();
		const first = next(4, null);
		expect(first.cursor).toBe("source:shared-source");
		expect(rows()).toHaveLength(4);
		const second = next(5, first.cursor);
		expect(second.cursor).toBe("source:shared-source");
		expect(rows()).toEqual([
			{ agent_id: "peer", source_path: "path-a" },
			{ agent_id: "peer", source_path: "path-b" },
			{ agent_id: "victim", source_path: "managed-copy" },
		]);
		expect(db.prepare("SELECT id FROM document_import_jobs").all()).toEqual([{ id: "peer-import" }]);
		expect(next(6, second.cursor)).toMatchObject({ phase: "sources", cursor: null });
		expect(next(7, null).phase).toBe("references");
		const firstReference = next(8, null);
		expect(firstReference).toMatchObject({ phase: "references", cursor: "reference:session_extract_cursors" });
		const readReferences = () =>
			db.prepare("SELECT agent_id,session_key FROM session_extract_cursors ORDER BY agent_id,session_key").all();
		expect(readReferences()).toHaveLength(3);
		const secondReference = next(9, firstReference.cursor);
		expect(readReferences()).toEqual([
			{ agent_id: "peer", session_key: "path-a" },
			{ agent_id: "peer", session_key: "path-b" },
		]);
		const sourceReference = next(10, secondReference.cursor);
		expect(sourceReference).toMatchObject({ phase: "references", cursor: "reference:source_lifecycle_state" });
		expect(db.prepare("SELECT agent_id FROM source_lifecycle_state").all()).toEqual([{ agent_id: "peer" }]);
		const importReference = next(11, sourceReference.cursor);
		expect(importReference).toMatchObject({ phase: "references", cursor: "reference:imported_source_lifecycle" });
		expect(db.prepare("SELECT agent_id FROM imported_source_lifecycle").all()).toEqual([{ agent_id: "peer" }]);
		const vectorReference = next(12, importReference.cursor);
		expect(vectorReference).toMatchObject({
			phase: "references",
			cursor: "reference:embeddings_staging",
		});
		expect(db.prepare("SELECT id FROM embeddings_staging").all()).toEqual([{ id: "peer-projection" }]);
		const boardPost = next(13, vectorReference.cursor);
		expect(boardPost).toMatchObject({ phase: "references", cursor: "reference:board_posts" });
		expect(next(14, boardPost.cursor)).toMatchObject({ phase: "references", cursor: "reference:board_threads" });
		for (const table of ["board_posts", "board_threads"])
			expect(db.prepare(`SELECT author_agent_id FROM ${table}`).all()).toEqual([{ author_agent_id: "peer" }]);
	} finally {
		core.close();
	}
});
