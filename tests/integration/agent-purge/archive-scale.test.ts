import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { personalDaemon } from "../org-mode/conversion-support";
import { request, success } from "../org-mode/http";

test("archiving a large agent moves all of its rows without moving peer data", async () => {
	const daemon = await personalDaemon();
	const agentId = "large-archive";
	const peer = "archive-peer";
	const count = 20_001;
	const path = join(daemon.workspace, "data", "signet.db");
	try {
		for (const name of [agentId, peer]) {
			success(await request(daemon.origin, "/api/agents", {}, "POST", { name }), "create");
		}
		await daemon.stop();
		const seed = new Database(path);
		try {
			for (const [agent, size] of [
				[agentId, count],
				[peer, 1],
			] as const) {
				seed
					.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?2)
					INSERT INTO memories(id,agent_id,content,created_at,updated_at)
					SELECT ?1||'-memory-'||i,?1,'Archive fixture '||i,datetime('now'),datetime('now') FROM batch`)
					.run(agent, size);
				seed
					.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?2)
					INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at)
					SELECT ?1||'-entity-'||i,?1,'Entity '||i,'entity '||i,'concept',datetime('now'),datetime('now') FROM batch`)
					.run(agent, size);
			}
			seed
				.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?2)
				INSERT INTO session_transcripts(agent_id,session_key,content,created_at,harness)
				SELECT ?1,'session-'||i,'Transcript fixture',datetime('now'),'codex' FROM batch`)
				.run(agentId, count);
		} finally {
			seed.close();
		}
		await daemon.start();
		const result = await request(daemon.origin, `/api/agents/${agentId}`, {}, "DELETE");
		expect(result.status, JSON.stringify(result.body)).toBe(200);
		expect(result.body).toMatchObject({
			purged: false,
			mode: "archive",
			rows: { memories: count, entities: count, agents: 1 },
		});
		await daemon.stop();
		const read = new Database(path, { readonly: true });
		try {
			expect(
				read.query("SELECT COUNT(*) AS n FROM memories WHERE agent_id=? AND visibility='archived'").get(agentId),
			).toEqual({ n: count });
			expect(
				read.query("SELECT COUNT(*) AS n FROM entities WHERE agent_id=? AND status='archived'").get(agentId),
			).toEqual({ n: count });
			expect(read.query("SELECT COUNT(*) AS n FROM memory_history WHERE event='archived'").get()).toEqual({ n: count });
			expect(
				read.query("SELECT COUNT(*) AS n FROM memories WHERE agent_id=? AND visibility IS NOT 'archived'").get(peer),
			).toEqual({ n: 1 });
			expect(read.query("SELECT COUNT(*) AS n FROM entities WHERE agent_id=? AND status='active'").get(peer)).toEqual({
				n: 1,
			});
		} finally {
			read.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 90_000);
