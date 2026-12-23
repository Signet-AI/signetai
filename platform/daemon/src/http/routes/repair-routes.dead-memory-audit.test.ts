import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { Hono } from "hono";
import { createMigrationDb, runMigrations } from "../../../../core/binding/test/migrations/fixture";
import { createAuthMiddleware, createToken, generateSecret, parseAuthConfig } from "../../auth";
import type { DbAccessor, ReadDb, WriteDb } from "../../db/owner/accessor";
import { registerRepairRoutes } from "./repair-routes";

const secret = generateSecret();
const config = { ...parseAuthConfig(undefined, "/tmp/signet-repair-audit-test"), mode: "team" as const };

let db: Database;

const methods = {
	withReadDb<T>(fn: (readDb: ReadDb) => T): T {
		return fn(db as unknown as ReadDb);
	},
	withReadDbAsync<T>(fn: (readDb: ReadDb) => T | Promise<T>): Promise<T> {
		return Promise.resolve(fn(db as unknown as ReadDb));
	},
	withWriteTxAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
		return Promise.resolve(fn(db as unknown as WriteDb));
	},
	withWriteDbAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
		return Promise.resolve(fn(db as unknown as WriteDb));
	},
	close(): void {},
};
const accessor: DbAccessor = methods;

beforeEach(() => {
	db = createMigrationDb(":memory:");
	runMigrations(db);
});

afterEach(() => {
	db.close();
});

it("shows one agent's dead memories and audits the authenticated caller", async () => {
	const at = new Date().toISOString();
	for (const agent of ["agent-a", "agent-b"]) {
		db.prepare(
			`INSERT INTO memories (id, content, type, agent_id, confidence, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, 0.01, ?, ?, 'test')`,
		).run(`dead-${agent}`, agent, agent, at, at);
	}
	const app = new Hono();
	app.use("*", createAuthMiddleware(config, secret));
	registerRepairRoutes(app, { authConfig: config, getDbAccessor: () => accessor });
	const token = createToken(secret, { sub: "operator", role: "admin", scope: {} }, 60);
	const headers = {
		authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		"x-signet-actor": "someone-else",
	};

	const preview = await app.request("/api/repair/dead-memories?agentId=agent-a", { headers });
	expect(await preview.json()).toMatchObject({ count: 1, memories: [{ id: "dead-agent-a" }] });
	await app.request("/api/repair/dead-memories/forget", {
		method: "POST",
		headers,
		body: JSON.stringify({ agentId: "agent-a", ids: ["dead-agent-a", "dead-agent-b"] }),
	});

	expect(db.prepare("SELECT id FROM memories WHERE is_deleted = 0").all<{ id: string }>()).toEqual([
		{ id: "dead-agent-b" },
	]);
	expect(db.prepare("SELECT changed_by FROM memory_history WHERE memory_id = 'system'").get()).toEqual({
		changed_by: "operator",
	});
});
