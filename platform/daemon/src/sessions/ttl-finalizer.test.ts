import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearContinuity, getState, initContinuity, recordPrompt } from "./continuity-state";
import { closeDbAccessor, getDbAccessor } from "../db/owner/accessor";
import { initTestDbAccessor } from "../runtime/testing/db-owner-fixture";
import { upsertSessionTranscript } from "../transcripts/store/session-transcripts";
import { createTtlEvictionHandler } from "./ttl-finalizer";

describe("TTL eviction finalizer (#902)", () => {
	let dir = "";

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	async function setup(): Promise<void> {
		dir = mkdtempSync(join(tmpdir(), "signet-ttl-finalizer-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		await initTestDbAccessor(join(dir, "memory", "memories.db"));
	}

	it("writes a ttl_expired checkpoint from residual continuity state", async () => {
		await setup();
		const sessionKey = "ttl-checkpoint-sess";
		initContinuity(sessionKey, "hermes", "test-project");
		recordPrompt(sessionKey, "query-a", "prompt-a");
		const handler = createTtlEvictionHandler({
			accessor: getDbAccessor(),
			maxCheckpointsPerSession: 50,
		});
		expect(getState(sessionKey)).toBeDefined();

		const outcome = await handler({
			sessionKey,
			agentId: "default",
			runtimePath: "plugin",
			claimedAt: new Date().toISOString(),
		});

		expect(outcome).toBe("skipped");
		const row = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT trigger, session_key FROM session_checkpoints WHERE session_key = ? ORDER BY created_at DESC LIMIT 1",
					)
					.get(sessionKey) as { trigger: string; session_key: string } | undefined,
		);
		expect(row?.trigger).toBe("ttl_expired");
		expect(row?.session_key).toBe(sessionKey);
		clearContinuity(sessionKey);
	});

	it("preserves the bound speaker on TTL checkpoints", async () => {
		await setup();
		const sessionKey = "ttl-bound-speaker";
		upsertSessionTranscript(sessionKey, `User: ${"x".repeat(600)}`, "plugin", null, "default");
		await getDbAccessor().withWriteTxAsync((db) => {
			db.prepare("UPDATE session_transcripts SET speaker_user_id = ? WHERE session_key = ? AND agent_id = ?").run(
				"usr_bound",
				sessionKey,
				"default",
			);
		});
		initContinuity(sessionKey, "hermes", "test-project");
		recordPrompt(sessionKey, "query", "prompt");
		try {
			await createTtlEvictionHandler({ accessor: getDbAccessor(), maxCheckpointsPerSession: 50 })({
				sessionKey,
				agentId: "default",
				runtimePath: "plugin",
				claimedAt: new Date().toISOString(),
			});
			expect(
				await getDbAccessor().withReadDbAsync((db) =>
					db
						.prepare("SELECT author_user_id FROM session_checkpoints WHERE session_key = ? AND agent_id = ?")
						.get(sessionKey, "default"),
				),
			).toEqual({ author_user_id: "usr_bound" });
		} finally {
			clearContinuity(sessionKey);
		}
	});

	it("marks a retained transcript complete and deduplicates repeated TTL finalization", async () => {
		await setup();
		const transcript = `User: ${"x".repeat(600)}`;
		upsertSessionTranscript("ttl-transcript", transcript, "plugin", null, "agent-a");
		const handler = createTtlEvictionHandler({
			accessor: getDbAccessor(),
			maxCheckpointsPerSession: 50,
		});
		const info = {
			sessionKey: "ttl-transcript",
			agentId: "agent-a",
			runtimePath: "plugin" as const,
			claimedAt: new Date().toISOString(),
		};

		expect(await handler(info)).toBe("finalized");
		expect(await handler(info)).toBe("finalized");
		const row = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare("SELECT completed_at, content_hash FROM session_transcripts WHERE session_key = ? AND agent_id = ?")
					.get("ttl-transcript", "agent-a") as { completed_at: string | null; content_hash: string | null } | undefined,
		);
		expect(row?.completed_at).toBeTruthy();
		expect(row?.content_hash).toBeTruthy();
	});

	it("skips when there is no retained transcript", async () => {
		await setup();
		const handler = createTtlEvictionHandler({
			accessor: getDbAccessor(),
			maxCheckpointsPerSession: 50,
		});

		expect(
			await handler({
				sessionKey: "ttl-empty-sess",
				agentId: "default",
				runtimePath: "plugin",
				claimedAt: new Date().toISOString(),
			}),
		).toBe("skipped");
	});
});
