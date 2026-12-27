import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { request, success, until } from "./http";

test("an unfinished label job is still driven after the pipeline restarts", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "personal", false);
		const paused = success(
			await request(daemon.origin, "/api/pipeline/pause", fixture.admin, "POST", {}),
			"pause pipeline",
		);
		expect(paused.changed).toBe(true);
		const db = new Database(join(daemon.workspace, "data/signet.db"));
		db.run("PRAGMA busy_timeout=10000");
		db.run(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_stranded','recompute','running','{\"agentId\":\"default\"}',datetime('now'),datetime('now'))",
		);
		const status = () => db.query<{ status: string }, []>("SELECT status FROM org_jobs WHERE id='job_stranded'").get();
		try {
			await until(async () => status()?.status !== "running", "the resumption sweep to drive the job", 45_000);
			expect(status()).toEqual({ status: "complete" });
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);
