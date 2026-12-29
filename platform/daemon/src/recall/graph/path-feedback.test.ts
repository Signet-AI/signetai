import { localAllReadScope } from "@signet/core";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";

import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";
import type { Connection as Database } from "@signet/core-binding";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_DIR = join(tmpdir(), `signet-path-feedback-test-${Date.now()}`);
const previousPath = process.env.SIGNET_PATH;
process.env.SIGNET_PATH = TEST_DIR;

const { closeDbAccessor, getDbAccessor } = await import("../../db/owner/accessor");
const { recordPathFeedback } = await import("./path-feedback");
type WriteDb = import("../../db/owner/accessor").WriteDb;

function ensureDir(path: string): void {
	mkdirSync(path, { recursive: true });
}

async function setupDb(): Promise<Database> {
	await closeDbAccessor();
	const dbPath = join(TEST_DIR, "data.db");
	await initTestDbAccessor(dbPath);
	const { dbOwnerQuery, ownerStatement } = await import("../../db/owner/runtime");
	await dbOwnerQuery(ownerStatement("SELECT 1 AS ready", [], "get"), {
		operation: "test.feedback.ready",
		lane: "read",
	});
	return createMigrationDb(dbPath, { readonly: true });
}

function seedGraph(db: WriteDb): void {
	const ts = new Date().toISOString();
	db.prepare(
		`INSERT INTO memories
		 (id, agent_id, memory_kind, type, content, confidence, importance, created_at, updated_at, updated_by, vector_clock, is_deleted)
		 VALUES (?, 'default', 'episodic', 'fact', ?, 1.0, 0.5, ?, ?, 'test', '{}', 0)`,
	).run("mem-a", "A memory", ts, ts);
	db.prepare(
		`INSERT INTO entities
		 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
		 VALUES (?, ?, ?, 'project', 'default', 1, ?, ?)`,
	).run("ent-a", "Entity A", "entity a", ts, ts);
	db.prepare(
		`INSERT INTO entities
		 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
		 VALUES (?, ?, ?, 'project', 'default', 1, ?, ?)`,
	).run("ent-b", "Entity B", "entity b", ts, ts);
	db.prepare(
		`INSERT INTO entity_aspects
		 (id, entity_id, agent_id, name, canonical_name, weight, created_at, updated_at)
		 VALUES (?, ?, 'default', 'timeline', 'timeline', 0.5, ?, ?)`,
	).run("asp-a", "ent-a", ts, ts);
	db.prepare(
		`INSERT INTO entity_attributes
		 (id, aspect_id, agent_id, memory_id, kind, content, normalized_content, confidence, importance, status, created_at, updated_at)
		 VALUES (?, ?, 'default', ?, 'attribute', 'x', 'x', 1, 0.8, 'active', ?, ?)`,
	).run("attr-a", "asp-a", "mem-a", ts, ts);
	db.prepare(
		`INSERT INTO entity_dependencies
		 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, confidence, reason, created_at, updated_at)
		 VALUES (?, ?, ?, 'default', 'related_to', 0.5, 0.7, 'single-memory', ?, ?)`,
	).run("dep-a", "ent-a", "ent-b", ts, ts);
	db.prepare(
		`INSERT INTO session_memories
		 (id, session_key, agent_id, memory_id, source, effective_score, final_score, rank, was_injected, fts_hit_count, created_at, path_json)
		 VALUES (?, ?, 'default', ?, 'ka_traversal', 0.8, 0.8, 0, 1, 0, ?, ?)`,
	).run(
		"sm-a",
		"sess-a",
		"mem-a",
		ts,
		JSON.stringify({
			entity_ids: ["ent-a", "ent-b"],
			aspect_ids: ["asp-a"],
			dependency_ids: ["dep-a"],
		}),
	);
}

function seedSessionMemory(
	db: WriteDb,
	sessionKey: string,
	memoryId: string,
	pathJson: string | null = null,
	agentId = "default",
): void {
	const ts = new Date().toISOString();
	db.prepare(
		`INSERT INTO session_memories
		 (id, session_key, agent_id, memory_id, source, effective_score, final_score, rank, was_injected, fts_hit_count, created_at, path_json)
		 VALUES (?, ?, ?, ?, 'ka_traversal', 0.8, 0.8, 0, 1, 0, ?, ?)`,
	).run(`sm-${sessionKey}-${memoryId}-${agentId}`, sessionKey, agentId, memoryId, ts, pathJson);
}

let db: Database;

beforeEach(async () => {
	await closeDbAccessor();
	process.env.SIGNET_PATH = TEST_DIR;
	if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
	ensureDir(TEST_DIR);
	db = await setupDb();
	await getDbAccessor().withWriteTxAsync((writeDb) => seedGraph(writeDb));
});

afterEach(async () => {
	db.close();
	await closeDbAccessor();
	if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

afterAll(async () => {
	if (previousPath === undefined) delete process.env.SIGNET_PATH;
	else process.env.SIGNET_PATH = previousPath;
});

describe("recordPathFeedback", () => {
	it("writes event/stats and propagates aspect + dependency updates", async () => {
		await getDbAccessor().withWriteTxAsync((writeDb) =>
			writeDb.exec(
				"INSERT INTO users(id,username,display_name,role) VALUES('feedback-user','feedback-user','Feedback User','member')",
			),
		);
		const result = await recordPathFeedback(getDbAccessor(), {
			author: { userId: "feedback-user", credential: "session:feedback-user" },
			sessionKey: "sess-a",
			scope: { agentId: "default", project: null, readScope: localAllReadScope({ kind: "own", agentId: "default" }) },
			ratings: { "mem-a": 1 },
			rewards: { "mem-a": { forward_citation: 1 } },
		});

		expect(result.accepted).toBe(1);
		expect(result.propagated).toBe(1);

		const event = db
			.prepare("SELECT rating, reward_forward FROM path_feedback_events WHERE memory_id = ?")
			.get("mem-a") as { rating: number; reward_forward: number } | undefined;
		expect(event).toBeDefined();
		expect(event?.rating).toBe(1);
		expect(event?.reward_forward).toBe(1);

		const stats = db.prepare("SELECT sample_count, positive_count FROM path_feedback_stats LIMIT 1").get() as
			| { sample_count: number; positive_count: number }
			| undefined;
		expect(stats?.sample_count).toBe(1);
		expect(stats?.positive_count).toBe(1);

		const aspect = db.prepare("SELECT weight FROM entity_aspects WHERE id = 'asp-a'").get() as
			| { weight: number }
			| undefined;
		expect(aspect?.weight).toBeGreaterThan(0.5);

		const dep = db
			.prepare(
				"SELECT strength, reason, proposal_id, source_kind, source_id FROM entity_dependencies WHERE id = 'dep-a'",
			)
			.get() as
			| {
					strength: number;
					reason: string;
					proposal_id: string | null;
					source_kind: string | null;
					source_id: string | null;
			  }
			| undefined;
		expect(dep?.strength).toBeGreaterThan(0.5);
		expect(dep?.reason).toBe("pattern-matched");
		expect(dep?.source_kind).toBe("memory");
		expect(dep?.source_id).toBe("mem-a");
		expect(typeof dep?.proposal_id).toBe("string");
		const proposal = db
			.prepare("SELECT operation, status, created_by, evidence FROM ontology_proposals WHERE id = ?")
			.get(dep?.proposal_id) as { operation: string; status: string; created_by: string; evidence: string } | undefined;
		expect(proposal).toMatchObject({ operation: "update_link", status: "applied", created_by: "path-feedback" });
		expect(db.prepare("SELECT author_user_id FROM ontology_proposals WHERE id=?").get(dep?.proposal_id)).toEqual({
			author_user_id: "feedback-user",
		});
		expect(proposal?.evidence).toContain('"memory_id":"mem-a"');

		const hist = db
			.prepare(
				`SELECT event, changed_by, metadata
				 FROM entity_dependency_history
				 WHERE dependency_id = 'dep-a'
				   AND event = 'updated'
				 ORDER BY rowid DESC
				 LIMIT 1`,
			)
			.get() as { event: string; changed_by: string; metadata: string | null } | undefined;
		expect(hist?.event).toBe("updated");
		expect(hist?.changed_by).toBe("db-trigger");
		expect(hist?.metadata).toContain("trg_entity_dependencies_audit_update");
	});

	it("skips IDs that do not belong to the rated session", async () => {
		const result = await recordPathFeedback(getDbAccessor(), {
			author: { userId: null, credential: "local" },
			sessionKey: "sess-a",
			scope: { agentId: "default", project: null, readScope: localAllReadScope({ kind: "own", agentId: "default" }) },
			ratings: { ghost: 1 },
			paths: {
				ghost: {
					entity_ids: ["ent-a", "ent-b"],
					aspect_ids: ["asp-a"],
					dependency_ids: ["dep-a"],
				},
			},
		});

		expect(result.accepted).toBe(0);
		expect(result.propagated).toBe(0);

		const events = db.prepare("SELECT COUNT(*) AS cnt FROM path_feedback_events WHERE memory_id = 'ghost'").get() as
			| { cnt: number }
			| undefined;
		expect(events?.cnt).toBe(0);
	});

	it("skips IDs recorded for a different agent with same session key", async () => {
		await getDbAccessor().withWriteTxAsync((writeDb) =>
			seedSessionMemory(writeDb, "sess-shared", "mem-a", null, "agent-b"),
		);

		const result = await recordPathFeedback(getDbAccessor(), {
			author: { userId: null, credential: "local" },
			sessionKey: "sess-shared",
			scope: { agentId: "agent-a", project: null, readScope: localAllReadScope({ kind: "own", agentId: "default" }) },
			ratings: { "mem-a": 1 },
			paths: {
				"mem-a": {
					entity_ids: ["ent-a"],
					aspect_ids: ["asp-a"],
					dependency_ids: ["dep-a"],
				},
			},
		});

		expect(result.accepted).toBe(0);
		expect(result.propagated).toBe(0);
	});

	it("assigns a default reason when positive feedback hits NULL reason", async () => {
		const ts = new Date().toISOString();
		await getDbAccessor().withWriteTxAsync((writeDb) =>
			writeDb
				.prepare(
					`INSERT INTO entity_dependencies
			 (id, source_entity_id, target_entity_id, agent_id, dependency_type, strength, confidence, reason, created_at, updated_at)
			 VALUES ('dep-null', 'ent-a', 'ent-b', 'default', 'depends_on', 0.4, 0.4, NULL, ?, ?)`,
				)
				.run(ts, ts),
		);

		const result = await recordPathFeedback(getDbAccessor(), {
			author: { userId: null, credential: "local" },
			sessionKey: "sess-a",
			scope: { agentId: "default", project: null, readScope: localAllReadScope({ kind: "own", agentId: "default" }) },
			ratings: { "mem-a": 1 },
			paths: {
				"mem-a": {
					entity_ids: ["ent-a", "ent-b"],
					aspect_ids: [],
					dependency_ids: ["dep-null"],
				},
			},
		});
		expect(result.accepted).toBe(1);
		expect(result.propagated).toBe(1);

		const dep = db.prepare("SELECT reason, confidence FROM entity_dependencies WHERE id = 'dep-null'").get() as
			| { reason: string | null; confidence: number }
			| undefined;
		expect(dep?.reason).toBe("single-memory");
		expect(dep?.confidence).toBeGreaterThanOrEqual(0.7);
	});

	it("promotes co-occurrence edge after repeated sessions", async () => {
		await getDbAccessor().withWriteTxAsync((writeDb) =>
			writeDb.prepare("UPDATE entity_dependency_history SET created_at='2000-01-01' WHERE dependency_id='dep-a'").run(),
		);
		for (const key of ["sess-co-1", "sess-co-2", "sess-co-3"]) {
			await getDbAccessor().withWriteTxAsync((writeDb) => seedSessionMemory(writeDb, key, "mem-a"));
			await recordPathFeedback(getDbAccessor(), {
				author: { userId: null, credential: "local" },
				sessionKey: key,
				scope: { agentId: "default", project: null, readScope: localAllReadScope({ kind: "own", agentId: "default" }) },
				ratings: { "mem-a": 1 },
				paths: {
					"mem-a": {
						entity_ids: ["ent-a", "ent-b"],
						aspect_ids: [],
						dependency_ids: [],
					},
				},
			});
		}

		const forward = db
			.prepare(
				`SELECT reason, confidence, proposal_id, source_kind, source_id
				 FROM entity_dependencies
				 WHERE source_entity_id = 'ent-a'
				   AND target_entity_id = 'ent-b'
				   AND dependency_type = 'related_to'
				 ORDER BY updated_at DESC
				 LIMIT 1`,
			)
			.get() as
			| {
					reason: string;
					confidence: number;
					proposal_id: string | null;
					source_kind: string | null;
					source_id: string | null;
			  }
			| undefined;
		expect(forward).toBeDefined();
		expect(forward?.reason).toBe("pattern-matched");
		expect(forward?.confidence).toBeGreaterThanOrEqual(0.5);
		expect(forward?.source_kind).toBe("memory");
		expect(forward?.source_id).toBe("mem-a");
		expect(typeof forward?.proposal_id).toBe("string");

		const forwardHist = db
			.prepare(
				`SELECT event, changed_by, metadata
				 FROM entity_dependency_history
				 WHERE source_entity_id = 'ent-a'
				   AND target_entity_id = 'ent-b'
				   AND event = 'updated'
				 ORDER BY rowid DESC
				 LIMIT 1`,
			)
			.get() as { event: string; changed_by: string; metadata: string | null } | undefined;
		expect(forwardHist?.event).toBe("updated");
		expect(forwardHist?.changed_by).toBe("db-trigger");
		expect(forwardHist?.metadata).toContain("trg_entity_dependencies_audit_update");

		const reverse = db
			.prepare(
				`SELECT reason, confidence, proposal_id, source_kind, source_id
				 FROM entity_dependencies
				 WHERE source_entity_id = 'ent-b'
				   AND target_entity_id = 'ent-a'
				   AND dependency_type = 'related_to'
				 ORDER BY updated_at DESC
				 LIMIT 1`,
			)
			.get() as
			| {
					reason: string;
					confidence: number;
					proposal_id: string | null;
					source_kind: string | null;
					source_id: string | null;
			  }
			| undefined;
		expect(reverse).toBeDefined();
		expect(reverse?.reason).toBe("pattern-matched");
		expect(reverse?.confidence).toBeGreaterThanOrEqual(0.5);
		expect(reverse?.source_kind).toBe("memory");
		expect(reverse?.source_id).toBe("mem-a");
		expect(typeof reverse?.proposal_id).toBe("string");
		const reverseProposal = db
			.prepare("SELECT operation, status, created_by, evidence FROM ontology_proposals WHERE id = ?")
			.get(reverse?.proposal_id) as
			| { operation: string; status: string; created_by: string; evidence: string }
			| undefined;
		expect(reverseProposal).toMatchObject({ operation: "create_link", status: "applied", created_by: "path-feedback" });
		expect(reverseProposal?.evidence).toContain('"memory_id":"mem-a"');
		const reverseHistory = db
			.prepare(
				"SELECT event,changed_by,metadata FROM entity_dependency_history WHERE source_entity_id='ent-b' AND target_entity_id='ent-a' AND event='created'",
			)
			.get();
		expect(reverseHistory).toMatchObject({
			event: "created",
			changed_by: "db-trigger",
			metadata: expect.stringContaining("trg_entity_dependencies_audit_insert"),
		});
	});
});
