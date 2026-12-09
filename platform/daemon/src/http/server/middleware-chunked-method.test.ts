import { initTestDbAccessor } from "../../runtime/testing/db-owner-fixture";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousSignetPath = process.env.SIGNET_PATH;
const agentsDir = mkdtempSync(join(tmpdir(), "signet-chunked-method-"));
mkdirSync(join(agentsDir, "memory"), { recursive: true });
mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
writeFileSync(join(agentsDir, ".daemon", "auth-secret"), "test-secret-key-32-bytes-min!!!!");
process.env.SIGNET_PATH = agentsDir;

type Seen = { method: string; url: string; header: string | null; body: string };

let server: ReturnType<typeof import("./server").createSignetHttpServer>;
let port = 0;
let state: typeof import("../routes/state.js");
let createToken: typeof import("../../auth").createToken;
let seen: Seen | null = null;
let downstreamMethod = "";
let closeDbAccessor: typeof import("../../db/owner/accessor").closeDbAccessor;

function send(
	method: string,
	options: { readonly chunked: boolean; readonly body?: string; readonly token?: string },
): Promise<{ status: number; json: Record<string, unknown> }> {
	const body = options.body ?? "";
	const lines = [
		`${method} /api/inference/probe?a=1 HTTP/1.1`,
		`Host: 127.0.0.1:${port}`,
		"Content-Type: application/json",
		"X-Probe: kept",
		"Connection: close",
		...(options.token ? [`Authorization: Bearer ${options.token}`] : []),
		options.chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${Buffer.byteLength(body)}`,
	];
	const payload = options.chunked
		? `${body.length > 0 ? `${Buffer.byteLength(body).toString(16)}\r\n${body}\r\n` : ""}0\r\n\r\n`
		: body;
	return new Promise((resolve, reject) => {
		const socket = createConnection({ host: "127.0.0.1", port }, () =>
			socket.write(`${lines.join("\r\n")}\r\n\r\n${payload}`),
		);
		let raw = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			raw += chunk;
		});
		socket.on("error", reject);
		socket.on("close", () => {
			const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1] ?? 0);
			const text = raw.slice(raw.indexOf("\r\n\r\n") + 4);
			const start = text.indexOf("{");
			resolve({ status, json: start >= 0 ? JSON.parse(text.slice(start, text.lastIndexOf("}") + 1)) : {} });
		});
	});
}

function mint(role: "admin" | "operator" | "readonly"): string {
	if (!state.authSecret) throw new Error("expected auth secret in team mode");
	return createToken(state.authSecret, { sub: `${role}-probe`, role, scope: { agent: "default" } }, 60);
}

beforeAll(async () => {
	const accessor = await import("../../db/owner/accessor");
	closeDbAccessor = accessor.closeDbAccessor;
	await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
	writeFileSync(
		join(agentsDir, "agent.yaml"),
		"auth:\n  mode: team\n  rateLimits:\n    forget:\n      windowMs: 60000\n      max: 30\n    modify:\n      windowMs: 60000\n      max: 60\n    batchForget:\n      windowMs: 60000\n      max: 5\n    admin:\n      windowMs: 60000\n      max: 10\n    recallLlm:\n      windowMs: 60000\n      max: 60\n",
	);
	state = await import("../routes/state.js");
	state.reloadAuthState(agentsDir);
	({ createToken } = await import("../../auth"));
	const { requirePermission } = await import("../../auth/middleware");
	const { Hono } = await import("hono");
	const { createSignetHttpServer } = await import("./server");
	const { registerGlobalMiddleware } = await import("./middleware");
	const app = new Hono();
	registerGlobalMiddleware(app);
	app.use("/api/inference/*", async (c, next) => {
		downstreamMethod = c.req.method;
		if (c.req.method === "GET") return requirePermission("diagnostics", state.authConfig)(c, next);
		return requirePermission("admin", state.authConfig)(c, next);
	});
	app.use("/", async (c, next) => {
		if (c.req.method === "HEAD") return c.body(null, 200);
		await next();
	});
	app.all("*", async (c) => {
		seen = {
			method: c.req.raw.method,
			url: c.req.url,
			header: c.req.header("x-probe") ?? null,
			body: c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.text(),
		};
		return c.json({ method: c.req.method, rawMethod: c.req.raw.method, body: seen.body });
	});
	server = createSignetHttpServer({ fetch: app.fetch });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	port = typeof address === "object" && address !== null ? address.port : 0;
});

afterAll(async () => {
	const closing = new Promise<void>((resolve) => server.close(() => resolve()));
	if ("closeAllConnections" in server) server.closeAllConnections();
	await closing;
	await closeDbAccessor();
	writeFileSync(join(agentsDir, "agent.yaml"), "auth:\n  mode: local\n");
	state.reloadAuthState(agentsDir);
	if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousSignetPath;
	rmSync(agentsDir, { recursive: true, force: true });
});

describe("method-gated middleware behind the body limit", () => {
	for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
		for (const chunked of [true, false]) {
			const label = `${method} ${chunked ? "chunked" : "content-length"}`;

			it(`${label}: downstream middleware sees ${method} and the handler keeps body, URL and headers`, async () => {
				seen = null;
				downstreamMethod = "";
				const res = await send(method, { chunked, body: '{"x":1}', token: mint("admin") });
				expect((await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" })).status).toBe(200);
				expect(downstreamMethod).toBe(method);
				expect(res.status).toBe(200);
				expect(res.json).toEqual({ method, rawMethod: method, body: '{"x":1}' });
				expect(seen).toEqual({
					method,
					url: `http://127.0.0.1:${port}/api/inference/probe?a=1`,
					header: "kept",
					body: '{"x":1}',
				});
			});

			it(`${label}: operator without admin is denied before the handler`, async () => {
				seen = null;
				const res = await send(method, { chunked, body: '{"x":1}', token: mint("operator") });
				expect(res.status).toBe(403);
				expect(String(res.json.error)).toContain("lacks 'admin'");
				expect(seen).toBeNull();
			});

			it(`${label}: readonly is denied for admin, not diagnostics`, async () => {
				seen = null;
				const res = await send(method, { chunked, body: '{"x":1}', token: mint("readonly") });
				expect(res.status).toBe(403);
				expect(String(res.json.error)).toContain("lacks 'admin'");
				expect(seen).toBeNull();
			});
		}
	}

	it("empty chunked POST keeps its method and is denied for operator", async () => {
		seen = null;
		const denied = await send("POST", { chunked: true, token: mint("operator") });
		expect(denied.status).toBe(403);
		expect(String(denied.json.error)).toContain("lacks 'admin'");
		expect(seen).toBeNull();
		const allowed = await send("POST", { chunked: true, token: mint("admin") });
		expect(allowed.status).toBe(200);
		expect(allowed.json).toEqual({ method: "POST", rawMethod: "POST", body: "" });
	});

	it("GET still needs only diagnostics", async () => {
		const res = await send("GET", { chunked: false, token: mint("operator") });
		expect(res.status).toBe(200);
		expect(res.json.method).toBe("GET");
	});

	for (const method of ["TRACE"]) {
		it(`${method} reaches the application instead of failing native construction`, async () => {
			const res = await send(method, { chunked: false });
			expect(res.status).toBe(401);
		});
	}

	it("rejects missing credentials", async () => {
		expect((await send("POST", { chunked: true, body: "{}" })).status).toBe(401);
	});
});
