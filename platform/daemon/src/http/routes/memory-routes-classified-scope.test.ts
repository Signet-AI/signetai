import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compartmentFor } from "@signet/core";
import { Hono } from "hono";
import type { Principal } from "../../auth/principal";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { recheckRelabelRead } from "../../recall/scope/relabel-gate";

const previousSignetPath = process.env.SIGNET_PATH;
const NOW = "2026-11-20T10:00:00.000Z";
let agentsDir = "";
let db: typeof import("../../db/owner/accessor");
let routes: typeof import("./memory-routes");
let sessions: typeof import("./session-routes");
let principals: typeof import("../../auth/principal");
let state: typeof import("./state.js");

function legacyReader(): Principal {
	return principals.legacyPrincipal({
		sub: "classified-scope-reader",
		role: "admin",
		scope: {},
		iat: 0,
		exp: Number.MAX_SAFE_INTEGER,
	});
}

function app(principal: Principal, duringRecall: () => void = () => {}): Hono {
	const hono = new Hono();
	hono.use("*", async (c, next) => {
		c.set("principal", principal);
		await next();
	});
	hono.use("*", recheckRelabelRead);
	hono.onError((error, c) => readPendingResponse(error, c) ?? c.text(error.message, 500));
	routes.registerMemoryRoutes(hono, {
		fetchEmbedding: async () => {
			duringRecall();
			return null;
		},
	});
	return hono;
}

async function ids(hono: Hono, path: string): Promise<{ readonly status: number; readonly ids: string[] }> {
	const res = await hono.request(`http://localhost${path}`);
	const body: unknown = await res.json();
	const rows =
		typeof body === "object" && body !== null
			? (Object.getOwnPropertyDescriptor(body, "results")?.value ??
				Object.getOwnPropertyDescriptor(body, "memories")?.value)
			: undefined;
	const found = Array.isArray(rows)
		? rows.flatMap((row: unknown) => {
				const id = typeof row === "object" && row !== null ? Object.getOwnPropertyDescriptor(row, "id")?.value : null;
				return typeof id === "string" ? [id] : [];
			})
		: [];
	return { status: res.status, ids: found.sort() };
}

beforeAll(async () => {
	agentsDir = mkdtempSync(join(tmpdir(), "signet-memory-classified-scope-"));
	mkdirSync(join(agentsDir, "memory"), { recursive: true });
	writeFileSync(join(agentsDir, "agent.yaml"), "embedding:\n  provider: none\nauth:\n  mode: local\n");
	process.env.SIGNET_PATH = agentsDir;
	db = await import("../../db/owner/accessor");
	routes = await import("./memory-routes");
	sessions = await import("./session-routes");
	principals = await import("../../auth/principal");
	state = await import("./state.js");
	state.reloadAuthState(agentsDir);
	await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
	db.getDbAccessor().withWriteTx((write) => {
		write
			.prepare("INSERT INTO classifications (id, name, created_at, updated_at) VALUES ('cls_hr', 'HR', ?, ?)")
			.run(NOW, NOW);
		const compartment = compartmentFor(write, ["cls_hr"]);
		if (compartment === null) throw new Error("compartment missing");
		const insert = write.prepare(
			`INSERT INTO memories (id, type, content, importance, created_at, updated_at, updated_by, agent_id, visibility, compartment_id)
			 VALUES (?, 'fact', ?, 0.9, ?, ?, 'test', 'default', 'global', ?)`,
		);
		insert.run("public-note", "quarterly planning notes for the atlas team", NOW, NOW, null);
		insert.run("hr-note", "quarterly planning compensation award for the atlas team", NOW, NOW, compartment);
	});
});

afterAll(async () => {
	await db.closeDbAccessor();
	if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousSignetPath;
	rmSync(agentsDir, { recursive: true, force: true });
});

describe("memory read routes resolve the caller's classification scope", () => {
	it("a credential outside every audience cannot find a classified memory through search", async () => {
		const hono = app(legacyReader());
		const own = await ids(hono, "/memory/search?q=quarterly&agentId=default");
		expect(own.status).toBe(200);
		expect(own.ids).toEqual(["public-note"]);
		const everyAgent = await ids(hono, "/memory/search?q=quarterly&agentId=all");
		expect(everyAgent.status).toBe(200);
		expect(everyAgent.ids).toEqual(["public-note"]);
	});

	it("a credential outside every audience cannot list or open a classified memory", async () => {
		const hono = app(legacyReader());
		expect((await ids(hono, "/api/memories?agentId=default")).ids).toEqual(["public-note"]);
		expect((await ids(hono, "/api/memories?agentId=all")).ids).toEqual(["public-note"]);
		const opened = await hono.request("http://localhost/api/memory/hr-note?agentId=default");
		expect(opened.status).toBe(404);
	});

	it("the local operator still reads every compartment", async () => {
		const hono = app(principals.localPrincipal());
		expect((await ids(hono, "/api/memories?agentId=default")).ids).toEqual(["hr-note", "public-note"]);
		expect((await ids(hono, "/api/memories?agentId=all")).ids).toEqual(["hr-note", "public-note"]);
		expect((await hono.request("http://localhost/api/memory/hr-note?agentId=default")).status).toBe(200);
	});
});

function relabelJob(status: "running" | "complete", agentId = "default"): void {
	db.getDbAccessor().withWriteTx((write) => {
		write
			.prepare(
				"INSERT OR REPLACE INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_relabel','classify',?,?,?,?)",
			)
			.run(
				status,
				JSON.stringify({ op: "enqueue", id: "cls_hr", target: { kind: "agent", id: agentId, agentId } }),
				NOW,
				NOW,
			);
	});
}

function recall(hono: Hono) {
	return hono.request("http://localhost/api/memory/recall", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ query: "quarterly", agentId: "default" }),
	});
}

const reads = [
	"/memory/search?q=quarterly&agentId=default",
	"/api/memories?agentId=default",
	"/api/memory/hr-note?agentId=default",
];

function sessionApp(): Hono {
	const hono = app(principals.localPrincipal());
	const idle = async () => ({});
	sessions.registerSessionRoutes(hono, {
		gitConfig: {
			enabled: false,
			autoCommit: false,
			autoSync: false,
			syncInterval: 300,
			remote: "origin",
			branch: "main",
		},
		stopGitSyncTimer: async () => {},
		startGitSyncTimer: () => {},
		getGitStatus: idle,
		gitPull: idle,
		gitPush: idle,
		gitSync: idle,
	});
	return hono;
}

describe("memory read routes while classification labels are changing", () => {
	it("holds a stored transcript, which checks the barrier inside its own read", async () => {
		db.getDbAccessor().withWriteTx((write) => {
			write
				.prepare(
					"INSERT OR IGNORE INTO session_transcripts(session_key,content,agent_id,created_at,updated_at) VALUES('held','User: hello','default',?,?)",
				)
				.run(NOW, NOW);
		});
		const hono = sessionApp();
		const read = () => hono.request("http://localhost/api/sessions/held/transcript?agent_id=default");
		relabelJob("running");
		const held = await read();
		expect(held.status).toBe(503);
		expect(await held.json()).toMatchObject({ reason: "classification_pending" });
		relabelJob("complete");
		expect((await read()).status).toBe(200);
	});

	afterEach(() => {
		db.getDbAccessor().withWriteTx((write) => {
			write.prepare("DELETE FROM org_jobs WHERE id='job_relabel'").run();
		});
	});

	it("answers every entitled read with a retryable classification_pending", async () => {
		const hono = app(principals.localPrincipal());
		relabelJob("running");
		for (const response of [
			...(await Promise.all(reads.map((path) => hono.request(`http://localhost${path}`)))),
			await recall(hono),
		]) {
			expect(response.status).toBe(503);
			expect(response.headers.get("retry-after")).toBe("1");
			expect(await response.json()).toMatchObject({ reason: "classification_pending", retryable: true });
		}
		relabelJob("complete");
		for (const path of reads) expect((await hono.request(`http://localhost${path}`)).status).toBe(200);
		expect((await recall(hono)).status).toBe(200);
	});

	it("leaves a credential outside every audience and another agent's job unaffected", async () => {
		relabelJob("running");
		const outsider = app(legacyReader());
		expect(await ids(outsider, "/api/memories?agentId=default")).toEqual({ status: 200, ids: [] });
		expect((await outsider.request("http://localhost/api/memory/hr-note?agentId=default")).status).toBe(404);
		relabelJob("running", "someone-else");
		expect((await ids(app(principals.localPrincipal()), "/api/memories?agentId=default")).status).toBe(200);
	});

	it("discards a response when a job is admitted while it is being built", async () => {
		const response = await recall(app(principals.localPrincipal(), () => relabelJob("running")));
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "classification_pending" });
	});

	it("discards a response when an unstarted repair appears while it is being built", async () => {
		const response = await recall(
			app(principals.localPrincipal(), () => {
				db.getDbAccessor().withWriteTx((write) => {
					write
						.prepare(
							"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job_relabel','recompute','running','{}',?)",
						)
						.run(NOW);
				});
			}),
		);
		expect(response.status).toBe(503);
	});

	it("discards a response when a job starts and finishes while it is being built", async () => {
		const response = await recall(app(principals.localPrincipal(), () => relabelJob("complete")));
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ reason: "classification_pending" });
	});
});

describe("barrier cost on gated reads", () => {
	async function barrierReads(work: () => Promise<number>): Promise<{ status: number; calls: number }> {
		const { getDbOwnerForAccessor } = await import("../../db/owner/runtime");
		const owner = await getDbOwnerForAccessor(db.getDbAccessor());
		const submit = spyOn(owner, "submit");
		try {
			const status = await work();
			const calls = submit.mock.calls.filter(([, options]) => options.operation === "classification.read").length;
			return { status, calls };
		} finally {
			submit.mockRestore();
		}
	}

	afterEach(() => {
		db.getDbAccessor().withWriteTx((write) => {
			write.prepare("DELETE FROM org_jobs WHERE id='job_relabel'").run();
		});
	});

	const gets = ["/api/sessions/held/transcript?agent_id=default", ...reads];

	it("adds no owner call to a gated read or hook while no job is unfinished", async () => {
		const hono = sessionApp();
		await hono.request("http://localhost/api/memories?agentId=default");
		for (const path of gets)
			expect({
				path,
				...(await barrierReads(async () => (await hono.request(`http://localhost${path}`)).status)),
			}).toEqual({
				path,
				status: 200,
				calls: 0,
			});
		const { watchRelabel, resolveReadScope } = await import("../../recall/scope/read-scope");
		const scope = await resolveReadScope(
			{ reach: { kind: "own", agentId: "default" }, projects: null },
			principals.localPrincipal(),
		);
		const hook = await barrierReads(async () => {
			const watch = await watchRelabel(scope);
			return watch.held === undefined && (await watch.changed()) === undefined ? 200 : 503;
		});
		expect(hook).toEqual({ status: 200, calls: 0 });
	});

	it("reads the marker once when another agent's job is unfinished", async () => {
		const hono = sessionApp();
		relabelJob("running", "someone-else");
		for (const path of gets)
			expect({
				path,
				...(await barrierReads(async () => (await hono.request(`http://localhost${path}`)).status)),
			}).toEqual({
				path,
				status: 200,
				calls: 1,
			});
	});
});
