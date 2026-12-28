import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { type CaptureLease, openConnection } from "@signet/core-binding";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { type CaptureJobRef, recordSkillInvocations, reportSkillInvocation } from "./skill-invocations";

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

describe("reportSkillInvocation", () => {
	it("keeps timers responsive while an invocation waits for a writer lock", async () => {
		seedAgent(db, "locked-agent");
		db.exec("BEGIN IMMEDIATE");
		let ticked = false;
		const timer = setTimeout(() => {
			ticked = true;
			db.exec("ROLLBACK");
		}, 50);
		let error: unknown;
		try {
			await reportSkillInvocation({
				skillName: "web-search",
				agentId: "locked-agent",
				source: "agent",
				latencyMs: 0,
				success: true,
			});
		} catch (err) {
			error = err;
		} finally {
			clearTimeout(timer);
			if (!ticked) db.exec("ROLLBACK");
		}
		expect(ticked).toBe(true);
		expect(error).toBeUndefined();
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE agent_id = 'locked-agent'").get()).toEqual({
			n: 1,
		});
	});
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

	it("does not inflate use_count on a deduped re-insert (idempotent harness re-scan)", async () => {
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
		await reportSkillInvocation(base);
		await reportSkillInvocation(base);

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
		await reportSkillInvocation({ ...base, toolUseId: "tool-use-2" });

		const metaAfter = db.prepare("SELECT use_count FROM skill_meta WHERE agent_id = ?").get("agent-scan") as
			| { use_count: number }
			| undefined;
		expect(metaAfter?.use_count).toBe(2);
	});

	it.each(["sess-alias", "session:sess-alias"])(
		"deduplicates existing %s rows across report and scan identities",
		async (legacySession) => {
			seedSkill(db, { id: "alias-skill", name: "web-search", agentId: "alias-agent" });
			const record = {
				skillName: "web-search",
				agentId: "alias-agent",
				source: "agent" as const,
				latencyMs: 0,
				success: true,
				harness: "claude-code",
				sessionId: "session:sess-alias",
				toolUseId: "alias-tool",
			};
			expect(await reportSkillInvocation(record)).toBe("inserted");
			db.prepare("UPDATE skill_invocations SET session_id = ? WHERE agent_id = 'alias-agent'").run(legacySession);
			expect(await recordSkillInvocations([{ ...record, sessionId: "sess-alias", origin: "scan" }])).toBe(0);
			expect(await reportSkillInvocation({ ...record, sessionId: "sess-alias" })).toBe("duplicate");
			expect(await reportSkillInvocation(record)).toBe("duplicate");
			expect(db.prepare("SELECT use_count FROM skill_meta WHERE agent_id = 'alias-agent'").get()).toEqual({
				use_count: 1,
			});
			expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE agent_id = 'alias-agent'").get()).toEqual({
				n: 1,
			});
		},
	);

	it("deduplicates harness invocations per agent", async () => {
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
		await reportSkillInvocation({ ...base, agentId: "agent-one" });
		await reportSkillInvocation({ ...base, agentId: "agent-two" });

		const invCount = (
			db
				.prepare("SELECT COUNT(*) AS cnt FROM skill_invocations WHERE session_id = ? AND tool_use_id = ?")
				.get("sess-shared", "tool-use-shared") as { cnt: number }
		).cnt;
		expect(invCount).toBe(2);
	});
	it("keeps the latest last_used_at when an older invocation arrives later", async () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-scan" });
		const base = {
			skillName: "web-search",
			agentId: "agent-scan",
			source: "agent" as const,
			latencyMs: 0,
			success: true,
			harness: "claude-code",
		};

		await reportSkillInvocation({
			...base,
			sessionId: "sess-b",
			toolUseId: "tool-b",
			createdAt: "2026-01-01T10:05:00Z",
		});
		await reportSkillInvocation({
			...base,
			sessionId: "sess-a",
			toolUseId: "tool-a",
			createdAt: "2026-01-01T09:10:00.000Z",
		});

		expect(db.prepare("SELECT use_count, last_used_at FROM skill_meta WHERE agent_id = ?").get("agent-scan")).toEqual({
			use_count: 2,
			last_used_at: "2026-01-01T10:05:00Z",
		});
	});

	it("records nothing for an agent removed before the write", async () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-gone" });
		db.prepare("DELETE FROM agents WHERE id = ?").run("agent-gone");

		await reportSkillInvocation({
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
	it("rejects a replaced snapshot while preserving the job lifecycle", async () => {
		seedAgent(db, "snapshot-agent");
		const token = crypto.randomUUID();
		db.prepare(
			`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_id, transcript, source_identity, source_sha256, source_size_bytes, source_mtime_ms, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at, lifecycle_token)
			 VALUES ('snapshot-job', 'snapshot-agent', 'claude-code', 'snapshot-session', '', 'snapshot', 'old', 10, 20, datetime('now'), 'not_requested', 'processing', 1, 5, datetime('now'), datetime('now'), ?)`,
		).run(token);
		const record = {
			skillName: "web-search",
			agentId: "snapshot-agent",
			source: "agent" as const,
			latencyMs: 0,
			success: true,
			captureJob: {
				id: "snapshot-job",
				lifecycleToken: token,
				sourceSha256: "old",
				sourceSizeBytes: 10,
				sourceMtimeMs: 20,
			},
		};
		expect(await recordSkillInvocations([record])).toBe(1);
		for (const update of [
			"source_sha256 = 'new'",
			"source_sha256 = 'old', source_size_bytes = 11",
			"source_size_bytes = 10, source_mtime_ms = 21",
		]) {
			db.exec(`UPDATE transcript_capture_jobs SET ${update} WHERE id = 'snapshot-job'`);
			expect(await recordSkillInvocations([record])).toBe(0);
		}
		expect(db.prepare("SELECT COUNT(*) AS n FROM skill_invocations WHERE agent_id = 'snapshot-agent'").get()).toEqual({
			n: 1,
		});
	});

	it("keeps a scan across updates but rejects same-millisecond job recreation", async () => {
		seedSkill(db, { id: "skill-ws", name: "web-search", agentId: "agent-reborn" });
		const insertJob = db.prepare(
			`INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_key, session_id, transcript, source_identity, source_sha256, captured_at, summary_status, status, attempts, max_attempts, created_at, updated_at, lifecycle_token)
			 VALUES ('tcj_same', 'agent-reborn', 'claude-code', 'sess-reborn', 'sess-reborn', '', 'session:sess-reborn', 'sha', ?1, 'not_requested', 'processing', 1, 5, ?1, ?1, ?2)`,
		);
		const oldJob = {
			id: "tcj_same",
			createdAt: "2026-04-10T10:00:00.000Z",
			lifecycleToken: crypto.randomUUID(),
			sourceSha256: "sha",
			sourceSizeBytes: null,
			sourceMtimeMs: null,
		};
		const newJob = {
			id: "tcj_same",
			createdAt: oldJob.createdAt,
			lifecycleToken: crypto.randomUUID(),
			sourceSha256: "sha",
			sourceSizeBytes: null,
			sourceMtimeMs: null,
		};
		const record = (toolUseId: string, captureJob: CaptureJobRef): Promise<number> =>
			recordSkillInvocations([
				{
					skillName: "web-search",
					agentId: "agent-reborn",
					source: "agent",
					latencyMs: 0,
					success: true,
					harness: "claude-code",
					sessionId: "sess-reborn",
					toolUseId,
					captureJob,
				},
			]);

		insertJob.run(oldJob.createdAt, oldJob.lifecycleToken);
		expect(await record("tool-first", oldJob)).toBe(1);

		db.prepare(
			"UPDATE transcript_capture_jobs SET status = 'pending', ended_at = NULL, updated_at = '2026-04-10T10:00:02.000Z' WHERE id = 'tcj_same'",
		).run();
		expect(await record("tool-after-newer-upload", oldJob)).toBe(1);

		db.prepare("DELETE FROM transcript_capture_jobs WHERE id = 'tcj_same'").run();
		insertJob.run(newJob.createdAt, newJob.lifecycleToken);
		expect(await record("tool-stale", oldJob)).toBe(0);
		expect(await record("tool-new", newJob)).toBe(1);
		db.prepare("UPDATE transcript_capture_jobs SET status='pending' WHERE id=?").run(newJob.id);
		const owner = await getDbOwner();
		const scope = { agentId: "agent-reborn", project: null, sessionKey: "sess-reborn", compartmentId: null };
		const target = { kind: "agent", scope } as const;
		const now = "2026-04-10T10:00:10.000Z";
		const deadlineMs = 5_000;
		const grant = await owner.submit<CaptureLease | null>(
			{
				kind: "domain",
				ownerKind: "transcript_capture_transition",
				command: {
					op: "capture.lease",
					payload: {
						requestId: "skill-lease",
						now,
						deadlineMs,
						target,
						actor: { kind: "scheduler" },
						input: { lease: { token: "skill-lease", expiresAt: "2026-04-10T10:10:10.000Z" } },
					},
				},
			},
			{ lane: "write", operation: "test.capture.lease", deadlineMs },
		).result;
		if (!grant) throw new Error("expected replacement capture lease");
		const complete = (lifecycleToken: string) =>
			owner.submit<number>(
				{
					kind: "domain",
					ownerKind: "transcript_capture_transition",
					command: {
						op: "capture.finish",
						payload: {
							requestId: `skill-settle:${lifecycleToken}`,
							now,
							deadlineMs,
							target,
							actor: {
								kind: "continuation",
								continuation: { kind: "capture", lifecycleToken, lease: grant.lease, source: grant.source },
							},
							input: {
								outcome: {
									auditPath: null,
									sourceFormat: "claude-code",
									sourceSha256: "sha",
									sourceSizeBytes: null,
									sourceMtimeMs: null,
								},
							},
						},
					},
				},
				{ lane: "write", operation: "test.capture.complete", deadlineMs },
			).result;
		await expect(complete(oldJob.lifecycleToken)).rejects.toMatchObject({ code: "AUTHORITY_CHANGED" });
		expect(db.prepare("SELECT status FROM transcript_capture_jobs WHERE id = 'tcj_same'").get()).toEqual({
			status: "processing",
		});
		await complete(newJob.lifecycleToken);
		expect(db.prepare("SELECT status FROM transcript_capture_jobs WHERE id = 'tcj_same'").get()).toEqual({
			status: "completed",
		});

		expect(
			db
				.prepare("SELECT tool_use_id FROM skill_invocations WHERE agent_id = ? ORDER BY tool_use_id")
				.all("agent-reborn"),
		).toEqual([{ tool_use_id: "tool-after-newer-upload" }, { tool_use_id: "tool-first" }, { tool_use_id: "tool-new" }]);
	});
});
