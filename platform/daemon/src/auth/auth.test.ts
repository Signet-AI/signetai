import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parseAuthConfig } from "./config";
import {
	createAuthMiddleware,
	requirePermission,
	requirePermissionWithRateLimit,
	requireRateLimit,
} from "./middleware";
import { hashPassword, verifyPasswordHash } from "./password";
import { checkPermission, checkScope } from "./middleware";
import { AuthRateLimiter } from "./rate-limiter";
import { createToken, generateSecret, loadOrCreateSecret, verifyToken } from "./tokens";
import type { TokenClaims, TokenRole } from "./types";

describe("tokens", () => {
	const secret = generateSecret();

	test("generateSecret returns a 32-byte buffer", () => {
		const s = generateSecret();
		expect(s).toBeInstanceOf(Buffer);
		expect(s.length).toBe(32);
	});

	test("two generateSecret calls produce different values", () => {
		const a = generateSecret();
		const b = generateSecret();
		expect(a.equals(b)).toBe(false);
	});

	test("createToken produces a string with exactly one dot separator", () => {
		const token = createToken(secret, { sub: "test", scope: {}, role: "agent" }, 60);
		const dots = token.split(".").length - 1;
		expect(dots).toBe(1);
	});

	test("verifyToken succeeds with correct secret", () => {
		const token = createToken(secret, { sub: "u1", scope: {}, role: "operator" }, 60);
		const result = verifyToken(secret, token);
		expect(result.authenticated).toBe(true);
		expect(result.claims).not.toBeNull();
	});

	test("verifyToken fails with wrong secret", () => {
		const token = createToken(secret, { sub: "u1", scope: {}, role: "agent" }, 60);
		const other = generateSecret();
		const result = verifyToken(other, token);
		expect(result.authenticated).toBe(false);
		expect(result.error).toBe("invalid signature");
	});

	test("expired token is rejected", async () => {
		const token = createToken(secret, { sub: "u1", scope: {}, role: "agent" }, 1);
		await new Promise((r) => setTimeout(r, 1100));
		const result = verifyToken(secret, token);
		expect(result.authenticated).toBe(false);
		expect(result.error).toBe("token expired");
	});

	test("malformed token string is rejected", () => {
		const result = verifyToken(secret, "notavalidtoken");
		expect(result.authenticated).toBe(false);
		expect(result.error).toBe("malformed token");
	});

	test("token with trailing dot only is rejected", () => {
		const result = verifyToken(secret, "payload.");
		expect(result.authenticated).toBe(false);
	});

	test("token claims are correctly round-tripped", () => {
		const token = createToken(secret, { sub: "agent-42", scope: { project: "myproject" }, role: "agent" }, 300);
		const result = verifyToken(secret, token);
		expect(result.authenticated).toBe(true);
		expect(result.claims?.sub).toBe("agent-42");
		expect(result.claims?.role).toBe("agent");
		expect(result.claims?.scope.project).toBe("myproject");
	});

	test("scope fields are all preserved through create/verify", () => {
		const scope = { project: "proj", agent: "bot", user: "alice" };
		const token = createToken(secret, { sub: "x", scope, role: "operator" }, 60);
		const result = verifyToken(secret, token);
		expect(result.claims?.scope).toEqual(scope);
	});

	test("verifyToken accepts token with empty scope object", () => {
		const token = createToken(secret, { sub: "x", scope: {}, role: "agent" }, 60);
		const result = verifyToken(secret, token);
		expect(result.authenticated).toBe(true);
		const s = result.claims?.scope ?? {};
		expect(s.project).toBeUndefined();
		expect(s.agent).toBeUndefined();
		expect(s.user).toBeUndefined();
	});

	test.each(["admin", "operator", "agent", "readonly"] satisfies TokenRole[])(
		"token with role '%s' creates and verifies successfully",
		(role) => {
			const token = createToken(secret, { sub: "u", scope: {}, role }, 60);
			const result = verifyToken(secret, token);
			expect(result.authenticated).toBe(true);
			expect(result.claims?.role).toBe(role);
		},
	);

	describe("loadOrCreateSecret", () => {
		let tmpDir: string;

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "signet-auth-test-"));
		});
		test("creates file when missing and returns a buffer", () => {
			const path = join(tmpDir, "sub", "secret");
			const buf = loadOrCreateSecret(path);
			expect(buf).toBeInstanceOf(Buffer);
			expect(buf.length).toBe(32);
		});

		test("reads existing file rather than regenerating", () => {
			const path = join(tmpDir, "secret");
			const first = loadOrCreateSecret(path);
			const second = loadOrCreateSecret(path);
			expect(first.equals(second)).toBe(true);
		});
	});
});

describe("password hashes", () => {
	test("hashPassword creates a verifiable pbkdf2 hash", () => {
		const hash = hashPassword("correct horse battery staple", 10_000);
		expect(hash.startsWith("pbkdf2-sha256$")).toBe(true);
		expect(verifyPasswordHash("correct horse battery staple", hash)).toBe(true);
		expect(verifyPasswordHash("wrong password", hash)).toBe(false);
	});

	test("verifyPasswordHash rejects malformed hashes", () => {
		expect(verifyPasswordHash("password", "not-a-hash")).toBe(false);
		expect(verifyPasswordHash("password", "pbkdf2-sha256$1$salt$hash")).toBe(false);
	});
});

function makeClaims(role: TokenRole, scope = {}): TokenClaims {
	const now = Math.floor(Date.now() / 1000);
	return { sub: "test", scope, role, iat: now, exp: now + 3600 };
}

describe("policy - checkPermission", () => {
	test("local mode allows all operations without claims", () => {
		const decision = checkPermission(null, "admin", "local");
		expect(decision.allowed).toBe(true);
	});

	test("local mode allows operations even with valid claims", () => {
		const decision = checkPermission(makeClaims("readonly"), "admin", "local");
		expect(decision.allowed).toBe(true);
	});

	test("team mode rejects null claims", () => {
		const decision = checkPermission(null, "recall", "team");
		expect(decision.allowed).toBe(false);
		expect(decision.reason).toMatch(/authentication required/);
	});

	test("team mode allows admin all permissions", () => {
		const perms = [
			"remember",
			"recall",
			"modify",
			"forget",
			"recover",
			"admin",
			"documents",
			"connectors",
			"diagnostics",
		] as const;
		for (const perm of perms) {
			const d = checkPermission(makeClaims("admin"), perm, "team");
			expect(d.allowed).toBe(true);
		}
	});

	test("team mode allows operator all permissions except admin", () => {
		const allowed = [
			"remember",
			"recall",
			"modify",
			"forget",
			"recover",
			"documents",
			"connectors",
			"diagnostics",
		] as const;
		for (const perm of allowed) {
			const d = checkPermission(makeClaims("operator"), perm, "team");
			expect(d.allowed).toBe(true);
		}
		const denied = checkPermission(makeClaims("operator"), "admin", "team");
		expect(denied.allowed).toBe(false);
	});

	test("team mode allows agent only its permitted operations", () => {
		const agentAllowed = ["remember", "recall", "modify", "forget", "recover", "documents"] as const;
		for (const perm of agentAllowed) {
			const d = checkPermission(makeClaims("agent"), perm, "team");
			expect(d.allowed).toBe(true);
		}
	});

	test("team mode denies agent connectors permission", () => {
		const d = checkPermission(makeClaims("agent"), "connectors", "team");
		expect(d.allowed).toBe(false);
	});

	test("team mode denies agent diagnostics permission", () => {
		const d = checkPermission(makeClaims("agent"), "diagnostics", "team");
		expect(d.allowed).toBe(false);
	});

	test("team mode denies agent admin permission", () => {
		const d = checkPermission(makeClaims("agent"), "admin", "team");
		expect(d.allowed).toBe(false);
	});

	test("team mode allows readonly only recall", () => {
		const d = checkPermission(makeClaims("readonly"), "recall", "team");
		expect(d.allowed).toBe(true);
		const denied = checkPermission(makeClaims("readonly"), "remember", "team");
		expect(denied.allowed).toBe(false);
	});

	test("hybrid mode with claims delegates same logic as team", () => {
		const d = checkPermission(makeClaims("readonly"), "remember", "hybrid");
		expect(d.allowed).toBe(false);
		const a = checkPermission(makeClaims("admin"), "admin", "hybrid");
		expect(a.allowed).toBe(true);
	});

	test("hybrid mode with null claims denies (token required for non-localhost)", () => {
		const d = checkPermission(null, "recall", "hybrid");
		expect(d.allowed).toBe(false);
	});
});

describe("policy - checkScope", () => {
	test("local mode with null claims bypasses scope check", () => {
		const d = checkScope(null, { project: "any" }, "local");
		expect(d.allowed).toBe(true);
	});

	test("team mode rejects null claims", () => {
		const d = checkScope(null, { project: "any" }, "team");
		expect(d.allowed).toBe(false);
	});

	test("admin role bypasses scope restrictions", () => {
		const claims = makeClaims("admin", { project: "proj-a" });
		const d = checkScope(claims, { project: "proj-b" }, "team");
		expect(d.allowed).toBe(true);
	});

	test("matching project scope allows operation", () => {
		const claims = makeClaims("agent", { project: "proj-a" });
		const d = checkScope(claims, { project: "proj-a" }, "team");
		expect(d.allowed).toBe(true);
	});

	test("mismatched project scope denies operation", () => {
		const claims = makeClaims("agent", { project: "proj-a" });
		const d = checkScope(claims, { project: "proj-b" }, "team");
		expect(d.allowed).toBe(false);
		expect(d.reason).toMatch(/proj-a/);
	});

	test("empty scope on non-admin token is allowed with deprecation warning", () => {
		const claims = makeClaims("agent", {});
		const d = checkScope(claims, { project: "anything" }, "team");
		expect(d.allowed).toBe(true);
	});

	test("empty scope on admin token grants full access", () => {
		const claims = makeClaims("admin", {});
		const d = checkScope(claims, { project: "anything" }, "team");
		expect(d.allowed).toBe(true);
	});

	test("mismatched agent scope denies", () => {
		const claims = makeClaims("operator", { agent: "bot-1" });
		const d = checkScope(claims, { agent: "bot-2" }, "team");
		expect(d.allowed).toBe(false);
	});

	test("mismatched user scope denies", () => {
		const claims = makeClaims("operator", { user: "alice" });
		const d = checkScope(claims, { user: "bob" }, "team");
		expect(d.allowed).toBe(false);
	});

	test("scope check passes when target has no matching dimension", () => {
		const claims = makeClaims("agent", { project: "proj-a" });
		const d = checkScope(claims, {}, "team");
		expect(d.allowed).toBe(true);
	});
});

describe("AuthRateLimiter", () => {
	let limiter: AuthRateLimiter;

	beforeEach(() => {
		limiter = new AuthRateLimiter(5000, 3);
	});

	test("first check with no records returns full remaining", () => {
		const result = limiter.check("key1");
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(3);
	});

	test("allows requests under the limit", () => {
		limiter.record("key1");
		limiter.record("key1");
		const result = limiter.check("key1");
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(1);
	});

	test("denies requests when limit is reached", () => {
		limiter.record("key1");
		limiter.record("key1");
		limiter.record("key1");
		const result = limiter.check("key1");
		expect(result.allowed).toBe(false);
		expect(result.remaining).toBe(0);
	});

	test("different keys have independent counters", () => {
		limiter.record("key1");
		limiter.record("key1");
		limiter.record("key1");
		const result = limiter.check("key2");
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(3);
	});

	test("returns correct remaining count after records", () => {
		limiter.record("k");
		const r = limiter.check("k");
		expect(r.remaining).toBe(2);
	});

	test("returns a resetAt timestamp in the future", () => {
		const before = Date.now();
		limiter.record("k");
		const r = limiter.check("k");
		expect(r.resetAt).toBeGreaterThan(before);
	});

	test("reset() clears all state so keys are fresh again", () => {
		limiter.record("key1");
		limiter.record("key1");
		limiter.record("key1");
		limiter.reset();
		const result = limiter.check("key1");
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(3);
	});

	test("window resets after expiry", async () => {
		const shortLimiter = new AuthRateLimiter(50, 2);
		shortLimiter.record("k");
		shortLimiter.record("k");
		expect(shortLimiter.check("k").allowed).toBe(false);
		await new Promise((r) => setTimeout(r, 80));
		const result = shortLimiter.check("k");
		expect(result.allowed).toBe(true);
		expect(result.remaining).toBe(2);
	});
});

const testLoginConfig = {
	password: { username: "admin", passwordHash: null },
	sso: { enabled: false },
	saml: { enabled: false },
};

const teamConfig = {
	...parseAuthConfig(undefined, "/isolated"),
	mode: "team" as const,
	secretPath: "",
	rateLimits: {},
	defaultTokenTtlSeconds: 3600,
	sessionTokenTtlSeconds: 3600,
	login: testLoginConfig,
};
const localConfig = {
	...parseAuthConfig(undefined, "/isolated"),
	mode: "local" as const,
	secretPath: "",
	rateLimits: {},
	defaultTokenTtlSeconds: 3600,
	sessionTokenTtlSeconds: 3600,
	login: testLoginConfig,
};
const hybridConfig = {
	...parseAuthConfig(undefined, "/isolated"),
	mode: "hybrid" as const,
	secretPath: "",
	rateLimits: {},
	defaultTokenTtlSeconds: 3600,
	sessionTokenTtlSeconds: 3600,
	login: testLoginConfig,
};

function makeTestApp(
	middleware: ReturnType<typeof createAuthMiddleware>,
	extraMiddleware?: Parameters<Hono["use"]>[1],
) {
	const app = new Hono();
	app.use("*", middleware);
	if (extraMiddleware) {
		app.use("*", extraMiddleware);
	}
	app.get("/test", (c) => c.json({ ok: true }));
	return app;
}

describe("middleware - createAuthMiddleware", () => {
	const secret = generateSecret();

	test("local mode: no Authorization header needed, returns 200", async () => {
		const app = makeTestApp(createAuthMiddleware(localConfig, null));
		const res = await app.request(new Request("http://localhost/test"));
		expect(res.status).toBe(200);
	});

	test("team mode: missing token returns 401", async () => {
		const app = makeTestApp(createAuthMiddleware(teamConfig, secret));
		const res = await app.request(new Request("http://localhost/test"));
		expect(res.status).toBe(401);
	});

	test("team mode: dashboard shell and login routes stay open", async () => {
		const app = new Hono();
		app.use("*", createAuthMiddleware(teamConfig, secret));
		app.get("/", (c) => c.text("dashboard"));
		app.get("/assets/app.js", (c) => c.text("asset"));
		app.get("/api/auth/methods", (c) => c.json({ ok: true }));
		app.get("/api/mode", (c) => c.json({ mode: "team", requiresAuth: true }));
		expect((await app.request(new Request("http://localhost/"))).status).toBe(200);
		expect((await app.request(new Request("http://localhost/assets/app.js"))).status).toBe(200);
		expect((await app.request(new Request("http://localhost/api/auth/methods"))).status).toBe(200);
		expect((await app.request(new Request("http://localhost/api/mode"))).status).toBe(200);
	});

	test("team mode: invalid token returns 401", async () => {
		const app = makeTestApp(createAuthMiddleware(teamConfig, secret));
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: "Bearer notavalidtoken" },
			}),
		);
		expect(res.status).toBe(401);
	});

	test("team mode: valid token passes through, returns 200", async () => {
		const app = makeTestApp(createAuthMiddleware(teamConfig, secret));
		const token = createToken(secret, { sub: "u", scope: {}, role: "agent" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(200);
	});

	test("team mode: expired token returns 401", async () => {
		const app = makeTestApp(createAuthMiddleware(teamConfig, secret));
		const token = createToken(secret, { sub: "u", scope: {}, role: "agent" }, 1);
		await new Promise((r) => setTimeout(r, 1100));
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(401);
	});

	test("team mode: waits for an async api key verifier", async () => {
		const verifyApiKey = async () => ({
			authenticated: true,
			claims: { sub: "api-key:key_1", scope: {}, role: "agent" as const, iat: 0, exp: 2 ** 31 - 1 },
		});
		const app = new Hono();
		app.use("*", createAuthMiddleware(teamConfig, secret, verifyApiKey));
		app.get("/test", (c) => c.json({ sub: c.get("auth").claims?.sub }));
		app.get("/api/auth/whoami", (c) => c.json({ sub: c.get("auth").claims?.sub ?? null }));
		const headers = { Authorization: "Bearer sig_sk_abc123_secret" };

		const res = await app.request(new Request("http://localhost/test", { headers }));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sub: "api-key:key_1" });

		const whoami = await app.request(new Request("http://localhost/api/auth/whoami", { headers }));
		expect(await whoami.json()).toEqual({ sub: "api-key:key_1" });
	});

	test("team mode: a rejected async api key verifier returns 401", async () => {
		const verifyApiKey = async () => ({ authenticated: false, claims: null, error: "invalid api key" });
		const app = makeTestApp(createAuthMiddleware(teamConfig, secret, verifyApiKey));
		const res = await app.request(
			new Request("http://localhost/test", { headers: { Authorization: "Bearer sig_sk_abc123_secret" } }),
		);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "invalid api key", reason: "invalid_credential" });
	});

	test("hybrid mode: forwarded loopback requests never inherit local trust", async () => {
		const app = makeTestApp(createAuthMiddleware(hybridConfig, secret));
		const env = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
		expect((await app.request("/test", undefined, env)).status).toBe(200);
		for (const header of ["Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Real-IP"]) {
			const res = await app.request("/test", { headers: { [header]: "127.0.0.1" } }, env);
			expect(res.status).toBe(401);
			expect(await res.json()).toMatchObject({ reason: "missing_credential" });
		}
	});

	test("member permissions match legacy agent permissions without classification authority", async () => {
		const { rolePermissions } = await import("./principal");
		expect([...rolePermissions("member")]).toEqual([...rolePermissions("agent")]);
		expect(rolePermissions("admin").has("classify")).toBe(false);
		expect(rolePermissions("admin").has("audit")).toBe(true);
		expect(rolePermissions("readonly", true).has("classify")).toBe(true);
		expect(rolePermissions("readonly", true).has("audit")).toBe(true);
	});

	test("hybrid mode: Host header alone does not bypass auth (fail closed)", async () => {
		const app = makeTestApp(createAuthMiddleware(hybridConfig, secret));
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { host: "localhost:3850" },
			}),
		);
		expect(res.status).toBe(401);
	});

	test("hybrid mode: request with valid token also passes", async () => {
		const app = makeTestApp(createAuthMiddleware(hybridConfig, secret));
		const token = createToken(secret, { sub: "u", scope: {}, role: "admin" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: {
					host: "localhost:3850",
					Authorization: `Bearer ${token}`,
				},
			}),
		);
		expect(res.status).toBe(200);
	});
});

describe("middleware - requirePermission", () => {
	const secret = generateSecret();

	function makePermApp(permission: Parameters<typeof requirePermission>[0]) {
		const app = new Hono();
		app.use("*", createAuthMiddleware(teamConfig, secret));
		app.use("*", requirePermission(permission, teamConfig));
		app.get("/test", (c) => c.json({ ok: true }));
		return app;
	}

	test("admin can access admin routes", async () => {
		const app = makePermApp("admin");
		const token = createToken(secret, { sub: "u", scope: {}, role: "admin" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(200);
	});

	test("agent cannot access admin routes, returns 403", async () => {
		const app = makePermApp("admin");
		const token = createToken(secret, { sub: "u", scope: {}, role: "agent" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(403);
	});

	test("readonly can recall", async () => {
		const app = makePermApp("recall");
		const token = createToken(secret, { sub: "u", scope: {}, role: "readonly" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(200);
	});

	test("readonly cannot remember, returns 403", async () => {
		const app = makePermApp("remember");
		const token = createToken(secret, { sub: "u", scope: {}, role: "readonly" }, 60);
		const res = await app.request(
			new Request("http://localhost/test", {
				headers: { Authorization: `Bearer ${token}` },
			}),
		);
		expect(res.status).toBe(403);
	});
});

describe("middleware - requireRateLimit", () => {
	const secret = generateSecret();

	function makeRateLimitApp(windowMs: number, max: number) {
		const limiter = new AuthRateLimiter(windowMs, max);
		const app = new Hono();
		app.use("*", createAuthMiddleware(teamConfig, secret));
		app.use("*", requireRateLimit("testOp", limiter, teamConfig));
		app.get("/test", (c) => c.json({ ok: true }));
		return app;
	}

	function bearerHeader(token: string) {
		return { Authorization: `Bearer ${token}` };
	}

	test("allows requests under limit", async () => {
		const app = makeRateLimitApp(5000, 5);
		const token = createToken(secret, { sub: "u", scope: {}, role: "agent" }, 60);
		const res = await app.request(new Request("http://localhost/test", { headers: bearerHeader(token) }));
		expect(res.status).toBe(200);
	});

	test("returns 429 when limit exceeded with Retry-After header", async () => {
		const app = makeRateLimitApp(5000, 1);
		const token = createToken(secret, { sub: "u2", scope: {}, role: "agent" }, 60);
		const headers = bearerHeader(token);
		await app.request(new Request("http://localhost/test", { headers }));
		const res = await app.request(new Request("http://localhost/test", { headers }));
		expect(res.status).toBe(429);
		expect(res.headers.get("retry-after")).not.toBeNull();
	});

	test("local mode skips rate limiting entirely", async () => {
		const limiter = new AuthRateLimiter(5000, 1);
		const app = new Hono();
		app.use("*", createAuthMiddleware(localConfig, null));
		app.use("*", requireRateLimit("testOp", limiter, localConfig));
		app.get("/test", (c) => c.json({ ok: true }));
		await app.request(new Request("http://localhost/test"));
		const res = await app.request(new Request("http://localhost/test"));
		expect(res.status).toBe(200);
	});
});

describe("parseAuthConfig", () => {
	const agentsDir = "/home/test/.agents";

	test("returns defaults for undefined input", () => {
		const cfg = parseAuthConfig(undefined, agentsDir);
		expect(cfg.mode).toBe("local");
		expect(cfg.secretPath).toContain(".daemon");
		expect(cfg.defaultTokenTtlSeconds).toBeGreaterThan(0);
		expect(cfg.sessionTokenTtlSeconds).toBeGreaterThan(0);
	});

	test("rejects null auth configuration", () => {
		expect(() => parseAuthConfig(null, agentsDir)).toThrow("auth must be a mapping");
	});

	test("parses valid mode from object", () => {
		const cfg = parseAuthConfig({ mode: "team" }, agentsDir);
		expect(cfg.mode).toBe("team");
	});

	test("parses hybrid mode", () => {
		const cfg = parseAuthConfig({ mode: "hybrid" }, agentsDir);
		expect(cfg.mode).toBe("hybrid");
	});

	test("rejects invalid security mode", () => {
		expect(() => parseAuthConfig({ mode: "token" }, agentsDir)).toThrow("auth.mode");
		expect(() => parseAuthConfig({ mode: "superuser" }, agentsDir)).toThrow("auth.mode");
	});

	test("rate limits parse correctly", () => {
		const cfg = parseAuthConfig({ mode: "team", rateLimits: { forget: { windowMs: 30000, max: 10 } } }, agentsDir);
		expect(cfg.rateLimits.forget.windowMs).toBe(30000);
		expect(cfg.rateLimits.forget.max).toBe(10);
	});

	test("rejects invalid rate limit values", () => {
		expect(() =>
			parseAuthConfig({ mode: "team", rateLimits: { forget: { windowMs: -1, max: 0 } } }, agentsDir),
		).toThrow("auth.rateLimits.forget.windowMs");
	});

	test("custom TTL values are parsed", () => {
		const cfg = parseAuthConfig({ defaultTokenTtlSeconds: 1000, sessionTokenTtlSeconds: 500 }, agentsDir);
		expect(cfg.defaultTokenTtlSeconds).toBe(1000);
		expect(cfg.sessionTokenTtlSeconds).toBe(500);
	});

	test("login password and future provider config parse correctly", () => {
		const cfg = parseAuthConfig(
			{
				mode: "team",
				login: {
					password: {
						username: "owner",
						passwordHash: "pbkdf2-sha256$10000$aaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					},
					sso: { enabled: true },
					saml: { enabled: true },
				},
			},
			agentsDir,
		);
		expect(cfg.login.password.username).toBe("owner");
		expect(cfg.login.password.passwordHash).toContain("pbkdf2-sha256$");
		expect(cfg.login.sso.enabled).toBe(true);
		expect(cfg.login.saml.enabled).toBe(true);
	});

	test("rejects non-positive TTL", () => {
		expect(() => parseAuthConfig({ defaultTokenTtlSeconds: 0, sessionTokenTtlSeconds: -5 }, agentsDir)).toThrow(
			"auth.defaultTokenTtlSeconds",
		);
	});
});

describe("auth routes - password dashboard login", () => {
	test("login is open in team mode and issues an admin session token", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "signet-auth-login-test-"));
		const prevUsername = process.env.SIGNET_ADMIN_USERNAME;
		const prevPassword = process.env.SIGNET_ADMIN_PASSWORD;
		const state = await import("../http/routes/state.js");
		try {
			mkdirSync(join(tmpDir, ".daemon"), { recursive: true });
			writeFileSync(join(tmpDir, "agent.yaml"), "auth:\n  mode: team\n  sessionTokenTtlSeconds: 60\n");
			process.env.SIGNET_ADMIN_USERNAME = "owner";
			process.env.SIGNET_ADMIN_PASSWORD = "secret-password";

			state.reloadAuthState(tmpDir);
			if (!state.authSecret) throw new Error("expected auth secret");

			const { registerAuthRoutes } = await import("../http/routes/auth-routes.js");
			const app = new Hono();
			app.use("*", createAuthMiddleware(state.authConfig, state.authSecret));
			registerAuthRoutes(app);

			const login = await app.request("/api/auth/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username: "owner", password: "secret-password" }),
			});
			expect(login.status).toBe(200);
			const body = (await login.json()) as { token?: string };
			expect(typeof body.token).toBe("string");

			const whoami = await app.request("/api/auth/whoami", {
				headers: { authorization: `Bearer ${body.token}` },
			});
			expect(whoami.status).toBe(200);
			const claims = (await whoami.json()) as { authenticated?: boolean; claims?: { role?: string } | null };
			expect(claims.authenticated).toBe(true);
			expect(claims.claims?.role).toBe("admin");
		} finally {
			if (prevUsername === undefined) Reflect.deleteProperty(process.env, "SIGNET_ADMIN_USERNAME");
			else process.env.SIGNET_ADMIN_USERNAME = prevUsername;
			if (prevPassword === undefined) Reflect.deleteProperty(process.env, "SIGNET_ADMIN_PASSWORD");
			else process.env.SIGNET_ADMIN_PASSWORD = prevPassword;
			state.reloadAuthState(state.AGENTS_DIR);
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("security hardening", () => {
	const secret = generateSecret();

	describe("token claims validation", () => {
		test("rejects token with non-string sub", () => {
			const payload = JSON.stringify({
				sub: 12345,
				scope: {},
				role: "agent",
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 60,
			});
			const payloadB64 = Buffer.from(payload)
				.toString("base64")
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
			const { createHmac } = require("node:crypto");
			const sig = createHmac("sha256", secret).update(payloadB64).digest();
			const sigB64 = sig.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
			const token = `${payloadB64}.${sigB64}`;

			const result = verifyToken(secret, token);
			expect(result.authenticated).toBe(false);
			expect(result.error).toBe("invalid sub");
		});

		test("rejects token with invalid role string", () => {
			const payload = JSON.stringify({
				sub: "test",
				scope: {},
				role: "superuser",
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 60,
			});
			const payloadB64 = Buffer.from(payload)
				.toString("base64")
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
			const { createHmac } = require("node:crypto");
			const sig = createHmac("sha256", secret).update(payloadB64).digest();
			const sigB64 = sig.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
			const token = `${payloadB64}.${sigB64}`;

			const result = verifyToken(secret, token);
			expect(result.authenticated).toBe(false);
			expect(result.error).toBe("invalid role");
		});

		test("rejects token with scope as string", () => {
			const payload = JSON.stringify({
				sub: "test",
				scope: "bypass",
				role: "operator",
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 60,
			});
			const payloadB64 = Buffer.from(payload)
				.toString("base64")
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
			const { createHmac } = require("node:crypto");
			const sig = createHmac("sha256", secret).update(payloadB64).digest();
			const sigB64 = sig.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
			const token = `${payloadB64}.${sigB64}`;

			const result = verifyToken(secret, token);
			expect(result.authenticated).toBe(false);
			expect(result.error).toBe("invalid scope");
		});

		test("rejects token with scope as array", () => {
			const payload = JSON.stringify({
				sub: "test",
				scope: ["admin"],
				role: "agent",
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 60,
			});
			const payloadB64 = Buffer.from(payload)
				.toString("base64")
				.replace(/\+/g, "-")
				.replace(/\//g, "_")
				.replace(/=+$/, "");
			const { createHmac } = require("node:crypto");
			const sig = createHmac("sha256", secret).update(payloadB64).digest();
			const sigB64 = sig.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
			const token = `${payloadB64}.${sigB64}`;

			const result = verifyToken(secret, token);
			expect(result.authenticated).toBe(false);
			expect(result.error).toBe("invalid scope");
		});
	});

	describe("rate limiter actor key", () => {
		test("x-signet-actor header does not affect rate limit key", async () => {
			const limiter = new AuthRateLimiter(5000, 1);
			const app = new Hono();
			app.use("*", createAuthMiddleware(teamConfig, secret));
			app.use("*", requireRateLimit("testOp", limiter, teamConfig));
			app.get("/test", (c) => c.json({ ok: true }));

			const token = createToken(secret, { sub: "u", scope: {}, role: "admin" }, 60);
			await app.request(
				new Request("http://localhost/test", {
					headers: { Authorization: `Bearer ${token}` },
				}),
			);
			const res = await app.request(
				new Request("http://localhost/test", {
					headers: {
						Authorization: `Bearer ${token}`,
						"x-signet-actor": "different-actor",
					},
				}),
			);
			expect(res.status).toBe(429);
		});
	});
});

describe("middleware - requirePermissionWithRateLimit", () => {
	const secret = generateSecret();
	const appWith = (limiter: AuthRateLimiter) => {
		const app = new Hono();
		app.use("*", createAuthMiddleware(teamConfig, secret));
		app.use("*", requirePermissionWithRateLimit("forget", "forget", limiter, teamConfig));
		app.post("/forget", (c) => c.json({ ok: true }));
		return app;
	};
	const call = (app: Hono, role: TokenRole) =>
		app.request("/forget", {
			method: "POST",
			headers: { Authorization: `Bearer ${createToken(secret, { sub: `u-${role}`, scope: {}, role }, 60)}` },
		});

	test("returns 403 for a credential without the permission", async () => {
		const res = await call(appWith(new AuthRateLimiter(60_000, 5)), "readonly");
		expect(res.status).toBe(403);
	});

	test("returns 429 with Retry-After once the limit is spent", async () => {
		const app = appWith(new AuthRateLimiter(60_000, 2));
		expect((await call(app, "agent")).status).toBe(200);
		expect((await call(app, "agent")).status).toBe(200);
		const limited = await call(app, "agent");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("Retry-After")).not.toBeNull();
	});
});
