import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { migrate, openConnection } from "@signet/core-binding";

function createDatabase(path: string, options?: { readonly readonly?: boolean }) {
	return openConnection(path, { networkFilesystem: false, now: new Date().toISOString(), ...options });
}
import {
	cliTelemetryDeployment,
	cliTelemetryDeploymentRole,
	cliTelemetryEnabled,
	cliTelemetryInstallChannel,
	cliTelemetryLogPath,
	flushCliTelemetry,
	recordCommandInvoked,
} from "./telemetry";

let dir = "";
const originalFetch = globalThis.fetch;

function writeAgentYaml(telemetryEnabled?: boolean): void {
	const telemetryLine = telemetryEnabled === undefined ? "" : `telemetryEnabled: ${telemetryEnabled}`;
	writeFileSync(
		join(dir, "agent.yaml"),
		`version: 1\nschema: signet/v1\nmemory:\n  pipelineV2:\n    ${telemetryLine || "# no telemetry"}\n`,
		"utf-8",
	);
}

function createTelemetryQueue(install = true): string {
	const memoryDir = join(dir, "memory");
	mkdirSync(memoryDir, { recursive: true });
	const db = createDatabase(join(memoryDir, "memories.db"));
	if (install)
		db.exec(
			"INSERT INTO telemetry_install (id, created_at) VALUES ('install-from-daemon', '2026-01-01T00:00:00.000Z')",
		);
	db.close();
	return memoryDir;
}

const originalEnv = { ...process.env };
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "signet-cli-telemetry-"));
	process.env.HOME = dir;
	process.env.SIGNET_DAEMON_URL = "http://127.0.0.1:1";
	process.env.HERMES_HOME = join(dir, "hermes");
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
	Object.assign(process.env, originalEnv);
	rmSync(dir, { recursive: true, force: true });
});

describe("cli telemetry (issue #1280)", () => {
	it("does not migrate a v150 database when recording a command", async () => {
		writeAgentYaml(true);
		delete process.env.SIGNET_TELEMETRY_OPTOUT;
		const memoryDir = join(dir, "memory");
		mkdirSync(memoryDir, { recursive: true });
		const path = join(memoryDir, "memories.db");
		migrate(path, { networkFilesystem: false, now: new Date().toISOString(), targetVersion: 150 });
		const { openOfflineCoreHost, offlineCoreOptions } = await import("../lib/offline-core.js");
		const probe = await openOfflineCoreHost(offlineCoreOptions(dir, "read"));
		await probe.close();
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await recordCommandInvoked(dir, "status");
			await flushCliTelemetry(dir, "test");
			expect(warning).toHaveBeenCalledTimes(1);
			await recordCommandInvoked(dir, "doctor");
			await flushCliTelemetry(dir, "test");
			expect(warning).toHaveBeenCalledTimes(2);
		} finally {
			warning.mockRestore();
		}
		const help = spawnSync(
			process.execPath,
			[new URL("../cli.ts", import.meta.url).pathname, "--local", "migrate-schema", "--help"],
			{
				env: { ...process.env, SIGNET_PATH: dir, SIGNET_WORKSPACE: dir },
				encoding: "utf8",
				timeout: 15000,
			},
		);
		expect(help.status).toBe(0);
		expect(help.stdout).toContain("migrate-schema");
		const db = createDatabase(path, { readonly: true });
		try {
			expect(db.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 150 });
		} finally {
			db.close();
		}
	});

	it("records and sends nothing until agent.yaml explicitly enables telemetry", async () => {
		writeAgentYaml();
		expect(cliTelemetryEnabled(dir)).toBe(false);
		await recordCommandInvoked(dir, "remember");
		let requests = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requests++;
				return Response.json({});
			},
			{ preconnect: originalFetch.preconnect },
		);
		await flushCliTelemetry(dir, "0.0.0-test");
		expect(requests).toBe(0);
		expect(existsSync(cliTelemetryLogPath(dir))).toBe(false);
	});

	it("is disabled when telemetryEnabled is false", () => {
		writeAgentYaml(false);
		expect(cliTelemetryEnabled(dir)).toBe(false);
	});

	it("is enabled when telemetryEnabled is true", () => {
		writeAgentYaml(true);
		expect(cliTelemetryEnabled(dir)).toBe(true);
	});

	it("honors the shared runtime opt-out", () => {
		writeAgentYaml(true);
		process.env.SIGNET_TELEMETRY_OPTOUT = "1";
		expect(cliTelemetryEnabled(dir)).toBe(false);
	});

	it("is disabled when agent.yaml is missing", () => {
		expect(cliTelemetryEnabled(dir)).toBe(false);
	});

	it("records command.invoked to the shared log when enabled", async () => {
		writeAgentYaml(true);
		await recordCommandInvoked(dir, "remember");
		const logPath = cliTelemetryLogPath(dir);
		expect(existsSync(logPath)).toBe(true);
		const line = JSON.parse(readFileSync(logPath, "utf-8").trim()) as {
			event: string;
			properties: { command: string };
		};
		expect(line.event).toBe("command.invoked");
		expect(line.properties.command).toBe("remember");
	});

	it("tags development command events", async () => {
		writeAgentYaml(true);
		expect(cliTelemetryDeployment({})).toBeUndefined();
		expect(cliTelemetryDeployment({ SIGNET_TELEMETRY_ENV: "DEV" })).toBe("dev");
		await recordCommandInvoked(dir, "remember", { SIGNET_TELEMETRY_ENV: "dev" });
		const line = JSON.parse(readFileSync(cliTelemetryLogPath(dir), "utf-8").trim()) as {
			properties: { deployment: string; deploymentRole: string; installChannel: string };
		};
		expect(line.properties.deployment).toBe("dev");
		expect(line.properties.deploymentRole).toBe("development");
		expect(line.properties.installChannel).toBe("unknown");
	});

	it("accepts only bounded explicit role and channel declarations", () => {
		expect(cliTelemetryDeploymentRole("service", {})).toBe("service");
		expect(cliTelemetryInstallChannel("container", {})).toBe("container");
		expect(cliTelemetryDeploymentRole("service", { SIGNET_TELEMETRY_DEPLOYMENT_ROLE: "CI" })).toBe("ci");
		expect(cliTelemetryInstallChannel("container", { SIGNET_TELEMETRY_INSTALL_CHANNEL: "bad" })).toBe("container");
		expect(cliTelemetryDeploymentRole("bad", {})).toBe("unknown");
		expect(cliTelemetryInstallChannel("bad", {})).toBe("unknown");
	});

	it("honors the runtime telemetry opt-out", async () => {
		writeAgentYaml(true);
		expect(cliTelemetryEnabled(dir, { SIGNET_TELEMETRY_OPTOUT: "1" })).toBe(false);
		await recordCommandInvoked(dir, "remember", { SIGNET_TELEMETRY_OPTOUT: "true" });
		expect(existsSync(cliTelemetryLogPath(dir))).toBe(false);
	});

	it("does not write anything when telemetry is disabled", async () => {
		writeAgentYaml(false);
		await recordCommandInvoked(dir, "remember");
		expect(existsSync(cliTelemetryLogPath(dir))).toBe(false);
	});

	it("preserves an explicitly empty API key as local-only telemetry", async () => {
		writeFileSync(
			join(dir, "agent.yaml"),
			"version: 1\nschema: signet/v1\nmemory:\n  pipelineV2:\n    telemetryEnabled: true\n    telemetry:\n      posthogApiKey: ''\n",
		);
		let calls = 0;
		const fetchMock = async (): Promise<Response> => {
			calls++;
			return new Response("unexpected", { status: 500 });
		};
		globalThis.fetch = Object.assign(fetchMock, { preconnect: originalFetch.preconnect });
		createTelemetryQueue();
		await recordCommandInvoked(dir, "remember");
		await flushCliTelemetry(dir, "0.176.8");
		expect(existsSync(cliTelemetryLogPath(dir))).toBe(true);
		expect(calls).toBe(0);
	});

	it("falls back to the default batch size for non-finite configuration", async () => {
		writeFileSync(
			join(dir, "agent.yaml"),
			"version: 1\nschema: signet/v1\nmemory:\n  pipelineV2:\n    telemetryEnabled: true\n    telemetry:\n      flushBatchSize: .nan\n",
		);
		createTelemetryQueue();
		const request: { current: { batch: unknown[] } | null } = { current: null };
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { batch?: unknown[] };
			request.current = { batch: body.batch ?? [] };
			return new Response("1", { status: 200 });
		}) as typeof fetch;
		await recordCommandInvoked(dir, "remember");
		await flushCliTelemetry(dir, "0.176.8");
		expect(request.current?.batch).toHaveLength(1);
	});

	it("flushes bounded command names with the daemon's persisted install id", async () => {
		writeAgentYaml(true);
		const memoryDir = createTelemetryQueue();

		await recordCommandInvoked(dir, "remember");
		const request: {
			current: {
				api_key: string;
				batch: Array<{
					distinct_id: string;
					event: string;
					properties: Record<string, string>;
				}>;
			} | null;
		} = {
			current: null,
		};
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			request.current = JSON.parse(String(init?.body ?? "{}")) as {
				api_key: string;
				batch: Array<{
					distinct_id: string;
					event: string;
					properties: Record<string, string>;
				}>;
			};
			return new Response("1", { status: 200 });
		}) as typeof fetch;

		await flushCliTelemetry(dir, "0.176.8");

		expect(request.current?.api_key).toBe("phc_mLsvJmbmp6e9UarrX9Cq5QtTjVNiiphM9mvi5Xnddd8Q");
		expect(request.current?.batch).toHaveLength(1);
		expect(request.current?.batch[0]?.event).toBe("command.invoked");
		expect(request.current?.batch[0]?.distinct_id).toBe("install-from-daemon");
		expect(request.current?.batch[0]?.properties).toEqual({
			command: "remember",
			deploymentRole: "unknown",
			installChannel: "unknown",
			$insert_id: expect.any(String),
			$lib: "signet-cli",
			$lib_version: "0.176.8",
		});

		const check = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
		const row = check.prepare("SELECT sent_to_posthog FROM telemetry_events").get() as { sent_to_posthog: number };
		expect(row.sent_to_posthog).toBe(1);
		check.close();
	});

	it("does not remotely deliver command events when the config disables telemetry", async () => {
		writeAgentYaml(false);
		const memoryDir = createTelemetryQueue(false);

		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response("1", { status: 200 });
		}) as unknown as typeof fetch;

		await recordCommandInvoked(dir, "remember");
		await flushCliTelemetry(dir, "0.176.8");

		expect(calls).toBe(0);
		const check = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
		expect(check.prepare("SELECT COUNT(*) AS count FROM telemetry_events").get()).toEqual({ count: 0 });
		check.close();
	});

	it("does not remotely deliver command events when the runtime opt-out is set", async () => {
		writeAgentYaml(true);
		const memoryDir = createTelemetryQueue();

		await recordCommandInvoked(dir, "remember");
		let calls = 0;
		globalThis.fetch = (async () => {
			calls++;
			return new Response("1", { status: 200 });
		}) as unknown as typeof fetch;

		await flushCliTelemetry(dir, "0.176.8", { SIGNET_TELEMETRY_OPTOUT: "1" });

		expect(calls).toBe(0);
		const check = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
		const row = check.prepare("SELECT sent_to_posthog FROM telemetry_events").get() as {
			sent_to_posthog: number;
		};
		expect(row.sent_to_posthog).toBe(0);
		check.close();
	});

	it("claims CLI rows so overlapping flushes send each event once", async () => {
		writeAgentYaml(true);
		const memoryDir = createTelemetryQueue();

		await recordCommandInvoked(dir, "status");
		let calls = 0;
		let enteredResolve = (): void => {};
		const entered = new Promise<void>((resolve) => {
			enteredResolve = resolve;
		});
		let releaseResolve = (): void => {};
		const release = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		globalThis.fetch = (async () => {
			calls++;
			enteredResolve();
			await release;
			return new Response("1", { status: 200 });
		}) as unknown as typeof fetch;

		const first = flushCliTelemetry(dir, "0.176.9");
		await entered;
		const second = flushCliTelemetry(dir, "0.176.9");
		releaseResolve();
		await Promise.all([first, second]);

		expect(calls).toBe(1);
		const check = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
		const row = check.prepare("SELECT sent_to_posthog, claim_token FROM telemetry_events").get() as {
			sent_to_posthog: number;
			claim_token: string | null;
		};
		expect(row.sent_to_posthog).toBe(1);
		expect(row.claim_token).toBeNull();
		check.close();
	});

	it.each(["HTTP rejection", "network failure"])("releases and retries the same event after %s", async (failure) => {
		writeAgentYaml(true);
		const memoryDir = createTelemetryQueue();
		await recordCommandInvoked(dir, "status");
		const insertIds: string[] = [];
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		globalThis.fetch = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const body: { batch: { properties: { $insert_id: string } }[] } = JSON.parse(String(init?.body));
				for (const row of body.batch) insertIds.push(row.properties.$insert_id);
				if (insertIds.length === 1) {
					if (failure === "network failure") throw new Error("offline");
					return new Response("failed", { status: 500 });
				}
				return new Response("sent", { status: 200 });
			},
			{ preconnect: originalFetch.preconnect },
		);
		try {
			await flushCliTelemetry(dir, "test");
			const pending = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
			try {
				expect(pending.query("SELECT sent_to_posthog, claim_token FROM telemetry_events").get()).toEqual({
					sent_to_posthog: 0,
					claim_token: null,
				});
			} finally {
				pending.close();
			}
			await flushCliTelemetry(dir, "test");
			expect(insertIds).toHaveLength(2);
			expect(insertIds[0]).toBe(insertIds[1]);
			const sent = createDatabase(join(memoryDir, "memories.db"), { readonly: true });
			try {
				expect(sent.query("SELECT sent_to_posthog FROM telemetry_events").get()).toEqual({ sent_to_posthog: 1 });
			} finally {
				sent.close();
			}
		} finally {
			warning.mockRestore();
		}
	});

	it("keeps the local event and command successful when the owner holds the native lock", async () => {
		writeAgentYaml(true);
		const memoryDir = createTelemetryQueue();
		const owner = createDatabase(join(memoryDir, "memories.db"));
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		try {
			await expect(recordCommandInvoked(dir, "status")).resolves.toBeUndefined();
			await expect(flushCliTelemetry(dir, "test")).resolves.toBeUndefined();
			expect(existsSync(cliTelemetryLogPath(dir))).toBe(true);
			expect(owner.query("SELECT count(*) AS count FROM telemetry_events").get()).toEqual({ count: 0 });
			expect(warning).toHaveBeenCalledWith("Signet CLI telemetry unavailable; command continues.");
		} finally {
			owner.close();
			warning.mockRestore();
		}
	});

	it("never throws when the agents dir is missing", () => {
		expect(() => recordCommandInvoked(join(dir, "missing"), "status")).not.toThrow();
	});
});
