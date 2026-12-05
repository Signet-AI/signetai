import "../../../../tests/support/connector-safety.js";
import { afterEach, expect, test } from "bun:test";
import { CSRF_COOKIE_HEADER, authCookieNames } from "@signet/core/auth-cookies";
import { SignetTransport, type RequestControl, sleep } from "../transport.js";
import {
	SignetApiError,
	SignetForbiddenError,
	SignetResponseError,
	SignetTimeoutError,
	SignetUnauthorizedError,
} from "../errors.js";

const servers: ReturnType<typeof Bun.serve>[] = [];
function server(fetch: (req: Request) => Response | Promise<Response>) {
	const instance = Bun.serve({ port: 0, fetch });
	servers.push(instance);
	return instance.url.origin;
}
afterEach(() => {
	for (const s of servers) s.stop(true);
});

test("authenticated cross-origin redirects are refused without forwarding credentials", async () => {
	const foreignRequests: boolean[] = [];
	const foreign = server((req) => {
		foreignRequests.push(req.headers.has("authorization"));
		return Response.json({ ok: true });
	});
	const credential = crypto.randomUUID();
	const initialRequests: boolean[] = [];
	const origin = server((req) => {
		initialRequests.push(req.headers.get("authorization") === `Bearer ${credential}`);
		return Response.redirect(`${foreign}/capture`, 302);
	});
	const client = new SignetTransport({ baseUrl: origin, retries: 0, credentialProvider: async () => credential });
	await expect(client.get("/redirect")).rejects.toThrow();
	expect(initialRequests).toEqual([true]);
	expect(foreignRequests).toEqual([]);
});

test.each([
	{ deadline: Number.POSITIVE_INFINITY },
	{ deadline: Number.NEGATIVE_INFINITY },
	{ deadline: Number.NaN },
	{ timeoutMs: Number.POSITIVE_INFINITY, deadline: Date.now() + 10000 },
	{ timeoutMs: Number.NaN, deadline: Date.now() + 10000 },
])("invalid individual request bounds fail before credential lookup: %j", async (control: RequestControl) => {
	let lookups = 0;
	const client = new SignetTransport({
		baseUrl: "https://unused.example",
		retries: 0,
		credentialProvider: async () => {
			lookups++;
			throw new Error("Unexpected credential lookup");
		},
	});
	await expect(client.get("/health", undefined, control)).rejects.toBeInstanceOf(RangeError);
	expect(lookups).toBe(0);
});

for (const status of [401, 403] as const) {
	test(`long JSON error preserves machine fields before human-message truncation; status=${status}`, async () => {
		const reason = status === 401 ? "expired" : "permission";
		const baseUrl = server(() => Response.json({ error: "x".repeat(8192), reason, required: "audit" }, { status }));
		try {
			await new SignetTransport({ baseUrl }).get("/rejected");
			expect.unreachable();
		} catch (error) {
			expect(error).toMatchObject({ status, reason });
			if (!(error instanceof SignetApiError)) throw error;
			expect(error.body).toMatchObject({ reason, required: "audit" });
			expect(error.message.length).toBeLessThanOrEqual(4096);
		}
	});
}

test("oversized error JSON is rejected rather than parsed from a truncated prefix", async () => {
	const baseUrl = server(() => Response.json({ error: "x".repeat(1024 * 1024), reason: "expired" }, { status: 401 }));
	await expect(new SignetTransport({ baseUrl }).get("/oversized")).rejects.toBeInstanceOf(SignetResponseError);
});

test("auth rejection retains status, reason and required permission", async () => {
	const baseUrl = server((req) =>
		Response.json(
			req.url.endsWith("denied")
				? { error: "Denied", reason: "permission", required: "audit" }
				: { error: "Expired", reason: "expired" },
			{ status: req.url.endsWith("denied") ? 403 : 401 },
		),
	);
	const transport = new SignetTransport({ baseUrl });
	try {
		await transport.get("/expired");
		expect.unreachable();
	} catch (error) {
		expect(error).toBeInstanceOf(SignetUnauthorizedError);
		if (!(error instanceof SignetUnauthorizedError)) throw error;
		expect(error.status).toBe(401);
		expect(error.reason).toBe("expired");
	}
	try {
		await transport.get("/denied");
		expect.unreachable();
	} catch (error) {
		expect(error).toBeInstanceOf(SignetForbiddenError);
		if (!(error instanceof SignetForbiddenError)) throw error;
		expect(error.status).toBe(403);
		expect(error.reason).toBe("permission");
		expect(error.required).toBe("audit");
	}
});

test("credential callback is fresh and actor headers are stripped case insensitively", async () => {
	const received: Headers[] = [];
	const baseUrl = server((req) => {
		received.push(req.headers);
		return Response.json({ ok: true });
	});
	let credential = "first";
	const transport = new SignetTransport({
		baseUrl,
		credentialProvider: async () => credential,
		headers: { "X-Signet-Actor": "spoof", "x-signet-actor-type": "spoof", "x-signet-runtime-path": "sdk" },
	});
	await transport.get("/one");
	credential = "second";
	await transport.post("/two", {}, { headers: { "X-SIGNET-ACTOR": "spoof" } });
	expect(received.map((h) => h.get("authorization"))).toEqual(["Bearer first", "Bearer second"]);
	for (const h of received) {
		expect(h.has("x-signet-actor")).toBe(false);
		expect(h.has("x-signet-actor-type")).toBe(false);
		expect(h.get("x-signet-runtime-path")).toBe("sdk");
	}
});

test("retries transient responses only for idempotent requests, at most twice", async () => {
	const calls = new Map<string, number>();
	const baseUrl = server((req) => {
		const path = new URL(req.url).pathname;
		calls.set(path, (calls.get(path) ?? 0) + 1);
		return Response.json({ error: "busy" }, { status: 503 });
	});
	const transport = new SignetTransport({ baseUrl, retryDelayMs: 1 });
	for (const [method, path, headers] of [
		["GET", "/get", {}],
		["POST", "/post", {}],
		["POST", "/keyed", { "Idempotency-Key": "stable" }],
		["DELETE", "/delete", {}],
	] as const) {
		await expect(transport.request(method, path, { headers })).rejects.toThrow();
	}
	expect(Object.fromEntries(calls)).toEqual({ "/get": 3, "/post": 1, "/keyed": 3, "/delete": 3 });
});

test("convenience calls honor whole-call deadline including retry waits", async () => {
	let calls = 0;
	const baseUrl = server(() => {
		calls++;
		return Response.json({}, { status: 503 });
	});
	const retryDelayMs = 1000;
	const transport = new SignetTransport(
		{ baseUrl, retryDelayMs },
		{ now: () => performance.now(), sleep: (_clampedWait, signal) => sleep(retryDelayMs, signal) },
	);
	const start = Date.now();
	await expect(transport.get("/slow", undefined, { deadline: Date.now() + 30 })).rejects.toBeInstanceOf(
		SignetTimeoutError,
	);
	expect(Date.now() - start).toBeLessThan(300);
	expect(calls).toBe(1);
	const controller = new AbortController();
	controller.abort();
	await expect(transport.post("/abort", {}, { signal: controller.signal })).rejects.toThrow();
	expect(calls).toBe(1);
});

test("cookie mode learns this instance's CSRF cookie name and ignores other instances", async () => {
	const original = globalThis.fetch;
	const received: { url: string; init: RequestInit }[] = [];
	const ours = authCookieNames("0123456789abcdef", false).csrf;
	const theirs = authCookieNames("fedcba9876543210", false).csrf;
	Object.defineProperty(globalThis, "document", {
		configurable: true,
		value: { cookie: `other=1; signet_csrf=legacy; ${theirs}=foreign; ${ours}=csrf%20value` },
	});
	globalThis.fetch = Object.assign(
		async (url: unknown, init?: RequestInit) => {
			received.push({ url: String(url), init: init ?? {} });
			return Response.json({}, { headers: { [CSRF_COOKIE_HEADER]: ours } });
		},
		{ preconnect: original.preconnect },
	);
	try {
		const transport = new SignetTransport({ baseUrl: "https://signet.example", cookieAuth: true });
		await transport.post("/mutate", {});
		await transport.post("/mutate", {});
		expect(received.map((entry) => entry.url)).toEqual([
			"https://signet.example/api/auth/methods",
			"https://signet.example/mutate",
			"https://signet.example/mutate",
		]);
		expect(received.every((entry) => entry.init.credentials === "include")).toBe(true);
		expect(new Headers(received[1]?.init.headers).get("x-signet-csrf")).toBe("csrf value");
		expect(new Headers(received[2]?.init.headers).get("x-signet-csrf")).toBe("csrf value");
	} finally {
		globalThis.fetch = original;
		Reflect.deleteProperty(globalThis, "document");
	}
});
