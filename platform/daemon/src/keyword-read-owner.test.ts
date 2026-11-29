import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadScope } from "@signet/core";
import { getSyncDbAccessor } from "../legacy-sync/db-accessor-sync";
import { initDbAccessor, closeDbAccessor } from "./db-accessor";
import { getDbOwner } from "./db-owner-runtime";
import { repairFtsAdmissionThroughOwner } from "./embedding-projection";

test("one bounded owner request merges admitted keyword shards without hidden BM25 work", async () => {
	const ws = mkdtempSync(join(tmpdir(), "keyword-owner-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = ws;
	try {
		mkdirSync(join(ws, "memory"));
		writeFileSync(join(ws, "agent.yaml"), "name: KeywordOwner\nembedding:\n  provider: none\n");
		initDbAccessor(join(ws, "memory/memories.db"));
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES('bob','Bob','2020','2020')").run();
			db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,project,created_at,updated_at,updated_by) VALUES('V1','alpha alpha status report','fact','default','one','2020','2020','test'),('V2','beta status report notes','fact','default','two','2020','2020','test')",
			).run();
		});
		getSyncDbAccessor().withWriteTx((db) =>
			db
				.prepare(
					"INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES('hint','V1','default','alpha deployment hint','2020')",
				)
				.run(),
		);
		const owner = await getDbOwner();
		await repairFtsAdmissionThroughOwner(owner);
		const scope: ReadScope = {
			organizationMode: true,
			reach: { kind: "own", agentId: "default" },
			compartments: [],
			projects: null,
		};
		const read = (limit: number) =>
			owner.submit<readonly { id: string; raw_score: number }[]>(
				{
					kind: "content_read",
					request: {
						op: "fts_candidates",
						family: "memory",
						scope,
						match: "alpha OR beta",
						limit,
						filters: { agentId: "default" },
					},
				},
				{ operation: "test.keyword-owner", lane: "read", deadlineMs: 5000, estimatedWorkUnits: limit },
			).result;
		const readCombined = () =>
			owner.submit<{
				memories: readonly { id: string; raw_score: number }[];
				hints: readonly { id: string; hint: string; raw_score: number }[];
			}>(
				{
					kind: "content_read",
					request: {
						op: "fts_candidates",
						family: "combined",
						includeHints: true,
						scope,
						match: "alpha OR beta",
						limit: 20,
						filters: { agentId: "default" },
					},
				},
				{ operation: "test.keyword-stage", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 20 },
			).result;
		const combinedBefore = await readCombined();
		expect(combinedBefore.hints.map((row) => row.id)).toEqual(["V1"]);
		const before = await read(20);
		expect(before.map((row) => row.id).sort()).toEqual(["V1", "V2"]);
		expect(await read(1)).toHaveLength(1);
		getSyncDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) VALUES(?,?,'fact','bob','2020','2020','test')",
			);
			const hint = db.prepare(
				"INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES(?,?,'bob','alpha private','2020')",
			);
			for (let i = 0; i < 3; i++) {
				insert.run(`H${i}`, `alpha private ${i}`);
				hint.run(`bob-hint-${i}`, `H${i}`);
			}
		});
		expect(await read(20)).toEqual(before);
		const combined = await readCombined();
		expect(combined.memories).toEqual(before);
		expect(combined).toEqual(combinedBefore);
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(ws, { recursive: true, force: true });
	}
});
for (const restart of [false, true])
	test(`owner repairs a partition after a transient failure without another write, restart=${restart}`, async () => {
		const ws = mkdtempSync(join(tmpdir(), "keyword-retry-"));
		const previous = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = ws;
		let external: Database | undefined;
		try {
			mkdirSync(join(ws, "memory"));
			writeFileSync(join(ws, "agent.yaml"), "name: RepairOwner\nembedding:\n  provider: none\n");
			const path = join(ws, "memory/memories.db");
			initDbAccessor(path);
			const owner = await getDbOwner();
			await repairFtsAdmissionThroughOwner(owner);
			await owner.submit(
				{
					kind: "query",
					statement: {
						sql: "CREATE TRIGGER block_partition_repair BEFORE DELETE ON fts_shard_dirty BEGIN SELECT RAISE(ABORT,'transient_repair_failure'); END",
						result: "run",
						readonly: false,
					},
				},
				{ operation: "test.block-repair", lane: "write", deadlineMs: 5000, estimatedWorkUnits: 1 },
			).result;
			await owner.submit(
				{
					kind: "query",
					statement: {
						sql: "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<150) INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) SELECT 'bulk-'||x,'alpha test','fact','default','2020','2020','test' FROM n",
						result: "run",
						readonly: false,
					},
				},
				{ operation: "test.bulk-write", lane: "write", deadlineMs: 5000, estimatedWorkUnits: 100 },
			).result;
			external = new Database(path);
			await Bun.sleep(150);
			expect(external.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 1 });
			if (restart) {
				await closeDbAccessor();
				initDbAccessor(path);
				await getDbOwner();
			}
			external.exec("DROP TRIGGER block_partition_repair");
			const until = Date.now() + 2500;
			while (
				Date.now() < until &&
				external.query<{ n: number }, []>("SELECT count(*) n FROM fts_shard_pending").get()?.n !== 0
			)
				await Bun.sleep(25);
			expect(external.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
			expect(external.query("SELECT count(*) n FROM fts_shard_members WHERE base='memories_fts'").get()).toEqual({
				n: 150,
			});
		} finally {
			external?.close();
			await closeDbAccessor();
			if (previous === undefined) delete process.env.SIGNET_PATH;
			else process.env.SIGNET_PATH = previous;
			rmSync(ws, { recursive: true, force: true });
		}
	});
