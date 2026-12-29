import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { parseAuthConfig } from "../../auth/config";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { claimOrganization, ensureSetupToken, organizationQuery, statement } from "../../auth/organization-store";
import { createToken, generateSecret } from "../../auth/tokens";
import { closeDbAccessor } from "../../db/owner/accessor";
import { closeDbOwner } from "../../db/owner/runtime";
import { registerMemoryRoutes } from "./memory-routes";

async function fixture(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "memory-write-parity-"));
	try {
		await initTestDbAccessor(join(dir, "data.db"), { agentsDir: dir });
		await run(dir);
	} finally {
		await closeDbOwner();
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	}
}

function appFor(dir: string, mode: "team" | "hybrid", secret: ReturnType<typeof generateSecret>) {
	const app = new Hono();
	app.use("*", createIdentityMiddleware(parseAuthConfig({ mode }, dir), secret));
	registerMemoryRoutes(app, { fetchEmbedding: async () => null });
	return app;
}

function send(app: Hono, token: string, method: string, path: string, body: Record<string, unknown>) {
	return app.request(`/api/memory/${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function readAuthors(label?: string) {
	return organizationQuery(
		statement(
			"SELECT DISTINCT author_user_id FROM memories WHERE (? IS NULL OR instr(content,?) > 0) ORDER BY author_user_id",
			[label ?? null, label ?? null],
			"all",
		),
	);
}

async function remember(app: Hono, token: string, input: Record<string, unknown>) {
	const response = await send(app, token, "POST", "remember", { visibility: "private", ...input });
	const body = await response.json();
	expect({ status: response.status, body }).toMatchObject({ status: 200 });
	return body;
}

for (const mode of ["team", "hybrid"] as const) {
	test(`${mode} agent tokens replay private memories and preserve author attribution`, () =>
		fixture(async (dir) => {
			const secret = generateSecret();
			const app = appFor(dir, mode, secret);
			for (const scope of [{ agent: "default" }, { agent: "default", user: "not-a-session-user" }]) {
				const label = scope.user ?? "unbound-user";
				const token = createToken(secret, { sub: label, role: "agent", scope }, 60);
				for (const input of [
					{ content: `Keyed private evidence ${label}`, idempotencyKey: `key-${label}` },
					{ content: `Hashed private evidence ${label}` },
					{ content: `Private source evidence ${label}`, sourceId: `source-${label}` },
				]) {
					const saved = await remember(app, token, input);
					expect(await remember(app, token, input)).toMatchObject({ id: saved.id, deduped: true });
				}
				const chunked = {
					content: Array.from({ length: 32 }, (_, index) => `Distinct private sentence ${label} ${index}.`).join(" "),
					idempotencyKey: `chunks-${label}`,
				};
				const saved = await remember(app, token, chunked);
				expect(saved.chunked).toBe(true);
				expect(saved.ids.length).toBeGreaterThan(1);
				expect(await remember(app, token, chunked)).toMatchObject({ ids: saved.ids, deduped: true });
				expect(await readAuthors(label)).toEqual([{ author_user_id: scope.user ?? null }]);
				expect((await send(app, token, "DELETE", saved.ids[0], { reason: "retire chunk" })).status).toBe(200);
			}
		}));
}

test("agent and unbound admin tokens can mutate an agent-owned private memory", () =>
	fixture(async (dir) => {
		const secret = generateSecret();
		const app = appFor(dir, "team", secret);
		const agent = createToken(secret, { sub: "owner", role: "agent", scope: { agent: "default" } }, 60);
		const outsider = createToken(secret, { sub: "outsider", role: "agent", scope: { agent: "elsewhere" } }, 60);
		const admin = createToken(secret, { sub: "admin", role: "admin", scope: {} }, 60);
		const { id } = await remember(app, agent, { content: "Private evidence subject to correction" });
		const patch = { importance: 0.7, reason: "correction" };
		expect((await send(app, outsider, "PATCH", id, patch)).status).toBe(404);
		expect((await send(app, agent, "PATCH", id, patch)).status).toBe(200);
		expect((await send(app, agent, "DELETE", id, { reason: "temporary deletion" })).status).toBe(200);
		expect((await send(app, agent, "POST", `${id}/recover`, { reason: "restore" })).status).toBe(200);
		await remember(app, agent, { content: "Private corrected evidence", supersedes: id });
		const separate = await remember(app, agent, { content: "Private evidence removable by admin" });
		expect((await send(app, admin, "DELETE", separate.id, { reason: "admin deletion" })).status).toBe(200);
	}));

test("a real organization user session remains the author of private writes and retries", () =>
	fixture(async (dir) => {
		const setup = await ensureSetupToken();
		if (!setup) throw new Error("Missing organization setup token");
		const organization = await claimOrganization({
			setupToken: setup,
			organizationName: "Memory parity",
			admin: { username: "alice", displayName: "Alice", password: "test fixture password only" },
		});
		const app = appFor(dir, "team", generateSecret());
		const token = organization.accessToken;
		const input = { content: "Private evidence attributed to an organization user", idempotencyKey: "private-user" };
		const { id } = await remember(app, token, input);
		expect(await remember(app, token, input)).toMatchObject({ id, deduped: true });
		expect(await readAuthors()).toEqual([{ author_user_id: organization.user.id }]);
		expect((await send(app, token, "DELETE", id, { reason: "retire personal evidence" })).status).toBe(200);
	}));
