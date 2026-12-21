import { expect, test } from "bun:test";
import { Hono } from "hono";
import { registerConnectorRoutes } from "./connectors-routes";

test.each([
	["GET", "/api/connectors"],
	["POST", "/api/connectors"],
	["GET", "/api/connectors/fixture"],
	["GET", "/api/connectors/fixture/health"],
	["POST", "/api/connectors/fixture/sync"],
	["POST", "/api/connectors/fixture/sync/full?confirm=true"],
	["POST", "/api/connectors/resync"],
	["DELETE", "/api/connectors/fixture?cascade=true"],
])("%s %s is retired in favor of Sources", async (method, path) => {
	const app = new Hono();
	registerConnectorRoutes(app);
	const response = await app.request(path, {
		method,
		headers: { "content-type": "application/json" },
		...(method === "POST" ? { body: JSON.stringify({ provider: "filesystem", settings: { rootPath: 123 } }) } : {}),
	});
	expect(response.status).toBe(410);
	expect(await response.json()).toMatchObject({
		code: "CONNECTORS_RETIRED",
		replacement: { method: "POST", path: "/api/sources/obsidian" },
	});
});
