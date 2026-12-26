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
	manualSnapshot,
	personalDaemon,
	seedPersonalWorkspace,
	setMode,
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
		const done = await waitConverted(daemon);
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database);
		db.exec("PRAGMA busy_timeout = 30000");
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
		await waitConverted(daemon);
		const reverted = await cli(daemon, ["org", "convert", "--revert", "--json"]);
		expect(reverted.code, reverted.stderr).toBe(0);
		expect(await readFile(join(daemon.workspace, "SOUL.md"), "utf8")).toContain(soulMarker);
		expect(await readFile(join(daemon.workspace, "USER.md"), "utf8")).toContain(userMarker);
		expect(await readFile(join(daemon.workspace, "AGENTS.md"), "utf8")).toContain("Personal instructions");
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);

test("revert retries label removal that failed until it succeeds", async () => {
	const daemon = await personalDaemon();
	const edit = (sql: string): void => {
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database);
		try {
			db.exec("PRAGMA busy_timeout = 30000");
			db.exec(sql);
		} finally {
			db.close();
		}
	};
	const removals = (): unknown[] => {
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		try {
			return db.query("SELECT DISTINCT status FROM org_jobs WHERE kind='unclassify' ORDER BY status").values().flat();
		} finally {
			db.close();
		}
	};
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
		const { jobId } = await waitConverted(daemon);
		edit(
			"CREATE TRIGGER fail_unlabeling BEFORE UPDATE OF status ON org_jobs WHEN NEW.kind='unclassify' AND NEW.status='complete' BEGIN SELECT RAISE(ABORT,'injected unlabeling failure'); END",
		);
		for (const attempt of [1, 2, 3, 4, 5, 6]) {
			const refused = await socketRequest(daemon, `/api/org/convert/${String(jobId)}/revert`, "POST", {});
			expect(refused.status, `attempt ${attempt}`).toBe(503);
			expect(record(refused.body).reason, `attempt ${attempt}`).toBe("revert_incomplete");
			expect(JSON.stringify(refused.body)).toContain("injected unlabeling failure");
			expect(JSON.stringify(refused.body)).toContain("run signet org convert --revert again");
			if (attempt === 5) expect(removals()).toContain("failed");
		}
		edit("DROP TRIGGER fail_unlabeling");
		const reverted = await cli(daemon, ["org", "convert", "--revert", "--json"]);
		expect(reverted.code, reverted.stderr).toBe(0);
		expect(removals()).toEqual(["complete"]);
		const finished = record(record((await socketRequest(daemon, "/api/org/convert")).body).conversion);
		expect(finished).toMatchObject({ phase: "reverted", mode: "local", error: null });
	} finally {
		await daemon.dispose();
	}
}, 600_000);

test("revert stays refused after a second user joined and was deactivated", async () => {
	const daemon = await personalDaemon();
	try {
		await seedPersonalWorkspace(daemon);
		const converted = await convert(daemon);
		expect(converted.code, converted.stderr).toBe(0);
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

test("a conversion abandoned after prepare does not lock out claim or bootstrap", async () => {
	const daemon = await personalDaemon();
	try {
		const snapshot = await manualSnapshot(daemon);
		const prepared = record((await socketRequest(daemon, "/api/org/convert/prepare", "POST", { snapshot })).body);
		expect(prepared.phase).toBe("prepared");
		await daemon.stop();
		await setMode(daemon, "team");
		await daemon.start();
		expect((await request(daemon.origin, "/api/memories?limit=1")).status).toBe(401);
		const setupToken = await daemon.setupToken();
		const bootstrap = await request(daemon.origin, "/api/org/bootstrap", {}, "POST", {
			setupToken,
			publicUrl: "https://pub.example.test",
		});
		expect(bootstrap.status, JSON.stringify(bootstrap.body)).toBe(200);
		const claim = await request(daemon.origin, "/api/org/claim", {}, "POST", {
			setupToken,
			organizationName: "Claimed Co",
			admin: { username: "carol", displayName: "Carol", password: "carol password long 1234" },
		});
		expect(claim.status, JSON.stringify(claim.body)).toBe(200);
		const db = new Database(resolveWorkspaceLayout(daemon.workspace).database, { readonly: true });
		try {
			expect(
				db
					.query(
						"SELECT status, json_extract(progress_json,'$.phase') AS phase, finished_at IS NOT NULL AS finished FROM org_jobs WHERE id=?",
					)
					.all(String(prepared.jobId)),
			).toEqual([{ status: "cancelled", phase: "prepared", finished: 1 }]);
			expect(
				db.query("SELECT action FROM audit_events WHERE target_id=? ORDER BY at").all(String(prepared.jobId)),
			).toEqual([{ action: "conversion.prepared" }, { action: "conversion.abandoned" }]);
			expect(db.query("SELECT username FROM users").all()).toEqual([{ username: "carol" }]);
		} finally {
			db.close();
		}
		await daemon.stop();
		await setMode(daemon, "local");
		await daemon.start();
		const late = await socketRequest(daemon, `/api/org/convert/${String(prepared.jobId)}/commit`, "POST", {
			setupToken,
			organizationName: "Late Co",
			admin: { username: "late", displayName: "Late", password: "late password long 1234" },
		});
		expect([late.status, record(late.body).error]).toEqual([
			409,
			"This conversion was cancelled because the organization was claimed",
		]);
	} finally {
		await daemon.dispose();
	}
	expect(daemon.child).toBeUndefined();
}, 600_000);
