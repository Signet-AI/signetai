import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import {
	cli,
	convert,
	invite,
	login,
	personalDaemon,
	seedPersonalWorkspace,
	socketRequest,
	soulMarker,
	userMarker,
	waitConverted,
} from "./conversion-support";
import { record, request, success } from "./http";

test("labeling that failed before a restart is re-armed on boot and conversion completes", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await daemon.stop();
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database);
		db.exec(
			"UPDATE org_jobs SET status='failed',error='injected labeling failure',finished_at='2026-01-01T00:00:00.000Z' WHERE kind IN ('classify','classify-preparing')",
		);
		db.close();
		await daemon.start();
		const done = await waitConverted(daemon);
		expect(done.phase).toBe("complete");
		const check = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		const unlabeled = check
			.query(
				"SELECT count(*) AS n FROM memories WHERE compartment_id IS NULL AND agent_id IN (SELECT id FROM agents WHERE kind='personal')",
			)
			.get();
		check.close();
		expect(record(unlabeled).n).toBe(0);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("failed labeling is reported honestly and signet org convert retries it without a restart", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await daemon.restart();
		const done = await waitConverted(daemon);
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database);
		db.exec(
			"UPDATE org_jobs SET status='failed',error='injected labeling failure',finished_at='2026-01-01T00:00:00.000Z' WHERE kind IN ('classify','classify-preparing')",
		);
		db.query(
			"UPDATE org_jobs SET status='running',finished_at=NULL,progress_json=json_set(progress_json,'$.phase','labeling') WHERE id=?",
		).run(String(done.jobId));
		db.close();
		const stuck = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(stuck).toMatchObject({ phase: "labeling", error: "labeling_failed" });
		expect(record(stuck.labeling)).toMatchObject({ done: false, pending: 0, errors: ["injected labeling failure"] });
		expect(Number(record(stuck.labeling).failed)).toBeGreaterThan(0);
		const pid = daemon.child?.pid;
		const retried = await cli(daemon, ["org", "convert", "--json", "--non-interactive"]);
		expect(retried.code, retried.stderr).toBe(0);
		expect(JSON.parse(retried.stdout.trim().split("\n").at(-1) ?? "{}").rearmed).toBeGreaterThan(0);
		const after = await waitConverted(daemon);
		expect(after).toMatchObject({ phase: "complete", error: null });
		expect(daemon.child?.pid).toBe(pid);
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("a relocation interrupted midway resumes and revert restores every identity file", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const blocker = join(daemon.workspace, "agents", "default", "USER.md");
		await mkdir(join(daemon.workspace, "agents", "default"), { recursive: true });
		await writeFile(blocker, "# A different user file\n");
		const interrupted = await convert(daemon);
		expect(interrupted.code).not.toBe(0);
		expect(interrupted.stderr + interrupted.stdout).toContain("identity_relocation_conflict");
		const pending = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(pending.phase).toBe("credentials_stored");
		expect(await readFile(join(daemon.workspace, "agents/default/SOUL.md"), "utf8")).toContain(soulMarker);
		await rm(blocker);
		const resumed = await convert(daemon);
		expect(resumed.code, resumed.stderr).toBe(0);
		expect(await readFile(join(daemon.workspace, "agents/default/USER.md"), "utf8")).toContain(userMarker);
		await daemon.restart();
		await waitConverted(daemon);
		const reverted = await cli(daemon, ["org", "convert", "--revert", "--no-restart", "--json"]);
		expect(reverted.code, reverted.stderr).toBe(0);
		expect(await readFile(join(daemon.workspace, "SOUL.md"), "utf8")).toContain(soulMarker);
		expect(await readFile(join(daemon.workspace, "USER.md"), "utf8")).toContain(userMarker);
		expect(await readFile(join(daemon.workspace, "AGENTS.md"), "utf8")).toContain("Personal instructions");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("revert stays refused after a second user joined and was deactivated", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		await daemon.restart();
		const status = await waitConverted(daemon);
		const alice = await login(daemon, "alice");
		await invite(daemon, alice, "bob", "member");
		const users = success(await request(daemon.origin, "/api/org/users", alice), "list users");
		const bob = (Array.isArray(users.users) ? users.users : []).map(record).find((u) => u.username === "bob");
		expect(bob).toBeDefined();
		success(
			await request(daemon.origin, `/api/org/users/${String(bob?.id)}/deactivate`, alice, "POST", {
				mode: "keep",
				dryRun: false,
			}),
			"deactivate bob",
		);
		const revert = await socketRequest(daemon, `/api/org/convert/${String(status.jobId)}/revert`, "POST", {});
		expect(revert.status).toBe(409);
		expect(record(revert.body).reason).toBe("conversion_has_members");
		expect(await readFile(join(daemon.workspace, "agent.yaml"), "utf8")).toContain("mode: team");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);
