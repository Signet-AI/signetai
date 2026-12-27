import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { organizationQuery, organizationWrite, statement } from "../auth/organization-store";
import { closeDbAccessor } from "../db/owner/accessor";
import { closeDbOwner } from "../db/owner/runtime";
import { labelingJobIds, rearmLabeling, unlabelingState } from "./conversion-owner";

let dir = "";
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "conversion-owner-"));
	await initTestDbAccessor(resolveWorkspaceLayout(dir).database, { agentsDir: dir });
});
afterEach(async () => {
	await closeDbOwner();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

test("revert re-arms, runs and counts only its own label removals", async () => {
	await organizationWrite(
		[
			["own", "private", "conversion-revert:job_one"],
			["ordinary", "private", "session:admin"],
			["other-revert", "private", "conversion-revert:job_two"],
			["other-label", "hr", "conversion-revert:job_one"],
		].map(([id, classification, credential]) =>
			statement(
				"INSERT INTO org_jobs(id,kind,status,params_json,started_at,error) VALUES(?,'unclassify','failed',?,'2026','broken')",
				[id ?? "", JSON.stringify({ id: classification, remove: true, actor: { credential } })],
			),
		),
	);
	expect(await rearmLabeling("private", "job_one", true)).toBe(1);
	expect(await organizationQuery(statement("SELECT id,status FROM org_jobs ORDER BY id", [], "all"))).toEqual([
		{ id: "ordinary", status: "failed" },
		{ id: "other-label", status: "failed" },
		{ id: "other-revert", status: "failed" },
		{ id: "own", status: "running" },
	]);
	expect(await labelingJobIds("private", "job_one", true)).toEqual(["own"]);
	expect(await unlabelingState("private", "job_one")).toEqual({ pending: 1, failed: 0 });
	await organizationWrite([statement("UPDATE org_jobs SET status='failed' WHERE id='own'")]);
	expect(await unlabelingState("private", "job_one")).toEqual({ pending: 0, failed: 1 });
	expect(await rearmLabeling("private", "job_one", true)).toBe(1);
});
