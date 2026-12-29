import { expect, test } from "bun:test";
import { type DomainWriteHeader, type PurgeProgress, domainCall, open } from "@signet/core-binding";

const now = "2026-12-28T00:00:00.000Z";

test("agent purge retires legacy rowid vectors and empty admission partitions without touching a peer", () => {
	const core = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = core.connection();
		for (const agent of ["victim", "peer"]) {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agent, now);
			db.prepare(
				"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?1||'-embedding',?1||'-hash',zeroblob(3072),768,'memory',?1||'-memory','fact',?2,?1)",
			).run(agent, now);
			db.prepare(
				"INSERT INTO vector_shard_keys(projection,generation,fingerprint,agent_id,visibility,in_flight_jobs) VALUES ('vec_embeddings',1,?1,?1,'global','[]')",
			).run(agent);
			db.prepare(
				"INSERT INTO vector_shard_repair_partitions(projection,generation,partition_id) SELECT projection,generation,id FROM vector_shard_keys WHERE agent_id=?",
			).run(agent);
		}
		db.exec("INSERT INTO vec_embeddings(rowid,embedding) SELECT rowid,vector FROM embeddings");
		const keys = () => db.prepare("SELECT * FROM vector_shard_keys ORDER BY id").all();
		const repairs = () => db.prepare("SELECT * FROM vector_shard_repair_partitions ORDER BY partition_id").all();
		const vectors = () => db.prepare("SELECT rowid,embedding FROM vec_embeddings ORDER BY rowid").all();
		const peers = [keys(), repairs(), vectors()].map((items) => {
			expect(items).toHaveLength(2);
			return items.slice(1);
		});
		const header: DomainWriteHeader = {
			now,
			deadlineMs: 5000,
			requestId: "vector-begin",
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope: { agentId: "victim", project: null, compartmentId: null, sessionKey: null } },
		};
		const jobId = "vector-partition";
		domainCall(core, "agent.purgeBegin", { ...header, input: { jobId, removeRoster: true } });
		let cursor: string | null = null;
		let reachedArtifacts = false;
		for (let step = 0; step < 20 && !reachedArtifacts; step++) {
			const progress: PurgeProgress = domainCall(core, "agent.purgeNext", {
				...header,
				requestId: `vector-page-${step}`,
				actor: { kind: "scheduler" },
				input: { jobId, generation: 1, page: { cursor, limit: 1 } },
			});
			cursor = progress.cursor;
			reachedArtifacts = progress.phase === "artifacts";
		}
		expect(reachedArtifacts).toBe(true);
		expect([keys(), repairs(), vectors()]).toEqual(peers);
	} finally {
		core.close();
	}
});
