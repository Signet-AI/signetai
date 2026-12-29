import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { dbOwnerBatch, dbOwnerQuery, ownerStatement } from "../../db/owner/runtime";
import { registerPipelineRoutes } from "./pipeline-routes";

let dir = "";
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-dream-operations-"));
	mkdirSync(join(dir, "memory"), { recursive: true });
	await initTestDbAccessor(join(dir, "memory", "memories.db"), { agentsDir: dir });
	await dbOwnerBatch(
		["agent-a", "agent-b"].map((agent) =>
			ownerStatement(
				"INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, created_at, updated_at) VALUES (?, 'Legacy Husk', 'legacy husk', 'project', ?, '2026-01-01', '2026-01-01')",
				[`husk-${agent}`, agent],
			),
		),
		{ operation: "test.dream-operations", lane: "write" },
	);
	app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		await next();
	});
	registerPipelineRoutes(app);
});

afterEach(async () => {
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

async function apply(agentId: string, operations: readonly unknown[]): Promise<unknown> {
	const response = await app.request("/api/dream/operations", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ agentId, operations }),
	});
	return await response.json();
}

function flag(entityId: string): unknown {
	return {
		operation: "flag",
		payload: { subjectRef: `entity:${entityId}`, details: { entityId, reason: "zero_active_attributes" } },
	};
}

function archive(entityId: string, provenance: string): unknown {
	return { operation: "archive_entity", payload: { target: entityId }, provenance };
}

async function status(entityId: string): Promise<unknown> {
	return await dbOwnerQuery(
		{ sql: "SELECT status FROM entities WHERE id = ?", params: [entityId], result: "get" },
		{ operation: "test.dream-operations.read", lane: "read", deadlineMs: 5_000 },
	);
}

test("archives with provenance that names a flag in the same batch", async () => {
	const answer = await apply("agent-a", [flag("husk-agent-a"), archive("husk-agent-a", "attention:$0")]);
	expect(answer).toMatchObject({ ok: true, items: [{ ok: true }, { ok: true }] });
	expect(await status("husk-agent-a")).toEqual({ status: "archived" });
});

test("archives with a pending attention id and refuses another agent's", async () => {
	const flagged = JSON.stringify(await apply("agent-b", [flag("husk-agent-b")]));
	const attentionId = /"attentionId":"([^"]+)"/.exec(flagged)?.[1] ?? "";
	expect(attentionId).not.toBe("");

	expect(await apply("agent-a", [archive("husk-agent-a", `attention:${attentionId}`)])).toMatchObject({ ok: false });
	expect(await status("husk-agent-a")).toEqual({ status: "active" });

	const answer = await apply("agent-b", [archive("husk-agent-b", `attention:${attentionId}`)]);
	expect(answer).toMatchObject({ ok: true, items: [{ ok: true }] });
	expect(await status("husk-agent-b")).toEqual({ status: "archived" });
});
