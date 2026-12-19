import {
	classificationPrincipal,
	executeClassification,
	fixtureCall,
} from "../../memory/classifications/test-support/native-classification.test";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { currentClassificationFixture } from "../../memory/classifications/test-support/classification-fixture.test";
import { registerClassificationRoutes } from "./classification-routes";
import type { ClassificationCall } from "../../memory/classifications/classifications";

function routeFixture(eager = false) {
	const db = currentClassificationFixture();
	for (const user of ["alice", "bob", "carol"])
		classificationPrincipal(db, { userId: user, compliance: user === "carol" });
	const app = new Hono();
	app.use("*", async (c, next) => {
		const user = c.req.header("x-test-user") ?? "bob";
		const session = `fixture-${user}`;
		c.set("principal", {
			kind: "user",
			userId: user,
			role: "admin",
			groupIds: [],
			compliance: user === "carol",
			permissions: new Set(c.req.header("x-test-classify") === "0" ? [] : user === "carol" ? ["classify"] : []),
			credential: { kind: "session", id: session },
			sessionId: session,
			deviceId: null,
			harness: null,
			allowedProjects: null,
			boundAgentId: null,
		});
		await next();
	});
	const native = fixtureCall(db);
	const call: ClassificationCall = async (command) => {
		const response = await native(command);
		if (eager && command.op === "classification.mutate" && response.op === "enqueue") {
			const jobId = response.result.jobId;
			for (
				let turn = 0;
				turn < 20 && db.prepare("SELECT status FROM org_jobs WHERE id=?").get(jobId)?.status !== "complete";
				turn++
			)
				executeClassification(db, { op: "execute", jobId });
		}
		return response;
	};
	registerClassificationRoutes(app, { call });
	const json = (user: string, body: unknown, canClassify = true) => ({
		method: "POST",
		headers: { "content-type": "application/json", "x-test-user": user, "x-test-classify": canClassify ? "1" : "0" },
		body: JSON.stringify(body),
	});
	return { db, app, json };
}
test("HTTP classification cancellation enforces authority and waits for cleanup", async () => {
	const { db, app, json } = routeFixture();
	try {
		db.exec("INSERT INTO classifications(id,name) VALUES('cls_cancel','Cancel')");
		const actor = {
			userId: "carol",
			groupIds: [],
			local: false,
			compliance: true,
			boundAgentId: null,
			allowedProjects: null,
			credential: "session:carol",
		};
		const queued = executeClassification(db, {
			op: "enqueue",
			actor,
			id: "cls_cancel",
			target: { kind: "memory", id: "m", agentId: "default" },
			remove: false,
		});
		const { jobId } = await import("zod").then(({ z }) => z.object({ jobId: z.string() }).parse(queued));
		for (const who of ["alice", "bob"])
			for (const id of [jobId, "missing"])
				expect((await app.request(`/api/classifications/jobs/${id}/cancel`, json(who, {}))).status).toBe(403);
		expect((await app.request(`/api/classifications/jobs/${jobId}/cancel`, json("carol", {}, false))).status).toBe(403);
		const response = await app.request(`/api/classifications/jobs/${jobId}/cancel?wait=1`, json("carol", {}));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ jobId, status: "cancelled" });
		expect(db.query("SELECT status FROM org_jobs WHERE id=?").get(jobId)).toEqual({ status: "cancelled" });
	} finally {
		db.close();
	}
});

test("HTTP hides definitions, compliance classifies without content access and owners cannot remove", async () => {
	const { db, app, json } = routeFixture();
	const deniedCreation = json("carol", { name: "Blocked", audience: [] }, false);
	expect((await app.request("/api/classifications", deniedCreation)).status).toBe(403);
	const created = await app.request(
		"/api/classifications",
		json("carol", { name: "HR", audience: [{ kind: "user", id: "alice" }] }),
	);
	expect(created.status).toBe(201);
	const result: unknown = await created.json();
	if (typeof result !== "object" || result === null || !("id" in result) || typeof result.id !== "string")
		throw new Error("invalid creation");
	const id = result.id;
	const hidden = await app.request(`/api/classifications/${id}`);
	const missing = await app.request("/api/classifications/cls_absent");
	expect(hidden.status).toBe(404);
	expect(await hidden.text()).toBe(await missing.text());
	expect(await (await app.request("/api/classifications")).json()).toEqual([]);
	const target = { kind: "memory", id: "m", agentId: "default" };
	const deniedApply = json("carol", { target }, false);
	expect((await app.request(`/api/classifications/${id}/apply?wait=1`, deniedApply)).status).toBe(403);
	expect((await app.request(`/api/classifications/${id}/apply?wait=1`, json("alice", { target }))).status).toBe(202);
	const items = await app.request(`/api/classifications/${id}/items`, { headers: { "x-test-user": "carol" } });
	expect(items.status).toBe(200);
	expect(await items.json()).toEqual({
		items: [{ target_kind: "memory", target_id: "m", agent_id: "default" }],
		nextCursor: null,
	});
	expect((await app.request(`/api/classifications/${id}/remove?wait=1`, json("alice", { target }))).status).toBe(403);
	expect((await app.request(`/api/classifications/${id}/remove?wait=1`, json("carol", { target }))).status).toBe(202);
	db.close();
});

for (const op of ["apply", "remove", "preview"])
	test(`HTTP ${op} hides unaudienced definitions with the nonexistent response`, async () => {
		const { db, app, json } = routeFixture();
		db.exec(
			"INSERT INTO classifications(id,name) VALUES('cls_hr','HR');INSERT INTO classification_audience VALUES('cls_hr','user','alice')",
		);
		const body = { target: { kind: "memory", id: "m", agentId: "default" } };
		const hidden = await app.request(`/api/classifications/cls_hr/${op}?wait=1`, json("bob", body)),
			missing = await app.request(`/api/classifications/cls_absent/${op}?wait=1`, json("bob", body));
		expect(hidden.status).toBe(404);
		expect(await hidden.text()).toBe(await missing.text());
		db.close();
	});
test("HTTP duplicate names and malformed cursors are client errors", async () => {
	const { db, app, json } = routeFixture();
	const body = { name: "HR", audience: [] };
	expect((await app.request("/api/classifications", json("carol", body))).status).toBe(201);
	expect((await app.request("/api/classifications", json("carol", body))).status).toBe(409);
	const row = db.prepare("SELECT id FROM classifications WHERE name='HR'").get();
	if (typeof row?.id !== "string") throw new Error("missing classification");
	expect(
		(await app.request(`/api/classifications/${row.id}/items?cursor=%7B`, { headers: { "x-test-user": "carol" } }))
			.status,
	).toBe(400);
	db.close();
});
test("HTTP maps an already completed execution to conflict rather than a server error", async () => {
	const { db, app, json } = routeFixture(true);
	db.exec("INSERT INTO classifications(id,name) VALUES('cls_hr','HR')");
	expect(
		(
			await app.request(
				"/api/classifications/cls_hr/apply?wait=1",
				json("carol", { target: { kind: "memory", id: "m", agentId: "default" } }),
			)
		).status,
	).toBe(409);
	expect(db.prepare("SELECT status FROM org_jobs").get()).toEqual({ status: "complete" });
	db.close();
});
