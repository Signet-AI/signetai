import { type Connection as Database, openConnection } from "@signet/core-binding";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Hono } from "hono";
import { createMigrationDb, runMigrations } from "../../../../core/binding/test/migrations/fixture";
import { parseAuthConfig } from "../../auth";
import { localPrincipal } from "../../auth/principal";
import { logger } from "../../runtime/logging/logger";
import { DEFAULT_PIPELINE_V2 } from "../../config/memory-config";
import { registerRepairRoutes } from "../../http/routes/repair-routes";
import { createProviderTracker } from "../../telemetry/diagnostics/diagnostics";
import {
	createDbOwnerClient,
	type DbOwnerClient,
	DbOwnerDeadlineError,
	DbOwnerDiedError,
	type DbOwnerSubmitOptions,
} from "../owner/client";
import type { DbOwnerRequest } from "../owner/protocol";
import { closeRegisteredDbOwnerMaintenance, createDbOwnerMaintenance, registerDbOwnerMaintenance } from "./maintenance";
import { createRateLimiter, deduplicateMemories } from "./repair-actions";
import { startMaintenanceWorker } from "../../workers/maintenance";
import type { DbAccessor, ReadDb, WriteDb } from "../owner/accessor";
import { closeDbAccessor, initDbAccessorLite } from "../owner/accessor";

interface Identity {
	readonly agent: string;
	readonly project: string | null;
	readonly scope: string | null;
	readonly visibility: string;
}

const OWN: Identity = { agent: "agent-a", project: "project-a", scope: null, visibility: "private" };
const LOCAL_REPAIR = {
	actor: "test",
	actorType: "operator",
	reason: "test",
	requestId: "test",
	dedupActor: { kind: "principal", principal: { kind: "local" } },
} as const;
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
		return fn(db);
	},
	withReadDbAsync<T>(fn: (readDb: ReadDb) => T | Promise<T>): Promise<T> {
		reads++;
		return Promise.resolve(fn(db));
	},
	withWriteTx<T>(fn: (writeDb: WriteDb) => T): T {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn(db);
			db.exec("COMMIT");
			return result;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	},
	withWriteTxAsync<T>(fn: (writeDb: WriteDb) => T): Promise<T> {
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

function replaceVector(id: string, embedding: Float32Array): void {
	db.prepare("DELETE FROM vec_embeddings WHERE id = ?").run(`e-${id}`);
	db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(`e-${id}`, embedding);
}

function addEmbedding(id: string, embedding: Float32Array): void {
	db.prepare(
		`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
		 SELECT ?, ?, ?, 768, 'memory', id, content, '2025-01-01T00:00:00.000Z', agent_id FROM memories WHERE id = ?`,
	).run(`old-${id}`, `old-${id}`, Buffer.from(embedding.buffer), id);
	db.prepare("INSERT INTO vec_embeddings (id, embedding) VALUES (?, ?)").run(`old-${id}`, embedding);
}

async function interceptOwner(
	before: (operation: string, params: readonly unknown[], options: DbOwnerSubmitOptions) => Error | undefined,
	delayMs = 0,
	delayed = ".window",
): Promise<void> {
	await closeRegisteredDbOwnerMaintenance();
	const intercepted: DbOwnerClient = {
		...owner,
		submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
			const params = request.kind === "query" ? (request.statement.params ?? []) : [];
			const failure = before(options.operation ?? "", params, options);
			const handle = owner.submit<Result>(request, options);
			if (failure) {
				handle.result.catch(() => {});
				return { ...handle, result: Promise.reject(failure) };
			}
			if (delayMs === 0 || !options.operation?.endsWith(delayed)) return handle;
			return { ...handle, result: handle.result.then(async (value) => Bun.sleep(delayMs).then(() => value)) };
		},
	};
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: join(root, "signet.db"), owner: intercepted }));
}

async function request(path: string, body?: unknown, open = (): DbAccessor => accessor): Promise<Response> {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		await next();
	});
	registerRepairRoutes(app, {
		authConfig: parseAuthConfig(undefined, "/tmp/signet-dedup-scope-test"),
		getDbAccessor: open,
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
	const client = createDbOwnerClient({ dbPath });
	owner = {
		...client,
		submit<Result>(request: DbOwnerRequest, options: DbOwnerSubmitOptions) {
			if (request.kind === "domain" && request.command.op === "memory.deduplicate") beforeWrite?.();
			return client.submit<Result>(request, options);
		},
	};
	await owner.initialize(root);
	registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath, owner }));
	initDbAccessorLite(
		dbPath,
		"builtin:sqlite-vec",
		() => owner.health(),
		() => {},
	);
	db = openConnection(dbPath, {
		networkFilesystem: false,
		lock: "external",
		joinEpoch: owner.health().coreEpoch,
		now: new Date().toISOString(),
	});
}, 20_000);

afterEach(async () => {
	db.close();
	await closeDbAccessor();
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
			scope: null,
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
		["on the first row", "own-119", 1],
	])("passes a row that times out %s only after it had the whole budget", async (_position, slow, timeouts) => {
		for (let i = 0; i < 120; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });
		await interceptOwner((_operation, params) =>
			params[0] === `e-${slow}` ? new DbOwnerDeadlineError(slow) : undefined,
		);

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
		expect(calls).toBe(3);
		expect(compared).toBe(119);
		expect(partial).toEqual(Array(timeouts).fill(expect.stringContaining(slow)));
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
		seed("own-unprojected", OWN, { embedding: vector(0, 30) });
		db.prepare("DELETE FROM vec_embeddings WHERE id = 'e-own-unprojected'").run();

		expect(await dedupe()).toMatchObject({ affected: 5, clusters: 1 });
		expect(live().filter((id) => id.startsWith("own"))).toHaveLength(2);
		expect(live().filter((id) => id.startsWith("other"))).toHaveLength(70);
	});

	it("stops at its time limit and says so, on dry runs too", async () => {
		for (let i = 0; i < 5; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });
		await interceptOwner(() => undefined, 1_100);

		for (const dryRun of [true, false]) {
			const result = await deduplicateMemories(accessor, DEFAULT_PIPELINE_V2, LOCAL_REPAIR, createRateLimiter(), {
				agentId: OWN.agent,
				semanticEnabled: true,
				semanticBudgetMs: 1_000,
				dryRun,
			});
			expect(result).toMatchObject({
				outcome: { status: "partial" },
				details: { semanticExamined: 1, semanticStoppedEarly: true, cursor: { id: "own-4" } },
			});
		}
	});

	it("gives every similarity query only the time left in the search", async () => {
		for (let i = 0; i < 3; i++) seed(`own-${i}`, OWN, { embedding: vector(0, i * 2) });
		const deadlines: number[] = [];
		await interceptOwner((operation, _params, options) => {
			if (operation.startsWith("repair.semantic-duplicates")) deadlines.push(options.deadlineMs);
			return undefined;
		});

		await deduplicateMemories(accessor, DEFAULT_PIPELINE_V2, LOCAL_REPAIR, createRateLimiter(), {
			agentId: OWN.agent,
			semanticEnabled: true,
			semanticBudgetMs: 3_000,
		});

		expect(deadlines.length).toBeGreaterThan(3);
		expect(Math.max(...deadlines)).toBeLessThanOrEqual(3_000);
	});

	it.each([".schema", ".candidates", ".window"])("reports a timed-out %s query as partial", async (stage) => {
		seed("own-1", OWN);
		seed("own-2", OWN, { embedding: vector(0.01) });
		await interceptOwner((operation) => (operation.endsWith(stage) ? new DbOwnerDeadlineError("slow") : undefined));

		expect(await dedupe()).toMatchObject({
			outcome: { status: "partial" },
			affected: 0,
			details: { semanticStoppedEarly: true },
		});
	});

	it.each([".schema", ".candidates", ".window"])(
		"reports unavailable and changes nothing when the owner dies at the %s query",
		async (stage) => {
			for (const id of ["own-1", "own-2", "own-3"]) seed(id, OWN);
			await interceptOwner((operation) => (operation.endsWith(stage) ? new DbOwnerDiedError() : undefined));

			const response = await request("/api/repair/deduplicate", { agentId: OWN.agent, semanticEnabled: true });

			expect(response.status).toBe(503);
			expect(await response.json()).toMatchObject({ outcome: { status: "unavailable" }, affected: 0 });
			expect(live()).toHaveLength(3);
		},
	);

	it.each([
		["the owner dies", () => new DbOwnerDiedError(), 503, "unavailable"],
		["the search fails", () => new Error("broken"), 500, "failed"],
	])("keeps earlier agents' results when %s on a later agent", async (_case, failure, status, outcome) => {
		for (const agent of ["agent-a", "agent-b", "agent-c"]) {
			seed(`${agent}-1`, { ...OWN, agent });
			seed(`${agent}-2`, { ...OWN, agent }, { embedding: vector(0.01) });
		}
		await interceptOwner((operation, params) =>
			operation.endsWith(".candidates") && params[0] === "agent-b" ? failure() : undefined,
		);

		const response = await request("/api/repair/deduplicate", { scope: "all", semanticEnabled: true });

		expect(response.status).toBe(status);
		expect(await response.json()).toMatchObject({
			outcome: { status: outcome },
			affected: 1,
			details: { failedAgent: "agent-b", agentsNotReached: expect.arrayContaining(["agent-c"]) },
		});
		expect(live()).toHaveLength(5);
	});

	it("still fails a single agent's request on an unexpected error", async () => {
		seed("own-1", OWN);
		await interceptOwner((operation) => (operation.endsWith(".candidates") ? new Error("broken") : undefined));

		const response = await request("/api/repair/deduplicate", { agentId: OWN.agent, semanticEnabled: true });

		expect(response.status).toBe(500);
	});

	it.each([".window", ".identity-neighbors"])(
		"skips a starting row whose vector is gone before the %s query",
		async (stage) => {
			for (let i = 0; i < 70; i++) {
				seed(`other-${i}`, { ...OWN, agent: "agent-b" }, { embedding: vector(0.001) });
			}
			seed("own-far", OWN, { embedding: vector(0.01) });
			seed("own-start", OWN);
			await interceptOwner((operation, params) => {
				if (operation.endsWith(stage)) db.prepare("DELETE FROM vec_embeddings WHERE id = ?").run(String(params[0]));
				return undefined;
			});

			expect(await dedupe()).toMatchObject({ outcome: { status: "completed" }, affected: 0 });
			expect(live()).toHaveLength(72);
		},
	);

	it.each(["own-1", "own-3"])("keeps a pair when the vector of %s is replaced before the write", async (replaced) => {
		seed("own-1", OWN);
		seed("own-3", OWN, { embedding: vector(0.01) });
		beforeWrite = () => replaceVector(replaced, vector(0, 40));

		expect(await dedupe()).toMatchObject({ affected: 0 });
		expect(live()).toEqual(["own-1", "own-3"]);
	});

	it("merges the rest of a group when one member is pinned before the write", async () => {
		for (const id of ["own-1", "own-2", "own-3"]) seed(id, OWN);
		beforeWrite = () => {
			db.prepare("UPDATE memories SET pinned = 1 WHERE id = 'own-1'").run();
		};

		expect(await dedupe()).toMatchObject({ affected: 1 });
		expect(live()).toContain("own-1");
		expect(live()).toHaveLength(2);
	});

	it("applies the semantic clusters previewed for episodic memories", async () => {
		seed("own-keeper", OWN);
		seed("own-duplicate", OWN, { embedding: vector(0.01) });
		seed("other-agent", { ...OWN, agent: "agent-b" });
		db.prepare("UPDATE memories SET memory_kind='episodic'").run();
		db.prepare("UPDATE memories SET importance=0.9 WHERE id='own-keeper'").run();
		expect(await dedupe({ dryRun: true })).toMatchObject({ affected: 0, clusters: 1 });
		expect(live()).toEqual(["other-agent", "own-duplicate", "own-keeper"]);
		expect(await dedupe()).toMatchObject({ affected: 1, clusters: 1 });
		expect(live()).toEqual(["other-agent", "own-keeper"]);
	});

	it.each(["own-keeper", "own-start"])("counts %s once when it has two embeddings", async (twice) => {
		seed("own-keeper", OWN);
		seed("own-start", OWN, { embedding: vector(0.01) });
		db.prepare("UPDATE memories SET importance = 0.9 WHERE id = 'own-keeper'").run();
		addEmbedding(twice, vector(0.02));

		expect(await dedupe()).toMatchObject({ affected: 1, clusters: 1, details: { semanticExamined: 1 } });
		expect(live()).toEqual(["own-keeper"]);
	});

	it.each([null, ""])("never merges a row whose owner is %p with the default agent's", async (ownerless) => {
		const byDefault = { ...OWN, agent: "default" };
		seed("default-exact", byDefault, { content: "same text", embedding: vector(0, 10) });
		seed("lost-exact", byDefault, { content: "same text", embedding: vector(0, 20) });
		seed("default-near", byDefault);
		seed("lost-near", byDefault, { embedding: vector(0.01) });
		db.prepare("UPDATE memories SET agent_id = ? WHERE id LIKE 'lost-%'").run(ownerless);

		expect(await dedupe({ agentId: "default" })).toMatchObject({ affected: 0 });
		expect(live()).toHaveLength(4);
	});

	it.each([
		["exact", "same text"],
		["similar", undefined],
	])("keeps an %s pair when one row loses its owner before the write", async (_kind, content) => {
		const byDefault = { ...OWN, agent: "default" };
		seed("default-1", byDefault, { content });
		seed("default-2", byDefault, { content, embedding: vector(0.01) });
		beforeWrite = () => {
			db.prepare("UPDATE memories SET agent_id = NULL WHERE id = 'default-1'").run();
		};

		expect(await dedupe({ agentId: "default" })).toMatchObject({ affected: 0 });
		expect(live()).toHaveLength(2);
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

	it.each([
		["a neighbor, which spares the note that only matches the start", "n1", ["n1", "n2"]],
		["the start, which every member matches", "start", ["start"]],
	])("removes only notes that match the kept one when it is %s", async (_case, keeper, survivors) => {
		seed("n1", OWN, { embedding: vector(0.35) });
		seed("n2", OWN, { embedding: vector(-0.35) });
		seed("start", OWN);
		db.prepare("UPDATE memories SET importance = 0.9 WHERE id = ?").run(keeper);

		expect(await dedupe()).toMatchObject({ affected: 3 - survivors.length, clusters: 1 });
		expect(live()).toEqual(survivors);
	});

	it("never removes a note that the same run kept", async () => {
		seed("n70", OWN, { embedding: vector(0.7) });
		seed("n35", OWN, { embedding: vector(0.35) });
		seed("n0", OWN);
		db.prepare("UPDATE memories SET importance = 0.8 WHERE id = 'n35'").run();
		db.prepare("UPDATE memories SET importance = 0.9 WHERE id = 'n70'").run();

		expect(await dedupe()).toMatchObject({ affected: 1, clusters: 1 });
		expect(live()).toEqual(["n35", "n70"]);
	});

	it("removes the one member of three that matches the kept neighbor", async () => {
		seed("far-1", OWN, { embedding: vector(-0.35) });
		seed("far-2", OWN, { embedding: vector(-0.3) });
		seed("kept", OWN, { embedding: vector(0.35) });
		seed("start", OWN);
		db.prepare("UPDATE memories SET importance = 0.9 WHERE id = 'kept'").run();

		expect(await dedupe()).toMatchObject({ affected: 1, clusters: 1 });
		expect(live()).toEqual(["far-1", "far-2", "kept"]);
	});

	it.each([
		["exact", "same text", false],
		["similar", undefined, true],
	])(
		"keeps an %s pair apart when one scope is NULL and the other the text __NULL__",
		async (_kind, content, semantic) => {
			seed("null-scope", { ...OWN, scope: null }, { content });
			seed("text-scope", { ...OWN, scope: "__NULL__" }, { content });

			expect(await dedupe({ semanticEnabled: semantic })).toMatchObject({ affected: 0 });
			expect(live()).toHaveLength(2);
		},
	);

	const agentFailures = [
		["a synchronous throw", () => new Error("broken"), true, 500, "failed"],
		["a rejection", () => new Error("broken"), false, 500, "failed"],
		["owner death", () => new DbOwnerDiedError(), false, 503, "unavailable"],
	] as const;
	const positions = [
		["first", 3, 0],
		["middle", 3, 1],
		["last", 3, 3],
		["only", 0, 0],
	] as const;
	const repairRoutes = ["deduplicate", "prune-chunk-groups", "prune-singleton-entities"];
	it.each(
		repairRoutes.flatMap((route) =>
			positions.flatMap((position) => agentFailures.map((failure) => [route, ...position, ...failure] as const)),
		),
	)(
		"%s reports the %s of %i seeded agents (index %i) failing by %s",
		async (route, _position, seeded, index, _kind, failure, synchronous, status, outcome) => {
			for (const agent of ["agent-a", "agent-b", "agent-c"].slice(0, seeded)) seed(agent, { ...OWN, agent });
			let opened = 0;

			const response = await request(`/api/repair/${route}`, { scope: "all", dryRun: true }, () => {
				if (opened++ !== index + 1) return accessor;
				if (synchronous) throw failure();
				return { ...accessor, withReadDbAsync: () => Promise.reject(failure()) };
			});

			expect(response.status).toBe(status);
			if (status === 503) expect(response.headers.get("Retry-After")).toBe("1");
			const total = seeded === 0 ? 1 : seeded + 1;
			const body = Object(await response.json());
			expect(body).toMatchObject({ outcome: { status: outcome } });
			const details = Object(Reflect.get(body, "details"));
			expect(details).toMatchObject({ agents: total, failedAgent: expect.any(String) });
			expect(Reflect.get(details, "agentsNotReached")).toHaveLength(total - index - 1);
		},
		20_000,
	);

	it.each([".schema", ".projection", ".candidates", ".window", ".identity-neighbors"])(
		"stops handing out pages when every %s query times out",
		async (stage) => {
			for (let i = 0; i < 70; i++) seed(`other-${i}`, { ...OWN, agent: "agent-b" }, { embedding: vector(0.001) });
			for (let i = 0; i < 3; i++) seed(`own-${i}`, OWN, { embedding: vector(0.01 + i * 0.001) });
			let timeouts = 0;
			await interceptOwner((operation) => {
				if (!operation.endsWith(stage)) return undefined;
				timeouts++;
				return new DbOwnerDeadlineError("slow");
			});

			const cursors: unknown[] = [];
			let cursor: unknown;
			do {
				const result = await dedupe({ cursor, semanticThreshold: 0.1 });
				cursor = Reflect.get(Object(Reflect.get(Object(result), "details")), "cursor") ?? undefined;
				cursors.push(cursor);
			} while (cursor !== undefined && cursors.length < 6);

			expect(timeouts).toBeGreaterThan(0);
			expect(cursor).toBeUndefined();
			expect(new Set(cursors).size).toBe(cursors.length);
		},
	);

	it.each([".schema", ".projection", ".candidates"])(
		"submits nothing once the %s query has used up the budget",
		async (stage) => {
			seed("own-1", OWN);
			seed("own-2", OWN, { embedding: vector(0.01) });
			const submitted: string[] = [];
			await interceptOwner(
				(operation) => {
					if (operation.startsWith("repair.semantic-duplicates")) submitted.push(operation);
					return undefined;
				},
				1_100,
				stage,
			);

			const result = await deduplicateMemories(accessor, DEFAULT_PIPELINE_V2, LOCAL_REPAIR, createRateLimiter(), {
				agentId: OWN.agent,
				semanticEnabled: true,
				semanticBudgetMs: 1_000,
			});

			expect(submitted.at(-1)).toEndWith(stage);
			expect(result).toMatchObject({
				outcome: { status: "partial", reason: expect.stringContaining("before it could start") },
				affected: 0,
				details: { semanticStoppedEarly: true, cursor: null },
			});
		},
	);

	const writeFailures = [
		["a failed write", () => new Error("broken"), 500, "failed"],
		["owner death", () => new DbOwnerDiedError(), 503, "unavailable"],
		["a write deadline", () => new DbOwnerDeadlineError("slow"), 503, "unavailable"],
	] as const;
	const groups = [
		["exact", false],
		["similar", false],
		["exact", true],
		["similar", true],
	] as const;
	it.each(groups.flatMap((group) => writeFailures.map((failure) => [...group, ...failure] as const)))(
		"counts the %s group merged before %j (all agents) meets %s",
		async (kind, all, _case, failure, status, outcome) => {
			for (const [pair, axis] of [
				["first", 0],
				["second", 2],
			] as const) {
				const content = kind === "exact" ? pair : undefined;
				seed(`${pair}-1`, OWN, { content, embedding: vector(0, axis) });
				seed(`${pair}-2`, OWN, { content, embedding: vector(0.01, axis) });
			}
			let writes = 0;
			beforeWrite = () => {
				if (++writes === 2) throw failure();
			};
			const logged = spyOn(logger, "error");
			const target = all ? { scope: "all" } : { agentId: OWN.agent };
			const body = { ...target, semanticEnabled: true, semanticThreshold: 0.9 };

			const response = await request("/api/repair/deduplicate", body);

			expect(response.status).toBe(status);
			const result = Object(await response.json());
			expect(result).toMatchObject({ outcome: { status: outcome }, affected: 1 });
			expect(logged).toHaveBeenCalled();
			logged.mockRestore();
			expect(live()).toHaveLength(3);
			const details = Object(Reflect.get(result, "details"));
			expect(details).toMatchObject({ semanticStoppedEarly: true });
			const cursor: unknown = all
				? Reflect.get(Object(Reflect.get(details, "cursors")), OWN.agent)
				: Reflect.get(details, "cursor");
			expect(cursor).toEqual(expect.any(String));

			beforeWrite = undefined;
			await dedupe({ cursor });
			expect(live()).toHaveLength(2);
		},
		20_000,
	);

	it("spends the rate limit on a run that lost the owner after merging", async () => {
		for (const content of ["first", "second"]) {
			seed(`${content}-1`, OWN, { content });
			seed(`${content}-2`, OWN, { content });
		}
		let writes = 0;
		beforeWrite = () => {
			if (++writes === 2) throw new DbOwnerDiedError();
		};
		const limiter = createRateLimiter();
		const recorded = spyOn(limiter, "record");

		const result = await deduplicateMemories(accessor, DEFAULT_PIPELINE_V2, LOCAL_REPAIR, limiter, {
			agentId: OWN.agent,
		});

		expect(result).toMatchObject({ outcome: { status: "unavailable" }, affected: 1, clusters: 1 });
		expect(recorded).toHaveBeenCalledTimes(1);
	});

	it("says an all-agent search stopped early when an agent's search did not start", async () => {
		seed("agent-a", OWN);
		await interceptOwner((operation) =>
			operation.endsWith(".candidates") ? new DbOwnerDeadlineError("slow") : undefined,
		);

		const response = await request("/api/repair/deduplicate", { scope: "all", semanticEnabled: true });

		expect(await response.json()).toMatchObject({
			outcome: { status: "partial" },
			details: { semanticStoppedEarly: true, cursors: {} },
		});
	});
});
