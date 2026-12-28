import { expect, test } from "bun:test";
import { type DomainWriteHeader, type PurgeProgress, domainCall, open } from "@signet/core-binding";

const now = "2026-12-28T00:00:00.000Z";

test("agent purge drains FTS memberships and partition tables across pages while preserving peer search", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		for (const [agent, id] of [
			["victim", 501],
			["peer", 502],
		] as const) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agent, now);
			db.prepare(
				"INSERT INTO fts_shard_keys(id,base,generation,fingerprint,agent_id,visibility,row_count) VALUES (?1,'memories_fts',1,?2,?2,'global',2)",
			).run(id, agent);
			db.prepare(
				"INSERT INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES ('memories_fts',1,?)",
			).run(id);
			db.exec(`CREATE VIRTUAL TABLE memories_fts__admission_${id} USING fts5(content)`);
			for (const offset of [0, 1]) {
				db.prepare(`INSERT INTO memories_fts__admission_${id}(rowid,content) VALUES (?1,?2)`).run(
					id * 2 + offset,
					agent,
				);
				db.prepare(
					"INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES ('memories_fts',1,?,?)",
				).run(id * 2 + offset, id);
			}
			for (const rowid of [id + 100, 900]) {
				db.prepare(
					"INSERT INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,in_flight_jobs) VALUES ('memories_fts',?1,?2,?2,'global','[]')",
				).run(rowid, agent);
				db.prepare("INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) VALUES ('memories_fts',?)").run(rowid);
			}
		}
		const keys = () => db.prepare("SELECT * FROM fts_shard_keys WHERE id IN (501,502) ORDER BY id").all();
		const members = () =>
			db.prepare("SELECT * FROM fts_shard_members WHERE partition_id IN (501,502) ORDER BY rowid").all();
		const repairs = () =>
			db
				.prepare("SELECT * FROM fts_shard_repair_partitions WHERE partition_id IN (501,502) ORDER BY partition_id")
				.all();
		const shadow = (id: number) =>
			db
				.prepare("SELECT name FROM sqlite_schema WHERE name GLOB ? ORDER BY name")
				.all(`memories_fts__admission_${id}*`);
		const peerSearch = () =>
			db
				.prepare(
					"SELECT rowid,content FROM memories_fts__admission_502 WHERE memories_fts__admission_502 MATCH 'peer' ORDER BY rowid",
				)
				.all();
		const pending = (agent: string) =>
			db.prepare("SELECT * FROM fts_shard_pending_rows WHERE agent_id=? ORDER BY rowid").all(agent);
		const pendingSummary = (agent: string) => db.prepare("SELECT * FROM fts_shard_pending WHERE agent_id=?").all(agent);
		const remainingDirty = () =>
			db.prepare("SELECT rowid FROM fts_shard_dirty WHERE base='memories_fts' ORDER BY rowid").all();
		const peerPending = [pending("peer"), pendingSummary("peer")];
		expect(peerPending.map((rows) => rows.length)).toEqual([2, 1]);
		expect([pending("victim").length, pendingSummary("victim").length]).toEqual([2, 1]);
		expect(remainingDirty()).toEqual([{ rowid: 601 }, { rowid: 602 }, { rowid: 900 }]);
		const peer = [keys().slice(1), members().slice(2), repairs().slice(1), shadow(502), peerSearch()];
		expect(peer.map((result) => result.length)).toEqual([1, 2, 1, 6, 2]);
		expect(shadow(501)).toHaveLength(6);
		const header: DomainWriteHeader = {
			now,
			deadlineMs: 5000,
			requestId: "fts-begin",
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope: { agentId: "victim", project: null, compartmentId: null, sessionKey: null } },
		};
		const jobId = "fts-partition";
		domainCall(core, "agent.purgeBegin", { ...header, input: { jobId, removeRoster: true } });
		let cursor: string | null = null;
		let reachedArtifacts = false;
		for (let step = 0; step < 20 && !reachedArtifacts; step++) {
			const membershipBefore = members().length;
			const progress: PurgeProgress = domainCall(core, "agent.purgeNext", {
				...header,
				requestId: `fts-page-${step}`,
				actor: { kind: "scheduler" },
				input: { jobId, generation: 1, page: { cursor, limit: 1 } },
			});
			expect(membershipBefore - members().length).toBeLessThanOrEqual(1);
			cursor = progress.cursor;
			reachedArtifacts = progress.phase === "artifacts";
		}
		expect(reachedArtifacts).toBe(true);
		expect(shadow(501)).toEqual([]);
		expect([keys(), members(), repairs(), shadow(502), peerSearch()]).toEqual(peer);
		expect([pending("victim"), pendingSummary("victim")]).toEqual([[], []]);
		expect([pending("peer"), pendingSummary("peer")]).toEqual(peerPending);
		expect(remainingDirty()).toEqual([{ rowid: 602 }, { rowid: 900 }]);
	} finally {
		core.close();
	}
});
