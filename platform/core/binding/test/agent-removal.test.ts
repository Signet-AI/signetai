import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	domainCall,
	migrate,
	open,
	openConnection,
	type DomainWriteHeader,
	type IsolationPrincipal,
} from "@signet/core-binding";
import { hasPendingFtsAdmissionRepair, repairFtsAdmissionStepInTx } from "../../src/compartment-shards";

const now = "2026-12-28T00:00:00.000Z";
const scope = { agentId: "fixture-agent", project: null, compartmentId: null, sessionKey: null };
const header: DomainWriteHeader = {
	now,
	deadlineMs: 5000,
	requestId: "archive",
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope },
};

test("reversible archive fences the agent without removing its roster or memory", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?,'fixture',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('kept',?,'body',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		const archive = { ...header, input: { archived: true } };
		expect(() =>
			domainCall(core, "agent.setArchived", {
				...archive,
				target: { kind: "agent", scope: { ...scope, project: "wrong-project" } },
			}),
		).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
		expect(() =>
			domainCall(core, "agent.setArchived", {
				...archive,
				target: { kind: "agent", scope: { ...scope, agentId: "missing" } },
			}),
		).toThrow(expect.objectContaining({ code: "not_found" }));
		const memory = db.prepare("SELECT * FROM memories WHERE id='kept'");
		const before = memory.get();
		expect(domainCall(core, "agent.setArchived", archive)).toEqual({
			agentId: scope.agentId,
			archived: true,
			rosterRemoved: false,
		});
		expect(db.prepare("SELECT archived_at FROM agents WHERE id=?").get(scope.agentId)).toEqual({ archived_at: now });
		expect(() =>
			domainCall(core, "agent.ensureLegacyRegistration", {
				...header,
				requestId: "stale",
				actor: { kind: "scheduler" },
				input: {},
			}),
		).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(
			domainCall(core, "agent.setArchived", {
				...archive,
				requestId: "restore",
				input: { archived: false },
			}),
		).toEqual({ agentId: scope.agentId, archived: false, rosterRemoved: false });
		expect(db.prepare("SELECT archived_at FROM agents WHERE id=?").get(scope.agentId)).toEqual({ archived_at: null });
		expect(memory.get()).toEqual(before);
	} finally {
		core.close();
	}
});

test("legacy removal archives memory, removes roster, and refuses stale registration replay", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const registration = { ...header, actor: { kind: "scheduler" as const }, requestId: "registration", input: {} };
		expect(domainCall(core, "agent.ensureLegacyRegistration", registration)).toEqual({ changed: 1 });
		const memory = db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?,?,?, ?,?)");
		memory.run("kept", scope.agentId, "body", now, now);
		memory.run("other", "another-agent", "another body", now, now);
		const remove = { ...header, requestId: "remove", input: { changedBy: "agents-api" } };
		const result = domainCall(core, "agent.archiveAndRemove", remove);
		expect(result).toEqual({
			status: "removed",
			mode: "archive",
			rows: { agents: 1, memories: 1, "memory_history.archived": 1 },
		});
		expect(domainCall(core, "agent.archiveAndRemove", remove)).toEqual(result);
		expect(db.prepare("SELECT id FROM agents WHERE id=?").get(scope.agentId)).toBeNull();
		expect(db.prepare("SELECT id,visibility FROM memories WHERE id IN ('kept','other') ORDER BY id").all()).toEqual([
			{ id: "kept", visibility: "archived" },
			{ id: "other", visibility: "global" },
		]);
		expect(() => domainCall(core, "agent.ensureLegacyRegistration", registration)).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
	} finally {
		core.close();
	}
});

test("legacy archive resumes after reopening without repeating the audit or admitting purge early", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-archive-"));
	const path = join(dir, "signet.db");
	const options = { now, networkFilesystem: false };
	const remove = { ...header, requestId: "archive-resume-1", input: { changedBy: "fixture" } };
	const count = 4_097;
	try {
		const initial = open(path, options);
		try {
			domainCall(initial, "agent.ensureLegacyRegistration", {
				...header,
				actor: { kind: "scheduler" },
				requestId: "register-archive",
				input: {},
			});
			initial
				.connection()
				.prepare(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?2)
				INSERT INTO memories(id,agent_id,content,created_at,updated_at)
				SELECT 'archive-'||i,?1,'fixture',?3,?3 FROM batch`)
				.run(scope.agentId, count, now);
			expect(domainCall(initial, "agent.archiveAndRemove", remove).status).toBe("in_progress");
			expect(() =>
				domainCall(initial, "agent.purgeBegin", {
					...header,
					requestId: "early-purge",
					input: { jobId: "early-purge", removeRoster: true },
				}),
			).toThrow("retry agent remove to finish the archive first");
		} finally {
			initial.close();
		}
		const resumed = open(path, options);
		try {
			expect(domainCall(resumed, "agent.archiveAndRemove", remove).status).toBe("in_progress");
			let result = domainCall(resumed, "agent.archiveAndRemove", { ...remove, requestId: "archive-resume-2" });
			for (let step = 3; result.status === "in_progress" && step <= count; step++) {
				result = domainCall(resumed, "agent.archiveAndRemove", { ...remove, requestId: `archive-resume-${step}` });
			}
			expect(result).toEqual({
				status: "removed",
				mode: "archive",
				rows: { agents: 1, memories: count, "memory_history.archived": count },
			});
			const db = resumed.connection();
			expect(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE visibility='archived'").get()).toEqual({ n: count });
			expect(db.prepare("SELECT COUNT(*) AS n FROM memory_history WHERE event='archived'").get()).toEqual({ n: count });
		} finally {
			resumed.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function seedMemories(core: ReturnType<typeof open>, from: number, to: number) {
	core
		.connection()
		.prepare(`WITH RECURSIVE batch(i) AS (VALUES(?2) UNION ALL SELECT i+1 FROM batch WHERE i<?3)
			INSERT INTO memories(id,agent_id,content,created_at,updated_at)
			SELECT 'fixture-'||i,?1,'fixture',?4,?4 FROM batch WHERE i<=?3`)
		.run(scope.agentId, from, to, now);
}

function outgrowStatistics(core: ReturnType<typeof open>, count: number) {
	const db = core.connection();
	db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
	seedMemories(core, 1, 1);
	db.exec("ANALYZE");
	seedMemories(core, 2, count);
}

function rebuildSearchIndex(core: ReturnType<typeof open>) {
	const db = core.connection();
	for (let turn = 0; turn < 200 && hasPendingFtsAdmissionRepair(db, "memories_fts"); turn++)
		db.transaction(() => repairFtsAdmissionStepInTx(db, "memories_fts"))();
	expect(hasPendingFtsAdmissionRepair(db, "memories_fts")).toBe(false);
}

function indexedMemories(core: ReturnType<typeof open>) {
	const db = core.connection();
	return db
		.prepare<{ id: number; visibility: string }, []>(
			"SELECT id,visibility FROM fts_shard_keys WHERE base='memories_fts' AND retired_generation IS NULL ORDER BY id",
		)
		.all()
		.map(({ id, visibility }) => ({
			visibility,
			...db
				.prepare<{ n: number }, []>(
					`SELECT count(*) AS n FROM memories_fts__admission_${id} WHERE memories_fts__admission_${id} MATCH 'fixture'`,
				)
				.get(),
		}))
		.filter(({ n }) => n !== 0);
}

test("an archive with a search backlog leaves every memory indexed as archived", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	const count = 12_000;
	const archive = (turn: number) =>
		domainCall(core, "agent.archiveAndRemove", {
			...header,
			requestId: `archive-turn-${turn}`,
			input: { changedBy: "fixture" },
		});
	try {
		outgrowStatistics(core, 1);
		rebuildSearchIndex(core);
		core.connection().exec("ANALYZE");
		seedMemories(core, 2, count);
		expect(indexedMemories(core)).toEqual([{ visibility: "global", n: 1 }]);
		expect(archive(0).status).toBe("in_progress");
		rebuildSearchIndex(core);
		let result = archive(1);
		for (let turn = 2; result.status === "in_progress"; turn++) result = archive(turn);
		expect(result.rows).toEqual({ agents: 1, memories: count, "memory_history.archived": count });
		rebuildSearchIndex(core);
		expect(indexedMemories(core)).toEqual([{ visibility: "archived", n: count }]);
	} finally {
		core.close();
	}
}, 60_000);

test("a large archive finishes in full pages when planner statistics predate its rows", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	const count = 4_000;
	try {
		outgrowStatistics(core, count);
		let turns = 0;
		let result: ReturnType<typeof domainCall<"agent.archiveAndRemove">>;
		do {
			result = domainCall(core, "agent.archiveAndRemove", {
				...header,
				requestId: `archive-turn-${++turns}`,
				input: { changedBy: "fixture" },
			});
		} while (result.status === "in_progress");
		expect(result.rows).toEqual({ agents: 1, memories: count, "memory_history.archived": count });
		expect(turns).toBeLessThanOrEqual(Math.ceil(count / 128) + 1);
	} finally {
		core.close();
	}
}, 30_000);

test("a large purge finishes when planner statistics predate its rows", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	const count = 8_000;
	try {
		outgrowStatistics(core, count);
		expect(purgeToCompletion(core, 4_096, 400)?.rows).toMatchObject({ agents: 1, memories: count });
	} finally {
		core.close();
	}
}, 30_000);

function purgeToCompletion(core: ReturnType<typeof open>, limit = 16, turns = 30) {
	const jobId = "purge-fixture";
	let progress = domainCall(core, "agent.purgeBegin", {
		...header,
		requestId: "begin",
		input: { jobId, removeRoster: true },
	});
	for (let index = 0; index < turns && progress.phase !== "complete"; index++) {
		progress = domainCall(core, "agent.purgeNext", {
			...header,
			requestId: `fixture-page-${index}`,
			input: { jobId, generation: progress.generation, page: { limit, cursor: progress.cursor } },
		});
		if (progress.artifacts.length) {
			progress = domainCall(core, "agent.purgeFinish", {
				...header,
				requestId: `fixture-finish-${index}`,
				actor: { kind: "scheduler" },
				input: { jobId, generation: progress.generation, removedArtifacts: progress.artifacts.map(({ key }) => key) },
			});
		}
	}
	expect(progress.phase).toBe("complete");
	return domainCall(core, "agent.purgeStatus", {
		reader: { now, principal: { kind: "local" }, requestedReach: { kind: "all" }, projects: null },
		target: scope,
		input: { jobId },
	});
}

test("a permanently removed agent can be purged without recreating its roster", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('erase',?,'body',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		domainCall(core, "agent.archiveAndRemove", { ...header, input: { changedBy: "agents-api" } });
		purgeToCompletion(core);
		expect(db.prepare("SELECT id FROM memories WHERE id='erase'").get()).toBeNull();
		expect(db.prepare("SELECT id FROM agents WHERE id=?").get(scope.agentId)).toBeNull();
		expect(() =>
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now),
		).toThrow("agent_write_fenced");
	} finally {
		core.close();
	}
});

test("purging a reply removes its evidence but preserves the peer's thread and post", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('erase',?,'body',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO board_topics(slug,created_by_agent_id,created_at,updated_at) VALUES ('topic','board-peer',?1,?1)",
		).run(now);
		db.prepare(
			"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,post_count,created_at,updated_at,last_post_at) VALUES ('thread','topic','peer title','board-peer',2,?1,?1,?1)",
		).run(now);
		db.prepare(
			"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) VALUES ('root',1,'thread','board-peer','preserve',?2),('reply',2,'thread',?1,'erase',?2)",
		).run(scope.agentId, now);
		const posts = db.prepare("SELECT id,body FROM board_posts ORDER BY seq");
		purgeToCompletion(core);
		expect(posts.all()).toEqual([{ id: "root", body: "preserve" }]);
		expect(db.prepare("SELECT title,post_count FROM board_threads WHERE id='thread'").get()).toEqual({
			title: "peer title",
			post_count: 1,
		});
		expect(db.prepare("SELECT id FROM memories WHERE id='erase'").get()).toBeNull();
	} finally {
		core.close();
	}
});

test("purging an agent erases shared recall records without erasing the peer's memory or recall records", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const peer = "shared-peer";
		for (const agent of [scope.agentId, peer]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agent, now);
			db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1,?1,'fixture',?2,?2)").run(
				agent,
				now,
			);
			db.prepare(
				"INSERT INTO session_memories(id,session_key,agent_id,memory_id,source,final_score,rank,was_injected,created_at) VALUES (?1,'same-session',?1,?2,'fts',1,1,1,?3)",
			).run(agent, peer, now);
		}
		purgeToCompletion(core);
		expect(db.prepare("SELECT id FROM memories WHERE id IN (?,?)").all(scope.agentId, peer)).toEqual([{ id: peer }]);
		expect(
			db.prepare("SELECT agent_id,memory_id FROM session_memories WHERE session_key='same-session'").all(),
		).toEqual([{ agent_id: peer, memory_id: peer }]);
	} finally {
		core.close();
	}
});

test.each(["source_github_issue", "native_memory_summary"])("purge erases agent-owned %s projections only", (kind) => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		for (const agent of [scope.agentId, "peer"]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agent, now);
			db.prepare(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,source_id,session_id,session_token,project,captured_at,updated_at) VALUES (?1,'shared-path','hash',?2,'source','session','session','project',?3,?3)",
			).run(agent, kind, now);
		}
		expect(purgeToCompletion(core)?.rows).toMatchObject({ memory_artifacts: 1 });
		expect(db.prepare("SELECT agent_id,source_kind FROM memory_artifacts").all()).toEqual([
			{ agent_id: "peer", source_kind: kind },
		]);
	} finally {
		core.close();
	}
});

test.each([2_000, 10_000])("agent purge admits %d sessions and artifacts within the owner work budget", (count) => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		const batch = "WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?3)";
		db.prepare(`${batch}
			INSERT INTO session_transcripts(agent_id,session_key,content,created_at)
			SELECT ?1,'session-'||i,'fixture',?2 FROM batch`).run(scope.agentId, now, count);
		db.prepare(`${batch}
			INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,captured_at,updated_at)
			SELECT ?1,'file-'||i,'hash','compaction','session-'||i,'session-'||i,'token-'||i,?2,?2 FROM batch`).run(
			scope.agentId,
			now,
			count,
		);
		const started = performance.now();
		const progress = domainCall(core, "agent.purgeBegin", {
			...header,
			deadlineMs: 200,
			requestId: "bounded-admission",
			input: { jobId: "bounded-admission", removeRoster: true },
		});
		console.log(`Agent purge admission (${count} sessions): ${(performance.now() - started).toFixed(1)}ms`);
		expect(progress.phase).toBe("fenced");
	} finally {
		core.close();
	}
});

test("purge preflight compares managed import originals without scanning every pair", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		const seed = db.prepare(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<2000)
			INSERT INTO import_admission_ledger(key,agent_id,file_name,status,original_path,sha256,size_bytes,created_at,updated_at)
			SELECT ?1||i,?1,'fixture','imported',?1||'/file-'||i,'hash',1,?2,?2 FROM batch`);
		for (const agent of [scope.agentId, "peer"]) seed.run(agent, now);
		const request = {
			...header,
			deadlineMs: 200,
			requestId: "bounded-import-preflight",
			input: { jobId: "bounded-import-preflight", removeRoster: true },
		};
		db.prepare("UPDATE import_admission_ledger SET original_path=? WHERE key='peer2000'").run(
			`${scope.agentId}/file-2000`,
		);
		expect(() => domainCall(core, "agent.purgeBegin", request)).toThrow(
			expect.objectContaining({ code: "CONFLICT", message: expect.stringContaining("original is shared") }),
		);
		expect(db.prepare("SELECT archived_at FROM agents WHERE id=?").get(scope.agentId)).toEqual({ archived_at: null });
		db.prepare("UPDATE import_admission_ledger SET original_path='peer/file-2000' WHERE key='peer2000'").run();
		expect(domainCall(core, "agent.purgeBegin", request).phase).toBe("fenced");
	} finally {
		core.close();
	}
});

test("purging an agent retires its staged upload without requiring a transcript row", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('erase',?,'body',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256) VALUES ('upload',?,'fixture','local','fixture','codex','upload-only',?)",
		).run(scope.agentId, "a".repeat(64));
		const receipt = purgeToCompletion(core);
		expect(receipt?.rows).toHaveProperty("hook_transcript_uploads", 1);
		expect(db.prepare("SELECT id FROM hook_transcript_uploads WHERE id='upload'").get()).toBeNull();
		expect(db.prepare("SELECT id FROM memories WHERE id='erase'").get()).toBeNull();
	} finally {
		core.close();
	}
});

test("purge refuses a foreign credential dependency before fencing or erasing the agent", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('kept',?,'body',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,agent_id,parent_key_id) VALUES ('parent','parent','fixture','a',?2,?1,NULL),('child','child','fixture','b',?2,'peer','parent')",
		).run(scope.agentId, now);
		expect(() =>
			domainCall(core, "agent.purgeBegin", {
				...header,
				input: { jobId: "conflicting-purge", removeRoster: true },
			}),
		).toThrow(expect.objectContaining({ code: "CONFLICT" }));
		expect(db.prepare("SELECT id FROM memories WHERE id='kept'").get()).toEqual({ id: "kept" });
		expect(db.prepare("SELECT agent_id FROM agent_write_fence WHERE agent_id=?").get(scope.agentId)).toBeNull();
	} finally {
		core.close();
	}
});

test("purge refuses a foreign legacy graph relation before fencing or erasing the agent", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const peer = "graph-owner";
		for (const agent of [scope.agentId, peer]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agent, now);
			db.prepare("INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1,?1,'kept',?2,?2)").run(
				agent,
				now,
			);
			db.prepare(
				"INSERT INTO entities(id,agent_id,name,entity_type,created_at,updated_at) VALUES (?1,?1,?1,'concept',?2,?2)",
			).run(agent, now);
		}
		db.prepare(
			"INSERT INTO relations(id,source_entity_id,target_entity_id,agent_id,relation_type,created_at) VALUES ('foreign-edge',?1,?2,?2,'related_to',?3)",
		).run(scope.agentId, peer, now);
		expect(() =>
			domainCall(core, "agent.purgeBegin", {
				...header,
				requestId: "foreign-relation",
				input: { jobId: "foreign-relation", removeRoster: true },
			}),
		).toThrow(expect.objectContaining({ code: "CONFLICT" }));
		expect(db.prepare("SELECT archived_at FROM agents WHERE id=?").get(scope.agentId)).toEqual({ archived_at: null });
		expect(db.prepare("SELECT 1 FROM agent_purge_progress WHERE agent_id=?").get(scope.agentId)).toBeNull();
		expect(db.prepare("SELECT content FROM memories WHERE id=?").get(scope.agentId)).toEqual({ content: "kept" });
		db.prepare("DELETE FROM relations WHERE id='foreign-edge'").run();
		purgeToCompletion(core);
		expect(db.prepare("SELECT id FROM entities").all()).toEqual([{ id: peer }]);
	} finally {
		core.close();
	}
});

test.each([
	[
		"a shared managed import file",
		`INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state) VALUES ('own','import',?1,'fixture',1,'staging'),('other','import','peer','fixture',1,'staging');
		 INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,state)
		 VALUES ('own-file','own','own-source',?1,0,'fixture','shared/fixture','staging'),('other-file','other','peer-source','peer',0,'fixture','shared/fixture','staging')`,
		"managed import file is shared",
	],
	[
		"a cross-agent Dreaming pass",
		`INSERT INTO dreaming_passes(id,agent_id) VALUES ('shared-pass',?1);
		 INSERT INTO dreaming_pass_classification_epochs(pass_id,agent_id,epoch) VALUES ('shared-pass','peer',0)`,
		"Dreaming pass is shared",
	],
	[
		"a malformed capture",
		`INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,transcript,captured_at,created_at,updated_at)
		 VALUES ('capture',?1,'codex','session:','fixture',?2,?2,?2)`,
		"capture has no canonical session",
	],
] as const)("purge checks %s before any destructive progress", (_case, fixture, reason) => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(scope.agentId, now);
		db.prepare(
			"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('kept',?1,'evidence',?2,?2)",
		).run(scope.agentId, now);
		for (const statement of fixture.split(";"))
			if (statement.includes("?2")) db.prepare(statement).run(scope.agentId, now);
			else if (statement.includes("?1")) db.prepare(statement).run(scope.agentId);
			else db.prepare(statement).run();
		expect(() =>
			domainCall(core, "agent.purgeBegin", {
				...header,
				requestId: "preflight-conflict",
				input: { jobId: "preflight-conflict", removeRoster: true },
			}),
		).toThrow(expect.objectContaining({ code: "CONFLICT", message: expect.stringContaining(reason) }));
		expect(db.prepare("SELECT archived_at FROM agents WHERE id=?").get(scope.agentId)).toEqual({ archived_at: null });
		expect(db.prepare("SELECT 1 FROM agent_purge_progress WHERE agent_id=?").get(scope.agentId)).toBeNull();
		expect(db.prepare("SELECT content FROM memories WHERE id='kept'").get()).toEqual({ content: "evidence" });
	} finally {
		core.close();
	}
});

test("legacy purge reports every swept table in its sparse receipt", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		for (const sql of [
			"INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)",
			"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('erase',?1,'fixture',?2,?2)",
			"INSERT INTO documents(id,agent_id,source_type,created_at,updated_at) VALUES ('document',?1,'text',?2,?2)",
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,agent_id) VALUES ('key','prefix','fixture','digest',?2,?1)",
			"INSERT INTO session_context_epochs(session_key,agent_id,reason,created_at) VALUES ('fixture',?1,'compaction-complete',?2)",
			"INSERT INTO session_claims(agent_id,session_key,claimed_at,expires_at) VALUES (?1,'fixture',?2,?2)",
			"INSERT INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES ('entity','fixture',?1,'transcript',?2)",
			"INSERT INTO skill_invocations(id,agent_id,skill_name,source,latency_ms) VALUES ('skill',?1,?2,'agent',1)",
			"INSERT INTO embedding_usage(day,agent_id,source_kind,provider,requests,tokens) VALUES (substr(?2,1,10),?1,'recall','a',1,1),(substr(?2,1,10),?1,'recall','b',1,1)",
		])
			db.prepare(sql).run(scope.agentId, now);
		const receipt = purgeToCompletion(core);
		expect(receipt?.rows).toEqual({
			agents: 1,
			api_keys: 1,
			documents: 1,
			embedding_usage: 2,
			evidence_citations: 1,
			fts_shard_pending: 1,
			fts_shard_pending_rows: 1,
			memories: 1,
			"memory_history.purged": 1,
			session_claims: 1,
			session_context_epochs: 1,
			skill_invocations: 1,
		});
	} finally {
		core.close();
	}
});

test("the migration fences late inserts in every write family on the owner connection", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-write-fence-"));
	const path = join(dir, "core.db");
	const opts = { now, networkFilesystem: false };
	const fenced = scope.agentId;
	const peer = "other-agent";
	const statements = [
		["memory", "INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1||'-late',?1,'body',?2,?2)"],
		[
			"capture",
			"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,transcript,captured_at,created_at,updated_at) VALUES (?1||'-capture',?1,'codex','session','body',?2,?2,?2)",
		],
		[
			"transcript recovery file",
			"INSERT INTO transcript_recovery_files(agent_id,source_path,harness,size_bytes,mtime_ms,content_sha256,session_id,last_scanned_at) VALUES (?1,'fixture','codex',0,0,'digest','session',?2)",
		],
		[
			"transcript recovery frontier",
			"INSERT INTO transcript_recovery_frontiers(agent_id,harness,root_path,updated_at) VALUES (?1,'codex','fixture',?2)",
		],
		[
			"ontology entity",
			"INSERT INTO entities(id,agent_id,name,entity_type,created_at,updated_at) VALUES (?1||'-entity',?1,'Fixture','concept',?2,?2)",
		],
		[
			"ontology proposal",
			"INSERT INTO ontology_proposals(id,agent_id,operation,payload,created_at) VALUES (?1||'-proposal',?1,'create_entity','{}',?2)",
		],
		[
			"compaction epoch",
			"INSERT INTO session_context_epochs(session_key,agent_id,context_epoch,reason,created_at) VALUES ('session',?1,1,'compaction-complete',?2)",
		],
		[
			"embedding usage",
			"INSERT INTO embedding_usage(day,agent_id,source_kind,provider,requests,tokens) VALUES (substr(?2,1,10),?1,'recall','fixture',1,1)",
		],
		[
			"cross-agent sender",
			"INSERT INTO cross_agent_messages(id,from_agent_id,broadcast,message_type,content,delivery_path,delivery_status,created_at,expires_at) VALUES (?1||'-new-sender',?1,1,'info','fixture','local','delivered',?2,?2)",
		],
		[
			"cross-agent recipient",
			"INSERT INTO cross_agent_messages(id,from_agent_id,to_agent_id,message_type,content,delivery_path,delivery_status,created_at,expires_at) VALUES (?1||'-new-recipient','other-agent',?1,'info','fixture','local','delivered',?2,?2)",
		],
		[
			"cross-agent recipient session",
			"INSERT INTO cross_agent_messages(id,from_agent_id,to_session_agent_id,to_session_key,message_type,content,delivery_path,delivery_status,created_at,expires_at) VALUES (?1||'-new-session','other-agent',?1,'fixture','info','fixture','local','delivered',?2,?2)",
		],
		[
			"cross-agent receipt",
			"INSERT INTO cross_agent_message_receipts(message_id,agent_id,acknowledged_at) VALUES (?1||'-message',?1,?2)",
		],
		[
			"cross-agent wake",
			"INSERT INTO cross_agent_message_wakes(message_id,agent_id,session_key,harness,woken_at) VALUES (?1||'-message',?1,'session','codex',?2)",
		],
		[
			"credential issuance",
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,agent_id) VALUES (?1||'-key',?1||'-prefix','fixture','not-a-credential',?2,?1)",
		],
		[
			"new import job",
			"INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state,created_at) VALUES (?1||'-import','import',?1,'fixture',1,'staging',?2)",
		],
		[
			"new import original",
			"INSERT INTO import_admission_ledger(key,agent_id,file_name,status,original_path,sha256,size_bytes,created_at,updated_at) VALUES (?1||'-ledger',?1,'fixture','pending','fixture','digest',1,?2,?2)",
		],
		[
			"document",
			"INSERT INTO documents(id,agent_id,source_type,created_at,updated_at) VALUES (?1||'-document',?1,'text',?2,?2)",
		],
		[
			"board thread",
			"INSERT INTO board_threads(id,author_agent_id,topic_slug,title,created_at,updated_at,last_post_at) VALUES (?1||'-thread',?1,'topic','title',?2,?2,?2)",
		],
		[
			"board reply",
			"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) VALUES (?1||'-post',CASE ?1 WHEN 'other-agent' THEN 1 ELSE 2 END,?1||'-parent',?1,'post',?2)",
		],
		[
			"head",
			"INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at) VALUES (?1||'-revision',?1,1,'head','hash',1,'pass',0,'',?2)",
		],
		[
			"memory job",
			"INSERT INTO memory_jobs(id,memory_id,job_type,created_at,updated_at) VALUES (?1||'-job',?1||'-parent-memory','prospective_index',?2,?2)",
		],
	];
	try {
		migrate(path, { ...opts, targetVersion: 204 });
		const before = openConnection(path, { ...opts, repair: true });
		try {
			const db = before;
			db.prepare(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES ('old-purge','agent_purge','running',?,?)",
			).run(JSON.stringify({ agentId: fenced, runtimeId: "old-runtime" }), now);
			for (const id of [fenced, peer]) {
				db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(id, now);
				db.prepare(
					"INSERT INTO cross_agent_messages(id,from_agent_id,broadcast,message_type,content,delivery_path,delivery_status,created_at,expires_at) VALUES (?1||'-message','other-agent',1,'info','fixture','local','delivered',?2,?2)",
				).run(id, now);
				db.prepare(
					"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1||'-parent-memory',?1,'body',?2,?2)",
				).run(id, now);
				db.prepare(
					"INSERT INTO board_threads(id,author_agent_id,topic_slug,title,created_at,updated_at,last_post_at) VALUES (?1||'-parent',?1,'topic','title',?2,?2,?2)",
				).run(id, now);
			}
		} finally {
			before.close();
		}
		const upgraded = open(path, opts);
		try {
			const db = upgraded.connection();
			expect(db.prepare("SELECT status,error FROM org_jobs WHERE id='old-purge'").get()).toEqual({
				status: "incomplete",
				error: "purge_interrupted",
			});
			db.prepare(
				"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES (?,'job-fence',1,'fenced',?)",
			).run(fenced, now);
			const admitted: string[] = [];
			for (const [kind, sql] of statements) {
				if (kind === undefined || sql === undefined) throw new Error("missing fixture");
				const insert = db.prepare(sql);
				insert.run(peer, now);
				try {
					insert.run(fenced, now);
					admitted.push(kind);
				} catch (error) {
					expect(error).toBeInstanceOf(Error);
					expect(String(error)).toContain("agent_write_fenced");
				}
			}
			expect(admitted).toEqual([]);
		} finally {
			upgraded.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agent erasure removes pinned project memories one page at a time and preserves its peer", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const jobId = "agent-erasure-fixture";
		for (const id of [scope.agentId, "keeper"]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(id, now);
			for (const suffix of ["1", "2"]) {
				db.prepare(
					"INSERT INTO memories(id,agent_id,project,visibility,content,pinned,created_at,updated_at) VALUES (?1||?2,?1,'same-project','project','same content',1,?3,?3)",
				).run(id, suffix, now);
			}
		}
		domainCall(core, "agent.purgeBegin", {
			...header,
			requestId: "agent-erasure-start",
			input: { jobId, removeRoster: true },
		});
		const next = (step: number, cursor: string | null) =>
			domainCall(core, "agent.purgeNext", {
				...header,
				requestId: `agent-erasure-page-${step}`,
				input: { jobId, generation: 1, page: { limit: 1, cursor } },
			});
		let step = 1;
		let phase = next(step++, null);
		for (; step < 10 && phase.phase === "fenced"; ) phase = next(step++, phase.cursor);
		expect(phase).toMatchObject({ phase: "transcripts", cursor: null });
		expect(next(step++, null)).toMatchObject({ phase: "authoredEvidence", cursor: null });
		const first = next(step++, null);
		expect(first).toMatchObject({ phase: "authoredEvidence", cursor: `memory:${scope.agentId}1` });
		const rows = () => db.prepare("SELECT id FROM memories ORDER BY id").all();
		expect(rows()).toEqual([{ id: `${scope.agentId}2` }, { id: "keeper1" }, { id: "keeper2" }]);
		expect(next(step, first.cursor)).toMatchObject({ phase: "authoredEvidence", cursor: `memory:${scope.agentId}2` });
		expect(rows()).toEqual([{ id: "keeper1" }, { id: "keeper2" }]);
	} finally {
		core.close();
	}
});

test("a fenced purge acknowledges shared files independently before erasing the transcript page", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?,'fixture',?,?)").run(
			scope.agentId,
			now,
			now,
		);
		for (const key of ["s1", "s2", "s3", "s4"]) {
			db.prepare(
				"INSERT INTO session_transcripts(session_key,agent_id,content,created_at,harness) VALUES (?,?,'evidence',?,?)",
			).run(key, scope.agentId, now, key === "s3" ? "codex" : "claude-code");
		}
		const jobId = "batched-transcript-purge";
		domainCall(core, "agent.purgeBegin", { ...header, requestId: "admit-batch", input: { jobId, removeRoster: true } });
		const worker = { ...header, actor: { kind: "scheduler" as const } };
		const next = (requestId: string, cursor: string | null) =>
			domainCall(core, "agent.purgeNext", {
				...worker,
				requestId,
				input: { jobId, generation: 1, page: { limit: 3, cursor } },
			});
		let progress = next("first-batch", null);
		for (let i = 0; progress.phase === "fenced" && i < 40; i++) progress = next(`counts-${i}`, progress.cursor);
		const plan = next("plan-file", progress.cursor);
		expect(plan.artifacts).toMatchObject([
			{ kind: "transcript", path: "claude-code" },
			{ kind: "transcript", path: "codex" },
		]);
		expect(
			db
				.prepare("SELECT session_key FROM session_transcripts WHERE agent_id=? ORDER BY session_key")
				.all(scope.agentId),
		).toEqual([{ session_key: "s1" }, { session_key: "s2" }, { session_key: "s3" }, { session_key: "s4" }]);
		const finish = (requestId: string, removedArtifacts: string[]) =>
			domainCall(core, "agent.purgeFinish", {
				...worker,
				requestId,
				input: { jobId, generation: 1, removedArtifacts },
			});
		expect(() => finish("wrong-file", ["not-planned"])).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(() => finish("out-of-order-file", ["canonical:codex"])).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		const partial = finish("first-file-erased", ["canonical:claude-code"]);
		expect(next("recover-plan", partial.cursor).artifacts).toMatchObject([{ kind: "transcript", path: "codex" }]);
		expect(db.prepare("SELECT COUNT(*) AS n FROM session_transcripts WHERE agent_id=?").get(scope.agentId)).toEqual({
			n: 4,
		});
		finish("second-file-erased", ["canonical:codex"]);
		expect(
			db
				.prepare("SELECT session_key FROM session_transcripts WHERE agent_id=? ORDER BY session_key")
				.all(scope.agentId),
		).toEqual([{ session_key: "s4" }]);
	} finally {
		core.close();
	}
});

test("purge begin commits a fenced job before acknowledgement and reopen", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-purge-"));
	const path = join(dir, "core.db");
	const opts = { now, networkFilesystem: false };
	const jobId = "purge-fixture";
	try {
		const core = open(path, opts);
		try {
			core
				.connection()
				.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?,'fixture',?,?)")
				.run(scope.agentId, now, now);
			core
				.connection()
				.prepare(
					"INSERT INTO session_transcripts(session_key,agent_id,content,created_at) VALUES ('old-session',?,'evidence',?)",
				)
				.run(scope.agentId, now);
			core
				.connection()
				.prepare(
					"INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,hard,ended,phase) VALUES (?,'old-session',?,1,1,'files')",
				)
				.run(scope.agentId, now);
			const start = { ...header, requestId: "begin", input: { jobId, removeRoster: true } };
			const progress = domainCall(core, "agent.purgeBegin", start);
			expect(progress).toMatchObject({ jobId, phase: "fenced", generation: 1, cursor: null });
			expect(domainCall(core, "agent.purgeBegin", start)).toEqual(progress);
			const page = {
				...header,
				requestId: "transcripts",
				input: { jobId, generation: 1, page: { limit: 1, cursor: null } },
			};
			expect(domainCall(core, "agent.purgeNext", page)).toMatchObject({ phase: "transcripts", cursor: null });
			expect(domainCall(core, "agent.purgeNext", { ...page, requestId: "session" })).toMatchObject({
				phase: "transcripts",
				cursor: "old-session",
			});
			expect(() => domainCall(core, "agent.setArchived", { ...header, input: { archived: false } })).toThrow(
				expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
			);
		} finally {
			core.close();
		}
		const restarted = open(path, opts);
		try {
			const read = {
				reader: {
					now,
					principal: { kind: "local" as const },
					requestedReach: { kind: "all" as const },
					projects: null,
				},
				target: scope,
				input: { jobId },
			};
			const continuation = {
				...header,
				actor: { kind: "scheduler" as const },
				requestId: "continue-after-reopen",
				input: { jobId, generation: 1, page: { limit: 1, cursor: "old-session" } },
			};
			expect(() =>
				domainCall(restarted, "agent.purgeNext", {
					...continuation,
					requestId: "foreign-scheduler-purge",
					target: { kind: "agent", scope: { ...scope, agentId: "another-agent" } },
				}),
			).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
			expect(() =>
				domainCall(restarted, "agent.purgeBegin", {
					...header,
					actor: continuation.actor,
					requestId: "scheduler-cannot-admit",
					input: { jobId, removeRoster: true },
				}),
			).toThrow(expect.objectContaining({ code: "permission" }));
			expect(() =>
				domainCall(restarted, "agent.purgeNext", {
					...continuation,
					input: { ...continuation.input, page: { limit: 1, cursor: null } },
				}),
			).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
			expect(domainCall(restarted, "agent.purgeNext", continuation)).toMatchObject({
				jobId,
				phase: "transcripts",
				generation: 1,
				cursor: "old-session",
			});
			expect(domainCall(restarted, "agent.purgeStatus", read)).toEqual({
				jobId,
				phase: "transcripts",
				generation: 1,
				cursor: "old-session",
				error: null,
			});
			expect(
				domainCall(restarted, "agent.purgeStatus", { ...read, target: { ...scope, agentId: "another-agent" } }),
			).toBeNull();
			for (const narrowed of [{ project: "unrelated-project" }, { sessionKey: "old-session" }]) {
				expect(() =>
					domainCall(restarted, "agent.purgeStatus", { ...read, target: { ...scope, ...narrowed } }),
				).toThrow();
			}
			const fail = {
				...header,
				requestId: "fail",
				input: { jobId, generation: 1, reason: "transcript_purge_incomplete" },
			};
			expect(() =>
				domainCall(restarted, "agent.purgeFail", { ...fail, input: { ...fail.input, generation: 2 } }),
			).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
			const failed = domainCall(restarted, "agent.purgeFail", fail);
			expect(failed).toMatchObject({ phase: "failed", generation: 1, error: "transcript_purge_incomplete" });
			expect(domainCall(restarted, "agent.purgeFail", fail)).toEqual(failed);
			expect(domainCall(restarted, "agent.purgeStatus", read)).toMatchObject({
				phase: "failed",
				error: "transcript_purge_incomplete",
			});
			const retry = { ...header, requestId: "retry-failed", input: { jobId, removeRoster: true } };
			expect(() =>
				domainCall(restarted, "agent.purgeBegin", {
					...retry,
					requestId: "retry-changed-plan",
					input: { jobId, removeRoster: false },
				}),
			).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
			const reopened = domainCall(restarted, "agent.purgeBegin", retry);
			expect(reopened).toMatchObject({
				jobId,
				phase: "transcripts",
				generation: 2,
				cursor: "old-session",
				error: null,
			});
			expect(domainCall(restarted, "agent.purgeBegin", retry)).toEqual(reopened);
			expect(() =>
				domainCall(restarted, "agent.purgeNext", { ...continuation, requestId: "stale-generation" }),
			).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
			expect(domainCall(restarted, "agent.purgeStatus", read)).toMatchObject({ phase: "transcripts", generation: 2 });
		} finally {
			restarted.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a different unrestricted admin resumes the original purge after its creator leaves", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		db.exec(`UPDATE organization SET claimed_at='${now}',organization_agent_id='org-agent' WHERE id=1;
			INSERT INTO users(id,username,display_name,role,status) VALUES('creator','creator','Creator','admin','deactivated'),('other','other','Other','admin','active');
			INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('other-session','other','browser','fake','2027-01-01T00:00:00.000Z');`);
		db.prepare("INSERT INTO agents(id,name,archived_at,created_at,updated_at) VALUES (?1,?1,?2,?2,?2)").run(
			scope.agentId,
			now,
		);
		const jobId = "other-admin-purge";
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,created_by,params_json,progress_json) VALUES (?,'agent_purge','incomplete','creator',?,?)",
		).run(
			jobId,
			JSON.stringify({ agentId: scope.agentId, removeRoster: true }),
			JSON.stringify({ resumePhase: "transcripts" }),
		);
		db.prepare(
			"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,cursor,updated_at) VALUES (?,?,1,'failed','old-session',?)",
		).run(scope.agentId, jobId, now);
		const principal: IsolationPrincipal = {
			kind: "user",
			userId: "other",
			credential: { kind: "session", id: "other-session" },
			role: "admin",
			permissions: ["admin"],
			compliance: false,
			sessionId: "other-session",
			sourceKeyId: null,
			boundAgentId: null,
			allowedProjects: null,
		};
		expect(core.call("recovery.agentPurgeRetryPlan", { agentId: scope.agentId, now, principal })).toEqual({
			jobId,
			phase: "failed",
			removeRoster: true,
		});
		expect(
			domainCall(core, "agent.purgeBegin", {
				...header,
				requestId: "retry-other-admin",
				actor: { kind: "principal", principal },
				input: { jobId, removeRoster: true },
			}),
		).toMatchObject({ jobId, generation: 2, phase: "transcripts", cursor: "old-session" });
		expect(db.prepare("SELECT created_by FROM org_jobs WHERE id=?").get(jobId)).toEqual({ created_by: "creator" });
	} finally {
		core.close();
	}
});

test("agent purge drains its graph, including legacy unscoped relations", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		const peer = "graph-peer";
		db.prepare("INSERT INTO classifications(id,name) VALUES ('purge-classification','Purge fixture')").run();
		const scoped = {
			daily_reflections: "(id,agent_id,date) VALUES (?1||'-day',?1,substr(?2,1,10))",
			dreaming_attention: "(id,agent_id,kind,subject_ref) VALUES (?1||'-attention',?1,'review_due',substr(?2,1,10))",
			dreaming_classification_epoch: "(agent_id) VALUES (?1||substr(?2,1,0))",
			dreaming_passes: "(id,agent_id) VALUES (?1||'-pass',?1||substr(?2,1,0))",
			dreaming_evidence_consumption:
				"(agent_id,source_kind,source_id,source_captured_at,source_revision,delivered_offset,source_length,pass_id,updated_at) VALUES (?1,'memory','fixture',?2,'rev',1,1,?1||'-pass',?2)",
			dreaming_evidence_exclusions:
				"(agent_id,source_kind,source_id,reason,pass_id) VALUES (?1,'memory','fixture',?2,?1||'-pass')",
			dreaming_evidence_leases:
				"(agent_id,source_kind,source_id,pass_id,leased_at,expires_at) VALUES (?1,'memory',?1||'-memory',?1||'-pass',?2,?2)",
			dreaming_evidence_reviews:
				"(agent_id,source_kind,source_id,source_captured_at,source_revision,reason,pass_id) VALUES (?1,'memory','fixture',?2,'rev','fixture',?1||'-pass')",
			dreaming_history_nodes: "(agent_id,scope_key,level,idx,text) VALUES (?1,'fixture',0,0,?2)",
			dreaming_state: "(agent_id) VALUES (?1||substr(?2,1,0))",
			dreaming_tool_calls:
				"(id,agent_id,pass_id,sequence,tool_name,input_json,output_json,success,latency_ms) VALUES (?1||'-tool',?1,?1||'-pass',0,?2,'{}','{}',1,1)",
			session_claims: "(agent_id,session_key,claimed_at,expires_at) VALUES (?1,'fixture',?2,?2)",
			skill_invocations: "(id,agent_id,skill_name,source,latency_ms) VALUES (?1||'-skill',?1,?2,'agent',1)",
			summary_jobs: "(id,agent_id,harness,transcript,created_at) VALUES (?1||'-summary',?1,'codex','fixture',?2)",
			memory_artifact_tombstones:
				"(agent_id,session_token,removed_at,reason,removed_paths) VALUES (?1,'session',?2,'fixture','[]')",
			transcript_recovery_files:
				"(agent_id,source_path,harness,size_bytes,mtime_ms,content_sha256,session_id,last_scanned_at) VALUES (?1,'fixture','codex',0,0,'digest','session',?2)",
			transcript_recovery_frontiers: "(agent_id,harness,root_path,updated_at) VALUES (?1,'codex','fixture',?2)",
			vector_repair_checkpoints:
				"(agent_id,operation,checkpoint_id,phase,created_at,updated_at) VALUES (?1,'resync',?1||'-checkpoint','complete',?2,?2)",
			evidence_citations:
				"(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES ('entity',?1||'-entity',?1,'transcript',?2)",
			temporal_edges:
				"(id,agent_id,subject_type,subject_id,facet,start_at,created_at,updated_at) VALUES (?1||'-edge',?1,'memory',?1||'-orphan','observed',?2,?2,?2)",
		};
		for (const agentId of [scope.agentId, peer]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agentId, now);
			db.prepare(
				"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1||'-memory',?1,'fixture',?2,?2)",
			).run(agentId, now);
			for (const [table, values] of Object.entries(scoped)) {
				try {
					db.prepare(`INSERT INTO ${table} ${values}`).run(agentId, now);
				} catch (error) {
					throw new Error(`Seeding ${table}`, { cause: error });
				}
			}
			for (const sql of [
				"INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at) VALUES (?1||'-a','A','concept',?1,?2,?2),(?1||'-b','B','concept',?1,?2,?2)",
				"INSERT INTO entity_aliases(id,entity_id,agent_id,alias,canonical_alias,created_at,updated_at) VALUES (?1||'-alias',?1||'-a',?1,'alias','alias',?2,?2)",
				"INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,status,created_at,updated_at) VALUES (?1||'-aspect',?1||'-a',?1,'traits','traits','active',?2,?2)",
				"INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,created_at,updated_at) VALUES (?1||'-attribute',?1||'-aspect',?1,'attribute','sample','sample','active',?2,?2)",
				"INSERT INTO entity_dependencies(id,source_entity_id,target_entity_id,agent_id,dependency_type,reason,status,created_at,updated_at) VALUES (?1||'-edge',?1||'-a',?1||'-b',?1,'related_to','fixture','active',?2,?2)",
				"INSERT INTO epistemic_assertions(id,subject_entity_id,claim_attribute_id,agent_id,predicate,content,normalized_content,asserted_at,created_at,updated_at) VALUES (?1||'-assertion',?1||'-a',?1||'-attribute',?1,'claims','sample','sample',?2,?2,?2)",
				"INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,agent_id,created_at) VALUES (?1||'-rel',?1||'-a',?1||'-b','knows',NULL,?2)",
			])
				db.prepare(sql).run(agentId, now);
			db.prepare(
				"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id) VALUES ('agent',?1,?1,'purge-classification')",
			).run(agentId);
		}
		const tables = [
			"entities",
			"entity_aliases",
			"entity_aspects",
			"entity_attributes",
			"entity_dependencies",
			"epistemic_assertions",
			"relations",
		];
		const rows = (table: string, agentId: string) =>
			db.prepare(`SELECT * FROM ${table} WHERE id LIKE ? ORDER BY id`).all(`${agentId}-%`);
		const untouched = tables.map((table) => rows(table, peer));
		const scopedTables = [...Object.keys(scoped), "dreaming_pass_classification_epochs", "classification_assignments"];
		const scopedRows = (agent: string) =>
			scopedTables.map((table) => db.prepare(`SELECT * FROM ${table} WHERE agent_id=?`).all(agent));
		const scopedPeer = scopedRows(peer);
		expect(scopedPeer.map((items) => items.length)).toEqual(scopedTables.map(() => 1));
		expect(scopedRows(scope.agentId).map((items) => items.length)).toEqual(scopedTables.map(() => 1));
		const jobId = "graph-purge";
		domainCall(core, "agent.purgeBegin", { ...header, requestId: "graph-begin", input: { jobId, removeRoster: true } });
		const statusRequest = {
			reader: { now, principal: { kind: "local" as const }, requestedReach: { kind: "all" as const }, projects: null },
			target: scope,
			input: { jobId },
		};
		const page = (index: number, cursor: string | null) =>
			domainCall(core, "agent.purgeNext", {
				...header,
				requestId: `graph-page-${index}`,
				actor: { kind: "scheduler" },
				input: { jobId, generation: 1, page: { cursor, limit: 1 } },
			});
		const first = page(0, null);
		expect(first.phase).toBe("fenced");
		expect(page(0, null)).toEqual(first);
		expect(domainCall(core, "agent.purgeStatus", statusRequest)).not.toHaveProperty("rows");
		let progress = first;
		for (let index = 1; index < 70 && progress.phase !== "complete"; index++) {
			progress = page(index, progress.cursor);
			if (progress.artifacts.length !== 0) {
				expect(progress.artifacts).toEqual([
					{
						key: "generated_head:MEMORY.md",
						kind: "generatedHead",
						path: `agents/${scope.agentId}/MEMORY.md`,
					},
				]);
				domainCall(core, "agent.purgeFinish", {
					...header,
					requestId: "graph-no-head",
					actor: { kind: "scheduler" },
					input: { jobId, generation: 1, removedArtifacts: ["generated_head:MEMORY.md"] },
				});
			}
		}
		expect(progress.phase).toBe("complete");
		expect(domainCall(core, "agent.purgeStatus", statusRequest)).toHaveProperty("rows", {
			agents: 1,
			classification_assignments: 1,
			daily_reflections: 1,
			dreaming_attention: 1,
			dreaming_classification_epoch: 1,
			dreaming_evidence_consumption: 1,
			dreaming_evidence_exclusions: 1,
			dreaming_evidence_leases: 1,
			dreaming_evidence_reviews: 1,
			dreaming_history_nodes: 1,
			dreaming_pass_classification_epochs: 1,
			dreaming_passes: 1,
			dreaming_state: 1,
			dreaming_tool_calls: 1,
			entities: 2,
			entity_aliases: 1,
			entity_aspects: 1,
			entity_attributes: 1,
			entity_dependencies: 1,
			entity_dependency_history: 2,
			epistemic_assertions: 1,
			evidence_citations: 1,
			fts_shard_pending: 2,
			fts_shard_pending_rows: 3,
			memories: 1,
			memory_artifact_tombstones: 1,
			"memory_history.purged": 1,
			relations: 1,
			session_claims: 1,
			skill_invocations: 1,
			summary_jobs: 1,
			temporal_edges: 1,
			transcript_recovery_files: 1,
			transcript_recovery_frontiers: 1,
			vector_repair_checkpoints: 1,
		});
		expect(tables.map((table) => ({ table, remaining: rows(table, scope.agentId).length }))).toEqual(
			tables.map((table) => ({ table, remaining: 0 })),
		);
		expect(tables.map((table) => rows(table, peer))).toEqual(untouched);
		expect(scopedTables.filter((_, index) => scopedRows(scope.agentId)[index]?.length)).toEqual([]);
		expect(scopedRows(peer)).toEqual(scopedPeer);
	} finally {
		core.close();
	}
});
