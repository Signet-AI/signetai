import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerAgentCommands } from "./agent";
import { createDaemonClient } from "../lib/daemon";
import { selectDaemon } from "../lib/organization-target";

const prevLog = console.log;
const tempDirs: string[] = [];

afterEach(() => {
	console.log = prevLog;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (!dir) continue;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("registerAgentCommands", () => {
	test("agent add writes canonical nested roster memory config", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-agent-command-"));
		tempDirs.push(dir);
		console.log = () => {};

		const program = new Command();
		registerAgentCommands(program, {
			AGENTS_DIR: dir,
			fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
			fetchFromDaemon: async () => null,
		});

		await program.parseAsync(["node", "test", "agent", "add", "writer", "--memory", "group", "--group", "writers"]);

		const yaml = readFileSync(join(dir, "agent.yaml"), "utf-8");
		expect(yaml).toContain("- name: writer");
		expect(yaml).toContain("type: group");
		expect(yaml).toContain("group: writers");
		expect(existsSync(join(dir, "agents", "writer", "SOUL.md"))).toBe(true);
		expect(existsSync(join(dir, "agents", "writer", "IDENTITY.md"))).toBe(true);
	});

	test("agent list reads canonical nested roster memory config while daemon is offline", async () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-agent-command-"));
		tempDirs.push(dir);
		console.log = () => {};

		const addProgram = new Command();
		registerAgentCommands(addProgram, {
			AGENTS_DIR: dir,
			fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
			fetchFromDaemon: async () => null,
		});
		await addProgram.parseAsync(["node", "test", "agent", "add", "writer", "--memory", "group", "--group", "writers"]);

		const lines: string[] = [];
		console.log = (line?: unknown) => {
			lines.push(String(line ?? ""));
		};
		const listProgram = new Command();
		registerAgentCommands(listProgram, {
			AGENTS_DIR: dir,
			fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
			fetchFromDaemon: async () => null,
		});

		await listProgram.parseAsync(["node", "test", "agent", "list"]);

		expect(lines.some((line) => line.includes("Daemon offline"))).toBe(true);
		expect(lines.some((line) => line.includes("writer") && line.includes("group") && line.includes("writers"))).toBe(
			true,
		);
	});

	test("agent set sends the exact daemon PATCH shape", async () => {
		console.log = () => {};
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const program = new Command();
		registerAgentCommands(program, {
			AGENTS_DIR: mkdtempSync(join(tmpdir(), "signet-agent-command-")),
			fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
			fetchFromDaemon: async <T>(url: string, init?: RequestInit) => {
				calls.push({ url, init });
				return { read_policy: "group" } as T;
			},
		});
		await program.parseAsync(["node", "test", "agent", "set", "writer", "--memory", "group", "--group", "writers"]);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("/api/agents/writer");
		expect(calls[0]?.init?.method).toBe("PATCH");
		expect(calls[0]?.init?.body).toBe(JSON.stringify({ memory: "group", group: "writers" }));
	});

	test("archive wait expires without admitting a second archive", async () => {
		let now = performance.now();
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const requests: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const url = new URL(request.url);
				requests.push(`${request.method} ${url.pathname}${url.search}`);
				if (url.search) now += 60_001;
				return Response.json({ agentId: "writer", phase: "running" }, { status: url.search ? 200 : 202 });
			},
		});
		const url = process.env.SIGNET_DAEMON_URL;
		const code = process.exitCode;
		const dir = mkdtempSync(join(tmpdir(), "signet-agent-command-"));
		tempDirs.push(dir);
		process.env.SIGNET_DAEMON_URL = server.url.origin;
		try {
			const program = new Command();
			registerAgentCommands(program, { AGENTS_DIR: dir, ...createDaemonClient(await selectDaemon({ path: dir })) });
			await program.parseAsync(["node", "test", "agent", "remove", "writer"]);
			expect(process.exitCode).toBe(2);
			expect(requests).toEqual(["DELETE /api/agents/writer", "GET /api/agents/writer?archiveStatus=true"]);
		} finally {
			clock.mockRestore();
			server.stop(true);
			process.exitCode = code ?? 0;
			if (url === undefined) delete process.env.SIGNET_DAEMON_URL;
			else process.env.SIGNET_DAEMON_URL = url;
		}
	});

	test("agent show renders daemon-backed scope", async () => {
		const lines: string[] = [];
		console.log = (line?: unknown) => lines.push(String(line ?? ""));
		const program = new Command();
		registerAgentCommands(program, {
			AGENTS_DIR: mkdtempSync(join(tmpdir(), "signet-agent-command-")),
			fetchDaemonResult: async () => ({ ok: false, reason: "offline" }),
			fetchFromDaemon: async <T>() => ({ name: "writer", read_policy: "shared", effective_scope: "global" }) as T,
		});
		await program.parseAsync(["node", "test", "agent", "show", "writer"]);
		expect(lines).toContain("  Agent: writer");
		expect(lines).toContain("  Read policy: shared");
		expect(lines).toContain("  Effective scope: global");
	});
});
