import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentClassificationFixture } from "./test-support/classification-fixture.test";
import { createDbOwnerClient } from "../../db/owner/client";
import { repairVectorAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import { runStartupRecoveryAsync } from "../../db/integrity/startup-recovery";
import type { DbAccessor } from "../../db/owner/accessor";
import {
	classificationCall,
	type ClassificationResumption,
	mutation,
	ownerClassificationCall,
	startClassificationResumption,
} from "./classifications";
import { classificationPrincipal } from "./test-support/native-classification.test";

test("a fresh DB owner resumes the durable cursor while foreground reads interleave", async () => {
	const directory = mkdtempSync(join(tmpdir(), "classification-resume-")),
		path = join(directory, "memory.db"),
		db = currentClassificationFixture();
	db.exec(
		"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<6001) INSERT INTO memories(id,content,agent_id,created_at,updated_at) SELECT 'batch-'||x,'secret','default','now','now' FROM n",
	);
	const carol = classificationPrincipal(db, { userId: "carol", compliance: true });
	db.prepare("VACUUM INTO ?").run(path);
	db.close();
	const first = createDbOwnerClient({ dbPath: path }),
		second = createDbOwnerClient({ dbPath: path });
	const query = (owner: typeof first) =>
		owner.submit(
			{
				kind: "query",
				statement: {
					sql: "SELECT status,(SELECT count(*) FROM memories WHERE compartment_id IS NULL) remaining FROM org_jobs LIMIT 1",
					result: "get",
					readonly: true,
				},
			},
			{ operation: "test.foreground-state", lane: "read", workloadClass: "foreground", deadlineMs: 5000 },
		).result;
	let resumption: ClassificationResumption | undefined;
	try {
		await first.initialize(directory);
		await repairVectorAdmissionThroughOwner(first);
		const enqueue = await classificationCall(
			mutation({
				op: "enqueue",
				principal: carol,
				id: "cls_hr",
				target: { kind: "agent", id: "default", agentId: "default" },
				remove: false,
			}),
			first,
		);
		if (enqueue.op !== "enqueue") throw new Error("missing job");
		const jobId = enqueue.result.jobId;
		for (let turn = 0; turn < 10000; turn++) {
			const result = await classificationCall(
				mutation({ op: "execute", principal: { kind: "systemJob", jobId, agentId: "default" }, jobId }),
				first,
			);
			if (result.op !== "execute" || result.result.phase !== "preparing-shards") break;
		}
		expect(await query(first)).toMatchObject({ status: "running" });
		await first.close();
		await second.initialize(directory);
		await repairVectorAdmissionThroughOwner(second);
		await second.submit(
			{
				kind: "batch",
				statements: [
					{
						result: "run",
						sql: "CREATE TRIGGER pause_recovery BEFORE UPDATE OF compartment_id ON memories BEGIN SELECT RAISE(ABORT,'paused recovery');END",
					},
				],
			},
			{ operation: "test.pause-recovery", lane: "write", workloadClass: "foreground", deadlineMs: 5000 },
		).result;
		const observations: unknown[] = [];
		let active = true;
		const foreground = (async () => {
			while (active) {
				observations.push(await query(second));
				await new Promise<void>((resolve) => setTimeout(resolve, 1));
			}
		})();
		try {
			const unavailable = () => {
				throw new Error("startup recovery must use its supplied DB owner");
			};
			const accessor: DbAccessor = {
				withReadDbAsync: unavailable,
				withWriteTxAsync: unavailable,
				withWriteDbAsync: unavailable,
				close: unavailable,
			};
			resumption = startClassificationResumption(ownerClassificationCall(second));
			const classified = resumption.recovered;
			const report = await runStartupRecoveryAsync(accessor, { owner: second });
			expect(report.recoveryPhase).toBe("complete");
			expect(await query(second)).toMatchObject({ status: "running" });
			await second.submit(
				{ kind: "batch", statements: [{ result: "run", sql: "DROP TRIGGER pause_recovery" }] },
				{ operation: "test.release-recovery", lane: "write", workloadClass: "foreground", deadlineMs: 5000 },
			).result;
			await classified;
		} finally {
			active = false;
			await foreground;
		}
		expect(
			observations.some(
				(value) => typeof value === "object" && value !== null && "status" in value && value.status === "running",
			),
		).toBe(true);
		expect(await query(second)).toEqual({ status: "complete", remaining: 0 });
	} finally {
		await resumption?.stop();
		await first.close();
		await second.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 60000);
