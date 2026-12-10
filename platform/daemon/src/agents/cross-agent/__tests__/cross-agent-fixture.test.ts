import { initTestDbAccessor } from "../../../runtime/testing/db-owner-fixture";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCrossAgentStateForTest } from "../messages";

import { dbOwnerQuery, dbOwnerTransaction, ownerStatement } from "../../../db/owner/runtime";
import { closeCrossAgentFixture, createAgentMessage } from "./cross-agent-fixture";

let tempDir = "";

beforeEach(async () => {
	tempDir = mkdtempSync(join(tmpdir(), "signet-cross-agent-fixture-"));
	await initTestDbAccessor(join(tempDir, "memory.db"), { agentsDir: tempDir });
});

afterEach(async () => {
	resetCrossAgentStateForTest();
	await closeCrossAgentFixture();
	rmSync(tempDir, { recursive: true, force: true });
});

it("queues fixture messages behind an in-flight DB owner write", async () => {
	await dbOwnerQuery(ownerStatement("SELECT 1", [], "get"), { operation: "test.fixture-warm", lane: "read" });
	const slow = dbOwnerTransaction(
		[
			ownerStatement(
				"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<3000000) INSERT INTO agents(id,name,created_at,updated_at) SELECT 'slow-writer','slow-writer',datetime('now'),datetime('now') WHERE (SELECT count(*) FROM c) > 0",
				[],
				"run",
			),
		],
		{ operation: "test.fixture-slow-writer", lane: "write", deadlineMs: 60_000 },
	);
	await Bun.sleep(100);
	const message = await createAgentMessage({ fromAgentId: "alpha", toAgentId: "beta", content: "queued behind owner" });
	await slow;
	const stored = await dbOwnerQuery<{ readonly content: string } | undefined>(
		ownerStatement("SELECT content FROM cross_agent_messages WHERE id = ?", [message.id], "get"),
		{ operation: "test.fixture-read", lane: "read" },
	);
	expect(stored?.content).toBe("queued behind owner");
}, 60_000);
