import { expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
import { workspaceSocketPath } from "@signet/core/local-endpoint";
import {
	claimantIdentity,
	convertWorkspace,
	describeLabeling,
	harnessRegistryKey,
	parseHarnessBindings,
	workspaceDaemonUrl,
} from "./organization-convert.js";

test("a harness bound to one agent keeps the registry key its runtime reads", () => {
	const bindings = parseHarnessBindings(["claude-code=research", "codex"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"claude-code",
		"codex",
	]);
});

test("a harness bound to several agents keeps the default key plain and suffixes the others", () => {
	const bindings = parseHarnessBindings(["openclaw", "openclaw=research", "openclaw=ops"]);
	expect(bindings.map((binding) => harnessRegistryKey(binding, bindings, binding.harness))).toEqual([
		"openclaw",
		"openclaw.research",
		"openclaw.ops",
	]);
});

test("a non-interactive conversion suggests the host account as username and refuses one that breaks the rule", async () => {
	const lines: string[] = [];
	const print = (line: string) => lines.push(line);
	expect(
		await claimantIdentity({ nonInteractive: true, displayName: "Nicholai V" }, { USER: "Nicholai" }, print),
	).toEqual({ username: "nicholai", displayName: "Nicholai V", organizationName: "Nicholai V's Signet" });
	await expect(claimantIdentity({ nonInteractive: true, username: "nicholai v" }, {}, print)).rejects.toThrow(
		"Usernames can't contain spaces.",
	);
});

test("labeling progress names each agent and its state", () => {
	expect(
		describeLabeling({
			jobId: "job_1",
			phase: "labeling",
			status: "running",
			mode: "team",
			modeApplied: true,
			error: null,
			labeling: {
				done: false,
				pending: 1,
				failed: 1,
				complete: 1,
				agents: [
					{ agentId: "default", status: "complete", labeled: 30, error: null },
					{ agentId: "research", status: "running", labeled: 4, error: null },
					{ agentId: "scratch", status: "failed", labeled: 0, error: "disk full" },
				],
			},
		}),
	).toBe(
		[
			"Private labeling: 1 of 3 agents done. Nothing is visible to anyone else meanwhile, and invitations stay closed until it finishes.",
			"  default: done, 30 rows labeled",
			"  research: labeling, 4 rows labeled",
			"  scratch: failed (disk full), 0 rows labeled",
		].join("\n"),
	);
});

test("a conversion uses the address of the daemon it is connected to, and only for the chosen workspace", async () => {
	const host = { get: async <T>(): Promise<T> => JSON.parse('{"agentsDir":"/tmp/workspace-a","port":4871}') };
	expect(await workspaceDaemonUrl(host, "/tmp/workspace-a/")).toBe("http://127.0.0.1:4871");
	await expect(workspaceDaemonUrl(host, "/tmp/workspace-b")).rejects.toThrow("reaches /tmp/workspace-a");
});

test("status, revert and conversion send nothing else to a daemon of another workspace", async () => {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request): Response => {
			requests.push(`${request.method} ${new URL(request.url).pathname}`);
			return Response.json({ agentsDir: "/tmp/workspace-a", port: server.port });
		},
	});
	const port = process.env.SIGNET_PORT;
	process.env.SIGNET_PORT = String(server.port);
	try {
		for (const options of [{ status: true }, { revert: true }, { nonInteractive: true }])
			await expect(convertWorkspace({ ...options, path: "/tmp/signet-workspace-b" })).rejects.toThrow(
				"not /tmp/signet-workspace-b",
			);
		expect(requests).toEqual(["GET /health", "GET /health", "GET /health"]);
	} finally {
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await server.stop(true);
	}
});

async function resumeCutover(after: (daemon: { stop: () => void; start: () => void }) => void) {
	const root = await mkdtemp("/tmp/sc-");
	const workspace = join(root, "workspace");
	const runtime = process.env.XDG_RUNTIME_DIR;
	const port = process.env.SIGNET_PORT;
	process.env.XDG_RUNTIME_DIR = root;
	const socket = workspaceSocketPath(workspace);
	await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
	const writes: string[] = [];
	const writers: number[] = [];
	const elsewhere: string[] = [];
	const canary = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request): Response => {
			elsewhere.push(new URL(request.url).pathname);
			return Response.json({ agentsDir: "/tmp/another-workspace", port: canary.port });
		},
	});
	process.env.SIGNET_PORT = String(canary.port);
	const servers: ReturnType<typeof Bun.serve>[] = [];
	const view = { jobId: "job_1", status: "running", mode: "team", modeApplied: true, error: null };
	const daemon = {
		stop: () => {
			void servers.at(-1)?.stop();
			rmSync(socket, { force: true });
		},
		start: () => {
			const generation = servers.length + 1;
			const headers = { connection: "close" };
			const server = Bun.serve({
				unix: socket,
				fetch: (request) => {
					const path = new URL(request.url).pathname;
					if (path === "/health") return Response.json({ agentsDir: workspace, port: canary.port }, { headers });
					if (request.method === "POST") {
						writes.push(path);
						writers.push(generation);
					}
					if (path === "/api/org/convert") {
						after(daemon);
						return Response.json({ conversion: { ...view, phase: "cutover", labeling: { done: false } } }, { headers });
					}
					return Response.json({ ...view, phase: "complete", labeling: { done: true } }, { headers });
				},
			});
			chmodSync(socket, 0o600);
			servers.push(server);
		},
	};
	try {
		daemon.start();
		const result = await convertWorkspace({ path: workspace, json: true, nonInteractive: true }).then(
			() => "converted",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		return { result, writes, writers, elsewhere };
	} finally {
		for (const server of servers) await server.stop(true);
		await canary.stop(true);
		if (runtime === undefined) Reflect.deleteProperty(process.env, "XDG_RUNTIME_DIR");
		else process.env.XDG_RUNTIME_DIR = runtime;
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await rm(root, { recursive: true, force: true });
	}
}

test.skipIf(process.platform === "win32")(
	"a conversion whose daemon goes away stops instead of using the TCP port (#2640)",
	async () => {
		const { result, writes, elsewhere } = await resumeCutover((daemon) => daemon.stop());

		expect(elsewhere).toEqual([]);
		expect(writes).toEqual([]);
		expect(result).toContain("Could not verify the daemon");
	},
);

test.skipIf(process.platform === "win32")("a conversion continues with its daemon after a restart", async () => {
	const { result, writes, writers, elsewhere } = await resumeCutover((daemon) => {
		daemon.stop();
		daemon.start();
	});

	expect(result).toBe("converted");
	expect(writes).toEqual(["/api/org/convert/job_1/cutover"]);
	expect(writers).toEqual([2]);
	expect(elsewhere).toEqual([]);
});

test("a conversion over TCP sends no write once another workspace answers there", async () => {
	let workspace = "/tmp/signet-workspace-a";
	const writes: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request): Response => {
			const path = new URL(request.url).pathname;
			if (request.method === "POST") writes.push(path);
			if (path === "/health") return Response.json({ agentsDir: workspace, port: server.port });
			workspace = "/tmp/signet-workspace-b";
			const view = { jobId: "job_1", status: "running", phase: "cutover", modeApplied: true, labeling: { done: true } };
			return Response.json(path === "/api/org/convert" ? { conversion: view } : view);
		},
	});
	const port = process.env.SIGNET_PORT;
	process.env.SIGNET_PORT = String(server.port);
	try {
		const result = await convertWorkspace({ path: "/tmp/signet-workspace-a", json: true, nonInteractive: true }).then(
			() => "converted",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(writes).toEqual([]);
		expect(result).toContain("reaches /tmp/signet-workspace-b");
	} finally {
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await server.stop(true);
	}
});

test("convert keeps its token from a daemon that serves another workspace", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "signet-convert-token-"));
	const tokens: (string | null)[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request): Response => {
			tokens.push(request.headers.get("x-signet-conversion-token"));
			return Response.json({ agentsDir: "/tmp/another-workspace", port: server.port });
		},
	});
	const port = process.env.SIGNET_PORT;
	process.env.SIGNET_PORT = String(server.port);
	try {
		const { runtime } = resolveWorkspaceLayout(workspace);
		await mkdir(runtime, { recursive: true });
		await writeFile(
			join(runtime, "conversion-client.json"),
			JSON.stringify({
				jobId: "job_1",
				origin: server.url.origin,
				controlToken: "fixture",
				registryKeys: [],
				loginStored: false,
			}),
		);
		await expect(convertWorkspace({ path: workspace, status: true, json: true })).rejects.toMatchObject({
			code: "wrong_daemon",
		});
		expect(new Set(tokens)).toEqual(new Set([null]));
	} finally {
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await server.stop(true);
		await rm(workspace, { recursive: true, force: true });
	}
});

test("a conversion reports a daemon that changed after the cutover instead of ending quietly", async () => {
	let workspace = "/tmp/signet-workspace-a";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request): Response => {
			const path = new URL(request.url).pathname;
			if (path === "/health") return Response.json({ agentsDir: workspace, port: server.port });
			if (request.method === "POST") workspace = "/tmp/signet-workspace-b";
			const view = {
				jobId: "job_1",
				status: "running",
				phase: "cutover",
				modeApplied: true,
				labeling: { done: false },
			};
			return Response.json(path === "/api/org/convert" ? { conversion: view } : view);
		},
	});
	const port = process.env.SIGNET_PORT;
	process.env.SIGNET_PORT = String(server.port);
	try {
		await expect(
			convertWorkspace({ path: "/tmp/signet-workspace-a", json: true, nonInteractive: true }),
		).rejects.toMatchObject({ code: "wrong_daemon" });
	} finally {
		if (port === undefined) Reflect.deleteProperty(process.env, "SIGNET_PORT");
		else process.env.SIGNET_PORT = port;
		await server.stop(true);
	}
});
