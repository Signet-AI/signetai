import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { createToken, generateSecret, parseAuthConfig } from "../../auth";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { registerRepairRoutes } from "./repair-routes";

const secret = generateSecret();
let root: string;
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "signet-stale-audit-"));
	await initTestDbAccessor(join(root, "memory", "memories.db"), { agentsDir: root });
});

afterEach(async () => {
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
});

it("shows one agent's dead memories and audits the authenticated caller", async () => {
	const accessor = getDbAccessor();
	const config = { ...parseAuthConfig(undefined, root), mode: "team" as const };
	const at = new Date().toISOString();
	await accessor.withWriteTxAsync((db) => {
		for (const [agent, project] of [
			["agent-a", "project-a"],
			["agent-b", null],
		]) {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, project, confidence, created_at, updated_at, updated_by)
				 VALUES (?, ?, 'fact', ?, ?, 0.01, ?, ?, 'test')`,
			).run(`dead-${agent}`, agent, agent, project, at, at);
		}
	});
	const app = new Hono();
	app.use("*", createIdentityMiddleware(config, secret));
	registerRepairRoutes(app, { authConfig: config, getDbAccessor });
	const token = createToken(secret, { sub: "operator", role: "admin", scope: {} }, 60);
	const headers = {
		authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"x-signet-actor": "someone-else",
	};

	const preview = await app.request("/api/repair/dead-memories?agentId=agent-a", { headers });
	expect(await preview.json()).toMatchObject({ count: 1, memories: [{ id: "dead-agent-a" }] });
	const applied = await app.request("/api/repair/dead-memories/forget", {
		method: "POST",
		headers,
		body: JSON.stringify({ agentId: "agent-a", ids: ["dead-agent-a", "dead-agent-b"] }),
	});
	expect(await applied.json()).toEqual({ forgotten: 1, requested: 2, skipped: 1 });
	expect(
		await accessor.withReadDbAsync((db) => ({
			memories: db.prepare("SELECT id, is_deleted, version FROM memories ORDER BY id").all(),
			history: db.prepare("SELECT memory_id, event, changed_by FROM memory_history ORDER BY memory_id").all(),
		})),
	).toEqual({
		memories: [
			{ id: "dead-agent-a", is_deleted: 1, version: 2 },
			{ id: "dead-agent-b", is_deleted: 0, version: 1 },
		],
		history: [
			{ memory_id: "dead-agent-a", event: "deleted", changed_by: "operator" },
			{ memory_id: "system", event: "none", changed_by: "operator" },
		],
	});
});
