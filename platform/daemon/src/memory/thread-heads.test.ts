import { openConnection } from "@signet/core-binding";
import { describe, expect, it } from "bun:test";
import { deriveThreadKey, deriveThreadLabel, summarizeThreadContent, upsertThreadHead } from "./thread-heads";

const now = "2026-03-25T11:00:00.000Z";

describe("thread-heads", () => {
	it("uses project+source scope when source_ref equals session_key", () => {
		const key = deriveThreadKey({
			project: "/tmp/proj",
			sourceRef: "sess-1",
			sessionKey: "sess-1",
			harness: "test",
		});
		expect(key).toBe("project:/tmp/proj|source:sess-1|harness:test");
	});

	it("keeps full project path in labels to avoid basename collisions", () => {
		const label = deriveThreadLabel({
			project: "/mnt/work/client/proj",
			sourceRef: "sess-1",
			sessionKey: "sess-1",
			harness: "test",
		});
		expect(label).toBe("project:/mnt/work/client/proj#source:sess-1#harness:test");
	});

	it("upserts newer thread head state and ignores older writes", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now });
		try {
			const persist = (nodeId: string, content: string, latestAt: string, sessionKey: string, sourceType: string) =>
				db
					.transaction(() => {
						const seed = {
							agentId: "default",
							nodeId,
							content,
							latestAt,
							project: "/tmp/proj",
							sessionKey,
							sourceType,
							sourceRef: "lane-a",
							harness: "test",
						};
						db.prepare(`INSERT INTO session_summaries(id, agent_id, kind, content, project, session_key, source_type, source_ref, harness, earliest_at, latest_at, created_at)
						VALUES (?,?,'session',?,?,?,?,?,?,?,?,?)`).run(
							seed.nodeId,
							seed.agentId,
							seed.content,
							seed.project,
							seed.sessionKey,
							seed.sourceType,
							seed.sourceRef,
							seed.harness,
							latestAt,
							latestAt,
							now,
						);
						upsertThreadHead(db, seed);
					})
					.immediate();
			persist("node-1", "first sample", "2026-03-25T10:00:00.000Z", "sess-1", "summary");
			persist("node-old", "old sample", "2026-03-25T09:00:00.000Z", "sess-0", "summary");
			persist("node-2", "new sample that should win", now, "sess-2", "compaction");
			const row = db
				.prepare<{ node_id: string; latest_at: string; source_type: string; sample: string }>(
					"SELECT node_id, latest_at, sample, source_type FROM memory_thread_heads WHERE agent_id=? AND thread_key=?",
				)
				.get("default", "project:/tmp/proj|source:lane-a|harness:test");
			expect(row?.node_id).toBe("node-2");
			expect(row?.latest_at).toBe(now);
			expect(row?.source_type).toBe("compaction");
			expect(row?.sample).toContain("new sample");
		} finally {
			db.close();
		}
	});

	it("summarizes long content deterministically", () => {
		const sample = summarizeThreadContent("a".repeat(400), 40);
		expect(sample.length).toBe(40);
		expect(sample.endsWith("...")).toBe(true);
	});
});
