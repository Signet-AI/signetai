import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { parseAuthConfig } from "../../auth";
import { localPrincipal } from "../../auth/principal";
import { loadMemoryConfig } from "../../config/memory-config";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { resetPressureState } from "../../telemetry/pressure/system-pressure";
import { registerQueueDiagnosticsRoutes } from "./queue-diagnostics";
import { encodeRepairCursor } from "../../db/maintenance/repair-cursor";
import { registerRepairRoutes } from "./repair-routes";

let root: string;
const db = {
	prepare(sql: string) {
		return {
			run: (...params: readonly unknown[]) =>
				getDbAccessor().withWriteTxAsync((conn) => conn.prepare(sql).run(...params)),
			get: () => getDbAccessor().withReadDbAsync((conn) => conn.prepare(sql).get()),
			all: () => getDbAccessor().withReadDbAsync((conn) => conn.prepare(sql).all()),
		};
	},
};

function hintsEnabled(dir: string): ReturnType<typeof loadMemoryConfig> {
	const cfg = loadMemoryConfig(dir);
	return { ...cfg, pipelineV2: { ...cfg.pipelineV2, hints: { ...cfg.pipelineV2.hints, enabled: true } } } as ReturnType<
		typeof loadMemoryConfig
	>;
}

function makeApp(): Hono {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		await next();
	});
	const authConfig = parseAuthConfig(undefined, root);
	registerRepairRoutes(app, { authConfig, getDbAccessor, loadMemoryConfig: hintsEnabled });
	registerQueueDiagnosticsRoutes(app, { accessor: getDbAccessor(), authConfig });
	return app;
}

async function post(path: string, body: unknown): Promise<Response> {
	return await makeApp().request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

const now = new Date().toISOString();

function seedEntity(id: string, agentId: string, type: string, pinned = 0) {
	return db
		.prepare(
			`INSERT INTO entities (id, name, canonical_name, entity_type, agent_id, mentions, pinned, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
		)
		.run(id, id, id, type, agentId, pinned, now, now);
}

function seedMemory(id: string, agentId: string, content: string, extra: { pinned?: number } = {}) {
	return db
		.prepare(
			`INSERT INTO memories (id, content, type, agent_id, pinned, confidence, created_at, updated_at, updated_by)
			 VALUES (?, ?, 'fact', ?, ?, 0.01, ?, ?, 'test')`,
		)
		.run(id, content, agentId, extra.pinned ?? 0, now, now);
}

async function entityIds(): Promise<string[]> {
	return (await db.prepare("SELECT id FROM entities ORDER BY id").all()).map((row) =>
		String(Reflect.get(Object(row), "id")),
	);
}

async function liveMemoryIds(): Promise<string[]> {
	return (await db.prepare("SELECT id FROM memories WHERE is_deleted = 0 ORDER BY id").all()).map((row) =>
		String(Reflect.get(Object(row), "id")),
	);
}

beforeEach(async () => {
	resetPressureState();
	root = mkdtempSync(join(tmpdir(), "signet-repair-contracts-"));
	const path = join(root, "memory", "memories.db");
	await initTestDbAccessor(path, { agentsDir: root });
});

afterEach(async () => {
	resetPressureState();
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
});

describe("repair request contracts", () => {
	const invalid: ReadonlyArray<readonly [string, unknown, string]> = [
		["/api/repair/check-fts", { repair: "yes" }, "repair"],
		["/api/repair/re-embed", { batchSize: 0 }, "batchSize"],
		["/api/repair/re-embed-migration", { batchSize: -1 }, "batchSize"],
		["/api/repair/resync-vec", { batchSize: -1 }, "batchSize"],
		["/api/repair/clean-orphans", { batchSize: 0 }, "batchSize"],
		["/api/repair/deduplicate", { batchSize: -1 }, "batchSize"],
		["/api/repair/deduplicate", { semanticThreshold: 2 }, "semanticThreshold"],
		["/api/repair/prune-chunk-groups", { batchSize: -1 }, "batchSize"],
		["/api/repair/prune-chunk-groups", { batchSize: 501 }, "batchSize"],
		["/api/repair/prune-singleton-entities", { batchSize: -1 }, "batchSize"],
		["/api/repair/prune-singleton-entities", { maxMentions: -1 }, "maxMentions"],
		["/api/repair/prune-generic-entities", { batchSize: -1 }, "batchSize"],
		["/api/repair/relink-entities", { batchSize: 0 }, "batchSize"],
		["/api/repair/backfill-hints", { batchSize: 0 }, "batchSize"],
		["/api/repair/backfill-hints", { batchSize: "50" }, "batchSize"],
		["/api/repair/dead-memories/forget", { ids: [] }, "ids"],
		["/api/repair/dead-memories/forget", { ids: [""] }, "ids.0"],
		["/api/repair/prune-chunk-groups", { bacthSize: 5 }, "bacthSize"],
		["/api/troubleshoot/exec", { key: 5 }, "key"],
		["/api/diagnostics/queue/repair", { action: "requeue", ids: [] }, "ids"],
		["/api/diagnostics/queue/repair", { action: "requeue", tables: [] }, "tables"],
		["/api/diagnostics/queue/repair", { action: "requeue", maxBatch: -1 }, "maxBatch"],
	];

	it.each(invalid)("%s rejects %j with 400 naming %s and changes nothing", async (path, body, field) => {
		await seedEntity("chunk-a", "default", "chunk_group");
		await seedEntity("single-a", "default", "extracted");
		const response = await post(path, body);
		expect(response.status).toBe(400);
		const payload = (await response.json()) as { error: string; outcome: { status: string; field: string } };
		expect(payload.outcome).toMatchObject({ status: "invalid", field });
		expect(payload.error).toContain(field);
		expect(await entityIds()).toEqual(["chunk-a", "single-a"]);
	});
});

describe("destructive repair target", () => {
	it("prunes only the requested agent and never pinned entities", async () => {
		await seedEntity("chunk-a", "agent-a", "chunk_group");
		await seedEntity("chunk-a-pinned", "agent-a", "chunk_group", 1);
		await seedEntity("chunk-b", "agent-b", "chunk_group");
		await seedEntity("single-a", "agent-a", "extracted");
		await seedEntity("single-a-pinned", "agent-a", "extracted", 1);
		await seedEntity("single-b", "agent-b", "extracted");

		const chunks = await post("/api/repair/prune-chunk-groups", { agentId: "agent-a" });
		expect(chunks.status).toBe(200);
		expect(await chunks.json()).toMatchObject({ success: true, affected: 1, outcome: { status: "completed" } });
		const singles = await post("/api/repair/prune-singleton-entities", { agentId: "agent-a" });
		expect(await singles.json()).toMatchObject({ success: true, affected: 1 });

		expect(await entityIds()).toEqual(["chunk-a-pinned", "chunk-b", "single-a-pinned", "single-b"]);
	});

	it("iterates every agent only for an explicit scope all", async () => {
		await seedEntity("chunk-a", "agent-a", "chunk_group");
		await seedEntity("chunk-b", "agent-b", "chunk_group");
		await seedEntity("chunk-b-pinned", "agent-b", "chunk_group", 1);

		const mixed = await post("/api/repair/prune-chunk-groups", { scope: "all", agentId: "agent-a" });
		expect(mixed.status).toBe(400);
		const all = await post("/api/repair/prune-chunk-groups", { scope: "all" });
		expect(await all.json()).toMatchObject({ affected: 2, outcome: { status: "completed" } });
		expect(await entityIds()).toEqual(["chunk-b-pinned"]);
	});

	it("reports dedup stats for one agent", async () => {
		await seedMemory("a-1", "agent-a", "same text");
		await seedMemory("a-2", "agent-a", "same text");
		await seedMemory("b-1", "agent-b", "same text");
		await db.prepare("UPDATE memories SET content_hash = 'h'").run();
		const response = await makeApp().request("/api/repair/dedup-stats?agentId=agent-b");
		expect(await response.json()).toMatchObject({ exactClusters: 0, exactExcess: 0, totalActive: 1 });
	});

	it("rechecks eligibility at apply time and counts one row per forgotten memory", async () => {
		await seedMemory("dead", "agent-a", "stale");
		await seedMemory("important", "agent-a", "became important");
		await seedMemory("trusted", "agent-a", "became trusted");
		await db.prepare("UPDATE memories SET importance = 1 WHERE id = 'important'").run();
		await db.prepare("UPDATE memories SET confidence = 1 WHERE id = 'trusted'").run();

		const response = await post("/api/repair/dead-memories/forget", {
			agentId: "agent-a",
			ids: ["dead", "important", "trusted"],
		});

		expect(await response.json()).toEqual({ forgotten: 1, requested: 3, skipped: 2 });
		expect(await liveMemoryIds()).toEqual(["important", "trusted"]);
	});

	it("applies the thresholds the preview was run with", async () => {
		await seedMemory("doubtful", "agent-a", "half trusted");
		await db.prepare("UPDATE memories SET confidence = 0.3 WHERE id = 'doubtful'").run();
		const body = { agentId: "agent-a", ids: ["doubtful"] };

		expect(await (await post("/api/repair/dead-memories/forget", body)).json()).toMatchObject({ forgotten: 0 });
		expect(await (await post("/api/repair/dead-memories/forget?maxConfidence=0.5", body)).json()).toMatchObject({
			forgotten: 1,
		});
		expect((await post("/api/repair/dead-memories/forget?maxConfidence=2", body)).status).toBe(400);
	});

	it("forgets by age only past maxAccessDays, and reads a blank threshold as the default", async () => {
		await seedMemory("month-old", "agent-a", "old");
		await seedMemory("day-old", "agent-a", "new");
		for (const [id, days] of [
			["month-old", 30],
			["day-old", 1],
		] as const) {
			await db
				.prepare("UPDATE memories SET confidence = 1, created_at = ? WHERE id = ?")
				.run(new Date(Date.now() - days * 86_400_000).toISOString(), id);
		}
		const forget = async (query: string): Promise<unknown> =>
			(
				await post(`/api/repair/dead-memories/forget${query}`, { agentId: "agent-a", ids: ["month-old", "day-old"] })
			).json();

		expect(await forget("")).toMatchObject({ forgotten: 0 });
		expect(await forget("?maxAccessDays=&maxConfidence=%20")).toMatchObject({ forgotten: 0 });
		expect(await forget("?maxAccessDays=7")).toMatchObject({ forgotten: 1 });
		expect(await liveMemoryIds()).toEqual(["day-old"]);
	});

	it("audits the caller, reason, request and target agent of a forget", async () => {
		await seedMemory("dead", "agent-a", "stale");

		await makeApp().request("/api/repair/dead-memories/forget", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-signet-actor": "reviewer",
				"x-signet-actor-type": "agent",
				"x-signet-reason": "weekly cleanup",
				"x-signet-request-id": "request-1",
			},
			body: JSON.stringify({ agentId: "agent-a", ids: ["dead"] }),
		});

		const audit = await db
			.prepare(
				"SELECT changed_by, actor_type, reason, request_id, metadata FROM memory_history WHERE memory_id = 'system'",
			)
			.get();
		expect(audit).toMatchObject({
			changed_by: "reviewer",
			actor_type: "agent",
			reason: "weekly cleanup",
			request_id: "request-1",
		});
		expect(JSON.parse(String(Reflect.get(Object(audit), "metadata")))).toMatchObject({
			affected: 1,
			message: "soft-deleted 1 dead memories for agent agent-a",
		});
	});

	it("forgets dead memories with a settled count, only for the agent, never pinned", async () => {
		await seedMemory("dead-a", "agent-a", "stale a");
		await seedMemory("dead-a-pinned", "agent-a", "pinned a", { pinned: 1 });
		await seedMemory("dead-b", "agent-b", "stale b");
		const response = await post("/api/repair/dead-memories/forget", {
			agentId: "agent-a",
			ids: ["dead-a", "dead-a-pinned", "dead-b"],
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ forgotten: 1, requested: 3, skipped: 2 });
		expect(await liveMemoryIds()).toEqual(["dead-a-pinned", "dead-b"]);
	});
});

describe("resumable repairs", () => {
	it("relink-entities walks past memories it cannot link", async () => {
		await seedMemory("m-1", "agent-a", "nothing to link here");
		await seedMemory("m-2", "agent-a", "nothing to link either");
		const first = (await (await post("/api/repair/relink-entities", { agentId: "agent-a", batchSize: 1 })).json()) as {
			cursor: string;
			remaining: number;
			complete: boolean;
		};
		expect(first).toMatchObject({ processed: 1, remaining: 1, complete: false });
		expect(first.cursor).not.toBe("m-1");
		const second = await post("/api/repair/relink-entities", {
			agentId: "agent-a",
			batchSize: 1,
			cursor: first.cursor,
		});
		expect(await second.json()).toMatchObject({ processed: 1, remaining: 0, complete: true });
	});

	it("backfill-hints enqueues one active job per memory and reports what remains", async () => {
		await seedMemory("h-1", "default", "first memory");
		await seedMemory("h-2", "default", "second memory");
		const first = await post("/api/repair/backfill-hints", { batchSize: 1 });
		expect(await first.json()).toMatchObject({ enqueued: 1, remaining: 1, complete: false });
		const again = await post("/api/repair/backfill-hints", { batchSize: 2 });
		expect(await again.json()).toMatchObject({ enqueued: 1, remaining: 0, complete: true });
		const jobs = await db
			.prepare("SELECT memory_id, COUNT(*) AS n FROM memory_jobs GROUP BY memory_id ORDER BY memory_id")
			.all();
		expect(jobs).toEqual([
			{ memory_id: "h-1", n: 1 },
			{ memory_id: "h-2", n: 1 },
		]);
	});
});

describe("resumable repair cursors are bound to their agent and repair", () => {
	async function relink(body: Record<string, unknown>): Promise<Response> {
		return await post("/api/repair/relink-entities", { batchSize: 1, ...body });
	}

	it("rejects another agent's relink cursor instead of reporting completion", async () => {
		await seedMemory("a1", "agent-a", "nothing to link for a1");
		await seedMemory("a2", "agent-a", "nothing to link for a2");
		await seedMemory("z1", "agent-b", "nothing to link for z1");
		const issued = (await (await relink({ agentId: "agent-b" })).json()) as { cursor: string };
		const foreign = await relink({ agentId: "agent-a", cursor: issued.cursor });
		expect(foreign.status).toBe(400);
		expect(await foreign.json()).toMatchObject({ outcome: { status: "invalid", field: "cursor" } });
		const raw = await relink({ agentId: "agent-a", cursor: "z1" });
		expect(raw.status).toBe(400);
	});

	it("rejects a cursor issued by a different repair", async () => {
		await seedMemory("h-1", "default", "hint me");
		const hints = (await (await post("/api/repair/backfill-hints", { batchSize: 1 })).json()) as { cursor: string };
		const crossKind = await relink({ agentId: "default", cursor: hints.cursor });
		expect(crossKind.status).toBe(400);
		expect(await crossKind.json()).toMatchObject({ outcome: { status: "invalid", field: "cursor" } });
		for (const path of ["/api/repair/re-embed-migration", "/api/repair/prune-generic-entities"]) {
			const response = await post(path, { agentId: "default", cursor: hints.cursor, dryRun: true });
			expect(response.status).toBe(400);
		}
	});

	it("rejects malformed cursors on every resumable repair", async () => {
		for (const path of [
			"/api/repair/relink-entities",
			"/api/repair/backfill-hints",
			"/api/repair/re-embed-migration",
			"/api/repair/prune-generic-entities",
		]) {
			const response = await post(path, { cursor: "not-a-cursor" });
			expect(response.status, path).toBe(400);
			expect(await response.json()).toMatchObject({ outcome: { status: "invalid", field: "cursor" } });
		}
	});

	it("rejects another agent's re-embed-migration cursor", async () => {
		const foreign = encodeRepairCursor("re-embed-migration", "agent-b", "z1");
		const response = await post("/api/repair/re-embed-migration", {
			agentId: "agent-a",
			cursor: foreign,
			dryRun: true,
		});
		expect(response.status).toBe(400);
	});

	it("still completes a multi-page resume for the issuing agent", async () => {
		await seedMemory("a1", "agent-a", "nothing to link for a1");
		await seedMemory("a2", "agent-a", "nothing to link for a2");
		await seedMemory("a3", "agent-a", "nothing to link for a3");
		await seedMemory("z1", "agent-b", "nothing to link for z1");
		let cursor: string | undefined;
		let pages = 0;
		for (;;) {
			const page = (await (await relink({ agentId: "agent-a", ...(cursor ? { cursor } : {}) })).json()) as {
				cursor: string;
				complete: boolean;
				processed: number;
			};
			pages += 1;
			cursor = page.cursor;
			if (page.complete) break;
			expect(pages).toBeLessThan(5);
		}
		expect(pages).toBe(3);
	});
});
