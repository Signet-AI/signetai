import { describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { type LogEntry, logger } from "../../runtime/logging/logger";
import { getSseDiagnosticsSnapshot } from "../server/sse-stream";
import { registerMiscRoutes } from "./misc-routes";
import { loadDashboardIdentity } from "./dashboard-identity";

function withWorkspace(fn: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "signet-dashboard-identity-"));
	try {
		mkdirSync(join(dir, "memory"), { recursive: true });
		fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("dashboard identity", () => {
	test("loads the agent name from modern agent.yaml", () => {
		withWorkspace((dir) => {
			writeFileSync(join(dir, "agent.yaml"), "agent:\n  name: My Agent\n  description: Personal AI assistant\n");

			expect(loadDashboardIdentity(dir)).toEqual({
				name: "My Agent",
				creature: "Personal AI assistant",
				vibe: "",
			});
		});
	});

	test("keeps legacy IDENTITY.md keys as a fallback", () => {
		withWorkspace((dir) => {
			writeFileSync(join(dir, "IDENTITY.md"), "- name: Legacy\n- creature: helper\n- vibe: direct\n");

			expect(loadDashboardIdentity(dir)).toEqual({
				name: "Legacy",
				creature: "helper",
				vibe: "direct",
			});
		});
	});

	test("keeps scheduled task endpoints removed", async () => {
		const app = new Hono();
		registerMiscRoutes(app);
		const endpoints: readonly (readonly [string, string])[] = [
			["GET", "/api/tasks"],
			["POST", "/api/tasks"],
			["GET", "/api/tasks/task-id"],
			["PATCH", "/api/tasks/task-id"],
			["DELETE", "/api/tasks/task-id"],
			["POST", "/api/tasks/task-id/run"],
			["GET", "/api/tasks/task-id/runs"],
			["GET", "/api/tasks/task-id/stream"],
		];
		for (const [method, path] of endpoints) {
			expect((await app.request(path, { method })).status).toBe(404);
		}
	});
});

describe("GET /api/logs/stream", () => {
	test("reports dropped entries after a slow reader resumes and releases its listener on cancel", async () => {
		const app = new Hono();
		registerMiscRoutes(app);
		const before = getSseDiagnosticsSnapshot();
		const listenerCount = getEventListeners(logger, "log").length;
		const response = await app.request("/api/logs/stream");
		const reader = response.body?.getReader();
		if (!reader) throw new Error("Log stream response did not expose a body");

		const connected = await reader.read();
		expect(connected.done).toBe(false);
		expect(new TextDecoder().decode(connected.value)).toContain('"type":"connected"');

		const entry: LogEntry = {
			timestamp: new Date().toISOString(),
			level: "info",
			category: "daemon",
			message: "x".repeat(50_000),
		};
		for (let index = 0; index < 20; index += 1) logger.emit("log", { ...entry, message: `${index}:${entry.message}` });

		let text = "";
		for (let index = 0; index < 12 && !text.includes("event: dropped"); index += 1) {
			const next = await reader.read();
			if (next.done) break;
			text += new TextDecoder().decode(next.value);
		}
		expect(text).toContain("event: dropped");
		expect(text).toMatch(/"count":\d+/);
		expect(getSseDiagnosticsSnapshot().droppedEventCount).toBeGreaterThan(before.droppedEventCount);

		await reader.cancel("test complete");
		expect(getEventListeners(logger, "log")).toHaveLength(listenerCount);
		expect(getSseDiagnosticsSnapshot().activeStreams).toBe(before.activeStreams);
	});
});

describe("POST /api/config pause guard", () => {
	test("allows saving inactive AGENT.yaml on case-sensitive fs while guarding active aliases", () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-config-guard-"));
		try {
			mkdirSync(join(dir, "memory"), { recursive: true });
			writeFileSync(join(dir, "agent.yaml"), "memory:\n  pipelineV2:\n    paused: false\n");
			writeFileSync(join(dir, "AGENT.yaml"), "memory:\n  pipelineV2:\n    paused: false\n");

			const script = `
				import { readFileSync, statSync } from "node:fs";
				import { join } from "node:path";
				import { Hono } from "hono";
				import { registerMiscRoutes } from ${JSON.stringify(join(import.meta.dir, "misc-routes"))};

				const dir = process.env.SIGNET_PATH;
				const sa = statSync(join(dir, "agent.yaml"), { bigint: true });
				const sb = statSync(join(dir, "AGENT.yaml"), { bigint: true });
				const sameFile = sa.dev === sb.dev && sa.ino === sb.ino;

				const app = new Hono();
				registerMiscRoutes(app);

				const postConfig = (file, paused) =>
					app.request("/api/config", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							file,
							content: "memory:\\n  pipelineV2:\\n    paused: " + paused + "\\n",
						}),
					});

				const inactiveRes = await postConfig("AGENT.yaml", true);
				if (sameFile) {
					if (inactiveRes.status !== 409) {
						throw new Error("Expected 409 for case-insensitive alias AGENT.yaml, got " + inactiveRes.status);
					}
					if (!readFileSync(join(dir, "agent.yaml"), "utf-8").includes("paused: false")) {
						throw new Error("Expected agent.yaml to remain paused: false");
					}
				} else {
					if (inactiveRes.status !== 200) {
						throw new Error("Expected 200 for inactive AGENT.yaml, got " + inactiveRes.status);
					}
					if (!readFileSync(join(dir, "AGENT.yaml"), "utf-8").includes("paused: true")) {
						throw new Error("Expected AGENT.yaml to be updated to paused: true");
					}
					if (!readFileSync(join(dir, "agent.yaml"), "utf-8").includes("paused: false")) {
						throw new Error("Expected active agent.yaml to remain paused: false");
					}
					const activeRes = await postConfig("agent.yaml", true);
					if (activeRes.status !== 409) {
						throw new Error("Expected 409 for active agent.yaml, got " + activeRes.status);
					}
				}
			`;

			const platformDir = join(import.meta.dir, "..", "..", "..");
			const res = Bun.spawnSync([process.execPath, "-e", script], {
				cwd: platformDir,
				env: { ...process.env, SIGNET_PATH: dir },
				stderr: "pipe",
				stdout: "pipe",
			});
			expect(res.exitCode, res.stderr.toString()).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
