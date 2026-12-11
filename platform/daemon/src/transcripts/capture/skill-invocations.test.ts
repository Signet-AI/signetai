import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { openConnection } from "@signet/core-binding";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDbAccessor } from "../../db/owner/accessor";
import { recordSkillInvocation } from "./skill-invocations";

function seedAgent(db: Database, agentId: string): void {
	db.prepare(
		"INSERT OR IGNORE INTO agents (id, name, created_at, updated_at) VALUES (?, ?, datetime('now'), datetime('now'))",
	).run(agentId, agentId);
}

function seedSkill(db: Database, input: { id: string; name: string; agentId: string }): void {
	seedAgent(db, input.agentId);
	db.prepare(
		`INSERT INTO entities
		 (id, name, canonical_name, entity_type, agent_id, mentions, created_at, updated_at)
		 VALUES (?, ?, ?, 'skill', ?, 0, datetime('now'), datetime('now'))`,
	).run(input.id, input.name, input.name.toLowerCase(), input.agentId);

	db.prepare(
		`INSERT INTO skill_meta
		 (entity_id, agent_id, source, installed_at, fs_path)
		 VALUES (?, ?, 'signet', datetime('now'), ?)`,
	).run(input.id, input.agentId, `/tmp/skills/${input.name}/SKILL.md`);
}

describe("recordSkillInvocation", () => {
	let db: Database;
	let path: string;

	beforeEach(async () => {
		path = join(tmpdir(), `signet-skill-invocations-${crypto.randomUUID()}.db`);
		const epoch = await initTestDbAccessor(path);
		db = openConnection(path, {
			networkFilesystem: false,
			lock: "external",
			joinEpoch: epoch,
			now: new Date().toISOString(),
		});
	});

	afterEach(async () => {
		db.close();
		await closeDbAccessor();
		rmSync(path, { force: true });
	});

	it("does not inflate use_count on a deduped re-insert (idempotent harness re-scan)", () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-scan" });

		const base = {
			skillName: "web-search",
			agentId: "agent-scan",
			source: "agent" as const,
			latencyMs: 10,
			success: true,
			harness: "claude-code",
			sessionId: "sess-abc",
			toolUseId: "tool-use-1",
		};
		recordSkillInvocation(base);
		recordSkillInvocation(base);

		const invCount = (
			db
				.prepare(
					"SELECT COUNT(*) AS cnt FROM skill_invocations WHERE skill_name = ? AND agent_id = ? AND tool_use_id = ?",
				)
				.get("web-search", "agent-scan", "tool-use-1") as { cnt: number }
		).cnt;
		expect(invCount).toBe(1);

		const meta = db.prepare("SELECT use_count FROM skill_meta WHERE agent_id = ?").get("agent-scan") as
			| { use_count: number }
			| undefined;
		expect(meta?.use_count).toBe(1);
		recordSkillInvocation({ ...base, toolUseId: "tool-use-2" });

		const metaAfter = db.prepare("SELECT use_count FROM skill_meta WHERE agent_id = ?").get("agent-scan") as
			| { use_count: number }
			| undefined;
		expect(metaAfter?.use_count).toBe(2);
	});

	it("deduplicates harness invocations per agent", () => {
		const base = {
			skillName: "web-search",
			source: "agent" as const,
			latencyMs: 10,
			success: true,
			harness: "claude-code",
			sessionId: "sess-shared",
			toolUseId: "tool-use-shared",
		};

		seedAgent(db, "agent-one");
		seedAgent(db, "agent-two");
		recordSkillInvocation({ ...base, agentId: "agent-one" });
		recordSkillInvocation({ ...base, agentId: "agent-two" });

		const invCount = (
			db
				.prepare("SELECT COUNT(*) AS cnt FROM skill_invocations WHERE session_id = ? AND tool_use_id = ?")
				.get("sess-shared", "tool-use-shared") as { cnt: number }
		).cnt;
		expect(invCount).toBe(2);
	});
	it("keeps the latest last_used_at when an older invocation arrives later", () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-scan" });
		const base = {
			skillName: "web-search",
			agentId: "agent-scan",
			source: "agent" as const,
			latencyMs: 0,
			success: true,
			harness: "claude-code",
		};

		recordSkillInvocation({ ...base, sessionId: "sess-b", toolUseId: "tool-b", createdAt: "2026-01-01T10:05:00Z" });
		recordSkillInvocation({ ...base, sessionId: "sess-a", toolUseId: "tool-a", createdAt: "2026-01-01T09:10:00.000Z" });

		expect(db.prepare("SELECT use_count, last_used_at FROM skill_meta WHERE agent_id = ?").get("agent-scan")).toEqual({
			use_count: 2,
			last_used_at: "2026-01-01T10:05:00Z",
		});
	});

	it("records nothing for an agent removed before the write", () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-gone" });
		db.prepare("DELETE FROM agents WHERE id = ?").run("agent-gone");

		recordSkillInvocation({
			skillName: "web-search",
			agentId: "agent-gone",
			source: "agent",
			latencyMs: 0,
			success: true,
			harness: "claude-code",
			sessionId: "sess-gone",
			toolUseId: "tool-gone",
			args: "secret query",
			cwd: "/repo",
		});

		expect(db.prepare("SELECT COUNT(*) AS cnt FROM skill_invocations WHERE agent_id = ?").get("agent-gone")).toEqual({
			cnt: 0,
		});
		expect(db.prepare("SELECT use_count FROM skill_meta WHERE agent_id = ?").get("agent-gone")).toEqual({
			use_count: 0,
		});
	});
	it("records nothing from a capture job removed while its agent was purged and registered again", () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-reborn" });
		const insertJob = db.prepare(
			`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at)
			 VALUES (?, 'agent-reborn', 'claude-code', 'sess-reborn', 'sess-reborn', '', ?, 'sha', datetime('now'), 'not_requested', 'processing', 1, 5, datetime('now'), datetime('now'))`,
		);
		insertJob.run("tcj_live", "source:tcj_live");
		const record = (toolUseId: string, captureJobId: string) =>
			recordSkillInvocation({
				skillName: "web-search",
				agentId: "agent-reborn",
				source: "agent",
				latencyMs: 0,
				success: true,
				harness: "claude-code",
				sessionId: "sess-reborn",
				toolUseId,
				captureJobId,
			});

		expect(record("tool-live", "tcj_live")).toBe(true);
		expect(record("tool-purged", "tcj_purged")).toBe(false);

		expect(db.prepare("SELECT tool_use_id FROM skill_invocations WHERE agent_id = ?").all("agent-reborn")).toEqual([
			{ tool_use_id: "tool-live" },
		]);
	});
});
