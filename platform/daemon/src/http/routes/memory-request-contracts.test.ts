import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { dbOwnerBatch, dbOwnerQuery, ownerStatement } from "../../db/owner/runtime";

const previousPath = process.env.SIGNET_PATH;
const suiteDir = mkdtempSync(join(tmpdir(), "signet-memory-requests-"));
writeFileSync(join(suiteDir, "agent.yaml"), "embedding:\n  provider: none\nauth:\n  mode: local\n");
process.env.SIGNET_PATH = suiteDir;
const { registerMemoryRoutes } = await import("./memory-routes");

let dir = "";
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(suiteDir, "case-"));
	process.env.SIGNET_PATH = dir;
	const database = resolveWorkspaceLayout(dir).database;
	mkdirSync(dirname(database), { recursive: true });
	await initTestDbAccessor(database, { agentsDir: dir });
	app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", { userId: null, credential: "local" });
		await next();
	});
	registerMemoryRoutes(app, { fetchEmbedding: async () => null });
});

afterEach(async () => {
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(suiteDir, { recursive: true, force: true });
});

async function post(path: string, body: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
	const response = await app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
}

async function run(sql: string): Promise<void> {
	await dbOwnerBatch([ownerStatement(sql, [])], { operation: "test.requests", lane: "write" });
}

async function count(sql: string): Promise<number> {
	const row = await dbOwnerQuery<{ readonly n: number }>(
		{ sql, params: [], result: "get" },
		{ operation: "test.requests.count", lane: "read", deadlineMs: 5_000 },
	);
	return row.n;
}

const rate = () => post("/api/memory/feedback", { sessionKey: "rated", feedback: { seen: 1, unseen: 1 } });

async function injectMemory(): Promise<void> {
	await run(
		"INSERT INTO session_memories (id, session_key, agent_id, memory_id, source, effective_score, final_score, rank, was_injected, created_at) VALUES ('row','rated','default','seen','effective',1,1,0,1,'2026-01-01')",
	);
}

const remember = (importance: unknown, content = "juniper importance probe") =>
	post("/api/memory/remember", { content, importance });

test("remember refuses importance outside 0 to 1 and writes nothing", async () => {
	const chunked = "A sentence about juniper trunk ports. ".repeat(60);
	for (const content of ["juniper importance probe", chunked]) {
		for (const importance of [7, -0.1, "high", "0.25garbage", "1.5", "", true]) {
			expect(await remember(importance, content)).toEqual({
				status: 400,
				body: { error: "importance must be a finite number between 0 and 1" },
			});
		}
	}
	expect(await count("SELECT COUNT(*) AS n FROM memories")).toBe(0);
});

test("remember keeps accepting absent, null, and numeric string importance", async () => {
	expect((await remember(undefined, "first juniper note")).status).toBe(200);
	expect((await remember(null, "second juniper note")).status).toBe(200);
	expect((await remember("0.25", "third juniper note")).status).toBe(200);
	expect(await count("SELECT COUNT(*) AS n FROM memories WHERE importance = 0.25")).toBe(1);
});

test("both edit routes refuse importance with trailing text and change nothing", async () => {
	const [id] = await seedMemories(1);
	const edit = async (importance: string) => {
		const single = await app.request(`/api/memory/${id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ importance, reason: "correct importance" }),
		});
		const batch = await post("/api/memory/modify", { reason: "correct importance", patches: [{ id, importance }] });
		return { single: single.status, batch: batch.body };
	};
	const unchanged = "SELECT COUNT(*) AS n FROM memories WHERE version = 1 AND importance <> 0.25";
	expect(await edit("0.25garbage")).toMatchObject({ single: 400, batch: { results: [{ status: "invalid_request" }] } });
	expect(await count(unchanged)).toBe(1);
	expect(await edit("0.25")).toMatchObject({ single: 200 });
	expect(await count("SELECT COUNT(*) AS n FROM memories WHERE importance = 0.25")).toBe(1);
});

test("batch forget deletes every listed id, not only the first 20", async () => {
	const ids = await seedMemories(30);
	const preview = await post("/api/memory/forget", { ids });
	expect(preview.body).toMatchObject({ count: 30, requiresConfirm: true });
	const executed = await post("/api/memory/forget", {
		ids,
		mode: "execute",
		reason: "cleanup",
		confirm_token: confirmToken(preview.body),
	});
	expect(executed.body).toMatchObject({ requested: 30, deleted: 30 });
	expect(await count("SELECT COUNT(*) AS n FROM memories WHERE is_deleted = 0")).toBe(0);
});

test("batch forget over the cap is refused and deletes nothing", async () => {
	const ids = [...(await seedMemories(1)), ...Array.from({ length: 200 }, (_, index) => `missing-${index}`)];
	expect(await post("/api/memory/forget", { ids, mode: "execute", reason: "cleanup" })).toEqual({
		status: 400,
		body: { error: "ids exceeds maximum batch size (200)" },
	});
	expect(await count("SELECT COUNT(*) AS n FROM memories WHERE is_deleted = 0")).toBe(1);
});

async function seedMemories(total: number): Promise<readonly string[]> {
	const ids = Array.from({ length: total }, (_, index) => `memory-${index}`);
	for (const id of ids) {
		await run(
			`INSERT INTO memories (id, type, content, created_at, updated_at, updated_by, agent_id, visibility) VALUES ('${id}', 'fact', 'content ${id}', '2026-01-01', '2026-01-01', 'test', 'default', 'global')`,
		);
	}
	return ids;
}

function confirmToken(body: unknown): unknown {
	return typeof body === "object" && body !== null && "confirmToken" in body ? body.confirmToken : undefined;
}

test("fallback feedback reports the ratings it wrote", async () => {
	await injectMemory();
	await run("DROP TABLE path_feedback_sessions");
	expect(await rate()).toEqual({ status: 200, body: { ok: true, recorded: 1, fallback: true } });
	expect(await count("SELECT COUNT(*) AS n FROM session_memories WHERE agent_feedback_count = 1")).toBe(1);
	expect(await post("/api/memory/feedback", { sessionKey: "rated", feedback: { unseen: 1 } })).toEqual({
		status: 503,
		body: { error: "Feedback could not be stored", code: "unavailable" },
	});
});

test("feedback that cannot be stored is unavailable, not ok", async () => {
	await run("DROP TABLE session_memories");
	expect(await rate()).toEqual({
		status: 503,
		body: { error: "Feedback could not be stored", code: "unavailable" },
	});
});
