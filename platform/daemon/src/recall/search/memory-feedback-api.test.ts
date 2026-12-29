import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Hono } from "hono";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";

let app: Hono;
let agentsDir = "";
let originalSignetPath: string | undefined;

function resetDbFiles(): void {
	for (const file of readdirSync(join(agentsDir, "memory"))) {
		if (file.startsWith("memories.db")) rmSync(join(agentsDir, "memory", file), { force: true });
	}
}

function seedSessionMemory(args: { id: string; sessionKey: string; memoryId: string; archived?: boolean }): void {
	const now = new Date().toISOString();
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO memories (id, agent_id, visibility, content, created_at, updated_at)
			 VALUES (?, 'default', ?, 'Feedback fixture', ?, ?)`,
		).run(args.memoryId, args.archived ? "archived" : "global", now, now);
		db.prepare(
			`INSERT INTO session_memories
			 (id, session_key, memory_id, source, effective_score, final_score, rank, was_injected, fts_hit_count, created_at, path_json)
			 VALUES (?, ?, ?, 'ka_traversal', 0.8, 0.8, 0, 1, 0, ?, NULL)`,
		).run(args.id, args.sessionKey, args.memoryId, now);
	});
}

describe("memory feedback API", () => {
	beforeAll(async () => {
		originalSignetPath = process.env.SIGNET_PATH;
		agentsDir = mkdtempSync(join(tmpdir(), "signet-daemon-feedback-api-"));
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		writeFileSync(
			join(agentsDir, "agent.yaml"),
			`memory:
  pipelineV2:
    enabled: false
    shadowMode: false
    allowUpdateDelete: true
`,
		);
		process.env.SIGNET_PATH = agentsDir;

		const daemon = await import("../../daemon");
		app = daemon.app;
	});

	beforeEach(async () => {
		await closeDbAccessor();
		resetDbFiles();
		await initDbAccessor(join(agentsDir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
	});

	afterAll(async () => {
		await closeDbAccessor();
		if (originalSignetPath === undefined) {
			delete process.env.SIGNET_PATH;
		} else {
			process.env.SIGNET_PATH = originalSignetPath;
		}
		rmSync(agentsDir, { recursive: true, force: true });
	});

	it.each([
		["returns recorded total and accepted subset for mixed feedback ids", "missing"],
		["does not propagate feedback for a memory that is no longer visible", "archived"],
		["accepts a recorded rating after forget", "forgotten"],
		["accepts a recorded rating after supersede", "superseded"],
	])("%s", async (_, disposition) => {
		const archived = disposition === "archived";
		seedSessionMemory({
			id: "sm-feedback-1",
			sessionKey: "sess-feedback",
			memoryId: "mem-feedback-1",
		});
		if (archived) {
			seedSessionMemory({
				id: "sm-feedback-archived",
				sessionKey: "sess-feedback",
				memoryId: "mem-feedback-missing",
				archived: true,
			});
		}
		if (disposition === "forgotten" || disposition === "superseded") {
			await getDbAccessor().withWriteTxAsync((db) => {
				if (disposition === "forgotten") {
					db.prepare("UPDATE memories SET is_deleted=1 WHERE id=?").run("mem-feedback-1");
				} else {
					db.prepare("UPDATE memories SET superseded_by=? WHERE id=?").run("successor", "mem-feedback-1");
				}
			});
		}

		const res = await app.request("http://localhost/api/memory/feedback", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				sessionKey: "sess-feedback",
				feedback: {
					"mem-feedback-1": 1,
					"mem-feedback-missing": -1,
				},
				paths: {
					"mem-feedback-1": {
						entity_ids: ["ent-a"],
					},
					"mem-feedback-missing": {
						entity_ids: ["ent-b"],
					},
				},
			}),
		});
		const json = (await res.json()) as {
			ok?: boolean;
			recorded?: number;
			accepted?: number;
			rejected?: number;
			propagated?: number;
			fallback?: boolean;
			acceptanceRule?: string;
		};

		expect(res.status).toBe(200);
		expect(json.ok).toBe(true);
		expect(json.recorded).toBe(2);
		expect(json.accepted).toBe(1);
		expect(json.rejected).toBe(1);
		expect(json.propagated).toBe(1);
		expect(json.acceptanceRule).toContain("recorded for this session");
		expect(json.fallback).toBeUndefined();
		await getDbAccessor().withReadDbAsync((db) => {
			expect(db.prepare("SELECT memory_id FROM path_feedback_events ORDER BY memory_id").all()).toEqual([
				{ memory_id: "mem-feedback-1" },
			]);
			expect(
				db.prepare("SELECT memory_id, agent_feedback_count FROM session_memories ORDER BY memory_id").all(),
			).toEqual([
				{ memory_id: "mem-feedback-1", agent_feedback_count: 1 },
				...(archived ? [{ memory_id: "mem-feedback-missing", agent_feedback_count: 0 }] : []),
			]);
		});
	});
});
