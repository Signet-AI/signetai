import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { attempt } from "../../../platform/core/src";
import { cli, personalDaemon } from "../org-mode/conversion-support";
import { record, request, success, until } from "../org-mode/http";

const agentId = "archive-victim";
const agentPath = `/api/agents/${agentId}`;
const statusPath = `${agentPath}?archiveStatus=true`;
const count = 30_000;

async function archiveFixture(peerCount = 0) {
	const daemon = await personalDaemon();
	const path = join(daemon.workspace, "data", "signet.db");
	try {
		success(await request(daemon.origin, "/api/agents", {}, "POST", { name: agentId }), "create agent");
		await daemon.stop();
		const db = new Database(path);
		try {
			const insert = db.query(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?2)
			 INSERT INTO memories(id,agent_id,content,created_at,updated_at)
			 SELECT ?1||'-'||i,?1,'Archive fixture '||i,datetime('now'),datetime('now') FROM batch`);
			insert.run(agentId, count);
			if (peerCount > 0) insert.run("default", peerCount);
		} finally {
			db.close();
		}
		await daemon.start();
		return { daemon, path };
	} catch (error) {
		await daemon.dispose();
		throw error;
	}
}

function withRead<T>(path: string, read: (db: Database) => T): T {
	const db = new Database(path, { readonly: true });
	try {
		return read(db);
	} finally {
		db.close();
	}
}

function expectArchived(path: string) {
	withRead(path, (db) => {
		expect(
			db.query("SELECT COUNT(*) AS n FROM memories WHERE agent_id=? AND visibility='archived'").get(agentId),
		).toEqual({ n: count });
		expect(db.query("SELECT COUNT(*) AS n FROM memory_history WHERE event='archived'").get()).toEqual({ n: count });
		expect(db.query("SELECT id FROM agents WHERE id=?").get(agentId)).toBeNull();
	});
}

test("the CLI follows archive completion with a search backlog and succeeds on retry", async () => {
	const peerCount = 10_000;
	const { daemon, path } = await archiveFixture(peerCount);
	try {
		const dirty = withRead(path, (db) =>
			db
				.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM fts_shard_dirty d
			 JOIN memories m ON m.rowid=d.rowid WHERE d.base='memories_fts' AND m.agent_id='default'`)
				.get(),
		);
		expect(dirty?.n).toBeGreaterThan(1000);
		for (const flag of [[], ["--status"], []]) {
			const result = await cli(daemon, ["agent", "remove", agentId, ...flag]);
			expect(result.code, result.stdout + result.stderr).toBe(0);
		}
		expectArchived(path);
		withRead(path, (db) => {
			expect(
				db.query("SELECT COUNT(*) AS n FROM memories WHERE agent_id='default' AND visibility<>'archived'").get(),
			).toEqual({ n: peerCount });
		});
	} finally {
		await daemon.dispose();
	}
}, 90_000);

test("startup resumes an interrupted archive without a repeated DELETE", async () => {
	const { daemon, path } = await archiveFixture();
	try {
		const admission = await request(daemon.origin, agentPath, {}, "DELETE", undefined, { Prefer: "respond-async" });
		expect(admission.status, JSON.stringify(admission.body)).toBe(202);
		const agents = success(await request(daemon.origin, "/api/agents"), "agent list");
		expect(agents.agents).toContainEqual(expect.objectContaining({ id: agentId, status: "archiving" }));
		await until(
			async () =>
				withRead(path, (db) =>
					Boolean(db.query("SELECT 1 FROM memories WHERE agent_id=? AND visibility='archived' LIMIT 1").get(agentId)),
				),
			"first archived batch",
		);
		await daemon.kill("SIGKILL");
		withRead(path, (db) => {
			const progress = db
				.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM memories WHERE agent_id=? AND visibility='archived'")
				.get(agentId);
			expect(progress?.n).toBeGreaterThan(0);
			expect(progress?.n).toBeLessThan(count);
		});
		await daemon.start();
		await until(async () => {
			const status = await request(daemon.origin, statusPath);
			return status.status === 200 && record(status.body).phase === "complete";
		}, "automatic archive completion").catch(async (error: unknown) => {
			const receipt = await request(daemon.origin, statusPath);
			const evidence = withRead(path, (db) => db.query("SELECT job_id,phase,cursor FROM agent_purge_progress").all());
			const logs = `${daemon.stdout}\n${daemon.stderr}`
				.split("\n")
				.filter((line) => /archive|owner unavailable|deadline|Integrity|recovery/i.test(line))
				.slice(-30);
			throw new Error(`${String(error)}\n${JSON.stringify({ receipt, evidence })}\n${logs.join("\n")}`);
		});
		expectArchived(path);
		await until(
			async () => withRead(path, (db) => !db.query("SELECT 1 FROM fts_shard_dirty LIMIT 1").get()),
			"search index rebuild",
			60_000,
		);
		withRead(path, (db) => {
			expect(
				db
					.query(`SELECT k.visibility,COUNT(*) AS n FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id
					 WHERE m.base='memories_fts' AND k.agent_id=? AND k.retired_generation IS NULL GROUP BY 1`)
					.all(agentId),
			).toEqual([{ visibility: "archived", n: count }]);
		});
	} finally {
		await daemon.dispose();
	}
}, 90_000);

async function ownerPid(origin: string): Promise<number> {
	const { pid } = record(record((await request(origin, "/health")).body).dbOwner);
	if (typeof pid !== "number") throw new Error("Health does not name the database owner");
	return pid;
}

test.each([
	["dies", (pid: number) => process.kill(pid, "SIGKILL")],
	[
		"stalls past every deadline",
		async (pid: number) => {
			process.kill(pid, "SIGSTOP");
			await Bun.sleep(7_000);
			attempt(() => process.kill(pid, "SIGCONT"));
		},
	],
] as const)(
	"an archive finishes by itself when its database owner %s",
	async (_, interrupt) => {
		const { daemon, path } = await archiveFixture();
		const pending = () =>
			withRead(path, (db) =>
				db
					.query<{ agent: number; archiving: number; archived: number }, [string]>(
						`SELECT (SELECT COUNT(*) FROM agents WHERE id=?1) AS agent,
					 (SELECT COUNT(*) FROM agent_purge_progress WHERE agent_id=?1 AND cursor IS NOT NULL) AS archiving,
					 (SELECT COUNT(*) FROM memories WHERE agent_id=?1 AND visibility='archived') AS archived`,
					)
					.get(agentId),
			);
		try {
			const pid = await ownerPid(daemon.origin);
			const admission = await request(daemon.origin, agentPath, {}, "DELETE", undefined, { Prefer: "respond-async" });
			expect(admission.status, JSON.stringify(admission.body)).toBe(202);
			await until(async () => (pending()?.archived ?? 0) > 0, "first archived batch");
			await interrupt(pid);
			const cut = pending();
			expect(cut?.archived).toBeLessThan(count);
			expect(cut).toMatchObject({ agent: 1, archiving: 1 });
			await until(async () => {
				const state = pending();
				if (state?.agent === 1) expect(state.archiving).toBe(1);
				return state?.agent === 0;
			}, "archive completion without a request");
			expectArchived(path);
			expect(success(await request(daemon.origin, "/api/agents"), "agent list").agents).not.toContainEqual(
				expect.objectContaining({ id: agentId }),
			);
		} finally {
			await daemon.dispose();
		}
	},
	90_000,
);
