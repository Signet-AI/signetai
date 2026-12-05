import { fileURLToPath } from "node:url";
import "../../../../tests/support/connector-safety.js";
import { withFileLock } from "@signet/core/private-state";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, readdir, stat, utimes, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableOutbox, LoginStore, NodeTransport, resolveTarget } from "../node.js";
import { SignetUnauthorizedError } from "../errors.js";
let home: string;
let env: Record<string, string>;
const servers: ReturnType<typeof Bun.serve>[] = [];
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "sdk-outbox-"));
	env = { HOME: home, APPDATA: join(home, "AppData", "Roaming") };
});
afterEach(async () => {
	for (const s of servers) s.stop(true);
	await rm(home, { recursive: true, force: true });
});
const keyring = {
	get: async () => ({ state: "unavailable" as const }),
	set: async (_v: string) => ({ state: "unavailable" as const }),
};
function daemon(fetch: (req: Request) => Response | Promise<Response>) {
	const s = Bun.serve({ port: 0, fetch });
	servers.push(s);
	return s.url.origin;
}

test("expired login rotates once across concurrent clients and persists the new refresh token", async () => {
	let refreshes = 0;
	const origin = daemon(async (req) => {
		if (new URL(req.url).pathname === "/api/auth/refresh") {
			refreshes++;
			expect(await req.json()).toEqual({ refreshToken: "old-refresh" });
			await Bun.sleep(20);
			return Response.json({
				accessToken: "new-access",
				refreshToken: "new-refresh",
				accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
				refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
			});
		}
		return req.headers.get("authorization") === "Bearer new-access"
			? Response.json({ ok: true })
			: Response.json({ reason: "expired" }, { status: 401 });
	});
	const store = new LoginStore(origin, { env, keyring });
	await store.save({
		accessToken: "old-access",
		refreshToken: "old-refresh",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
	});
	const targets = await Promise.all([
		resolveTarget({ env, flagUrl: origin, keyring }),
		resolveTarget({ env, flagUrl: origin, keyring }),
	]);
	await Promise.all(targets.map((target) => new NodeTransport(target, { env }).get("/protected")));
	expect(refreshes).toBe(1);
	expect((await store.load())?.credential.refreshToken).toBe("new-refresh");
});

test("401 expired refreshes an unexpired cached token but revoked is never refreshed", async () => {
	let refreshes = 0;
	const origin = daemon(async (req) => {
		if (new URL(req.url).pathname === "/api/auth/refresh") {
			refreshes++;
			return Response.json({ reason: "refresh_reuse", error: "reused" }, { status: 401 });
		}
		return Response.json({ reason: new URL(req.url).pathname === "/revoked" ? "revoked" : "expired" }, { status: 401 });
	});
	const store = new LoginStore(origin, { env, keyring });
	await store.save({
		accessToken: "cached",
		refreshToken: "refresh",
		accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
	});
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, env, keyring }), { env });
	await expect(transport.get("/revoked")).rejects.toMatchObject({ reason: "revoked" });
	expect(refreshes).toBe(0);
	await expect(transport.get("/expired")).rejects.toMatchObject({ reason: "refresh_reuse" });
	expect(refreshes).toBe(1);
});

test("session end rejected with 401 is durable and replayed with current credentials and the same idempotency key", async () => {
	let credential: string | null = null;
	const received: { key: string | null; body: unknown }[] = [];
	const origin = daemon(async (req) => {
		if (req.headers.get("authorization") !== "Bearer valid")
			return Response.json({ reason: "expired" }, { status: 401 });
		if (new URL(req.url).pathname === "/api/hooks/session-end")
			received.push({ key: req.headers.get("idempotency-key"), body: await req.json() });
		return Response.json({ ok: true });
	});
	const target = {
		url: origin,
		origin,
		remote: true,
		credential: { source: "env" as const, get: async () => credential },
	};
	const transport = new NodeTransport(target, { env });
	await expect(transport.post("/api/hooks/session-end", { transcript: "evidence" })).rejects.toBeInstanceOf(
		SignetUnauthorizedError,
	);
	const queued = await transport.outbox.entries();
	expect(queued).toHaveLength(1);
	expect(queued[0]?.body).toEqual({ transcript: "evidence" });
	expect((await transport.outbox.status()).pending).toBe(1);
	credential = "valid";
	await transport.get("/authenticated");
	await transport.flush({ force: true });
	expect(received).toEqual([{ key: queued[0]?.idempotencyKey, body: { transcript: "evidence" } }]);
	expect((await transport.outbox.status()).pending).toBe(0);
});

test("outbox evicts oldest durably at count and byte bounds and records permanent rejection", async () => {
	const outbox = new DurableOutbox("https://org.example", { env });
	for (let i = 0; i < 201; i++) await outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: { i } });
	expect((await outbox.status()).pending).toBe(200);
	expect((await outbox.status()).evicted).toBe(1);
	expect((await outbox.entries())[0]?.body).toEqual({ i: 1 });
	const reopened = new DurableOutbox("https://org.example", { env });
	expect((await reopened.status()).evicted).toBe(1);
	await reopened.flush(
		async () => {
			throw Object.assign(new Error("denied"), { status: 403 });
		},
		{ timeoutMs: 30_000 },
	);
	expect((await reopened.status()).dropped).toBe(200);
	expect((await reopened.status()).pending).toBe(0);
	await expect(
		outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: "x".repeat(64 * 1024 * 1024) }),
	).rejects.toThrow("64 MiB");
	for (let i = 0; i < 3; i++)
		await outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: "x".repeat(24 * 1024 * 1024) });
	const status = await outbox.status();
	expect(status.bytes).toBeLessThanOrEqual(64 * 1024 * 1024);
	expect(status.pending).toBe(2);
	expect(status.evicted).toBe(2);
}, 60_000);

test("outbox replay stops on temporary errors and honors deadline without deleting evidence", async () => {
	const outbox = new DurableOutbox("https://org.example", { env });
	await outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: {} });
	const busy = Object.assign(new Error("busy"), { status: 429 });
	await expect(
		outbox.flush(async () => {
			throw busy;
		}),
	).resolves.toMatchObject({ state: "failed", failure: { status: 429 } });
	expect((await outbox.entries())[0]?.attempts).toBe(1);
	expect((await outbox.entries())[0]?.lastError).toContain("429");
	await expect(
		outbox.flush(async () => {
			throw new Error("Replay ignored backoff");
		}),
	).resolves.toMatchObject({ pending: 1, state: "deferred" });
	await expect(
		outbox.flush(
			async (_entry, control) => {
				await new Promise((_resolve, reject) =>
					control.signal?.addEventListener("abort", () => reject(control.signal?.reason), { once: true }),
				);
			},
			{ timeoutMs: 20, force: true },
		),
	).resolves.toMatchObject({ state: "failed", pending: null });
	expect((await outbox.status()).pending).toBe(1);
});

test("explicit replay failure is a typed persisted result", async () => {
	let available = false;
	const origin = daemon((req) =>
		new URL(req.url).pathname === "/api/hooks/session-end" && !available
			? Response.json({ error: "busy" }, { status: 503 })
			: Response.json({ ok: true }),
	);
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, flagKey: "fixture", env }), {
		env,
		retries: 0,
	});
	await transport.outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: { transcript: "pending" } });
	expect(await transport.get<{ ok: boolean }>("/success")).toEqual({ ok: true });
	expect((await transport.outbox.status()).lastFlush).toBeNull();
	expect(await transport.flush({ force: true })).toMatchObject({
		state: "failed",
		pending: 1,
		failure: { status: 503 },
	});
	expect((await transport.outbox.status()).lastFlush).toMatchObject({ state: "failed", failure: { status: 503 } });
	expect(await transport.flush()).toMatchObject({ state: "deferred", pending: 1 });
	available = true;
	expect(await transport.flush({ force: true })).toMatchObject({ state: "complete", pending: 0 });
	expect((await transport.outbox.status()).lastFlush).toMatchObject({ state: "complete", failure: null });
	expect((await transport.outbox.status()).pending).toBe(0);
});

test("durable replay restores captured scope instead of current fixed headers", async () => {
	let authorized = false;
	const seen: { headers: Record<string, string>; body: unknown }[] = [];
	const staged = new Map<string, { headers: Record<string, string>; sessionKey: string; content: string }>();
	const origin = daemon(async (req) => {
		const path = new URL(req.url).pathname;
		if (req.method === "POST" && path === "/api/hooks/session-end/uploads") {
			const body: unknown = await req.json(),
				headers = Object.fromEntries(req.headers);
			seen.push({ headers, body });
			if (!authorized) return Response.json({ ok: false }, { status: 401 });
			if (typeof body !== "object" || body === null || !("sessionKey" in body) || typeof body.sessionKey !== "string")
				throw new Error("Missing declaration session");
			const uploadId = crypto.randomUUID();
			staged.set(uploadId, { headers, sessionKey: body.sessionKey, content: "" });
			return Response.json({ uploadId, receivedBytes: 0, chunkBytes: 65536 });
		}
		const id = path.split("/").at(-1),
			upload = id ? staged.get(id) : undefined;
		if (req.method === "PATCH" && upload) {
			for (const key of ["x-signet-agent-id", "x-signet-session-key", "x-signet-runtime-path", "x-signet-harness"])
				expect(req.headers.get(key)).toBe(upload.headers[key] ?? null);
			upload.content += await req.text();
			return Response.json({ receivedBytes: Buffer.byteLength(upload.content) });
		}
		if (req.method !== "POST") return Response.json({ ok: true });
		const body: unknown = await req.json();
		if (
			typeof body !== "object" ||
			body === null ||
			!("transcriptUpload" in body) ||
			typeof body.transcriptUpload !== "object" ||
			body.transcriptUpload === null ||
			!("uploadId" in body.transcriptUpload) ||
			typeof body.transcriptUpload.uploadId !== "string"
		)
			throw new Error("Missing staged capture");
		const finalized = staged.get(body.transcriptUpload.uploadId);
		if (!finalized) throw new Error("Unknown staged capture");
		for (const key of ["x-signet-agent-id", "x-signet-session-key", "x-signet-runtime-path", "x-signet-harness"])
			expect(req.headers.get(key)).toBe(finalized.headers[key] ?? null);
		expect(body).toMatchObject({ agentId: "alpha", harness: "hermes", sessionKey: finalized.sessionKey });
		expect(finalized.content).toBe("evidence");
		return Response.json({ ok: true });
	});
	const target = await resolveTarget({ flagUrl: origin, flagKey: "fixture", env });
	const original = new NodeTransport(target, {
		env,
		headers: { "x-signet-agent-id": "alpha", "x-signet-runtime-path": "/original", "x-signet-harness": "hermes" },
	});
	await expect(
		original.post("/api/hooks/session-end", {
			agentId: "alpha",
			harness: "hermes",
			sessionKey: "session",
			transcript: "evidence",
		}),
	).rejects.toMatchObject({ status: 401 });
	const entry = (await original.outbox.entries())[0];
	expect(entry).toMatchObject({
		origin: target.origin,
		headers: { "x-signet-agent-id": "alpha", "x-signet-runtime-path": "/original", "x-signet-harness": "hermes" },
	});
	authorized = true;
	const replay = new NodeTransport(target, {
		env,
		headers: {
			"x-signet-agent-id": "beta",
			"x-signet-session-key": "wrong",
			"x-signet-runtime-path": "/different",
			"x-signet-harness": "codex",
		},
	});
	expect(await replay.flush({ force: true })).toMatchObject({ pending: 0 });
	expect(seen[1]).toEqual(seen[0]);
	authorized = false;
	const withoutHeaders = new NodeTransport(target, { env });
	await expect(
		withoutHeaders.post("/api/hooks/session-end", {
			agentId: "alpha",
			harness: "hermes",
			sessionKey: "second",
			transcript: "evidence",
		}),
	).rejects.toMatchObject({ status: 401 });
	authorized = true;
	expect(await replay.flush({ force: true })).toMatchObject({ pending: 0 });
	expect(seen[3]).toEqual(seen[2]);
});

test("foreign-origin entries are left untouched instead of replayed", async () => {
	const first = new DurableOutbox("https://first.example", { env });
	const second = new DurableOutbox("https://second.example", { env });
	const entry = await first.enqueue({ method: "POST", path: "/api/hooks/session-end", body: {} });
	await second.status();
	await import("node:fs/promises").then((fs) =>
		fs.copyFile(join(first.directory, `${entry.id}.json`), join(second.directory, `${entry.id}.json`)),
	);
	let sent = false;
	expect(
		await second.flush(async () => {
			sent = true;
		}),
	).toMatchObject({ pending: 1 });
	expect(sent).toBe(false);
	expect((await second.entries())[0]).toEqual(entry);
});

test("failed replacement admission preserves all queued evidence", async () => {
	const script = fileURLToPath(new URL("../../test-support/outbox-admission.fixture.mjs", import.meta.url));
	const report = join(home, "admission-report.json");
	const child = Bun.spawn([process.execPath, "test", script], {
		env: { ...process.env, ...env, FIXTURE_REPORT: report },
		stdout: "pipe",
		stderr: "pipe",
	});
	await new Response(child.stdout).text();
	const stderr = await new Response(child.stderr).text();
	expect(await child.exited, stderr).toBe(0);
	expect(JSON.parse(await readFile(report, "utf8"))).toMatchObject({
		status: { pending: 200, evicted: 0 },
		bodies: Array.from({ length: 200 }, (_, i) => ({ i })),
	});
	const recovered = new DurableOutbox("https://admission.example", { env });
	expect(await recovered.status()).toMatchObject({ pending: 200, evicted: 1 });
	expect((await recovered.entries()).at(-1)?.body).toEqual({ replacement: true });
	expect(await recovered.status()).toMatchObject({ pending: 200, evicted: 1 });
}, 60000);

test("cross-process enqueue is serialized and dead stale locks recover", async () => {
	const script = fileURLToPath(new URL("../../test-support/outbox-writers.fixture.mjs", import.meta.url));
	const children = Array.from({ length: 4 }, () =>
		Bun.spawn([process.execPath, "test", script], {
			env: { ...process.env, ...env },
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
	for (const child of children) {
		const stderr = await new Response(child.stderr).text();
		expect(await child.exited, stderr).toBe(0);
	}
	const outbox = new DurableOutbox("https://org.example", { env });
	expect((await outbox.status()).pending).toBe(32);
	const files = await readdir(outbox.directory);
	for (const name of files.filter((n) => n.endsWith(".json")))
		if (process.platform !== "win32") expect((await stat(join(outbox.directory, name))).mode & 0o777).toBe(0o600);
	await Bun.write(join(outbox.directory, ".lock"), JSON.stringify({ pid: 2147483647, token: "dead", createdAt: 0 }));
	await import("node:fs/promises").then((fs) => fs.chmod(join(outbox.directory, ".lock"), 0o600));
	await utimes(join(outbox.directory, ".lock"), new Date(0), new Date(0));
	expect((await outbox.status()).pending).toBe(32);
});

test("a failed proactive refresh is not mistaken for a daemon 401 and attempted twice", async () => {
	let refreshes = 0;
	const origin = daemon(() => {
		refreshes++;
		return Response.json({ error: "busy" }, { status: 503 });
	});
	const store = new LoginStore(origin, { env, keyring });
	await store.save({
		accessToken: "expired",
		refreshToken: "refresh",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, env, keyring }), { env });
	await expect(transport.get("/protected")).rejects.toMatchObject({
		status: 503,
	});
	expect(refreshes).toBe(1);
});

test("credential source reports protected-file fallback after refresh cannot save to the keychain", async () => {
	let native: string | undefined;
	let available = true;
	const keyring = {
		get: async () => (native ? { state: "found" as const, value: native } : { state: "missing" as const }),
		set: async (value: string) => {
			if (!available) return { state: "unavailable" as const };
			native = value;
			return { state: "found" as const };
		},
	};
	const origin = daemon((req) =>
		new URL(req.url).pathname === "/api/auth/refresh"
			? Response.json({
					accessToken: "new",
					refreshToken: "rotated",
					accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
					refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
				})
			: Response.json({ ok: true }),
	);
	const store = new LoginStore(origin, { env, keyring });
	await store.save({
		accessToken: "old",
		refreshToken: "refresh",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
	});
	const target = await resolveTarget({ env, flagUrl: origin, keyring });
	expect(target.credential.source).toBe("keychain");
	available = false;
	await new NodeTransport(target, { env }).get("/protected");
	expect(target.credential.source).toBe("login-file");
	expect((await store.load())?.credential.refreshToken).toBe("rotated");
});

test("delivery admission respects cancellation while another process holds the outbox lock", async () => {
	let requests = 0;
	const origin = daemon(() => {
		requests++;
		return Response.json({ reason: "expired" }, { status: 401 });
	});
	const transport = new NodeTransport(
		{ url: origin, origin, remote: true, credential: { source: "none", get: async () => null } },
		{ env },
	);
	await transport.outbox.status();
	const lock = join(transport.outbox.directory, ".lock");
	let entered: () => void = () => {};
	let unlock: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		unlock = resolve;
	});
	const release = withFileLock(lock, async () => {
		entered();
		await gate;
	});
	await ready;
	const start = Date.now();
	try {
		await expect(
			transport.post("/api/hooks/session-end", { transcript: "evidence" }, { timeoutMs: 25 }),
		).rejects.toMatchObject({ code: "outbox_admission_failed" });
		expect(Date.now() - start).toBeLessThan(120);
		expect(requests).toBe(0);
	} finally {
		unlock();
		await release;
	}
});

test("stale reaper ownership is recovered as well as the primary lock", async () => {
	const outbox = new DurableOutbox("https://org.example", { env });
	await outbox.status();
	for (const name of [".lock", ".lock.reap"]) {
		const path = join(outbox.directory, name);
		await Bun.write(path, JSON.stringify({ pid: 2147483647, token: "dead", createdAt: 0 }));
		await import("node:fs/promises").then((fs) => fs.chmod(path, 0o600));
		await utimes(path, new Date(0), new Date(0));
	}
	const release = new Promise<void>((resolve) =>
		setTimeout(() => {
			void rm(join(outbox.directory, ".lock.reap"), { force: true }).then(resolve);
		}, 250),
	);
	const start = Date.now();
	try {
		expect((await outbox.status()).pending).toBe(0);
		expect(Date.now() - start).toBeLessThan(180);
	} finally {
		await release;
	}
});

test("a committed mutation still returns its result if automatic replay cannot read the outbox", async () => {
	let mutations = 0;
	const origin = daemon(() => Response.json({ receipt: ++mutations }));
	const target = {
		url: origin,
		origin,
		remote: true,
		credential: { source: "env" as const, get: async () => "valid" },
	};
	const transport = new NodeTransport(target, { env });
	await transport.outbox.status();
	const corrupt = join(transport.outbox.directory, "00000000-0000-4000-8000-000000000000.json");
	await Bun.write(corrupt, "broken");
	await import("node:fs/promises").then((fs) => fs.chmod(corrupt, 0o600));
	expect(await transport.post("/non-idempotent", {})).toEqual({ receipt: 1 });
	expect(mutations).toBe(1);
	expect(await transport.flush()).toMatchObject({ state: "deferred", pending: 0, quarantined: 1 });
	expect((await transport.outbox.status()).quarantined).toBe(1);
});

test("delivery is durable before dispatch and survives the sending process exiting", async () => {
	const keys: string[] = [];
	let reached: (() => void) | undefined;
	const ready = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const origin = daemon((req) => {
		if (new URL(req.url).pathname === "/api/hooks/session-end") {
			keys.push(req.headers.get("idempotency-key") ?? "");
			if (keys.length === 1) {
				reached?.();
				return new Promise<Response>(() => {});
			}
		}
		return Response.json({ ok: true });
	});

	const script = fileURLToPath(new URL("../../test-support/outbox-delivery.fixture.mjs", import.meta.url));
	const child = Bun.spawn([process.execPath, "test", script], {
		env: { ...process.env, ...env, FIXTURE_ORIGIN: origin },
		stdout: "pipe",
		stderr: "pipe",
	});
	try {
		await Promise.race([
			ready,
			Bun.sleep(2000).then(() => {
				throw new Error("Child did not dispatch");
			}),
		]);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
	const box = new DurableOutbox(origin, { env });
	expect(
		await stat(join(box.directory, ".lock")).then(
			() => true,
			() => false,
		),
	).toBe(false);
	expect((await box.entries())[0]?.body).toEqual({ transcript: "durable before dispatch" });
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, flagKey: "valid", env }), { env });
	await transport.get("/authenticated");
	await transport.flush({ force: true });
	expect(keys).toHaveLength(2);
	expect(keys[1]).toBe(keys[0]);
	expect((await box.status()).pending).toBe(0);
}, 10_000);

test("invalid idempotency keys cannot poison durable delivery records", async () => {
	const box = new DurableOutbox("https://org.example", { env });
	await expect(
		box.enqueue({ method: "POST", path: "/api/hooks/session-end", body: {}, idempotencyKey: "" }),
	).rejects.toThrow("idempotency");
	expect((await box.status()).pending).toBe(0);
});

test("delivery snapshots the payload before asynchronous durable admission", async () => {
	const received: unknown[] = [];
	const origin = daemon(async (req) => {
		received.push(await req.json());
		return Response.json({ ok: true });
	});
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, flagKey: "valid", env }), { env });
	const body = { transcript: "original evidence" };
	const request = transport.post("/api/hooks/session-end", body);
	body.transcript = "later mutation";
	await request;
	expect(received).toEqual([{ transcript: "original evidence" }]);
});

test("cross-process refresh remains serialized while recovering abandoned lock generations", async () => {
	let refreshes = 0;
	const origin = daemon(async (req) => {
		if (new URL(req.url).pathname === "/api/auth/refresh") {
			refreshes++;
			if (refreshes !== 1) return Response.json({ reason: "refresh_reuse" }, { status: 401 });
			await Bun.sleep(60);
			return Response.json({
				accessToken: "new",
				refreshToken: "rotated",
				accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
				refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
			});
		}
		return req.headers.get("authorization") === "Bearer new"
			? Response.json({ ok: true })
			: Response.json({ reason: "expired" }, { status: 401 });
	});
	const store = new LoginStore(origin, { env, keyring });
	await store.save({
		accessToken: "old",
		refreshToken: "first",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 120_000).toISOString(),
	});
	for (const suffix of [".lock", ".lock.reap"]) {
		const path = store.path + suffix;
		await Bun.write(path, JSON.stringify({ pid: 2147483647, token: "dead", createdAt: 0 }));
		await import("node:fs/promises").then((fs) => fs.chmod(path, 0o600));
		await utimes(path, new Date(0), new Date(0));
	}

	const script = fileURLToPath(new URL("../../test-support/outbox-refresh.fixture.mjs", import.meta.url));
	const children = Array.from({ length: 12 }, () =>
		Bun.spawn([process.execPath, "test", script], {
			env: { ...process.env, ...env, FIXTURE_ORIGIN: origin },
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
	try {
		for (const child of children) {
			const stderr = await new Response(child.stderr).text();
			expect(await child.exited, stderr).toBe(0);
		}
	} finally {
		for (const child of children) {
			child.kill();
			await child.exited;
		}
	}
	expect(refreshes).toBe(1);
	expect((await store.load())?.credential.refreshToken).toBe("rotated");
}, 20_000);

test("refresh failure preserves the server policy status and reason", async () => {
	const origin = daemon(() =>
		Response.json({ error: "policy denied refresh", reason: "org_policy", required: "operator" }, { status: 403 }),
	);
	await new LoginStore(origin, { env, keyring }).save({
		accessToken: "old",
		refreshToken: "refresh",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const transport = new NodeTransport(await resolveTarget({ flagUrl: origin, env, keyring }), { env });
	await expect(transport.get("/protected")).rejects.toMatchObject({
		status: 403,
		reason: "org_policy",
		required: "operator",
	});
});

test("a refresh 401 preserves its original typed rejection", async () => {
	const origin = daemon(() => Response.json({ reason: "refresh_reuse", error: "already used" }, { status: 401 }));
	await new LoginStore(origin, { env, keyring }).save({
		accessToken: "old",
		refreshToken: "refresh",
		accessExpiresAt: new Date(Date.now() - 1000).toISOString(),
		refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const target = await resolveTarget({ flagUrl: origin, env, keyring });
	await expect(new NodeTransport(target, { env }).get("/protected")).rejects.toMatchObject({
		status: 401,
		reason: "refresh_reuse",
		body: { error: "already used" },
	});
});

test("replay sends have a bounded deadline", async () => {
	const outbox = new DurableOutbox("https://org.example", { env });
	await outbox.enqueue({ method: "POST", path: "/api/hooks/session-end", body: {} });
	const start = Date.now();
	let deadline = 0;
	const result = await outbox.flush(
		async (_entry, control) => {
			deadline = control.deadline ?? 0;
		},
		{ timeoutMs: 300_000, force: true },
	);
	expect(result.state).toBe("complete");
	expect(deadline).toBeGreaterThan(start);
	expect(deadline - start).toBeLessThanOrEqual(61_000);
});
