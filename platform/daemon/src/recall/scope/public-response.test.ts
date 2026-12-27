import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { closeDbAccessor } from "../../db/owner/accessor";
import { readOrganization } from "../../auth/organization-store";
import { localPrincipal } from "../../auth/principal";
import { publicResponseValue, registerPublicReadResponse } from "./public-response";

const root = mkdtempSync(join(tmpdir(), "public-response-"));
beforeAll(async () => {
	await initTestDbAccessor(join(root, "signet.db"), { agentsDir: root });
});
afterAll(async () => {
	await closeDbAccessor();
	rmSync(root, { recursive: true, force: true });
});

const payload = {
	id: 7,
	rowid: 7,
	normalized_content: "local evidence",
	nested: [{ id: 8, content_hash: "local hash", kept: "yes" }],
};

test("local-mode public response mapping preserves base numeric ids and internal-field shapes", async () => {
	const app = new Hono();
	registerPublicReadResponse(app, "/local");
	app.get("/local", (c) => c.json(payload));
	expect(await (await app.request("/local")).json()).toEqual(payload);
});

test("organization responses are projected natively for the resolved reader", async () => {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("organization", await readOrganization());
		c.set("readResponseReader", {
			principal: { kind: "local" },
			requestedReach: { kind: "all" },
			projects: null,
			now: new Date().toISOString(),
		});
		await next();
	});
	registerPublicReadResponse(app, "/org");
	app.get("/org", (c) => c.json(payload));
	expect(await (await app.request("/org")).json()).toEqual({ nested: [{ kept: "yes" }] });
});

test("an organization response without a resolved reader fails closed", async () => {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("organization", await readOrganization());
		await next();
	});
	registerPublicReadResponse(app, "/org");
	app.get("/org", (c) => c.json(payload));
	const response = await app.request("/org");
	expect(response.status).toBe(500);
	expect(JSON.stringify(await response.json())).not.toContain("local evidence");
});

test("a response with no route-resolved reader is projected for the calling principal", async () => {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("organization", await readOrganization());
		c.set("principal", localPrincipal());
		await next();
	});
	registerPublicReadResponse(app, "/org/*");
	app.get("/org/manifest", (c) => c.json({ items: [{ id: "tool" }] }));
	app.post("/org/write", (c) => c.json(payload));
	const manifest = await app.request("/org/manifest");
	expect(manifest.status).toBe(200);
	expect(await manifest.json()).toEqual({ items: [{ id: "tool" }] });
	const written = await app.request("/org/write", { method: "POST" });
	expect(written.status).toBe(200);
	expect(await written.json()).toEqual({ nested: [{ kept: "yes" }] });
});

test("organization projection keeps field order and preserves __proto__ as JSON data", async () => {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("organization", await readOrganization());
		c.set("readResponseReader", {
			principal: { kind: "local" },
			requestedReach: { kind: "all" },
			projects: null,
			now: new Date().toISOString(),
		});
		await next();
	});
	registerPublicReadResponse(app, "/ordered");
	app.get("/ordered", (c) =>
		c.json({ zeta: 1, rowid: 2, alpha: { second: 1, ["__proto__"]: { kept: true }, __proto_: "distinct", first: 2 } }),
	);
	expect(await (await app.request("/ordered")).text()).toBe(
		'{"zeta":1,"alpha":{"second":1,"__proto__":{"kept":true},"__proto_":"distinct","first":2}}',
	);
});

test("public response values map non-JSON leaves to null in every mode", async () => {
	const value = { kept: "yes", missing: undefined, big: 10n, list: [undefined, () => 1] };
	const expected = { kept: "yes", missing: null, big: null, list: [null, null] };
	const app = new Hono();
	app.use("/org", async (c, next) => {
		c.set("organization", await readOrganization());
		c.set("readResponseReader", {
			principal: { kind: "local" },
			requestedReach: { kind: "all" },
			projects: null,
			now: new Date().toISOString(),
		});
		await next();
	});
	app.get("/local", async (c) => c.json(await publicResponseValue(c, value)));
	app.get("/org", async (c) => c.json(await publicResponseValue(c, value)));
	expect(await (await app.request("/local")).json()).toEqual(expected);
	expect(await (await app.request("/org")).json()).toEqual(expected);
});
