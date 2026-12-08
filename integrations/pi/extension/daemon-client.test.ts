import "../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoginStore } from "@signet/sdk/node";
import { createDaemonClient } from "./src/daemon-client.js";
import { PI_LIFECYCLE_CONFIG } from "./src/lifecycle.js";

const servers: Array<{ stop: () => void }> = [];
const originalFetch = globalThis.fetch;
const originalWarn = console.warn;
const targetEnvironment = [
	"HOME",
	"SIGNET_API_KEY",
	"SIGNET_API_KEY_FILE",
	"SIGNET_DAEMON_URL",
	"SIGNET_HOST",
	"SIGNET_PORT",
] as const;
const inheritedEnvironment = new Map(targetEnvironment.map((key) => [key, process.env[key]]));
let testHome: string | undefined;

beforeEach(() => {
	testHome = mkdtempSync(join(tmpdir(), "signet-pi-http-"));
	for (const key of targetEnvironment) delete process.env[key];
	process.env.HOME = testHome;
	process.env.SIGNET_API_KEY = "pi-http-fixture-key";
});

afterEach(() => {
	for (const key of targetEnvironment) {
		const value = inheritedEnvironment.get(key);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (testHome !== undefined) rmSync(testHome, { recursive: true, force: true });
	testHome = undefined;
	globalThis.fetch = originalFetch;
	console.warn = originalWarn;
	for (const server of servers.splice(0)) {
		server.stop();
	}
});

describe("createDaemonClient", () => {
	it("allows user-prompt-submit sized responses to complete within the prompt timeout", async () => {
		const server = Bun.serve({
			port: 0,
			async fetch() {
				await Bun.sleep(3_000);
				return Response.json({ inject: "turn-memory" });
			},
		});
		servers.push(server);

		const client = createDaemonClient(`http://127.0.0.1:${server.port}`);
		const result = await client.post<{ inject: string }>(
			"/api/hooks/user-prompt-submit",
			{ harness: "pi" },
			PI_LIFECYCLE_CONFIG.promptSubmitTimeout,
		);

		expect(result).toEqual({ inject: "turn-memory" });
	});

	it("treats daemon timeouts as unavailable without writing to the TUI console", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		const server = Bun.serve({
			port: 0,
			async fetch() {
				await Bun.sleep(100);
				return Response.json({ inject: "late" });
			},
		});
		servers.push(server);

		const client = createDaemonClient(`http://127.0.0.1:${server.port}`);
		const result = await client.post<{ inject: string }>("/api/hooks/user-prompt-submit", { harness: "pi" }, 10);

		expect(result).toBeNull();
		expect(warnings).toEqual([]);
	});

	it("treats a refused daemon connection as unavailable without logging the error object", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		const offlineServer = Bun.serve({
			port: 0,
			fetch: () => new Response(),
		});
		const offlinePort = offlineServer.port;
		offlineServer.stop();

		const client = createDaemonClient(`http://127.0.0.1:${offlinePort}`);
		const result = await client.postResult("/api/hooks/notifications", { harness: "pi" }, 100);

		expect(result).toEqual({ ok: false, reason: "offline" });
		expect(warnings).toEqual([]);
	});

	it("treats daemon HTTP failures as unavailable without writing to the TUI console", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("temporarily unavailable", { status: 503 }),
		});
		servers.push(server);

		const client = createDaemonClient(`http://127.0.0.1:${server.port}`);
		const result = await client.postResult("/api/hooks/notifications", { harness: "pi" }, 100);

		expect(result).toEqual({ ok: false, reason: "http", status: 503 });
		expect(warnings).toEqual([]);
	});

	it("treats invalid JSON as unavailable without writing to the TUI console", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		const server = Bun.serve({
			port: 0,
			fetch: () => new Response("not json", { status: 200 }),
		});
		servers.push(server);

		const client = createDaemonClient(`http://127.0.0.1:${server.port}`);
		const result = await client.postResult("/api/hooks/notifications", { harness: "pi" }, 100);

		expect(result).toEqual({ ok: false, reason: "invalid-json", status: 200 });
		expect(warnings).toEqual([]);
	});

	it("treats response body failures as unavailable without writing to the TUI console", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};

		globalThis.fetch = Object.assign(
			async () => {
				const body = new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"inject"'));
						setTimeout(() => controller.error(new Error("stream reset")), 5);
					},
				});
				return new Response(body, { status: 200 });
			},
			{ preconnect: originalFetch.preconnect },
		);

		const login = spyOn(LoginStore.prototype, "accessToken").mockImplementation(() => new Promise(() => undefined));
		try {
			const client = createDaemonClient("http://daemon.test");
			const result = await client.postResult("/api/hooks/notifications", { harness: "pi" }, 100);

			expect(result).toEqual({ ok: false, reason: "body-read" });
			expect(warnings).toEqual([]);
		} finally {
			login.mockRestore();
		}
	});
});
