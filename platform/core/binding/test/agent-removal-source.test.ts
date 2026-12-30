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
		const checkpoints = {
			native_source_sync_state:
				"(agent_id,source_key,source_root,status,updated_at) VALUES (?1,'shared','/fixture','paused',?2)",
			source_sync_checkpoints: "(agent_id,source_key,phase,updated_at) VALUES (?1,'shared','scan',?2)",
			source_sync_failures:
				"(agent_id,source_key,phase,item_path,fingerprint,failure_code,diagnostic,first_observed_at,last_observed_at) VALUES (?1,'shared','scan','fixture','fp','invalid','fixture',?2,?2)",
			embedding_index_failures:
				"(agent_id,content_hash,source_type,source_id,target_fingerprint,provider,model,failure_class,first_failed_at,last_failed_at) VALUES (?1,'hash','memory','fixture','fp','none','fixture','invalid_input',?2,?2)",
			embedding_repair_checkpoints:
				"(checkpoint_id,agent_id,model,created_at,updated_at) VALUES (?1||'-check',?1,'fixture',?2,?2)",
			embedding_repair_progress: "(agent_id,updated_at) VALUES (?1,?2)",
			embedding_usage: "(agent_id,day,source_kind,provider) VALUES (?1,?2,'memory','none')",
		};
		for (const [table, values] of Object.entries(checkpoints)) {
			for (const agentId of ["victim", "peer"]) db.prepare(`INSERT INTO ${table} ${values}`).run(agentId, now);
		}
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
		let stage = 0;
		const next = (cursor: string | null) =>
			domainCall(core, "agent.purgeNext", {
				...header,
				actor: { kind: "scheduler" },
				requestId: `page-${++stage}`,
				input: { jobId, generation: 1, page: { limit: 1, cursor } },
			});
		let counted = next(null);
		while (counted.phase === "fenced" && stage < 20) counted = next(counted.cursor);
		expect(counted.phase).toBe("transcripts");
		const recovery = "recovery.agentPurgeCheckpoints";
		const principal = { kind: "workspaceMaintenance", operatorId: "test-recovery", local: true };
		expect(core.call(recovery, { principal })).toEqual([{ agentId: "victim", jobId, generation: 1, cursor: null }]);
		expect(() => core.call(recovery, { principal: { ...principal, local: false } })).toThrow();
		const rows = () =>
			db.prepare("SELECT agent_id,source_path FROM memory_artifacts ORDER BY agent_id,source_path").all();
		const untouched = rows();
		let transcripts = next(null);
		for (let page = 0; transcripts.phase === "transcripts" && page < untouched.length; page++) {
			expect(transcripts.artifacts).toEqual([]);
			expect(rows()).toEqual(untouched);
			transcripts = next(transcripts.cursor);
		}
		expect(transcripts.phase).toBe("authoredEvidence");
		expect(rows()).toEqual(untouched);
		expect(next(null).phase).toBe("sources");
		const first = next(null);
		expect(first.cursor).toBe("source:shared-source");
		expect(rows()).toHaveLength(4);
		const second = next(first.cursor);
		expect(second.cursor).toBe("source:shared-source");
		expect(rows()).toEqual([
			{ agent_id: "peer", source_path: "path-a" },
			{ agent_id: "peer", source_path: "path-b" },
			{ agent_id: "victim", source_path: "managed-copy" },
		]);
		expect(db.prepare("SELECT id FROM document_import_jobs").all()).toEqual([{ id: "peer-import" }]);
		expect(next(second.cursor)).toMatchObject({ phase: "sources", cursor: null });
		expect(next(null).phase).toBe("references");
		const firstReference = next(null);
		expect(firstReference).toMatchObject({ phase: "references", cursor: "reference:session_extract_cursors" });
		const readReferences = () =>
			db.prepare("SELECT agent_id,session_key FROM session_extract_cursors ORDER BY agent_id,session_key").all();
		expect(readReferences()).toHaveLength(3);
		const secondReference = next(firstReference.cursor);
		expect(readReferences()).toEqual([
			{ agent_id: "peer", session_key: "path-a" },
			{ agent_id: "peer", session_key: "path-b" },
		]);
		const sourceReference = next(secondReference.cursor);
		expect(sourceReference).toMatchObject({ phase: "references", cursor: "reference:source_lifecycle_state" });
		expect(db.prepare("SELECT agent_id FROM source_lifecycle_state").all()).toEqual([{ agent_id: "peer" }]);
		const importReference = next(sourceReference.cursor);
		expect(importReference).toMatchObject({ phase: "references", cursor: "reference:imported_source_lifecycle" });
		expect(db.prepare("SELECT agent_id FROM imported_source_lifecycle").all()).toEqual([{ agent_id: "peer" }]);
		let cursor = importReference.cursor;
		for (const table of Object.keys(checkpoints)) {
			const peer = db.prepare(`SELECT * FROM ${table} WHERE agent_id='peer'`).all();
			const checkpoint = next(cursor);
			cursor = checkpoint.cursor;
			expect(checkpoint).toMatchObject({ phase: "references", cursor: `reference:${table}` });
			expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual(peer);
		}
		const vectorReference = next(cursor);
		expect(vectorReference).toMatchObject({
			phase: "references",
			cursor: "reference:embeddings_staging",
		});
		expect(db.prepare("SELECT id FROM embeddings_staging").all()).toEqual([{ id: "peer-projection" }]);
		const boardPost = next(vectorReference.cursor);
		expect(boardPost).toMatchObject({ phase: "references", cursor: "reference:board_posts" });
		let progress = next(boardPost.cursor);
		expect(progress).toMatchObject({ phase: "references", cursor: "reference:board_threads" });
		for (const table of ["board_posts", "board_threads"])
			expect(db.prepare(`SELECT author_agent_id FROM ${table}`).all()).toEqual([{ author_agent_id: "peer" }]);
		for (let page = 0; page < 20 && progress.phase !== "complete"; page++) {
			progress = next(progress.cursor);
			if (progress.artifacts.length) {
				domainCall(core, "agent.purgeFinish", {
					...header,
					actor: { kind: "scheduler" },
					requestId: "finish-head",
					input: { jobId, generation: 1, removedArtifacts: progress.artifacts.map(({ key }) => key) },
				});
			}
		}
		expect(progress.phase).toBe("complete");
		expect(rows()).toEqual([
			{ agent_id: "peer", source_path: "path-a" },
			{ agent_id: "peer", source_path: "path-b" },
		]);
	} finally {
		core.close();
	}
});
