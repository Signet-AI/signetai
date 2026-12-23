import type { Connection as Database } from "@signet/core-binding";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { createMigrationDb, runMigrations } from "../../../../core/binding/test/migrations/fixture";
import { createAuthMiddleware, createToken, generateSecret, parseAuthConfig } from "../../auth";
import type { TokenScope } from "../../auth";
import type { DbAccessor, ReadDb, WriteDb } from "../../db/owner/accessor";
import { registerRepairRoutes } from "./repair-routes";

const secret = generateSecret();
const config = { ...parseAuthConfig(undefined, "/tmp/signet-repair-token-test"), mode: "team" as const };
const keyLimits: Record<string, { agent_id: string | null; allowed_projects_json: string | null }> = {
	"key-agent": { agent_id: "agent-a", allowed_projects_json: null },
	"key-project": { agent_id: null, allowed_projects_json: '["project-a"]' },
	"key-open": { agent_id: null, allowed_projects_json: null },
};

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

function app(): Hono {
	const hono = new Hono();
	hono.use(
		"*",
		createAuthMiddleware(config, secret, async (token) => {
			const id = token.slice(token.lastIndexOf("_") + 1);
			return {
				authenticated: true,
				claims: { sub: `api-key:${id}`, role: "admin", scope: {}, iat: 0, exp: 2 ** 31 - 1 },
			};
		}),
	);
	registerRepairRoutes(hono, {
		authConfig: config,
		getDbAccessor: () => accessor,
		readKeyLimits: async (id) => keyLimits[id],
	});
	return hono;
}

const token = (scope: TokenScope): string => createToken(secret, { sub: "operator", role: "admin", scope }, 60);
const apiKey = (id: string): string => `sig_sk_fixture_${id}`;

async function call(credential: string, path: string, body?: unknown): Promise<number> {
	const headers = { authorization: `Bearer ${credential}`, "Content-Type": "application/json" };
	const response = await app().request(
		path,
		body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) },
	);
	return response.status;
}

const EVERY_AGENT = ["deduplicate", "prune-chunk-groups", "prune-singleton-entities"];
const agentLimited: ReadonlyArray<readonly [string, () => string]> = [
	["an agent-limited token", () => token({ agent: "agent-a" })],
	["an agent-bound API key", () => apiKey("key-agent")],
];
const projectLimited: ReadonlyArray<readonly [string, () => string]> = [
	["a project-limited token", () => token({ project: "project-a" })],
	["a project-bound API key", () => apiKey("key-project")],
];

beforeEach(() => {
	db = createMigrationDb(":memory:");
	runMigrations(db);
});

afterEach(() => {
	db.close();
});

describe.each([...agentLimited, ...projectLimited])("repair targets for %s", (_name, credential) => {
	it.each(EVERY_AGENT)("refuses scope all on %s", async (route) => {
		expect(await call(credential(), `/api/repair/${route}`, { scope: "all", dryRun: true })).toBe(403);
	});
});

describe.each(projectLimited)("agent-wide repairs for %s", (_name, credential) => {
	it("refuses deduplication and dead-memory cleanup", async () => {
		const agentId = "agent-a";
		expect(await call(credential(), "/api/repair/deduplicate", { agentId, dryRun: true })).toBe(403);
		expect(await call(credential(), "/api/repair/dedup-stats?agentId=agent-a")).toBe(403);
		expect(await call(credential(), "/api/repair/dead-memories?agentId=agent-a")).toBe(403);
		expect(await call(credential(), "/api/repair/dead-memories/forget", { agentId, ids: ["x"] })).toBe(403);
	});
});

describe.each(agentLimited)("agent targets for %s", (_name, credential) => {
	it("reaches its own agent and no other", async () => {
		expect(await call(credential(), "/api/repair/dedup-stats?agentId=agent-a")).toBe(200);
		expect(await call(credential(), "/api/repair/dedup-stats?agentId=agent-b")).toBe(403);
		expect(await call(credential(), "/api/repair/deduplicate", { agentId: "agent-b" })).toBe(403);
		expect(await call(credential(), "/api/repair/dead-memories?agentId=agent-b")).toBe(403);
		expect(await call(credential(), "/api/repair/dead-memories/forget", { agentId: "agent-b", ids: ["x"] })).toBe(403);
	});
});

describe("dead-memory review and apply", () => {
	it("shows one agent's rows and audits the authenticated caller", async () => {
		const at = new Date().toISOString();
		for (const agent of ["agent-a", "agent-b"]) {
			db.prepare(
				`INSERT INTO memories (id, content, type, agent_id, confidence, created_at, updated_at, updated_by)
				 VALUES (?, ?, 'fact', ?, 0.01, ?, ?, 'test')`,
			).run(`dead-${agent}`, agent, agent, at, at);
		}
		const headers = {
			authorization: `Bearer ${token({})}`,
			"Content-Type": "application/json",
			"x-signet-actor": "someone-else",
		};

		const preview = await app().request("/api/repair/dead-memories?agentId=agent-a", { headers });
		expect(await preview.json()).toMatchObject({ count: 1, memories: [{ id: "dead-agent-a" }] });
		await app().request("/api/repair/dead-memories/forget", {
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
});

describe.each([
	["an unrestricted admin token", () => token({})],
	["an unrestricted admin API key", () => apiKey("key-open")],
])("repair targets for %s", (_name, credential) => {
	it.each(EVERY_AGENT)("allows scope all on %s", async (route) => {
		expect(await call(credential(), `/api/repair/${route}`, { scope: "all", dryRun: true })).toBe(200);
	});
});
