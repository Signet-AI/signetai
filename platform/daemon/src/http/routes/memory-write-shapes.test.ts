import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { parseAuthConfig } from "../../auth/config";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { organizationQuery, statement } from "../../auth/organization-store";
import { createToken, generateSecret } from "../../auth/tokens";
import { closeDbAccessor } from "../../db/owner/accessor";
import { closeDbOwner } from "../../db/owner/runtime";
import { createMcpServer } from "../mcp/tools";
import { registerMemoryRoutes } from "./memory-routes";

async function fixture(run: (app: Hono, authorization: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "memory-evidence-"));
	try {
		await initTestDbAccessor(join(dir, "data.db"), { agentsDir: dir });
		const secret = generateSecret();
		const token = createToken(secret, { sub: "writer", role: "agent", scope: { agent: "default" } }, 60);
		const app = new Hono();
		app.use("*", createIdentityMiddleware(parseAuthConfig({ mode: "team" }, dir), secret));
		registerMemoryRoutes(app, { fetchEmbedding: async () => null });
		await run(app, `Bearer ${token}`);
	} finally {
		await closeDbOwner();
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	}
}

const entity = { source: "planet", relationship: "orbits", target: "star" };
const evidence = [
	{ entities: [entity], aspects: [] },
	{ entities: [{ ...entity, confidence: 0.8, note: "Observation retained as submitted" }], aspects: [] },
	{ entities: [], aspects: [{ entity: "planet", aspect: "surface", value: "rocky" }] },
	{ entities: [], aspects: [{ entityName: "planet", aspect: "surface" }] },
];

async function readEvidence(content: string): Promise<unknown> {
	const row = await organizationQuery(
		statement("SELECT evidence_meta FROM memories WHERE content=?", [content], "get"),
	);
	if (typeof row !== "object" || row === null || !("evidence_meta" in row) || typeof row.evidence_meta !== "string") {
		throw new Error("No stored structured evidence");
	}
	return JSON.parse(row.evidence_meta);
}

for (const [index, structured] of evidence.entries()) {
	test(`HTTP preserves structured evidence shape ${index}`, () =>
		fixture(async (app, authorization) => {
			const content = `Observation with structured evidence ${index}`;
			const response = await app.request("/api/memory/remember", {
				method: "POST",
				headers: { authorization, "content-type": "application/json" },
				body: JSON.stringify({ content, structured }),
			});
			const body = await response.json();
			expect({ status: response.status, body }).toMatchObject({
				status: 200,
				body: { structured: true, structured_applied: false },
			});
			expect(await readEvidence(content)).toEqual(structured);
		}));
}

test("MCP memory_store accepts an entity with omitted confidence", () =>
	fixture(async (app, authorizationHeader) => {
		const client = new Client({ name: "memory-store-contract", version: "1.0.0" });
		const server = await createMcpServer({
			daemonUrl: "http://127.0.0.1:9",
			authorizationHeader,
			allowEnvironmentAuth: false,
			agentId: "default",
			request: async (url, init) => app.request(url, init),
		});
		const [reader, writer] = InMemoryTransport.createLinkedPair();
		try {
			await server.connect(writer);
			await client.connect(reader);
			const content = "Observation sent through MCP memory_store";
			const result = await client.callTool({
				name: "memory_store",
				arguments: { content, hints: ["Find the astronomical observation"], structured: { entities: [entity] } },
			});
			expect(result).toMatchObject({
				content: [{ type: "text", text: expect.stringContaining('"structured": true') }],
			});
			expect(await readEvidence(content)).toEqual({ entities: [entity], aspects: [] });
		} finally {
			await client.close();
			await server.close();
		}
	}));

test("batch modify does not attach an error to a missing memory", () =>
	fixture(async (app, authorization) => {
		const response = await app.request("/api/memory/modify", {
			method: "POST",
			headers: { authorization, "content-type": "application/json" },
			body: JSON.stringify({ reason: "batch correction", patches: [{ id: "absent", importance: 0.5 }] }),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ total: 1, updated: 0, results: [{ id: "absent", status: "not_found" }] });
	}));
