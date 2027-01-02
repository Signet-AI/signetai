import { expect, test } from "bun:test";
import { domainCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const expired = "2020-01-01T00:00:00.000Z";

test("tombstone retention reconciles hot memory and hint indexes before completing a full page", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.core("shards.fts_prepare_writer", {});
		const seed = (id: string, agent: string, deleted: number, time: string) => {
			db.prepare(`INSERT INTO memories(id,content,agent_id,is_deleted,deleted_at,created_at,updated_at)
				VALUES (?1,?1,?2,?3,?4,?4,?4)`).run(id, agent, deleted, time);
			db.prepare("INSERT INTO memory_hints(id,memory_id,agent_id,hint) VALUES (?1,?1,?2,?1)").run(id, agent);
			db.core("shards.fts_synchronize", {});
		};
		for (let i = 0; i < 101; i++) seed(`expired-${i}`, "default", 1, expired);
		seed("peer", "peer", 0, now);
		const members = () => db.prepare("SELECT base,count(*) n FROM fts_shard_members GROUP BY base ORDER BY base").all();
		expect(members()).toEqual([
			{ base: "memories_fts", n: 102 },
			{ base: "memory_hints_fts", n: 102 },
		]);
		expect(
			domainCall(handle, "memory.retentionPage", {
				now,
				requestId: "retain-indexed-tombstones",
				deadlineMs: 5000,
				actor: { kind: "scheduler" },
				target: { kind: "workspace" },
				input: { phase: "tombstones", cutoff: now, page: { limit: 200, cursor: null } },
			}),
		).toMatchObject({ progress: { changed: 101, complete: true }, tombstonesPurged: 101 });
		expect(db.prepare("SELECT id,agent_id FROM memory_hints").all()).toEqual([{ id: "peer", agent_id: "peer" }]);
		expect(members()).toEqual([
			{ base: "memories_fts", n: 1 },
			{ base: "memory_hints_fts", n: 1 },
		]);
		expect(db.prepare("SELECT base,rowid FROM fts_shard_dirty").all()).toEqual([]);
	} finally {
		handle.close();
	}
});
