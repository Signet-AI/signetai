import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { assertHostPortAvailable, probeOwnedDaemon, resolveHostOrigin } from "./host-target";

async function isHostDaemonReady(origin: string, pid: number, agentsDir: string): Promise<boolean> {
	return (await probeOwnedDaemon([origin], { agentsDir, pid })).kind === "ready";
}

test("host listen origin resolves flag then port environment then URL then default", () => {
	const env = { SIGNET_PORT: "43121", SIGNET_DAEMON_URL: "http://127.0.0.1:43122" };
	expect(resolveHostOrigin("43120", env, 43123)).toBe("http://127.0.0.1:43120");
	expect(resolveHostOrigin(undefined, env, 43123)).toBe("http://127.0.0.1:43121");
	expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: env.SIGNET_DAEMON_URL }, 43123)).toBe(
		"http://127.0.0.1:43122",
	);
	expect(resolveHostOrigin(undefined, {}, 43123)).toBe("http://127.0.0.1:43123");
	expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: "http://localhost" }, 43123)).toBe("http://127.0.0.1:80");
	expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: "https://localhost" }, 43123)).toBe("http://127.0.0.1:443");
	for (const port of ["0", "65536", "-1", "1.5", "", "invalid"])
		expect(() => resolveHostOrigin(port, env, 43123)).toThrow("--port");
	expect(() =>
		resolveHostOrigin(undefined, { SIGNET_PORT: "invalid", SIGNET_DAEMON_URL: env.SIGNET_DAEMON_URL }, 43123),
	).toThrow("--port");
	expect(resolveHostOrigin("43120", { SIGNET_PORT: "invalid", SIGNET_DAEMON_URL: "invalid" }, 43123)).toBe(
		"http://127.0.0.1:43120",
	);
});

test("remote daemon URLs do not select the local host listen port", () => {
	for (const url of ["https://org.example.com", "http://org.example.com:43125", "http://127.0.0.1.example.com:43125"]) {
		expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: url }, 43123)).toBe("http://127.0.0.1:43123");
		expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: url, SIGNET_PORT: "43124" }, 43123)).toBe(
			"http://127.0.0.1:43124",
		);
		expect(resolveHostOrigin("43120", { SIGNET_DAEMON_URL: url }, 43123)).toBe("http://127.0.0.1:43120");
	}
	for (const host of ["localhost", "127.0.0.1", "[::1]"])
		expect(resolveHostOrigin(undefined, { SIGNET_DAEMON_URL: `http://${host}:43125` }, 43123)).toBe(
			"http://127.0.0.1:43125",
		);
});

test("host readiness requires database readiness and the launched PID and workspace", async () => {
	let health = { pid: process.pid, agentsDir: "/isolated/workspace", db: true };
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(health) });
	const origin = `http://127.0.0.1:${server.port}`;
	try {
		expect(await isHostDaemonReady(origin, process.pid, "/isolated/workspace")).toBe(true);
		health = { ...health, db: false };
		expect(await isHostDaemonReady(origin, process.pid, "/isolated/workspace")).toBe(false);
		health = { ...health, db: true };
		health = { ...health, pid: process.pid + 1 };
		await expect(isHostDaemonReady(origin, process.pid, "/isolated/workspace")).rejects.toThrow("launched daemon PID");
		health = { pid: process.pid, agentsDir: "/another/workspace", db: true };
		await expect(isHostDaemonReady(origin, process.pid, "/isolated/workspace")).rejects.toThrow("workspace");
	} finally {
		await server.stop(true);
	}
});

test("a migrating host daemon is live and not ready", async () => {
	const body = { status: "migrating", pid: process.pid, agentsDir: "/isolated/workspace", db: false };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => Response.json(body, { status: new URL(request.url).pathname === "/health" ? 503 : 200 }),
	});
	const origin = `http://127.0.0.1:${server.port}`;
	try {
		expect(await probeOwnedDaemon([origin], { agentsDir: "/isolated/workspace", pid: process.pid })).toMatchObject({
			kind: "migrating",
		});
		expect(await isHostDaemonReady(origin, process.pid, "/isolated/workspace")).toBe(false);
	} finally {
		await server.stop(true);
	}
});

test("host preflight checks the configured interface and wildcard bind", async () => {
	for (const host of ["127.0.0.2", "::1"]) {
		const server = createServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, host, resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing fixture port");
		try {
			const origin = `http://127.0.0.1:${address.port}`;
			await expect(assertHostPortAvailable(origin, host)).rejects.toThrow("choose an unused --port");
			if (host === "127.0.0.2")
				await expect(assertHostPortAvailable(origin, "0.0.0.0")).rejects.toThrow("choose an unused --port");
			await assertHostPortAvailable(origin, "127.0.0.1");
		} finally {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		}
	}
});
