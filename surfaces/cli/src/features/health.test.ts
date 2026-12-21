import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { persistWorkspaceLayout } from "@signet/core";
import { openConnection } from "@signet/core-binding";
import { SignetUnauthorizedError, SignetForbiddenError } from "../../../../libs/sdk/src/errors.js";
import { createDaemonClient } from "../lib/daemon.js";
import { getDaemonStatus } from "../lib/runtime.js";
import {
	getExtractionStatusNotice,
	getStatusReport,
	renderPipelineQueuesBlock,
	showDoctor,
	showStatus,
} from "./health.js";

const originalHome = process.env.HOME;
const originalOpenClawConfig = process.env.OPENCLAW_CONFIG_PATH;

afterEach(() => {
	if (originalHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalHome;
	}

	if (originalOpenClawConfig === undefined) {
		delete process.env.OPENCLAW_CONFIG_PATH;
	} else {
		process.env.OPENCLAW_CONFIG_PATH = originalOpenClawConfig;
	}
	process.exitCode = 0;
});

function withoutDaemonNetwork(): () => void {
	const fetch = globalThis.fetch;
	globalThis.fetch = Object.assign(
		async () => {
			throw new Error("health fixture has no daemon endpoint");
		},
		{ preconnect: () => undefined },
	);
	return () => {
		globalThis.fetch = fetch;
	};
}

function depsFor(basePath: string) {
	return {
		agentsDir: basePath,
		defaultPort: 3850,
		detectExistingSetup: () => ({
			agentsDir: true,
			agentsMd: true,
			agentYaml: true,
			memoryDb: false,
		}),
		extractPathOption: () => null,
		formatUptime: () => "0s",
		getDaemonStatus: async () => ({
			running: false,
			pid: null,
			uptime: null,
			version: null,
			host: null,
			bindHost: null,
			networkMode: null,
			extraction: null,
			transcripts: null,
		}),
		normalizeAgentPath: (pathValue: string) => pathValue,
		parseIntegerValue: (value: unknown) =>
			typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) || null : null,
		signetLogo: () => "signet",
	};
}

describe("protection availability", () => {
	it("coalesces selected-client probes without crossing client or workspace identity", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-single-flight-"));
		let healthRequests = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const path = new URL(request.url).pathname;
				if (path === "/health") healthRequests += 1;
				return Response.json({ status: "ok", agentsDir: root, uptime: 1, pid: process.pid });
			},
		});
		const previousUrl = process.env.SIGNET_DAEMON_URL;
		try {
			process.env.SIGNET_DAEMON_URL = server.url.origin;
			const client = createDaemonClient(9, root);
			const otherClient = createDaemonClient(9, root);
			const reports = await Promise.all([
				getDaemonStatus(root, client),
				getDaemonStatus(root, client),
				getDaemonStatus(root, otherClient),
				getDaemonStatus(join(root, "other"), client),
			]);
			expect(reports.every((report) => report.running && report.workspacePath === root)).toBe(true);
			expect(healthRequests).toBe(3);
			await getDaemonStatus(root, client);
			expect(healthRequests).toBe(4);
		} finally {
			if (previousUrl === undefined) delete process.env.SIGNET_DAEMON_URL;
			else process.env.SIGNET_DAEMON_URL = previousUrl;
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ error: new Error("local socket unavailable"), reason: "local socket unavailable" },
		{ error: new SignetUnauthorizedError("expired"), reason: "auth" },
		{ error: new SignetForbiddenError("permission"), reason: "auth" },
	])("reports a thrown protection failure without losing status: $reason", async ({ error, reason }) => {
		const root = mkdtempSync(join(tmpdir(), "health-protection-error-"));
		try {
			const deps = depsFor(root);
			const report = await getStatusReport(root, {
				...deps,
				getDaemonStatus: async () => ({ ...(await deps.getDaemonStatus()), running: true, workspacePath: root }),
				fetchProtection: async () => {
					throw error;
				},
			});
			expect(report.daemon.running).toBe(true);
			expect(report).toHaveProperty("protectionStatus", { state: "unavailable", reason });
			expect(report.protection).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it.each([
		"env",
		"status-error",
		"status-timeout",
		"status-invalid-json",
		"status-null",
		"status-body-stall",
		"doctor-body-stall",
		"status-health-body-stall",
		"doctor-health-body-stall",
		"health-error",
		"health-unreachable",
		"not-ready",
		"path",
		"socket",
		"auth401",
		"auth403",
		"mode-auth401",
		"mode-auth403",
		"legacy",
		"bad-config",
		"broken-socket",
		"doctor",
		"auth-text",
		"doctor-auth-text",
		"doctor-bad-config",
	])(
		"reports protection from the selected daemon via %s",
		async (selection) => {
			const root = mkdtempSync(join(tmpdir(), "health-selected-"));
			const workspace = join(root, ".agents");
			mkdirSync(workspace, { recursive: true });
			const requests: string[] = [];
			const socketPath = join(root, "daemon.sock");
			const handler = (request: Request) => {
				const path = new URL(request.url).pathname;
				requests.push(path);
				if (path === "/api/mode" && selection.startsWith("mode-auth"))
					return Response.json({ error: "Unauthorized" }, { status: selection === "mode-auth401" ? 401 : 403 });
				if (path === "/health" && selection.startsWith("health-"))
					return Response.json({ status: "starting", agentsDir: workspace }, { status: 500 });
				if (path === "/health/live" && selection === "health-unreachable")
					return Response.json({ error: "unreachable" }, { status: 500 });
				if (path === "/api/status" && selection === "status-error")
					return Response.json({ error: "busy" }, { status: 500 });
				if (
					selection.endsWith("body-stall") &&
					path === (selection.includes("health-body-stall") ? "/health" : "/api/status")
				)
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(new TextEncoder().encode('{"pid":'));
							},
						}),
						{ headers: { "content-type": "application/json" } },
					);
				if (path === "/api/status" && selection === "status-null") return Response.json(null);
				if (path === "/api/status" && selection === "status-invalid-json")
					return new Response("{", { headers: { "content-type": "application/json" } });
				if (path === "/api/status" && selection === "status-timeout") return new Promise<Response>(() => {});
				if (path === "/health/ready" && selection === "not-ready")
					return Response.json({ status: "not_ready", reasons: ["worker paused"] }, { status: 503 });
				if (path === "/api/status")
					return Response.json({
						...(selection === "legacy" ? {} : { agentsDir: workspace }),
						pid: process.pid,
						uptime: 1,
					});
				if (path === "/api/protection")
					return selection.includes("auth")
						? Response.json({ error: "Unauthorized" }, { status: selection === "auth401" ? 401 : 403 })
						: Response.json({ marker: "selected-protection" });
				return Response.json({ status: "ok", agentsDir: workspace });
			};
			const usesSocket = selection === "socket" && process.platform !== "win32";
			const server = usesSocket
				? Bun.serve({ unix: socketPath, fetch: handler })
				: Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler, idleTimeout: 0 });
			if (usesSocket) chmodSync(socketPath, 0o600);
			try {
				writeFileSync(
					join(workspace, "agent.yaml"),
					selection.endsWith("bad-config")
						? "daemon:\n  url: 42\n"
						: `daemon:\n  url: ${selection === "socket" ? "http://127.0.0.1:9" : server.url.origin}\n`,
				);
				const child = Bun.spawn(
					[
						process.execPath,
						...process.execArgv,
						join(import.meta.dir, "../cli.ts"),
						selection.startsWith("doctor") ? "doctor" : "status",
						...(selection === "socket" || selection === "broken-socket" ? ["--socket", socketPath] : []),
						"--path",
						workspace,
						...(selection.endsWith("text") ? [] : ["--json"]),
					],
					{
						env: {
							...process.env,
							HOME: root,
							SIGNET_PATH: join(root, "default"),
							SIGNET_DAEMON_URL:
								selection === "path" ? "" : selection === "socket" ? "http://127.0.0.1:9" : server.url.origin,
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				const deadline = setTimeout(() => child.kill("SIGKILL"), 8000);
				const [output, error, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]).finally(() => clearTimeout(deadline));
				if (selection.startsWith("mode-auth")) {
					expect(code).toBe(1);
					expect(error).toContain("Organization host status requires the private socket or a signed-in remote target");
					expect(output).toBe("");
					expect(requests.filter((path) => path.startsWith("/api/"))).toEqual(["/api/mode"]);
					return;
				}
				expect(code, error).toBe(selection.startsWith("doctor") ? 1 : 0);
				if (selection.endsWith("text")) {
					expect(output).toContain("Protection: unavailable (auth)");
					expect(requests.filter((path) => path === "/api/protection")).toEqual(["/api/protection"]);
					return;
				}
				const report = selection.startsWith("doctor") ? JSON.parse(output).report : JSON.parse(output);
				if (selection.includes("health-body-stall")) {
					expect(report.daemon.running).toBe(false);
					expect(report.daemon.probe.status).toBe("starting");
					expect(report.daemon.probe.listenerPresent).toBe(true);
					expect(requests).toContain("/health/live");
					expect(requests).not.toContain("/api/protection");
				} else if (selection.startsWith("status-") || selection.endsWith("body-stall")) {
					expect(report.daemon.running).toBe(true);
					expect(report.daemon.probe.status).toBe("healthy");
					expect(report.daemon.probe.detail).toContain("/api/status did not return full metadata");
					if (selection.endsWith("body-stall") || selection === "status-timeout")
						expect(report.daemon.probe.detail).toContain("(timeout)");
					if (selection === "status-invalid-json" || selection === "status-null")
						expect(report.daemon.probe.detail).toContain("(invalid-json)");
					expect(report.protectionStatus).toEqual({
						state: "unavailable",
						reason: "daemon workspace ownership unavailable",
					});
					expect(requests).not.toContain("/api/protection");
				} else if (selection.startsWith("health-")) {
					expect(report.daemon.running).toBe(false);
					expect(report.daemon.probe.status).toBe(selection === "health-error" ? "starting" : "listener-unhealthy");
					expect(report.daemon.probe.listenerPresent).toBe(true);
					expect(requests).not.toContain("/api/protection");
				} else if (
					selection.endsWith("bad-config") ||
					selection === "broken-socket" ||
					(selection === "socket" && !usesSocket)
				) {
					expect(requests.filter((path) => path === "/api/protection")).toEqual([]);
					expect(report.protectionStatus.state).toBe("unavailable");
					expect(report.protectionStatus.reason).toContain(
						selection.endsWith("bad-config")
							? "Invalid client daemon URL"
							: process.platform === "win32"
								? "Windows"
								: "ENOENT",
					);
				} else if (selection === "legacy") {
					expect(report.protectionStatus).toEqual({
						state: "not-applicable",
						reason: "daemon too old to report agentsDir",
					});
					expect(requests.filter((path) => path === "/api/protection")).toEqual([]);
				} else {
					expect(requests.filter((path) => path === "/api/protection")).toEqual(["/api/protection"]);
					expect(report.protectionStatus).toEqual(
						selection.includes("auth") ? { state: "unavailable", reason: "auth" } : { state: "available" },
					);
					if (selection === "not-ready")
						expect(report.daemon.probe).toMatchObject({ status: "degraded", readinessReasons: ["worker paused"] });
					if (!selection.includes("auth")) expect(report.protection).toEqual({ marker: "selected-protection" });
				}
			} finally {
				server.stop(true);
				rmSync(root, { recursive: true, force: true });
			}
		},
		30000,
	);

	it("preserves running JSON when inspection fails for the selected live daemon", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-live-inspection-"));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => Response.json({ status: "ok" }),
		});
		const previousUrl = process.env.SIGNET_DAEMON_URL;
		const oldLog = console.log;
		const lines: string[] = [];
		try {
			process.env.SIGNET_DAEMON_URL = server.url.origin;
			const client = createDaemonClient(9, root);
			console.log = (...args: unknown[]) => lines.push(args.join(" "));
			const deps = {
				...depsFor(root),
				daemonClient: client,
				getDaemonStatus: async () => {
					throw new Error("status metadata unreadable");
				},
			};
			await showStatus({ json: true }, deps);
			const report = JSON.parse(lines.join("\n"));
			expect(report.daemon.running).toBe(true);
			expect(report.daemon.error).toBe("status metadata unreadable");
			for (const render of [showStatus, showDoctor]) {
				lines.length = 0;
				await render({}, deps);
				expect(lines.join("\n")).toContain("status metadata unreadable");
				expect(lines.join("\n")).not.toContain("signet daemon start");
			}
			expect(report.protectionStatus).toEqual({
				state: "unavailable",
				reason: "daemon workspace ownership unavailable",
			});
		} finally {
			console.log = oldLog;
			if (previousUrl === undefined) delete process.env.SIGNET_DAEMON_URL;
			else process.env.SIGNET_DAEMON_URL = previousUrl;
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps daemon inspection errors separate from protection failures", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-error-"));
		const oldLog = console.log;
		const restoreFetch = withoutDaemonNetwork();
		const lines: string[] = [];
		try {
			const deps = {
				...depsFor(root),
				getDaemonStatus: async () => {
					throw new Error("status metadata unreadable");
				},
			};
			const report = await getStatusReport(root, deps);
			expect(report.daemon).toHaveProperty("error", "status metadata unreadable");
			expect(report.protectionStatus).toEqual({
				state: "unavailable",
				reason: "daemon workspace ownership unavailable",
			});
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};
			for (const render of [showStatus, showDoctor]) {
				lines.length = 0;
				await render({}, deps);
				const output = lines.join("\n");
				expect(output).toContain("status metadata unreadable");
				expect(output).not.toContain("signet daemon start");
			}
		} finally {
			console.log = oldLog;
			restoreFetch();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.each([
		{ name: "stopped", running: false, owned: true },
		{ name: "another workspace", running: true, owned: false },
		{ name: "this workspace", running: true, owned: true },
	])("limits protection text to a running daemon for $name", async ({ running, owned }) => {
		const root = mkdtempSync(join(tmpdir(), "health-protection-text-"));
		const oldLog = console.log;
		const restoreFetch = withoutDaemonNetwork();
		const lines: string[] = [];
		try {
			const deps = depsFor(root);
			const selectedDeps = {
				...deps,
				getDaemonStatus: async () => ({
					...(await deps.getDaemonStatus()),
					running,
					workspacePath: owned ? root : join(root, "other"),
				}),
				fetchProtection: async () => ({ enabled: true }),
			};
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};
			for (const render of [showStatus, showDoctor]) {
				lines.length = 0;
				await render({}, selectedDeps);
				expect(lines.join("\n").includes("Protection:")).toBe(running && owned);
			}
		} finally {
			console.log = oldLog;
			restoreFetch();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not request protection for another workspace", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-protection-scope-"));
		try {
			const deps = depsFor(root);
			let requests = 0;
			const report = await getStatusReport(root, {
				...deps,
				getDaemonStatus: async () => ({
					...(await deps.getDaemonStatus()),
					running: true,
					workspacePath: join(root, "other"),
				}),
				fetchProtection: async () => {
					requests += 1;
					return { enabled: true };
				},
			});
			expect(requests).toBe(0);
			expect(report.protection).toBeUndefined();
			expect(report.protectionStatus).toEqual({ state: "not-applicable", reason: "no daemon for this workspace" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not request protection without a daemon for the workspace", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-protection-"));
		try {
			let requests = 0;
			const report = await getStatusReport(root, {
				...depsFor(root),
				fetchProtection: async () => {
					requests += 1;
					return { enabled: true };
				},
			});
			expect(requests).toBe(0);
			expect(report.protection).toBeUndefined();
			expect(report.protectionStatus).toEqual({ state: "not-applicable", reason: "no daemon for this workspace" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("status workspace schema", () => {
	it("uses daemon-owned schema diagnostics and current workspace counts", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-schema-status-"));
		try {
			const deps = depsFor(root);
			const report = await getStatusReport(root, {
				...deps,
				detectExistingSetup: () => ({ agentsDir: true, agentsMd: true, agentYaml: true, memoryDb: true }),
				getDaemonStatus: async () => ({
					...(await deps.getDaemonStatus()),
					workspacePath: root,
					workspaceStats: {
						agentId: "default",
						memoryCount: 1,
						capturedSessionCount: 1,
						schema: "cli-v1",
						needsMigration: true,
						ontology: {
							entityCount: 0,
							aspectCount: 0,
							attributeCount: 0,
							claimCount: 0,
							constraintCount: 0,
							dependencyCount: 0,
							unassignedMemoryCount: 0,
							coveragePercent: 0,
						},
					},
				}),
			});
			expect(report.db).toMatchObject({
				schema: "cli-v1",
				needsMigration: true,
				memoryCount: 1,
				capturedSessionCount: 1,
			});
			expect(report.db).not.toHaveProperty("conversationCount");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("status report openclaw backup risk", () => {
	it("reads v2 database status from the canonical workspace layout", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-v2-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(join(workspace, "data"), { recursive: true });
			persistWorkspaceLayout(workspace, { version: 2 });
			const db = openConnection(join(workspace, "data", "signet.db"), {
				networkFilesystem: false,
				now: new Date().toISOString(),
				...{},
			});
			try {
				db.exec("INSERT INTO memories (id,content,created_at,updated_at) VALUES ('m1','fixture','2026','2026')");
			} finally {
				db.close();
			}
			const deps = depsFor(workspace);
			const report = await getStatusReport(workspace, {
				...deps,
				detectExistingSetup: () => ({
					agentsDir: true,
					agentsMd: false,
					agentYaml: false,
					memoryDb: true,
				}),
			});
			expect(report.db.exists).toBe(true);
			expect(report.db.memoryCount).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("marks workspace as unprotected when openclaw is linked and origin is missing", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("clears unprotected flag when origin exists", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			spawnSync("git", ["remote", "add", "origin", "git@github.com:test/private.git"], {
				cwd: workspace,
				windowsHide: true,
			});
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(false);
			expect(report.git.origin).toContain("private.git");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("treats linked workspace as protected when snapshot marker points to an existing backup", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# src\n");
			writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
			writeFileSync(join(workspace, "SOUL.md"), "soul\n");
			writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
			writeFileSync(join(workspace, "USER.md"), "user\n");
			writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "sqlite");
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			const snapshotPath = join(root, "backups", "agents-20260327T120000Z");
			mkdirSync(join(snapshotPath, "memory"), { recursive: true });
			writeFileSync(join(snapshotPath, "AGENTS.md"), "# snap\n");
			writeFileSync(join(snapshotPath, "agent.yaml"), "version: 1\n");
			writeFileSync(join(snapshotPath, "SOUL.md"), "soul\n");
			writeFileSync(join(snapshotPath, "IDENTITY.md"), "identity\n");
			writeFileSync(join(snapshotPath, "USER.md"), "user\n");
			writeFileSync(join(snapshotPath, "MEMORY.md"), "memory\n");
			writeFileSync(join(snapshotPath, "memory", "memories.db"), "sqlite");
			mkdirSync(join(snapshotPath, ".git"), { recursive: true });
			writeFileSync(
				join(workspace, ".signet-workspace-protection.json"),
				`${JSON.stringify({
					source: workspace,
					snapshot: snapshotPath,
					createdAt: new Date().toISOString(),
				})}\n`,
			);

			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(false);
			expect(report.git.snapshot).toBe(snapshotPath);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("ignores snapshot markers when backup is stale", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# src\n");
			writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
			writeFileSync(join(workspace, "SOUL.md"), "soul\n");
			writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
			writeFileSync(join(workspace, "USER.md"), "user\n");
			writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "sqlite");
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			const snapshotPath = join(root, "backups", "agents-20260327T120000Z");
			mkdirSync(join(snapshotPath, "memory"), { recursive: true });
			writeFileSync(join(snapshotPath, "AGENTS.md"), "# snap\n");
			writeFileSync(join(snapshotPath, "agent.yaml"), "version: 1\n");
			writeFileSync(join(snapshotPath, "SOUL.md"), "soul\n");
			writeFileSync(join(snapshotPath, "IDENTITY.md"), "identity\n");
			writeFileSync(join(snapshotPath, "USER.md"), "user\n");
			writeFileSync(join(snapshotPath, "MEMORY.md"), "memory\n");
			writeFileSync(join(snapshotPath, "memory", "memories.db"), "sqlite");
			mkdirSync(join(snapshotPath, ".git"), { recursive: true });
			const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
			writeFileSync(
				join(workspace, ".signet-workspace-protection.json"),
				`${JSON.stringify({
					source: workspace,
					snapshot: snapshotPath,
					createdAt: stale,
				})}\n`,
			);

			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(true);
			expect(report.git.snapshot).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("ignores snapshot markers when snapshot content is incomplete", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# src\n");
			writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
			writeFileSync(join(workspace, "SOUL.md"), "soul\n");
			writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
			writeFileSync(join(workspace, "USER.md"), "user\n");
			writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "sqlite");
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			const snapshotPath = join(root, "backups", "agents-20260327T120000Z");
			mkdirSync(join(snapshotPath, "memory"), { recursive: true });
			writeFileSync(join(snapshotPath, "AGENTS.md"), "# partial\n");
			writeFileSync(join(snapshotPath, "memory", "memories.db"), "sqlite");
			writeFileSync(
				join(workspace, ".signet-workspace-protection.json"),
				`${JSON.stringify({
					source: workspace,
					snapshot: snapshotPath,
					createdAt: new Date().toISOString(),
				})}\n`,
			);

			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(true);
			expect(report.git.snapshot).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("ignores snapshot markers that point inside the workspace tree", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-risk-"));
		const workspace = join(root, "agents");
		try {
			mkdirSync(workspace, { recursive: true });
			spawnSync("git", ["init"], { cwd: workspace, windowsHide: true });
			const nested = join(workspace, "backups", "nested");
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(workspace, ".signet-workspace-protection.json"),
				`${JSON.stringify({
					source: workspace,
					snapshot: nested,
					createdAt: new Date().toISOString(),
				})}\n`,
			);

			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					agents: {
						defaults: {
							workspace,
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawWorkspaceLinked).toBe(true);
			expect(report.openclawWorkspaceUnprotected).toBe(true);
			expect(report.git.snapshot).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("status report openclaw runtime", () => {
	it("reports legacy-only runtime when only the hook path is enabled", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-runtime-"));
		const workspace = join(root, "agents");
		try {
			process.env.HOME = root;
			mkdirSync(workspace, { recursive: true });
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					hooks: {
						internal: {
							entries: {
								"signet-memory": { enabled: true },
							},
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawDualSystem).toBe(false);
			expect(report.openclawRuntime).toBe("legacy");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports dual runtime when hook and plugin paths are both enabled", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-runtime-"));
		const workspace = join(root, "agents");
		try {
			process.env.HOME = root;
			mkdirSync(workspace, { recursive: true });
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					hooks: {
						internal: {
							entries: {
								"signet-memory": { enabled: true },
							},
						},
					},
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: {
							"signet-memory-openclaw": { enabled: true },
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			const report = await getStatusReport(workspace, depsFor(workspace));
			expect(report.openclawDualSystem).toBe(true);
			expect(report.openclawRuntime).toBe("dual");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor reports OpenClaw stale heartbeat", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-runtime-"));
		const workspace = join(root, "agents");
		const lines: string[] = [];
		const oldLog = console.log;
		try {
			process.env.HOME = root;
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# src\n");
			writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
			writeFileSync(join(workspace, "SOUL.md"), "soul\n");
			writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
			writeFileSync(join(workspace, "USER.md"), "user\n");
			writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					plugins: {
						slots: { memory: "signet-memory-openclaw" },
						entries: { "signet-memory-openclaw": { enabled: true } },
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor(
				{},
				{
					...depsFor(workspace),
					getDaemonStatus: async () => ({
						running: true,
						pid: 42,
						uptime: 10,
						version: "0.145.1",
						host: "127.0.0.1",
						bindHost: "127.0.0.1",
						networkMode: "local",
						extraction: null,
						transcripts: null,
						probe: {
							status: "healthy",
							detail: "/health responded",
							url: "http://127.0.0.1:3850",
							listenerPresent: true,
							processPid: 42,
							stalePid: null,
						},
						openclaw: {
							status: "stale",
							lastHeartbeat: "2026-06-25T00:00:00.000Z",
							pluginVersion: "test-plugin",
							hooksRegistered: ["before_prompt_build"],
							hooksSucceeded: 1,
							hooksFailed: 1,
							lastLatencyMs: 42,
							lastError: "daemon returned no prompt memory injection",
						},
					}),
				},
			);

			const output = lines.join("\n");
			expect(output).toContain("OpenClaw plugin heartbeat is stale");
		} finally {
			console.log = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor warns when openclaw is still on the legacy-only runtime path", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-runtime-"));
		const workspace = join(root, "agents");
		const lines: string[] = [];
		const oldLog = console.log;
		try {
			process.env.HOME = root;
			mkdirSync(workspace, { recursive: true });
			writeFileSync(join(workspace, "AGENTS.md"), "# src\n");
			writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
			writeFileSync(join(workspace, "SOUL.md"), "soul\n");
			writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
			writeFileSync(join(workspace, "USER.md"), "user\n");
			writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
			mkdirSync(join(workspace, "memory"), { recursive: true });
			writeFileSync(join(workspace, "memory", "memories.db"), "sqlite");
			const cfgPath = join(root, "openclaw.json");
			writeFileSync(
				cfgPath,
				JSON.stringify({
					hooks: {
						internal: {
							entries: {
								"signet-memory": { enabled: true },
							},
						},
					},
				}),
			);
			process.env.OPENCLAW_CONFIG_PATH = cfgPath;
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor({}, depsFor(workspace));

			expect(lines.join("\n")).toContain("legacy Signet hook path");
			expect(lines.join("\n")).toContain("Run `signet sync`");
		} finally {
			console.log = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("doctor concurrent Signet installations", () => {
	it("includes a structured warning and manual npm remediation in JSON mode", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-installations-"));
		const workspace = join(root, "agents");
		const lines: string[] = [];
		const oldLog = console.log;
		try {
			mkdirSync(workspace, { recursive: true });
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor(
				{ json: true },
				{
					...depsFor(workspace),
					detectInstallations: () => ({
						target: {
							kind: "native",
							executablePath: join(root, ".local", "bin", "signet"),
						},
						targetPathResolvable: true,
						installations: [],
						inactive: [
							{
								method: "npm",
								executablePath: join(root, ".npm-global", "bin", "signet"),
								packagePath: join(root, ".npm-global", "lib", "node_modules", "signetai"),
								active: false,
								removalCommand: `rm -f -- '${join(root, ".npm-global", "bin", "signet")}'`,
							},
						],
					}),
				},
			);

			const output = JSON.parse(lines.join("\n")) as {
				installations?: { target?: { kind?: string } };
				findings?: Array<{
					code?: string;
					fix?: string;
				}>;
			};
			expect(output.installations?.target?.kind).toBe("native");
			expect(output.findings).toContainEqual(
				expect.objectContaining({
					code: "duplicate_signet_installation",
					fix: expect.stringContaining("rm -f --"),
				}),
			);
		} finally {
			console.log = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not recommend removing the duplicate when native is not resolvable", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-installations-unresolvable-"));
		const lines: string[] = [];
		const oldLog = console.log;
		try {
			mkdirSync(root, { recursive: true });
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor(
				{ json: true },
				{
					...depsFor(root),
					detectInstallations: () => ({
						target: {
							kind: "native",
							executablePath: join(root, "node_modules", "signetai", "native", "signet"),
						},
						targetPathResolvable: false,
						installations: [],
						inactive: [
							{
								method: "bun",
								executablePath: join(root, ".bun", "bin", "signet"),
								active: false,
								removalCommand: `rm -f -- '${join(root, ".bun", "bin", "signet")}'`,
							},
						],
					}),
				},
			);

			const output = JSON.parse(lines.join("\n")) as {
				findings?: Array<{ code?: string; fix?: string }>;
			};
			expect(output.findings).toContainEqual(
				expect.objectContaining({
					code: "duplicate_signet_installation",
					fix: expect.stringContaining("not resolvable as `signet` on PATH"),
				}),
			);
			expect(output.findings?.some((finding) => finding.fix?.includes("rm -f --"))).toBe(false);
		} finally {
			console.log = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("doctor physical memory diagnostics", () => {
	it("warns when daemon physical footprint exceeds one GiB", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-physical-memory-"));
		const lines: string[] = [];
		const oldLog = console.log;
		try {
			mkdirSync(root, { recursive: true });
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor(
				{ json: true },
				{
					...depsFor(root),
					getDaemonStatus: async () => ({
						running: true,
						pid: 42,
						uptime: 3600,
						version: "0.148.0",
						host: "127.0.0.1",
						bindHost: "127.0.0.1",
						networkMode: "local",
						resources: {
							rss: 169,
							heapUsed: 106,
							physicalFootprint: 6963,
							peakPhysicalFootprint: 7782,
						},
						extraction: null,
						transcripts: null,
						probe: {
							status: "healthy",
							detail: "/health responded",
							url: "http://127.0.0.1:3850",
							listenerPresent: true,
							processPid: 42,
							stalePid: null,
						},
						openclaw: null,
					}),
					detectInstallations: () => ({
						target: { kind: "unsupported", executablePath: "/tmp/signet", reason: "test fixture" },
						installations: [],
						inactive: [],
					}),
				},
			);

			const output = JSON.parse(lines.join("\n")) as {
				findings?: Array<{ code?: string; message?: string; fix?: string }>;
			};
			expect(output.findings).toContainEqual(
				expect.objectContaining({
					code: "high_daemon_physical_memory",
					message: expect.stringContaining("6.8 GiB"),
					fix: expect.stringContaining("signet daemon restart"),
				}),
			);
		} finally {
			console.log = oldLog;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("getExtractionStatusNotice", () => {
	it("returns a warning for degraded extraction", () => {
		const notice = getExtractionStatusNotice({
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			extraction: {
				configured: "claude-code",
				effective: "ollama",
				fallbackProvider: "ollama",
				status: "degraded",
				degraded: true,
				reason: "Claude Code CLI not found during extraction startup preflight",
				since: "2026-03-26T00:00:00.000Z",
			},
		});

		expect(notice).toEqual({
			level: "warn",
			title: "Extraction degraded",
			detail:
				"configured: claude-code, effective: ollama — Claude Code CLI not found during extraction startup preflight",
		});
	});

	it("returns an error for blocked extraction", () => {
		const notice = getExtractionStatusNotice({
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			extraction: {
				configured: "claude-code",
				effective: "none",
				fallbackProvider: "none",
				status: "blocked",
				degraded: true,
				reason: "Claude Code CLI not found during extraction startup preflight; fallbackProvider is none",
				blockedBy: ["missing credential for extraction", "account state missing"],
				since: "2026-03-26T00:00:00.000Z",
			},
		});

		expect(notice?.level).toBe("error");
		expect(notice?.title).toBe("Extraction blocked");
		expect(notice?.detail).toBe(
			"configured: claude-code, fallback: none — Claude Code CLI not found during extraction startup preflight; fallbackProvider is none — blocked by: missing credential for extraction; account state missing",
		);
	});

	it("returns an error when extraction is blocked", () => {
		const notice = getExtractionStatusNotice({
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			extraction: {
				configured: "claude-code",
				effective: "none",
				fallbackProvider: "none",
				status: "blocked",
				degraded: true,
				reason: "Claude Code CLI not found during extraction startup preflight; fallbackProvider is none",
				since: "2026-03-26T00:00:00.000Z",
			},
		});

		expect(notice?.level).toBe("error");
		expect(notice?.title).toBe("Extraction blocked");
	});
	it("does not warn when an active route is ready despite the retired worker", () => {
		const notice = getExtractionStatusNotice({
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			extraction: {
				configured: "command",
				resolved: "command",
				effective: "command",
				fallbackProvider: "none",
				status: "active",
				degraded: false,
				reason: null,
				blockedBy: [],
				since: null,
				enabled: true,
				paused: false,
				workerRunning: false,
				ready: true,
				blockedReason: null,
				hasWorkloadState: true,
			},
		});

		expect(notice).toBeNull();
	});

	it("does not surface a pipeline notice when the extraction pipeline is retired", () => {
		const notice = getExtractionStatusNotice({
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			extraction: {
				configured: "command",
				resolved: "command",
				effective: "none",
				fallbackProvider: "none",
				status: "disabled",
				degraded: false,
				reason: "Dreaming cutover owns semantic writes",
				blockedBy: [],
				since: null,
				enabled: false,
				paused: false,
				workerRunning: false,
				ready: false,
				blockedReason: null,
				hasWorkloadState: true,
			},
		});

		expect(notice).toBeNull();
	});

	it("warns for disabled extraction only when the Dreaming cutover is not reported", () => {
		const daemon: Parameters<typeof getExtractionStatusNotice>[0] = {
			running: true,
			pid: 1,
			uptime: 10,
			version: "0.0.1",
			host: "127.0.0.1",
			bindHost: "127.0.0.1",
			networkMode: "local",
			transcripts: null,
			extraction: {
				configured: null,
				resolved: null,
				effective: null,
				fallbackProvider: "none",
				status: "disabled",
				degraded: false,
				reason: null,
				blockedBy: [],
				since: null,
				enabled: false,
				paused: false,
				workerRunning: false,
				ready: false,
				blockedReason: null,
				hasWorkloadState: true,
			},
		};

		const legacyNotice = getExtractionStatusNotice(daemon);
		expect(legacyNotice?.level).toBe("warn");
		expect(legacyNotice?.title).toBe("Extraction disabled");
		expect(getExtractionStatusNotice({ ...daemon, dreaming: { enabled: true, workerRunning: false } })).toBeNull();
	});
});

describe("showStatus readiness labeling", () => {
	function runningDaemonDeps(
		basePath: string,
		probe: {
			status: "healthy" | "degraded";
			detail: string;
			url: string;
			listenerPresent: boolean;
			processPid: number | null;
			stalePid: number | null;
			readinessReasons?: readonly string[];
		},
	) {
		return {
			...depsFor(basePath),
			getDaemonStatus: async () => ({
				running: true,
				pid: 42,
				uptime: 10,
				version: "0.148.0",
				host: "127.0.0.1",
				bindHost: "127.0.0.1",
				networkMode: "local",
				extraction: null,
				transcripts: null,
				probe,
				openclaw: null,
			}),
		};
	}

	async function captureStatus(
		deps: Parameters<typeof showStatus>[1],
		options: Parameters<typeof showStatus>[0] = {},
	): Promise<string> {
		const lines: string[] = [];
		const oldLog = console.log;
		const oldFetch = globalThis.fetch;
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		globalThis.fetch = Object.assign(
			async () => {
				throw new Error("status fixture has no queue endpoint");
			},
			{ preconnect: () => undefined },
		);
		try {
			await showStatus(options, deps);
		} finally {
			console.log = oldLog;
			globalThis.fetch = oldFetch;
		}
		return lines.join("\n");
	}

	it("reports a blocked workspace layout upgrade from the daemon", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-"));
		try {
			const base = runningDaemonDeps(root, {
				status: "healthy",
				detail: "/health responded",
				url: "http://127.0.0.1:3850",
				listenerPresent: true,
				processPid: 42,
				stalePid: null,
			});
			const daemon = await base.getDaemonStatus();
			const output = await captureStatus({
				...base,
				getDaemonStatus: async () => ({ ...daemon, workspaceLayoutUpgrade: "data already exists and is not empty" }),
			});
			expect(output).toContain("Workspace layout upgrade blocked; still on layout v1");
			expect(output).toContain("data already exists and is not empty. Fix it and restart the daemon.");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("labels liveness and shows degraded readiness reasons", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-"));
		try {
			const output = await captureStatus(
				runningDaemonDeps(root, {
					status: "degraded",
					detail: "/health responded; readiness degraded",
					url: "http://127.0.0.1:3850",
					listenerPresent: true,
					processPid: 42,
					stalePid: null,
					readinessReasons: ["pending migrations"],
				}),
			);
			expect(output).toContain("Daemon running");
			expect(output).toContain("(live)");
			expect(output).toContain("Readiness degraded: pending migrations");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps status output unchanged when the daemon is ready", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-"));
		try {
			const output = await captureStatus(
				runningDaemonDeps(root, {
					status: "healthy",
					detail: "/health responded",
					url: "http://127.0.0.1:3850",
					listenerPresent: true,
					processPid: 42,
					stalePid: null,
				}),
			);
			expect(output).toContain("Daemon running");
			expect(output).not.toContain("(live)");
			expect(output).not.toContain("Readiness degraded");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("flags quarantined transcript captures and names the operator retry", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-quarantine-"));
		try {
			const base = runningDaemonDeps(root, {
				status: "healthy",
				detail: "/health responded",
				url: "http://127.0.0.1:3850",
				listenerPresent: true,
				processPid: 42,
				stalePid: null,
			});
			const daemon = await base.getDaemonStatus();
			const output = await captureStatus({
				...base,
				getDaemonStatus: async () => ({
					...daemon,
					transcripts: { pending: 0, failed: 0, dead: 0, quarantined: 1 },
				}),
			});
			expect(output).toContain("Transcript capture needs attention");
			expect(output).toContain("(1 quarantined)");
			expect(output).toContain("signet repair queue requeue --tables capture --apply");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("names the operator retry for dead transcript captures", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-dead-capture-"));
		try {
			const base = runningDaemonDeps(root, {
				status: "healthy",
				detail: "/health responded",
				url: "http://127.0.0.1:3850",
				listenerPresent: true,
				processPid: 42,
				stalePid: null,
			});
			const daemon = await base.getDaemonStatus();
			const output = await captureStatus({
				...base,
				getDaemonStatus: async () => ({
					...daemon,
					transcripts: { pending: 0, failed: 0, dead: 5, quarantined: 0 },
				}),
			});
			expect(output).toContain("(5 failed/dead)");
			expect(output).toContain("Dead captures ran out of attempts");
			expect(output).toContain("signet repair queue requeue --tables capture --apply");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("labels a missing captured-session count as unavailable", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-sessions-"));
		try {
			const baseDeps = runningDaemonDeps(root, {
				status: "healthy",
				detail: "/health responded",
				url: "http://127.0.0.1:3850",
				listenerPresent: true,
				processPid: 42,
				stalePid: null,
			});
			const output = await captureStatus({
				...baseDeps,
				detectExistingSetup: () => ({ agentsDir: true, agentsMd: true, agentYaml: true, memoryDb: true }),
				getDaemonStatus: async () => ({
					...(await baseDeps.getDaemonStatus()),
					workspacePath: root,
					workspaceStats: {
						agentId: "default",
						memoryCount: 5,
						capturedSessionCount: null,
						schema: "core" as const,
						needsMigration: false,
						ontology: {
							entityCount: 0,
							aspectCount: 0,
							attributeCount: 0,
							claimCount: 0,
							constraintCount: 0,
							dependencyCount: 0,
							unassignedMemoryCount: 0,
							coveragePercent: 0,
						},
					},
				}),
			});
			expect(output).toContain("Captured sessions: unavailable");
			expect(output).not.toContain("Captured sessions: 0");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps OpenClaw integration details out of status output", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-openclaw-status-"));
		const previousOpenClawConfigPath = process.env.OPENCLAW_CONFIG_PATH;
		try {
			spawnSync("git", ["init"], { cwd: root, windowsHide: true });
			const openClawConfig = join(root, "openclaw.json");
			writeFileSync(openClawConfig, JSON.stringify({ agents: { defaults: { workspace: root } } }));
			process.env.OPENCLAW_CONFIG_PATH = openClawConfig;
			const deps = runningDaemonDeps(root, {
				status: "healthy",
				detail: "/health responded",
				url: "http://127.0.0.1:3850",
				listenerPresent: true,
				processPid: 42,
				stalePid: null,
			});
			const output = await captureStatus(deps);
			const jsonOutput = await captureStatus(deps, { json: true });
			expect(output).not.toContain("OpenClaw");
			expect(output).not.toContain("workspace snapshot");
			expect(jsonOutput).not.toContain('"openclaw');
		} finally {
			if (previousOpenClawConfigPath === undefined) Reflect.deleteProperty(process.env, "OPENCLAW_CONFIG_PATH");
			else process.env.OPENCLAW_CONFIG_PATH = previousOpenClawConfigPath;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("shows current Dreaming and workspace stats without integration noise or fake queue zeros", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-summary-"));
		const previousOpenClawConfigPath = process.env.OPENCLAW_CONFIG_PATH;
		try {
			spawnSync("git", ["init"], { cwd: root, windowsHide: true });
			spawnSync("git", ["remote", "add", "origin", "https://example.com/status.git"], { cwd: root, windowsHide: true });
			const openClawConfig = join(root, "openclaw.json");
			writeFileSync(openClawConfig, JSON.stringify({ agents: { defaults: { workspace: root } } }));
			process.env.OPENCLAW_CONFIG_PATH = openClawConfig;
			const deps = {
				...runningDaemonDeps(root, {
					status: "healthy",
					detail: "/health responded",
					url: "http://127.0.0.1:3850",
					listenerPresent: true,
					processPid: 42,
					stalePid: null,
				}),
				detectExistingSetup: () => ({
					agentsDir: true,
					agentsMd: true,
					agentYaml: true,
					memoryDb: true,
				}),
				getDaemonStatus: async () => ({
					running: true,
					pid: 42,
					uptime: 10,
					version: "0.148.0",
					host: "127.0.0.1",
					bindHost: "127.0.0.1",
					networkMode: "local",
					workspacePath: root,
					workspaceStats: {
						agentId: "default",
						memoryCount: 190,
						capturedSessionCount: 17,
						schema: "core" as const,
						needsMigration: false,
						ontology: {
							entityCount: 3,
							aspectCount: 4,
							attributeCount: 5,
							claimCount: 6,
							constraintCount: 7,
							dependencyCount: 8,
							unassignedMemoryCount: 9,
							coveragePercent: 95.3,
						},
					},
					extraction: {
						configured: null,
						resolved: "claude-code",
						effective: "claude-code",
						fallbackProvider: null,
						status: "disabled",
						degraded: false,
						reason: null,
						blockedBy: [],
						since: null,
						enabled: false,
						paused: false,
						workerRunning: false,
						ready: false,
						blockedReason: null,
						hasWorkloadState: true,
					},
					dreaming: { enabled: true, workerRunning: true, blockedBy: null },
					scheduler: { status: "idle" as const, reason: null, checkedAt: null },
					transcripts: null,
					queue: {
						memory: {
							pending: null,
							leased: null,
							completed: null,
							failed: null,
							dead: null,
							oldestAgeSec: null,
							oldestDeadAgeSec: null,
							lastError: null,
							completeness: "unknown" as const,
						},
						summary: {
							pending: null,
							leased: null,
							completed: null,
							failed: null,
							dead: null,
							oldestAgeSec: null,
							oldestDeadAgeSec: null,
							lastError: null,
							completeness: "unknown" as const,
						},
					},
					probe: {
						status: "healthy" as const,
						detail: "/health responded",
						url: "http://127.0.0.1:3850",
						listenerPresent: true,
						processPid: 42,
						stalePid: null,
					},
					openclaw: {
						status: "never-seen" as const,
						lastHeartbeat: null,
						pluginVersion: null,
						hooksRegistered: [],
						hooksSucceeded: 0,
						hooksFailed: 0,
						lastLatencyMs: 0,
						lastError: null,
					},
				}),
			};

			const output = await captureStatus(deps);
			const jsonOutput = JSON.parse(await captureStatus(deps, { json: true })) as {
				daemon: { queue: { memory: { pending: number | null; completeness: string } } };
			};
			expect(output).toContain("Dreaming: enabled (worker running)");
			expect(output).not.toContain("Extraction disabled");
			expect(output).not.toContain("Pipeline disabled");
			expect(output).not.toContain("OpenClaw");
			expect(output).toContain("Memories: 190");
			expect(output).toContain("Captured sessions: 17");
			expect(output).toContain("3 entities");
			expect(output).toContain("8 links");
			expect(output).toContain("95.3% graph-linked coverage");
			expect(output).toContain("9 graph-linked memories unassigned");
			expect(output).toContain("counts unavailable");
			expect(output).not.toContain("p=0");
			expect(jsonOutput.daemon.queue.memory).toMatchObject({ pending: null, completeness: "unknown" });

			const status = await deps.getDaemonStatus();
			const waiting = await captureStatus({
				...deps,
				getDaemonStatus: async () => ({
					...status,
					dreaming: { enabled: true, workerRunning: true, blockedBy: "no_provider" as const },
				}),
			});
			expect(waiting).toContain("Memory is paused until you connect a provider");
			expect(waiting).not.toContain("Dreaming: enabled (worker running)");
			const paused = await captureStatus({
				...deps,
				getDaemonStatus: async () => ({
					...status,
					dreaming: { enabled: true, workerRunning: true, blockedBy: "paused" as const },
				}),
			});
			expect(paused).toContain("Dreaming: enabled (worker running) — pipeline paused");
			expect(paused).not.toContain("connect a provider");
		} finally {
			if (previousOpenClawConfigPath === undefined) Reflect.deleteProperty(process.env, "OPENCLAW_CONFIG_PATH");
			else process.env.OPENCLAW_CONFIG_PATH = previousOpenClawConfigPath;
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("labels an alive-but-unresponsive daemon as unresponsive, not stopped", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-status-"));
		try {
			const deps = {
				...depsFor(root),
				getDaemonStatus: async () => ({
					running: false,
					pid: 42,
					uptime: null,
					version: null,
					host: null,
					bindHost: null,
					networkMode: null,
					extraction: null,
					transcripts: null,
					probe: {
						status: "listener-unhealthy" as const,
						detail:
							"TCP listener is present on http://127.0.0.1:3850, but /health did not return successfully within the probe timeout",
						url: "http://127.0.0.1:3850",
						listenerPresent: true,
						processPid: 42,
						stalePid: null,
					},
				}),
			};
			const output = await captureStatus(deps);
			expect(output).toContain("Daemon unresponsive");
			expect(output).toContain("not answering");
			expect(output).not.toContain("Daemon stopped");
			expect(output).not.toContain("signet daemon restart");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("dead-job backlog surfacing (#1048)", () => {
	const queueFixture = {
		memory: {
			pending: 0,
			leased: 0,
			completed: 8548,
			failed: 0,
			dead: 10952,
			oldestAgeSec: 0,
			oldestDeadAgeSec: 86400 * 9,
			lastError: "LLM extraction failed: All routing candidates were blocked by policy or runtime state.",
			completeness: "exact" as const,
		},
		summary: {
			pending: 0,
			leased: 0,
			completed: 2204,
			failed: 0,
			dead: 275,
			oldestAgeSec: 0,
			oldestDeadAgeSec: 86400 * 3,
			lastError: "All routed targets failed.",
			completeness: "exact" as const,
		},
	};

	function deadBacklogDeps(basePath: string, withHealth = true) {
		return {
			...depsFor(basePath),
			getDaemonStatus: async () => ({
				running: true,
				pid: 3046866,
				uptime: 54,
				version: "0.156.4",
				host: "127.0.0.1",
				bindHost: "127.0.0.1",
				networkMode: "local",
				extraction: null,
				transcripts: { pending: 0, failed: 0, dead: 0 },
				health: withHealth ? { score: 0.817, status: "unhealthy" } : null,
				queue: queueFixture,
				probe: {
					status: "healthy" as const,
					detail: "/health responded",
					url: "http://127.0.0.1:3850",
					listenerPresent: true,
					processPid: 42,
					stalePid: null,
				},
				openclaw: null,
			}),
		};
	}

	async function captureStatus(deps: ReturnType<typeof deadBacklogDeps>): Promise<string> {
		const lines: string[] = [];
		const oldLog = console.log;
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		try {
			await showStatus({}, deps);
		} finally {
			console.log = oldLog;
		}
		return lines.join("\n");
	}

	it("status visibly warns about the dead-job backlog and its last error", async () => {
		const root = mkdtempSync(join(tmpdir(), "health-dead-backlog-"));
		try {
			const output = await captureStatus(deadBacklogDeps(root));
			expect(output).toContain("Memory job queue (dead work present)");
			expect(output).toContain("10,952 dead-lettered (retries exhausted)");
			expect(output).not.toContain("Summary generation");
			expect(output).toContain("LLM extraction failed");
			expect(output).toContain("signet repair queue");
			expect(output).toContain("unhealthy composite health");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor flags the dead-job backlog as an error finding (ok becomes false)", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-dead-backlog-"));
		try {
			const jsonOut = await captureDoctorJson(deadBacklogDeps(root).getDaemonStatus);
			expect(jsonOut.ok).toBe(false);
			const deadFinding = jsonOut.findings.find((f) => f.code === "dead_jobs_backlog");
			expect(deadFinding).toBeDefined();
			expect(deadFinding?.level).toBe("error");
			expect(deadFinding?.message).toContain("11227");
			expect(deadFinding?.fix).toContain("signet repair queue requeue");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor flags unhealthy composite health even without a dead backlog", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-unhealthy-"));
		try {
			const jsonOut = await captureDoctorJson(deadBacklogDeps(root, true).getDaemonStatus);
			expect(jsonOut.ok).toBe(false);
			const unhealthy = jsonOut.findings.find((f) => f.code === "daemon_unhealthy");
			expect(unhealthy).toBeDefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor reports degraded readiness as non-success and names a queue-caused Dreaming deferral (#1393)", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-readiness-"));
		try {
			const workspace = createDoctorWorkspace(root);
			const jsonOut = await captureDoctorJson(
				async () => ({
					...(await deadBacklogDeps(root, false).getDaemonStatus()),
					health: { score: 0.91, status: "degraded" },
					queue: {
						memory: {
							...queueFixture.memory,
							pending: 4,
							dead: 0,
							oldestAgeSec: 11_698_968,
							lastError: "Unable to connect to the configured inference endpoint.",
						},
						summary: { ...queueFixture.summary, dead: 0, lastError: null },
					},
					scheduler: {
						status: "deferred" as const,
						reason: "queue_pressure" as const,
						checkedAt: "2026-08-11T15:00:00Z",
					},
					probe: {
						status: "degraded" as const,
						detail: "/health responded; readiness degraded",
						url: "http://127.0.0.1:3850",
						listenerPresent: true,
						processPid: 42,
						stalePid: null,
						readinessReasons: ["queue oldest pending job age 11698968s exceeds 300s"],
					},
				}),
				workspace,
			);
			expect(jsonOut.ok).toBe(false);
			expect(jsonOut.status).toBe("degraded");
			expect(jsonOut.exitCode).toBe(2);
			expect(jsonOut.findings).toContainEqual(
				expect.objectContaining({
					code: "dreaming_deferred_queue_pressure",
					message: expect.stringContaining("Automatic Dreaming is deferred by queue pressure"),
				}),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not call a queue-caused Dreaming deferral when system pressure won the scheduler decision (#1446)", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-system-pressure-"));
		try {
			const workspace = createDoctorWorkspace(root);
			const jsonOut = await captureDoctorJson(
				async () => ({
					...(await deadBacklogDeps(root, false).getDaemonStatus()),
					health: { score: 0.91, status: "degraded" },
					queue: {
						memory: {
							...queueFixture.memory,
							pending: 51,
							dead: 0,
							oldestAgeSec: 11_698_968,
							lastError: "Unable to connect to the configured inference endpoint.",
						},
						summary: { ...queueFixture.summary, dead: 0, lastError: null },
					},
					scheduler: {
						status: "deferred" as const,
						reason: "system_pressure" as const,
						checkedAt: "2026-08-11T15:00:00Z",
					},
					probe: {
						status: "degraded" as const,
						detail: "/health responded; readiness degraded",
						url: "http://127.0.0.1:3850",
						listenerPresent: true,
						processPid: 42,
						stalePid: null,
						readinessReasons: ["queue oldest pending job age 11698968s exceeds 300s"],
					},
				}),
				workspace,
			);
			expect(jsonOut.status).toBe("degraded");
			expect(jsonOut.exitCode).toBe(2);
			expect(jsonOut.findings.some((finding) => finding.code === "dreaming_deferred_queue_pressure")).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("status JSON reports inspection failure without stderr warnings", async () => {
		const root = mkdtempSync(join(tmpdir(), "status-inspect-failure-"));
		const lines: string[] = [];
		const log = spyOn(console, "log").mockImplementation((value) => lines.push(String(value)));
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		try {
			const workspace = createDoctorWorkspace(root);
			writeFileSync(join(workspace, "memory", "memories.db"), "not a database");
			await showStatus(
				{ json: true },
				{
					...deadBacklogDeps(workspace),
					detectExistingSetup: () => ({ agentsDir: true, agentsMd: true, agentYaml: true, memoryDb: true }),
				},
			);
			expect(warning).not.toHaveBeenCalled();
			expect(process.exitCode).toBe(1);
			const output: { db: { memoryCount: number | null; inspectionError: string } } = JSON.parse(lines.join("\n"));
			expect(output.db.memoryCount).toBeNull();
			expect(output.db.inspectionError).toBeString();
		} finally {
			log.mockRestore();
			warning.mockRestore();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor reports corrupt storage instead of healthy empty memory", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-corrupt-"));
		try {
			const workspace = createDoctorWorkspace(root);
			const getDaemonStatus = async () => ({
				...(await deadBacklogDeps(workspace).getDaemonStatus()),
				health: { score: 0.99, status: "healthy" },
				queue: {
					memory: { ...queueFixture.memory, dead: 0, lastError: null },
					summary: { ...queueFixture.summary, dead: 0, lastError: null },
				},
			});
			expect((await captureDoctorJson(getDaemonStatus, workspace)).ok).toBe(true);
			writeFileSync(join(workspace, "memory", "memories.db"), "not a database");
			const output = await captureDoctorJson(getDaemonStatus, workspace);
			expect(output.ok).toBe(false);
			expect(output.findings.some((finding) => finding.code === "database_inspection_unavailable")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor stays ok for a running daemon with clean queues", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-clean-"));
		try {
			const workspace = createDoctorWorkspace(root);
			process.env.HOME = root;

			const base = deadBacklogDeps(workspace);
			base.getDaemonStatus = async () => ({
				...(await deadBacklogDeps(workspace).getDaemonStatus()),
				health: { score: 0.99, status: "healthy" },
				queue: {
					memory: { ...queueFixture.memory, dead: 0, lastError: null },
					summary: { ...queueFixture.summary, dead: 0, lastError: null },
				},
			});
			const jsonOut = await captureDoctorJson(base.getDaemonStatus, workspace);
			expect(jsonOut.ok).toBe(true);
			expect(jsonOut.status).toBe("healthy");
			expect(jsonOut.exitCode).toBe(0);
			expect(jsonOut.findings.some((f) => f.code === "dead_jobs_backlog")).toBe(false);
			expect(jsonOut.findings.some((f) => f.code === "daemon_unhealthy")).toBe(false);
		} finally {
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			rmSync(root, { recursive: true, force: true });
		}
	});
});

function createDoctorWorkspace(root: string): string {
	const workspace = join(root, "agents");
	mkdirSync(workspace, { recursive: true });
	writeFileSync(join(workspace, "agent.yaml"), "version: 1\n");
	writeFileSync(join(workspace, "SOUL.md"), "soul\n");
	writeFileSync(join(workspace, "IDENTITY.md"), "identity\n");
	writeFileSync(join(workspace, "USER.md"), "user\n");
	writeFileSync(join(workspace, "MEMORY.md"), "memory\n");
	writeFileSync(join(workspace, "AGENTS.md"), "# agents\n");
	mkdirSync(join(workspace, "memory"), { recursive: true });
	const db = openConnection(join(workspace, "memory", "memories.db"), {
		networkFilesystem: false,
		now: new Date().toISOString(),
		...{},
	});
	db.close();
	return workspace;
}

async function captureDoctorJson(
	getDaemonStatus: () => Promise<Record<string, unknown>>,
	agentsDir = "/tmp/agents",
): Promise<{
	ok: boolean;
	status: "healthy" | "degraded" | "unavailable";
	exitCode: number;
	findings: Array<{ code?: string; level: string; message: string; fix?: string }>;
}> {
	const lines: string[] = [];
	const oldLog = console.log;
	console.log = (...args: unknown[]) => {
		lines.push(args.join(" "));
	};
	try {
		await showDoctor(
			{ json: true },
			{
				agentsDir,
				defaultPort: 3850,
				detectExistingSetup: () => ({
					agentsDir: true,
					agentsMd: true,
					agentYaml: true,
					memoryDb: true,
				}),
				extractPathOption: () => null,
				formatUptime: () => "0s",
				getDaemonStatus: getDaemonStatus as never,
				normalizeAgentPath: (pathValue: string) => pathValue,
				signetLogo: () => "signet",
			},
		);
	} finally {
		console.log = oldLog;
	}
	return JSON.parse(lines.join("")) as {
		ok: boolean;
		status: "healthy" | "degraded" | "unavailable";
		exitCode: number;
		findings: Array<{ code?: string; level: string; message: string; fix?: string }>;
	};
}

describe("daemon lifecycle exit findings (#1148)", () => {
	function lifecycleDeps(root: string, lastExit: unknown) {
		return {
			...depsFor(root),
			getDaemonStatus: async () => ({
				running: false,
				pid: null,
				uptime: null,
				version: null,
				host: null,
				bindHost: null,
				networkMode: null,
				probe: {
					status: "absent",
					detail: "No Signet daemon process or healthy listener was found",
					url: "http://127.0.0.1:3850",
					listenerPresent: false,
					processPid: null,
					stalePid: null,
					lastExit,
				},
			}),
		};
	}

	it("doctor flags an unrecorded daemon death (SIGKILL/crash) with a pointer to the evidence", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-lifecycle-"));
		try {
			const jsonOut = await captureDoctorJson(
				lifecycleDeps(root, {
					state: "running",
					pid: 4242,
					version: "0.165.0",
					startedAt: "2026-08-07T00:00:00.000Z",
					systemdUnit: "signet-daemon-1234",
				}).getDaemonStatus,
			);
			const finding = jsonOut.findings.find((f) => f.code === "daemon_exit_unrecorded");
			expect(finding).toBeDefined();
			expect(finding?.level).toBe("warn");
			expect(finding?.message).toContain("killed or crashed");
			expect(finding?.message).toContain("pid 4242");
			expect(finding?.message).toContain("No shutdown marker was written");
			expect(finding?.fix).toContain("journalctl --user -u signet-daemon-1234");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("points daemon log hints at the v2 runtime log directory", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-lifecycle-v2-"));
		try {
			writeFileSync(join(root, "workspace-layout.json"), `${JSON.stringify({ version: 2 })}\n`);
			const base = lifecycleDeps(root, null);
			const status = await base.getDaemonStatus();
			const jsonOut = await captureDoctorJson(
				async () => ({ ...status, probe: { ...status.probe, status: "listener-unhealthy", listenerPresent: true } }),
				root,
			);
			const finding = jsonOut.findings.find((f) => f.message.includes("/health is unreachable"));
			expect(finding?.fix).toContain(join(root, "runtime", "logs", "daemon.err.log"));
			expect(finding?.fix).not.toContain(".daemon");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not report an unrecorded death while the recorded pid is alive (custom port / still booting)", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-lifecycle-"));
		try {
			const jsonOut = await captureDoctorJson(
				lifecycleDeps(root, {
					state: "running",
					pid: process.pid,
					version: "0.165.0",
					startedAt: "2026-08-07T00:00:00.000Z",
				}).getDaemonStatus,
			);
			const finding = jsonOut.findings.find((f) => f.code === "daemon_exit_unrecorded");
			expect(finding).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor reports a clean last exit as info, not an error", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-lifecycle-"));
		try {
			const jsonOut = await captureDoctorJson(
				lifecycleDeps(root, {
					state: "clean",
					pid: 7,
					version: "0.165.0",
					startedAt: "2026-08-07T00:00:00.000Z",
					reason: "signal:SIGTERM",
					exitCode: 0,
					exitedAt: "2026-08-07T01:00:00.000Z",
				}).getDaemonStatus,
			);
			const finding = jsonOut.findings.find((f) => f.code === "daemon_exit_clean");
			expect(finding).toBeDefined();
			expect(finding?.level).toBe("info");
			expect(finding?.message).toContain("signal:SIGTERM");
			expect(finding?.message).toContain("exit code 0");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("doctor reports an internal-error exit with the error message and fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "doctor-lifecycle-"));
		try {
			const jsonOut = await captureDoctorJson(
				lifecycleDeps(root, {
					state: "error",
					pid: 8,
					version: "0.165.0",
					startedAt: "2026-08-07T00:00:00.000Z",
					reason: "error:uncaughtException",
					exitCode: 1,
					exitedAt: "2026-08-07T00:00:30.000Z",
					error: "boom",
				}).getDaemonStatus,
			);
			expect(jsonOut.ok).toBe(false);
			const finding = jsonOut.findings.find((f) => f.code === "daemon_exit_error");
			expect(finding).toBeDefined();
			expect(finding?.level).toBe("error");
			expect(finding?.message).toContain("boom");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("status queue diagnostics fallback", () => {
	it("labels truncated zero counts as lower bounds", async () => {
		const lines: string[] = [];
		const previousLog = console.log;
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		try {
			await renderPipelineQueuesBlock(
				{ defaultPort: 3850 },
				{
					memory: {
						pending: 0,
						leased: 0,
						completed: 0,
						failed: 0,
						dead: 0,
						oldestAgeSec: 0,
						oldestDeadAgeSec: 0,
						lastError: null,
						completeness: "truncated",
					},
					summary: null,
				},
			);
		} finally {
			console.log = previousLog;
		}
		expect(lines.join("\\n")).toContain("at least 0 failed");
		expect(lines.join("\\n")).toContain("at least 0 dead-lettered");
	});

	it("fetches verified counts when the nonblocking status snapshot is unknown", async () => {
		const previousFetch = globalThis.fetch;
		const previousDaemonUrl = process.env.SIGNET_DAEMON_URL;
		const previousLog = console.log;
		const requestedUrls: string[] = [];
		const lines: string[] = [];
		process.env.SIGNET_DAEMON_URL = "http://127.0.0.1:3850";
		globalThis.fetch = Object.assign(
			async (input: RequestInfo | URL) => {
				requestedUrls.push(String(input));
				return Response.json({
					queues: {
						memory: {
							pending: 2,
							leased: 1,
							completed: 31,
							failed: 0,
							dead: 1,
							oldestAgeSec: 300,
							oldestDeadAgeSec: 3600,
							lastError: null,
							completeness: "exact",
						},
					},
				});
			},
			{ preconnect: () => undefined },
		);
		console.log = (...args: unknown[]) => {
			lines.push(args.join(" "));
		};
		try {
			await renderPipelineQueuesBlock(
				{ defaultPort: 3850 },
				{
					memory: {
						pending: 0,
						leased: 0,
						completed: 0,
						failed: 0,
						dead: 0,
						oldestAgeSec: 0,
						oldestDeadAgeSec: 0,
						lastError: null,
						completeness: "unknown",
					},
					summary: {
						pending: 0,
						leased: 0,
						completed: 0,
						failed: 0,
						dead: 0,
						oldestAgeSec: 0,
						oldestDeadAgeSec: 0,
						lastError: null,
						completeness: "unknown",
					},
				},
			);
		} finally {
			globalThis.fetch = previousFetch;
			console.log = previousLog;
			if (previousDaemonUrl === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
			else process.env.SIGNET_DAEMON_URL = previousDaemonUrl;
		}
		expect(requestedUrls).toEqual(["http://127.0.0.1:3850/api/diagnostics/queue"]);
		expect(lines.join("\n")).toContain("2 waiting · 1 in progress · 31 completed");
		expect(lines.join("\n")).toContain("1 dead-lettered (retries exhausted)");
	});
});

describe("doctor unknown target", () => {
	it("sets a non-zero exit code for an unsupported doctor target", async () => {
		const lines: string[] = [];
		const oldLog = console.log;
		const previousExitCode = process.exitCode;
		try {
			Reflect.deleteProperty(process, "exitCode");
			console.log = (...args: unknown[]) => {
				lines.push(args.join(" "));
			};

			await showDoctor({ target: "nonexistent-target" }, depsFor("/tmp/doctor-unknown-target"));

			expect(process.exitCode).toBe(1);
			expect(lines.join("\n")).toContain("Unknown doctor target: nonexistent-target");
			expect(lines.join("\n")).toContain("Supported targets: hermes");
		} finally {
			console.log = oldLog;
			if (previousExitCode === undefined) Reflect.deleteProperty(process, "exitCode");
			else process.exitCode = previousExitCode;
		}
	});
});
