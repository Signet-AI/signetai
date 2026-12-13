import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { open } from "@signet/core-binding";
import { createDbOwnerClient, type DbOwnerClient } from "../../db/owner/client";
import { localPrincipal } from "../../auth/principal";
import { openOfflineCoreHost } from "../../../../../surfaces/cli/src/lib/offline-core";
import { registerCoreMaintenanceRoutes } from "./core-maintenance";

let owner: DbOwnerClient | undefined;
let root: string | undefined;
afterEach(async () => {
	await owner?.close();
	owner = undefined;
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

test("maintenance route derives identity and denies agent, disallowed ops and server paths", async () => {
	root = mkdtempSync(join(tmpdir(), "core-route-"));
	mkdirSync(join(root, "memory"));
	const database = join(root, "memory", "memories.db");
	open(database, { networkFilesystem: false, now: new Date().toISOString() }).close();
	owner = createDbOwnerClient({ dbPath: database });
	await owner.initialize(root);
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set(
			"principal",
			c.req.header("x-agent") ? { ...localPrincipal(), kind: "legacy", boundAgentId: "agent-a" } : localPrincipal(),
		);
		await next();
	});
	const client = owner;
	registerCoreMaintenanceRoutes(app, { workspace: root, owner: async () => client });
	const request = (op: string, payload: unknown, agent = false) =>
		app.request("/api/maintenance/core", {
			method: "POST",
			headers: { "content-type": "application/json", ...(agent ? { "x-agent": "1" } : {}) },
			body: JSON.stringify({ op, payload }),
		});
	const scope = { kind: "workspaceBackup", principal: { kind: "agent", agentId: "untrusted", userId: "untrusted" } };
	expect((await request("offline.inspect", { scope, includeMemoryCount: true }, true)).status).toBe(403);
	expect((await request("offline.importBundle", {})).status).toBe(403);
	expect((await request("storage.snapshot", { destination: "/arbitrary/server.db" })).status).toBe(400);
	const inspected = await request("offline.inspect", { scope, includeMemoryCount: true });
	expect(inspected.status).toBe(200);
	expect(await inspected.json()).toMatchObject({ current: true, memoryCount: 0 });
	const snapshot = await request("storage.snapshot", {
		now: new Date().toISOString(),
		budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
	});
	expect(snapshot.status).toBe(200);
	expect(await snapshot.json()).toMatchObject({
		complete: true,
		snapshotPath: expect.stringContaining(join(root, "backups", "core")),
	});
	expect(() => open(database, { networkFilesystem: false, now: new Date().toISOString() })).toThrow("WORKSPACE_LOCK");
	const epoch = client.health().coreEpoch;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			if (new URL(request.url).pathname === "/health") return Response.json({ agentsDir: root, epoch });
			return app.fetch(request);
		},
	});
	const originalUrl = process.env.SIGNET_DAEMON_URL;
	process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
	try {
		const principal = { kind: "workspaceMaintenance", operatorId: "untrusted-caller", local: true } as const;
		const host = await openOfflineCoreHost({
			workspace: root,
			principal,
			access: "write",
			online: "prefer",
			now: new Date().toISOString(),
			networkFilesystem: false,
		});
		try {
			expect(host.mode).toBe("online");
			await expect(
				host.call("offline.exportPage", {
					scope: { kind: "workspaceBackup", principal },
					snapshotId: "invented",
					maxRows: 1,
					maxBytes: 1048576,
					includeEmbeddings: false,
				}),
			).rejects.toMatchObject({ code: "RESTART_REQUIRED" });
			expect(
				await host.call("offline.inspect", { scope: { kind: "workspaceBackup", principal }, includeMemoryCount: true }),
			).toMatchObject({ current: true, memoryCount: 0 });
			expect(
				await host.call("telemetry.cliEnqueue", {
					requestId: "online-cli-event",
					now: new Date().toISOString(),
					principal,
					installCandidateId: "online-install",
					event: { id: "online-event", event: "command.invoked", timestamp: new Date().toISOString(), properties: {} },
					maxPending: 5000,
				}),
			).toMatchObject({ queued: true });
			const backup = await host.call("storage.snapshot", {
				principal,
				destination: "/not-forwarded.db",
				now: new Date().toISOString(),
				budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
			});
			expect(backup.snapshotPath).toStartWith(join(root, "backups", "core"));
		} finally {
			await host.close();
		}
		expect(client.health().coreEpoch).toBe(epoch);
	} finally {
		if (originalUrl === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
		else process.env.SIGNET_DAEMON_URL = originalUrl;
		await server.stop(true);
	}
});
