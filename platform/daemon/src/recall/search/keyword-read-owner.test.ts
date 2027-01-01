import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { openConnection, type Connection as Database } from "@signet/core-binding";
import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FTS_BASES, hasPendingFtsAdmissionRepair } from "@signet/core";
import { legacyReader } from "../../../test-support/reader-scope";
import { ownerContentRead } from "../scope/content-read";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { closeDbAccessor } from "../../db/owner/accessor";
import { getDbOwner } from "../../db/owner/runtime";
import { repairFtsAdmissionThroughOwner } from "../../embeddings/vectors/projection";

function offlineDatabase(path: string): Database {
	return openConnection(path, { repair: true, networkFilesystem: false, now: new Date().toISOString() });
}

async function externalDatabase(path: string): Promise<Database> {
	const owner = await getDbOwner(path);
	const epoch = owner.health().coreEpoch;
	if (epoch === undefined) throw new Error("Owner epoch is unavailable");
	return openConnection(path, {
		lock: "external",
		joinEpoch: epoch,
		networkFilesystem: false,
		now: new Date().toISOString(),
	});
}

test("one bounded owner request merges admitted keyword shards without hidden BM25 work", async () => {
	const ws = mkdtempSync(join(tmpdir(), "keyword-owner-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = ws;
	try {
		mkdirSync(join(ws, "memory"));
		writeFileSync(join(ws, "agent.yaml"), "name: KeywordOwner\nembedding:\n  provider: none\n");
		await initDbAccessor(join(ws, "memory/memories.db"));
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
		let owner = await getDbOwner();
		await repairFtsAdmissionThroughOwner(owner);
		const reader = legacyReader({ kind: "own", agentId: "default" });
		const candidates = async (family: "memory" | "combined", limit: number) => {
			const response = await ownerContentRead(
				owner,
				reader,
				{
					op: "fts_candidates",
					family,
					match: "alpha OR beta",
					limit,
					includeHints: family === "combined",
					filters: {},
				},
				{ operation: `test.keyword-${family}`, lane: "read", deadlineMs: 5000 },
			);
			return response.result;
		};
		const read = async (limit: number) => (await candidates("memory", limit)).memories;
		const readCombined = async () => {
			const { memories, hints } = await candidates("combined", 20);
			return { memories, hints };
		};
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
		await closeDbAccessor();
		const offline = offlineDatabase(join(ws, "memory/memories.db"));
		try {
			offline.exec(
				"INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count) SELECT base,generation+1,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count FROM fts_shard_keys WHERE base='memories_fts' AND agent_id='default';UPDATE fts_shard_repairs SET active_generation=active_generation+1,last_generation=last_generation+1 WHERE base='memories_fts';DELETE FROM fts_shard_repairs WHERE base='memories_fts:duplicate_scan'",
			);
			const keys = offline
				.query<{ id: number; generation: number; project: string }, []>(
					"SELECT id,generation,project FROM fts_shard_keys WHERE base='memories_fts' AND agent_id='default' AND generation=(SELECT active_generation FROM fts_shard_repairs WHERE base='memories_fts')",
				)
				.all();
			for (const key of keys) {
				offline.exec(
					`CREATE VIRTUAL TABLE memories_fts__admission_${key.id} USING fts5(content,tokenize='porter unicode61')`,
				);
				offline
					.prepare(
						`INSERT INTO memories_fts__admission_${key.id}(rowid,content) SELECT rowid,content FROM memories WHERE agent_id='default' AND project=?`,
					)
					.run(key.project);
				offline
					.prepare(
						"INSERT INTO fts_shard_members SELECT base,?,rowid,? FROM fts_shard_members WHERE partition_id IN (SELECT id FROM fts_shard_keys WHERE base='memories_fts' AND agent_id='default' AND project=? AND generation<?)",
					)
					.run(key.generation, key.id, key.project, key.generation);
			}
			expect(keys).toHaveLength(2);
		} finally {
			offline.close();
		}
		await initDbAccessor(join(ws, "memory/memories.db"));
		owner = await getDbOwner();
		await repairFtsAdmissionThroughOwner(owner);
		expect(await read(20)).toEqual(before);
		expect(await readCombined()).toEqual(combinedBefore);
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
			await initDbAccessor(path);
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
			external = await externalDatabase(path);
			await Bun.sleep(150);
			expect(external.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 1 });
			if (restart) {
				external.close();
				await closeDbAccessor();
				await initDbAccessor(path);
				await getDbOwner();
				external = await externalDatabase(path);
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
test("rows written without the daemon read as pending until the owner indexes them", async () => {
	const ws = mkdtempSync(join(tmpdir(), "keyword-offline-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = ws;
	let external: Database | undefined;
	try {
		mkdirSync(join(ws, "memory"));
		writeFileSync(join(ws, "agent.yaml"), "name: OfflineWriter\nembedding:\n  provider: none\n");
		const path = join(ws, "memory/memories.db");
		await initDbAccessor(path);
		await repairFtsAdmissionThroughOwner(await getDbOwner());
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES('bob','Bob','2020','2020')").run();
			db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) VALUES('B1','alpha bob','fact','bob','2020','2020','test')",
			).run();
		});
		await closeDbAccessor();
		external = offlineDatabase(path);
		external.exec(
			"CREATE TRIGGER block_partition_repair BEFORE DELETE ON fts_shard_dirty BEGIN SELECT RAISE(ABORT,'transient_repair_failure'); END",
		);
		external
			.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) VALUES(?,?,'fact','default','2020','2020','cli')",
			)
			.run("offline-1", "alpha offline import");
		external
			.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) VALUES(?,?,'fact','default','2020','2020','cli')",
			)
			.run("offline-2", "alpha offline repair");
		external.close();
		external = undefined;
		await initDbAccessor(path);
		const owner = await getDbOwner();
		const read = async (agentId: string) =>
			(
				await ownerContentRead(
					owner,
					legacyReader({ kind: "own", agentId }),
					{ op: "fts_candidates", family: "memory", match: "alpha", limit: 20, includeHints: false, filters: {} },
					{ operation: "test.offline-keyword", lane: "read", deadlineMs: 5000 },
				)
			).result.memories;
		await Bun.sleep(150);
		await expect(read("default")).rejects.toThrow("fts_shard_repair_pending");
		expect((await read("bob")).map((row) => row.id)).toEqual(["B1"]);
		external = await externalDatabase(path);
		external.exec("DROP TRIGGER block_partition_repair");
		const until = Date.now() + 2500;
		while (
			Date.now() < until &&
			external.query<{ n: number }, []>("SELECT count(*) n FROM fts_shard_dirty").get()?.n !== 0
		)
			await Bun.sleep(25);
		expect(external.query("SELECT count(*) n FROM fts_shard_pending").get()).toEqual({ n: 0 });
		expect((await read("default")).map((row) => row.id).sort()).toEqual(["offline-1", "offline-2"]);
		expect((await read("bob")).map((row) => row.id)).toEqual(["B1"]);
	} finally {
		external?.close();
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(ws, { recursive: true, force: true });
	}
});

test("a restarted owner does not rescan a completed duplicate scan and writes repair late duplicates", async () => {
	const ws = mkdtempSync(join(tmpdir(), "keyword-scan-restart-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = ws;
	const path = join(ws, "memory/memories.db");
	const duplicates =
		"SELECT m.rowid FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE k.retired_generation IS NULL GROUP BY m.base,m.rowid HAVING count(*)>1";
	try {
		mkdirSync(join(ws, "memory"));
		writeFileSync(join(ws, "agent.yaml"), "name: ScanRestart\nembedding:\n  provider: none\n");
		await initDbAccessor(path);
		getSyncDbAccessor().withWriteTx((db) =>
			db
				.prepare(
					"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) VALUES('V1','alpha scanned','fact','default','2020','2020','test')",
				)
				.run(),
		);
		await repairFtsAdmissionThroughOwner(await getDbOwner());
		await closeDbAccessor();
		const offline = offlineDatabase(path);
		try {
			expect(FTS_BASES.filter((base) => hasPendingFtsAdmissionRepair(offline, base))).toEqual([]);
			offline.exec(
				"INSERT INTO fts_shard_keys(base,generation,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count) SELECT base,generation+1,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs,row_count FROM fts_shard_keys WHERE base='memories_fts' AND agent_id='default';UPDATE fts_shard_repairs SET active_generation=active_generation+1,last_generation=last_generation+1 WHERE base='memories_fts'",
			);
			const key = offline
				.query<{ id: number; generation: number }, []>(
					"SELECT id,generation FROM fts_shard_keys WHERE base='memories_fts' ORDER BY id DESC LIMIT 1",
				)
				.get();
			if (!key) throw new Error("missing duplicate fixture key");
			offline.exec(
				`CREATE VIRTUAL TABLE memories_fts__admission_${key.id} USING fts5(content,tokenize='porter unicode61');INSERT INTO memories_fts__admission_${key.id}(rowid,content) SELECT rowid,content FROM memories;INSERT INTO fts_shard_members SELECT base,${key.generation},rowid,${key.id} FROM fts_shard_members WHERE base='memories_fts'`,
			);
			expect(offline.query(duplicates).all()).toHaveLength(1);
		} finally {
			offline.close();
		}
		await initDbAccessor(path);
		await repairFtsAdmissionThroughOwner(await getDbOwner());
		const external = await externalDatabase(path);
		try {
			expect(external.query(duplicates).all()).toHaveLength(1);
			getSyncDbAccessor().withWriteTx((db) =>
				db.prepare("UPDATE memories SET content='alpha rewritten' WHERE id='V1'").run(),
			);
			expect(external.query(duplicates).all()).toEqual([]);
		} finally {
			external.close();
		}
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(ws, { recursive: true, force: true });
	}
});

test("a write too small to fill a repair step is searchable at once while requests keep arriving", async () => {
	const ws = mkdtempSync(join(tmpdir(), "keyword-small-write-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = ws;
	try {
		mkdirSync(join(ws, "memory"));
		writeFileSync(join(ws, "agent.yaml"), "name: SmallWrite\nembedding:\n  provider: none\n");
		await initDbAccessor(join(ws, "memory/memories.db"));
		const owner = await getDbOwner();
		await repairFtsAdmissionThroughOwner(owner);
		const indexed = async (): Promise<boolean> => {
			const row = await owner.submit<{ readonly n: number }>(
				{
					kind: "query",
					statement: { sql: "SELECT count(*) n FROM fts_shard_pending_rows", result: "get", readonly: true },
				},
				{ operation: "test.request-chain", lane: "read", deadlineMs: 5000 },
			).result;
			return row.n === 0;
		};
		const write = (sql: string) =>
			owner.submit(
				{ kind: "query", statement: { sql, result: "run", readonly: false } },
				{ operation: "test.small-write", lane: "write", deadlineMs: 5000, estimatedWorkUnits: 51 },
			).result;
		const numbers = "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<51)";
		await write(
			`${numbers} INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by) SELECT 'small-'||x,'alpha note','fact','default','2020','2020','test' FROM n`,
		);
		await write(
			`${numbers} INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) SELECT 'hint-'||x,'small-'||x,'default','alpha hint','2020' FROM n`,
		);
		const waits: number[] = [];
		for (let round = 0; round < 7; round++) {
			await write(`UPDATE memories SET project='project-${round}'`);
			const started = performance.now();
			expect(await indexed()).toBe(false);
			while (!(await indexed())) {}
			waits.push(performance.now() - started);
		}
		expect(waits.sort((left, right) => left - right)[3]).toBeLessThan(175);
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(ws, { recursive: true, force: true });
	}
}, 15_000);
