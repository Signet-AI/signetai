import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbOwnerClient } from "../../db/owner/client";
import { dbOwnerReadTranscript } from "../../db/owner/runtime";
import { BATCH_BYTES, BATCH_ROWS, turnDigest } from "../store/turn-parts";
import type { Batch } from "../store/turn-rows";
import { createContentComputeClient } from "./client";
import type { TurnPlanExchange } from "./compute";

test("the content worker plans against pinned owner pages and streams one bounded batch at a time", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-turn-planner-"));
	const owner = createDbOwnerClient({ dbPath: join(root, "signet.db") });
	const worker = createContentComputeClient({ memoryLimitBytes: 512 * 1024 * 1024 });
	const stored = "User: q";
	try {
		await owner.start();
		await owner.initialize(root);
		await owner.submit(
			{
				kind: "batch",
				statements: [
					{
						sql: "INSERT INTO session_transcripts(agent_id,session_key,created_at,content,turn_storage,turn_revision,turn_count,content_bytes) VALUES ('agent-a','shared','2020-01-01','',1,1,1,?)",
						params: [Buffer.byteLength(stored)],
						result: "run",
					},
					{
						sql: "INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,part,role,turn_hash,content) VALUES ('agent-a','shared',x'80',1,0,'user',unhex(?),?)",
						params: [turnDigest({ role: "user", content: "q" }), `\n${stored}`],
						result: "run",
					},
				],
			},
			{ operation: "test.seed-turn-plan", lane: "write", deadlineMs: 5000 },
		).result;
		const options = { operation: "test.plan-transcript" };
		const result = await dbOwnerReadTranscript(
			owner,
			{ action: "metadata", agentId: "agent-a", sessionKey: "shared" },
			options,
		);
		if (result.action !== "metadata" || !result.metadata) throw new Error("Missing transcript");
		const pin = result.metadata.pin;
		const batches: Batch[] = [];
		const reads: string[] = [];
		const exchange: TurnPlanExchange = async (message) => {
			if (message.kind === "read") {
				reads.push(message.request.action);
				return dbOwnerReadTranscript(owner, message.request, options);
			}
			expect(message.index).toBe(batches.length);
			expect(message.batch.retire.length + message.batch.insert.length).toBeLessThanOrEqual(BATCH_ROWS);
			expect(message.batch.insert.reduce((n, part) => n + Buffer.byteLength(part.content), 0)).toBeLessThanOrEqual(
				BATCH_BYTES,
			);
			batches.push(message.batch);
		};
		expect(
			await worker.compute(
				{ op: "plan-turn-snapshot", pin, turnCount: 1, snapshot: stored, replacesUntil: null },
				undefined,
				exchange,
			),
		).toMatchObject({ batchCount: 0, count: 1 });
		expect(reads).toEqual(["keys"]);
		const updated = `User: q\nAssistant: ${"a".repeat(2 * BATCH_BYTES)}`;
		const plan = await worker.compute(
			{ op: "plan-turn-snapshot", pin, turnCount: 1, snapshot: updated, replacesUntil: null },
			undefined,
			exchange,
		);
		expect(plan).toMatchObject({ count: 2, bytes: Buffer.byteLength(updated), batchCount: 3 });
		expect(batches.flatMap(({ insert }) => insert.map(({ content }) => content)).join("")).toEqual(
			updated.slice(stored.length),
		);
		reads.length = 0;
		batches.length = 0;
		await worker.compute(
			{ op: "plan-turn-snapshot", pin, turnCount: 1, snapshot: "User: q\n", replacesUntil: null },
			undefined,
			exchange,
		);
		expect(reads).toContain("page");
		expect(reads).toContain("parts");
		expect(batches).toEqual([]);
	} finally {
		await worker.stop();
		await owner.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
