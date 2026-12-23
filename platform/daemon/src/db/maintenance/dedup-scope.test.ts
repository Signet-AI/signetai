import { type Connection as Database, openConnection } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { createMigrationDb, runMigrations } from "../../../../core/binding/test/migrations/fixture";
import { parseAuthConfig } from "../../auth";
import { DEFAULT_PIPELINE_V2 } from "../../config/memory-config";
import { registerRepairRoutes } from "../../http/routes/repair-routes";
import { createProviderTracker } from "../../telemetry/diagnostics/diagnostics";
import { createDbOwnerClient, type DbOwnerClient, DbOwnerDeadlineError } from "../owner/client";
import type { DbOwnerRequest, DbOwnerSubmitOptions } from "../owner/protocol";
import { closeRegisteredDbOwnerMaintenance, createDbOwnerMaintenance, registerDbOwnerMaintenance } from "./maintenance";
import { createRateLimiter, deduplicateMemories } from "./repair-actions";
import { startMaintenanceWorker } from "../../workers/maintenance";
import type { DbAccessor, ReadDb, WriteDb } from "../owner/accessor";

interface Identity {
	readonly agent: string;
	readonly project: string | null;
	readonly scope: string | null;
	readonly visibility: string;
}

const OWN: Identity = { agent: "agent-a", project: "project-a", scope: null, visibility: "private" };
const FOREIGN: ReadonlyArray<readonly [string, Identity]> = [
	["agent", { ...OWN, agent: "agent-b" }],
	["project", { ...OWN, project: "project-b" }],
	["scope", { ...OWN, scope: "scope-b" }],
	["visibility", { ...OWN, visibility: "global" }],
];

let db: Database;
let root: string;
let owner: DbOwnerClient;
let beforeWrite: (() => void) | undefined;
let reads = 0;
let sequence = 0;

const methods = {
	withReadDb<T>(fn: (readDb: ReadDb) => T): T {
		return fn(db as unknown as ReadDb);
	},
	withReadDbAsync<T>(fn: (readDb: ReadDb) => T | Promise<T>): Promise<T> {
		reads++;
		return Promise.resolve(fn(db as unknown as ReadDb));
	},
	withWriteTx<T>(fn: (writeDb: WriteDb) => T): T {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn(db as unknown as WriteDb);
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	},
	withWriteTxAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
		beforeWrite?.();
		return Promise.resolve(this.withWriteTx(fn));
	},
	withWriteDbAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
		return this.withWriteTxAsync(fn);
	},
	close(): void {},
};
const accessor: DbAccessor = methods;

function vector(angle: number, axis = 0): Float32Array {
	const values = new Float32Array(768);
	values[axis] = Math.cos(angle);
	values[axis + 1] = Math.sin(angle);
	return values;
}

function seed(id: string, identity: Identity, options: { content?: string; embedding?: Float32Array } = {}): void {
	const content = options.content ?? `content ${id}`;
	const embedding = options.embedding ?? vector(0);
	const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, sequence++)).toISOString();
	db.prepare(
		`INSERT INTO memories (id, content, content_hash, type, agent_id, project, scope, visibility, importance, created_at, updated_at, updated_by)
		 VALUES (?, ?, ?, 'fact', ?, ?, ?, ?, 0.5, ?, ?, 'test')`,
	).run(
		id,
		content,
		`hash:${content}`,
		identity.agent,
		identity.project,
		identity.scope,
		identity.visibility,
		createdAt,
		createdAt,
	);
	db.prepare(
		`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
		 VALUES (?, ?, ?, 768, 'memory', ?, ?, ?, ?)`,
	).run(`e-${id}`, `e-${id}`, Buffer.from(embedding.buffer), id, content, createdAt, identity.agent);
	db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(`e-${id}`, embedding);
}

function live(): string[] {
	return db
		.prepare("SELECT id FROM memories WHERE is_deleted = 0 ORDER BY id")
		.all<{ id: string }>()
		.map((row) => row.id);
}

async function request(path: string, body?: unknown): Promise<Response> {
	const app = new Hono();
	registerRepairRoutes(app, {
		authConfig: parseAuthConfig(undefined, "/tmp/signet-dedup-scope-test"),
		getDbAccessor: () => accessor,
	});
	if (body === undefined) return await app.request(path);
	return await app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

async function dedupe(extra: Record<string, unknown> = {}): Promise<unknown> {
	const response = await request("/api/repair/deduplicate", {
		agentId: OWN.agent,
		semanticEnabled: true,
		semanticThreshold: 0.9,
		...extra,
	});
	expect(response.status).toBe(200);
	return await response.json();
}

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "signet-dedup-scope-"));
	const dbPath = join(root, "signet.db");
	const setup = createMigrationDb(dbPath);
	runMigrations(setup);
	setup.exec(
		"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[768] distance_metric=cosine)",
	);
	setup.close();
	beforeWrite = undefined;
	reads = 0;
	owner = createDbOwnerClient({ dbPath });
	await owner.initialize(root);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath, owner }));
	db = openConnection(dbPath, {
		networkFilesystem: false,
		lock: "external",
		joinEpoch: owner.health().coreEpoch,
		now: new Date().toISOString(),
	});
}, 20_000);

afterEach(async () => {
	db.close();
	await closeRegisteredDbOwnerMaintenance();
	await owner.close();
	rmSync(root, { recursive: true, force: true });
}, 20_000);

describe.each(FOREIGN)("deduplication across a different %s", (dimension, other) => {
	it("merges identical and near-identical content only within one identity", async () => {
		seed("own", OWN, { content: "same text" });
		seed("other", other, { content: "same text" });
		seed("other-near", other, { content: "same text, nearly", embedding: vector(0.01) });
		seed("own-near", OWN, { content: "same text, almost", embedding: vector(0.02) });
		const otherRemoved = dimension === "agent" ? 0 : 1;

		expect(await dedupe()).toMatchObject({ affected: 1 + otherRemoved, clusters: 1 + otherRemoved });

		expect(live().filter((id) => id.startsWith("own"))).toHaveLength(1);
		expect(live().filter((id) => id.startsWith("other"))).toHaveLength(2 - otherRemoved);
	});
});

describe("deduplication scope", () => {
	it("finds the agent's duplicate when more than k foreign neighbors are nearer", async () => {
		seed("own-1", OWN);
		for (let i = 0; i < 70; i++) {
			seed(`foreign-${i}`, { ...OWN, agent: "agent-b", project: `p-${i}` });
		}
		seed("own-2", OWN, { embedding: vector(0.2) });

		expect(await dedupe()).toMatchObject({ affected: 1 });
		expect(live().filter((id) => id.startsWith("foreign"))).toHaveLength(70);
		expect(live().filter((id) => id.startsWith("own"))).toHaveLength(1);
	});

	it("skips a row that leaves the agent between discovery and the write", async () => {
		seed("own-1", OWN);
		seed("own-2", OWN, { embedding: vector(0.01) });
		beforeWrite = () => {
			db.prepare("UPDATE memories SET agent_id = 'agent-b' WHERE id = 'own-1'").run();
		};

		expect(await dedupe()).toMatchObject({ affected: 0 });
		expect(live()).toEqual(["own-1", "own-2"]);
	});

	it.each([
		["a neighbor", "own-1", ["own-1", "own-3"]],
		["the seed", "own-3", ["own-1", "own-2", "own-3"]],
	])("keeps %s that was rewritten between the search and the write", async (_role, rewritten, survivors) => {
		for (const id of ["own-1", "own-2", "own-3"]) seed(id, OWN);
		beforeWrite = () => {
			db.prepare("UPDATE memories SET content = 'unrelated', content_hash = 'unrelated' WHERE id = ?").run(rewritten);
		};

		await dedupe();

		const after = live();
		expect(after).toContain(rewritten);
		expect(after).toHaveLength(survivors.length);
	});

	it("stays on the daemon's own agent when the request names none", async () => {
		seed("default-1", { ...OWN, agent: "default" });
		seed("default-2", { ...OWN, agent: "default" }, { embedding: vector(0.01) });
		seed("own-1", OWN);
		seed("own-2", OWN, { embedding: vector(0.01) });

		await dedupe({ agentId: undefined });

		expect(live()).toEqual(["default-2", "own-1", "own-2"]);
	});

	it("records the affected identity in the audit history", async () => {
		seed("own-1", OWN);
		seed("own-2", OWN, { embedding: vector(0.01) });
		await dedupe();

		const row = db
			.prepare("SELECT agent_id, metadata FROM memory_history WHERE event = 'deleted'")
			.get<{ agent_id: string; metadata: string }>();
		expect(row?.agent_id).toBe("agent-a");
		expect(JSON.parse(JSON.parse(row?.metadata ?? "{}").identity)).toEqual({
			agentId: "agent-a",
			project: "project-a",
			scope: "__NULL__",
			visibility: "private",
			compartmentId: null,
		});
	});

	it("examines a capped number of candidates and says it stopped early", async () => {
		for (let i = 0; i < 130; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });

		expect(await dedupe()).toMatchObject({
			affected: 0,
			details: { semanticExamined: 100, semanticStoppedEarly: true },
		});
		expect(reads).toBeLessThanOrEqual(2);
		expect(await dedupe({ dryRun: true })).toMatchObject({
			details: { semanticExamined: 100, semanticStoppedEarly: true },
		});
	});

	it("continues from the cursor until it reaches an old duplicate pair", async () => {
		seed("old-1", OWN, { embedding: vector(0, 600) });
		seed("old-2", OWN, { embedding: vector(0.01, 600) });
		for (let i = 0; i < 148; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });

		const first = await dedupe();
		expect(first).toMatchObject({ affected: 0, details: { semanticStoppedEarly: true } });
		const cursor = Reflect.get(Reflect.get(Object(first), "details"), "cursor");
		expect(typeof cursor).toBe("string");

		expect(await dedupe({ cursor })).toMatchObject({
			affected: 1,
			details: { semanticStoppedEarly: false, cursor: null },
		});
		expect(live().filter((id) => id.startsWith("old"))).toHaveLength(1);
		const foreign = await request("/api/repair/deduplicate", { agentId: "agent-b", semanticEnabled: true, cursor });
		expect(foreign.status).toBe(400);
	});

	it("says rows remain when exact groups fill the batch, and hands back a usable cursor", async () => {
		seed("own-1", OWN, { content: "same text", embedding: vector(0, 10) });
		seed("own-2", OWN, { content: "same text", embedding: vector(0, 20) });
		seed("near-1", OWN);
		seed("near-2", OWN, { embedding: vector(0.01) });

		const first = await dedupe({ batchSize: 1 });
		expect(first).toMatchObject({ affected: 1, details: { semanticExamined: 0, semanticStoppedEarly: true } });
		const cursor = Reflect.get(Reflect.get(Object(first), "details"), "cursor");

		expect(await dedupe({ cursor })).toMatchObject({ affected: 1, details: { semanticStoppedEarly: false } });
	});

	it.each([
		["mid-run", "own-60", 2],
		["on the first row", "own-119", 3],
	])("stops at a starting row whose search times out %s, then resumes past it", async (_position, slow, expected) => {
		for (let i = 0; i < 120; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });
		await closeRegisteredDbOwnerMaintenance();
		const timesOut: DbOwnerClient = {
			...owner,
			submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
				const handle = owner.submit<Result>(request, options);
				if (request.kind !== "query" || request.statement.params?.[0] !== `e-${slow}`) return handle;
				handle.result.catch(() => {});
				return { ...handle, result: Promise.reject(new DbOwnerDeadlineError(handle.job.id)) };
			},
		};
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(root, "signet.db"), owner: timesOut }));

		const partial: unknown[] = [];
		let compared = 0;
		let cursor: unknown;
		let calls = 0;
		do {
			const result = Object(await dedupe({ cursor }));
			const details = Object(Reflect.get(result, "details"));
			compared += Number(Reflect.get(details, "semanticExamined"));
			if (Reflect.get(Object(Reflect.get(result, "outcome")), "status") === "partial") {
				partial.push(Reflect.get(result, "message"));
			}
			cursor = Reflect.get(details, "cursor") ?? undefined;
			calls++;
		} while (cursor !== undefined && calls < 5);

		expect(cursor).toBeUndefined();
		expect(calls).toBe(expected);
		expect(compared).toBe(119);
		expect(partial).toEqual([expect.stringContaining(slow)]);
	});

	it("reports merged exact duplicates even when the similarity search cannot run", async () => {
		seed("own-1", OWN, { content: "same text" });
		seed("own-2", OWN, { content: "same text" });
		await closeRegisteredDbOwnerMaintenance();
		const failing: DbOwnerClient = {
			...owner,
			submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
				if (options.operation?.startsWith("repair.semantic-duplicates")) throw new Error("owner failed");
				return owner.submit<Result>(request, options);
			},
		};
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(root, "signet.db"), owner: failing }));

		expect(await dedupe()).toMatchObject({ affected: 1, details: { semanticStoppedEarly: true } });
		expect(live()).toHaveLength(1);
	});

	it("finds every neighbor in its identity when strangers crowd the nearest rows", async () => {
		const other = { ...OWN, agent: "agent-b" };
		seed("own-near", OWN, { embedding: vector(0.0001) });
		for (let i = 0; i < 70; i++) seed(`other-${i}`, other, { embedding: vector(0.001 + i * 0.00001) });
		for (let i = 0; i < 4; i++) seed(`own-far-${i}`, OWN, { embedding: vector(0.01 + i * 0.0001) });
		seed("own-start", OWN, { embedding: vector(0) });

		expect(await dedupe()).toMatchObject({ affected: 5, clusters: 1 });
		expect(live().filter((id) => id.startsWith("own"))).toHaveLength(1);
		expect(live().filter((id) => id.startsWith("other"))).toHaveLength(70);
	});

	it("stops at its time limit and says so, on dry runs too", async () => {
		for (let i = 0; i < 5; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });

		for (const dryRun of [true, false]) {
			const result = await deduplicateMemories(
				accessor,
				DEFAULT_PIPELINE_V2,
				{ actor: "test", actorType: "operator", reason: "test", requestId: "test" },
				createRateLimiter(),
				{ agentId: OWN.agent, semanticEnabled: true, semanticBudgetMs: 0, dryRun },
			);
			expect(result.details).toMatchObject({ semanticExamined: 1, semanticStoppedEarly: true });
		}
	});

	it("reports similarity cleanup unavailable without the DB owner and changes nothing", async () => {
		seed("own-1", OWN, { content: "same text" });
		seed("own-2", OWN, { embedding: vector(0.01) });
		await closeRegisteredDbOwnerMaintenance();

		const response = await request("/api/repair/deduplicate", { agentId: OWN.agent, semanticEnabled: true });

		expect(await response.json()).toMatchObject({ outcome: { status: "unavailable" }, affected: 0 });
		expect(live()).toHaveLength(2);
	});

	it.each([
		{ batchSize: -1 },
		{ batchSize: 1.5 },
		{ batchSize: 501 },
		{ semanticThreshold: -1 },
		{ semanticThreshold: 2 },
	])("rejects %o before reading", async (extra) => {
		const response = await request("/api/repair/deduplicate", { agentId: OWN.agent, ...extra });
		expect(response.status).toBe(400);
		expect(reads).toBe(0);
	});

	it("advances every agent by one bounded batch on each maintenance cycle", async () => {
		for (const agent of ["agent-a", "agent-b"]) {
			for (const content of ["first", "second"]) {
				seed(`${agent}-${content}-1`, { ...OWN, agent }, { content });
				seed(`${agent}-${content}-2`, { ...OWN, agent }, { content });
			}
		}
		const repair = { ...DEFAULT_PIPELINE_V2.repair, dedupBatchSize: 1, dedupCooldownMs: 0 };
		const worker = startMaintenanceWorker(accessor, { ...DEFAULT_PIPELINE_V2, repair }, createProviderTracker(), null);
		worker.stop();

		await worker.tick();
		expect(live()).toHaveLength(6);
		await worker.tick();
		expect(live()).toHaveLength(4);
	});

	it("reports no exact duplicates for rows in different identities", async () => {
		seed("own", OWN, { content: "same text" });
		for (const [dimension, identity] of FOREIGN) seed(dimension, identity, { content: "same text" });

		const response = await request("/api/repair/dedup-stats?agentId=agent-a");
		expect(await response.json()).toEqual({ exactClusters: 0, exactExcess: 0, totalActive: 4 });
	});

	it("leaves every identity's copy alone during the maintenance worker's run", async () => {
		seed("own", OWN, { content: "same text" });
		for (const [dimension, identity] of FOREIGN) seed(dimension, identity, { content: "same text" });
		const before = live();
		const worker = startMaintenanceWorker(accessor, DEFAULT_PIPELINE_V2, createProviderTracker(), null);
		worker.stop();

		const cycle = await worker.tick();

		expect(cycle.executed.map((result) => result.action)).toContain("deduplicateMemories");
		expect(live()).toEqual(before);
	});
});
