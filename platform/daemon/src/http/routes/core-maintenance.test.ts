import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createWorkspaceSnapshot } from "../../../../../surfaces/cli/src/lib/workspace-protection";
import { Hono } from "hono";
import { open } from "@signet/core-binding";
import { createDbOwnerClient, type DbOwnerClient } from "../../db/owner/client";
import { localPrincipal } from "../../auth/principal";
import { organizationFromRow, type StoredOrganizationRow } from "../../auth/organization-store";
import { openOfflineCoreHost } from "../../../../../surfaces/cli/src/lib/offline-core";
import { prepareJsonBody } from "../server/request-body";
import { registerCoreMaintenanceRoutes } from "./core-maintenance";

let owner: DbOwnerClient | undefined;
let root: string | undefined;
afterEach(async () => {
	await owner?.close();
	owner = undefined;
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

test("claimed organization backup authority cannot expose classified memory to a non-owner", async () => {
	root = mkdtempSync(join(tmpdir(), "core-route-org-"));
	mkdirSync(join(root, "memory"));
	const database = join(root, "memory", "memories.db");
	const now = new Date().toISOString();
	const seed = open(database, { networkFilesystem: false, now });
	const budget = { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 };
	seed.connection().exec(`
		UPDATE organization SET claimed_at='now',claimed_by='owner' WHERE id=1;
		INSERT INTO classifications(id,name) VALUES('secret','Secret');
		INSERT INTO compartments(id,key) VALUES(901,'classified-export');
		INSERT INTO compartment_members(compartment_id,classification_id) VALUES(901,'secret');
		INSERT INTO memories(id,content,agent_id,visibility,compartment_id,created_at,updated_at) VALUES('secret-memory','classified payload','agent-a','global',901,'now','now');
		INSERT INTO classifications(id,name) VALUES('allowed','Allowed');
		INSERT INTO classification_audience VALUES('allowed','user','owner');
		INSERT INTO compartments(id,key) VALUES(902,'readable-export');
		INSERT INTO compartment_members(compartment_id,classification_id) VALUES(902,'allowed');
		INSERT INTO memories(id,content,agent_id,visibility,compartment_id,created_at,updated_at) VALUES('readable-memory','readable payload','agent-a','global',902,'now','now');
		INSERT INTO entities(id,name,entity_type,agent_id,compartment_id,created_at,updated_at) VALUES
		('secret-entity','classified entity','concept','agent-a',901,'now','now'),
		('readable-entity','readable entity','concept','agent-a',902,'now','now');
		INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,created_at) VALUES
		('hidden-source','secret-entity','readable-entity','related','now'),
		('hidden-target','readable-entity','secret-entity','related','now'),
		('readable-relation','readable-entity','readable-entity','related','now');
		INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES('pending-memory','pending classified payload','agent-a','global','now','now');
		INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('export-classification','classify','pending','{"id":"secret","target":{"kind":"memory","id":"pending-memory","agentId":"agent-a"}}','now');
	`);
	const row = seed.connection().query("SELECT * FROM organization WHERE id=1").get<StoredOrganizationRow>();
	if (!row) throw new Error("Missing organization");
	const organization = organizationFromRow(row);
	const deniedScope = {
		kind: "agent",
		agentId: "agent-a",
		visibility: "global",
		principal: { kind: "agent", agentId: "agent-a", userId: "non-owner" },
	} as const;
	const deniedToken = seed.call<{ snapshotId: string }>("offline.exportOpen", {
		scope: deniedScope,
		budget,
		now,
	});
	expect(
		seed.call<{ rows: readonly unknown[] }>("offline.exportPage", {
			scope: deniedScope,
			snapshotId: deniedToken.snapshotId,
			maxRows: 1000,
			maxBytes: 1048576,
			includeEmbeddings: false,
		}).rows,
	).toEqual([]);
	seed.close();
	owner = createDbOwnerClient({ dbPath: database });
	await owner.initialize(root);
	const client = owner;
	const app = new Hono();
	app.use("*", async (c, next) => {
		const userId = c.req.header("x-owner") ? "owner" : "non-owner";
		c.set("principal", { ...localPrincipal(), kind: "user", userId, credential: { kind: "session", id: userId } });
		c.set("organization", organization);
		await next();
	});
	registerCoreMaintenanceRoutes(app, { workspace: root, owner: async () => client });
	const request = (op: string, payload: unknown, own = false) =>
		app.request(
			"http://localhost/api/maintenance/core",
			{
				method: "POST",
				headers: { "content-type": "application/json", ...(own ? { "x-owner": "1" } : {}) },
				body: JSON.stringify({ op, payload }),
			},
			{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
		);
	const scope = { kind: "workspaceBackup", audienceUserId: "non-owner" };
	const admitted = await request("offline.exportOpen", { scope, budget }, true);
	expect(admitted.status).toBe(200);
	const token: { snapshotId: string; audienceScoped: boolean } = await admitted.json();
	expect(token.audienceScoped).toBe(true);
	for (const [op, payload] of [
		["offline.exportOpen", { scope, budget }],
		["storage.snapshot", { budget }],
		[
			"offline.exportPage",
			{ scope, snapshotId: token.snapshotId, maxRows: 1000, maxBytes: 1048576, includeEmbeddings: false },
		],
	] as const) {
		const denied = await request(op, payload);
		expect(denied.status).toBe(403);
		expect(await denied.text()).not.toContain("classified payload");
	}
	const readable = await request(
		"offline.exportPage",
		{ scope, snapshotId: token.snapshotId, maxRows: 1000, maxBytes: 1048576, includeEmbeddings: false },
		true,
	);
	expect(readable.status).toBe(200);
	const rows: { rows: readonly { row: { id: string } }[] } = await readable.json();
	expect(rows.rows.map(({ row }) => row.id)).toEqual(["readable-memory", "readable-entity", "readable-relation"]);
	expect((await request("offline.exportClose", { scope, snapshotId: token.snapshotId }, true)).status).toBe(200);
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
		await prepareJsonBody(c);
		const principal = localPrincipal();
		c.set(
			"principal",
			c.req.header("x-agent")
				? { ...principal, kind: "legacy", boundAgentId: "agent-a" }
				: {
						...principal,
						kind: c.req.header("x-session") ? "user" : principal.kind,
						userId: c.req.header("x-session") ?? null,
						credential: c.req.header("x-session")
							? { kind: "session", id: "test-session" }
							: { ...principal.credential, id: c.req.header("x-operator") ?? principal.credential.id },
					},
		);
		if (c.req.header("x-organization"))
			c.set("organization", {
				id: 1,
				name: "Organization",
				claimed_at: "now",
				claimed_by: "owner",
				setup_token_hash: null,
				agent_model: "personal",
				personal_agents_self_service: 0,
				password_login: 1,
				require_sso: 0,
				session_ttl_seconds: 3600,
				refresh_ttl_seconds: 3600,
				access_ttl_seconds: 3600,
				connector_key_ttl_seconds: 3600,
				legacy_key_deadline: null,
				oidc_json: null,
				audit_retention_days: 30,
				public_url: null,
				public_url_invalid: false,
				organization_agent_id: "organization",
				conversion_job_id: null,
			});
		await next();
	});
	const client = owner;
	const allocations = join(root, "backups", "core");
	mkdirSync(allocations, { recursive: true });
	const stale = join(allocations, "00000000-0000-4000-8000-000000000001.db");
	writeFileSync(stale, "stale");
	registerCoreMaintenanceRoutes(app, { workspace: root, owner: async () => client });
	const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
	const request = (op: string, payload: unknown, agent = false) =>
		app.request(
			"http://localhost/api/maintenance/core",
			{
				method: "POST",
				headers: { "content-type": "application/json", ...(agent ? { "x-agent": "1" } : {}) },
				body: JSON.stringify({ op, payload }),
			},
			local,
		);
	const scope = { kind: "workspaceBackup", principal: { kind: "agent", agentId: "untrusted", userId: "untrusted" } };
	for (const [op, payload] of [
		[
			"offline.exportOpen",
			{ scope, budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 } },
		],
		[
			"storage.snapshot",
			{ budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 } },
		],
	] as const) {
		for (const [host, peer, headers] of [
			["evil.example.com", "203.0.113.7", { "x-session": "non-owner" }],
			["evil.example.com", "127.0.0.1", { "x-session": "non-owner" }],
			["evil.example.com@localhost", "127.0.0.1", { "x-session": "non-owner" }],
			["localhost", "203.0.113.7", { "x-session": "non-owner" }],
			["localhost", "127.0.0.1", { "x-session": "non-owner", "x-organization": "1" }],
		] as const) {
			const denied = await app.request(
				"http://localhost/api/maintenance/core",
				{
					method: "POST",
					headers: { "content-type": "application/json", host, ...headers },
					body: JSON.stringify({ op, payload }),
				},
				{ incoming: { socket: { remoteAddress: peer } } },
			);
			expect(denied.status).toBe(403);
		}
	}
	expect((await request("offline.inspect", { scope, includeMemoryCount: true }, true)).status).toBe(403);
	expect((await request("offline.importBundle", {})).status).toBe(403);
	expect((await request("storage.snapshot", { destination: "/arbitrary/server.db" })).status).toBe(400);
	const inspected = await request("offline.inspect", { scope, includeMemoryCount: true });
	expect(inspected.status).toBe(200);
	expect(existsSync(stale)).toBe(false);
	expect(await inspected.json()).toMatchObject({ current: true, memoryCount: 0 });
	const exportBudget = { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 };
	const resources: string[] = [];
	for (let i = 0; i < 4; i++) {
		const opened = await request("offline.exportOpen", { scope, budget: exportBudget, clientNonce: `caller-${i}` });
		expect(opened.status).toBe(200);
		const body: { snapshotId: string } = await opened.json();
		resources.push(body.snapshotId);
	}
	const busy = await request("offline.exportOpen", { scope, budget: exportBudget, clientNonce: "caller-4" });
	expect(busy.status).toBe(429);
	expect(busy.headers.get("Retry-After")).toBe("1");
	for (const [i, snapshotId] of resources.entries()) {
		expect((await request("offline.exportClose", { scope, snapshotId, clientNonce: `caller-${i}` })).status).toBe(200);
	}
	const snapshot = await request("storage.snapshot", {
		now: new Date().toISOString(),
		budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
	});
	expect(snapshot.status).toBe(200);
	const snapshotBody: { snapshotPath: string } = await snapshot.json();
	const allocatedPath = snapshotBody.snapshotPath;
	if (process.platform !== "win32") {
		expect(statSync(allocatedPath).mode & 0o777).toBe(0o600);
		expect(statSync(allocations).mode & 0o777).toBe(0o700);
	}
	for (const headers of [{ "x-agent": "1" }, { "x-operator": "another-operator" }]) {
		const release = await app.request(`/api/maintenance/core/snapshots/${basename(allocatedPath, ".db")}`, {
			method: "DELETE",
			headers,
		});
		expect(release.status).toBe(403);
		expect(existsSync(allocatedPath)).toBe(true);
	}
	expect(snapshotBody).toMatchObject({
		complete: true,
		snapshotPath: expect.stringContaining(join(root, "backups", "core")),
	});
	expect(
		(
			await app.request(
				`/api/maintenance/core/snapshots/${basename(allocatedPath, ".db")}`,
				{ method: "DELETE" },
				local,
			)
		).status,
	).toBe(200);
	expect(() => open(database, { networkFilesystem: false, now: new Date().toISOString() })).toThrow("WORKSPACE_LOCK");
	const epoch = client.health().coreEpoch;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			if (new URL(request.url).pathname === "/health") return Response.json({ agentsDir: root, epoch });
			return app.fetch(request, local);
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
		let allocated: string | undefined;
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
			).rejects.toMatchObject({ code: "INVALID_REQUEST" });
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
				freeBytes: 1,
				principal,
				destination: "/not-forwarded.db",
				now: new Date().toISOString(),
				budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
			});
			expect(backup.snapshotPath).toStartWith(join(root, "backups", "core"));
			allocated = backup.snapshotPath;
		} finally {
			await host.close();
		}
		if (allocated === undefined) throw new Error("Missing allocation");
		expect(existsSync(allocated)).toBe(false);
		expect(readdirSync(allocations)).toHaveLength(0);
		for (let i = 0; i < 3; i++) {
			const snapshot = await createWorkspaceSnapshot(root, join(root, "..", `snapshots-${basename(root)}`));
			expect(existsSync(join(snapshot.path, "backups", "core"))).toBe(false);
			expect(readdirSync(allocations)).toHaveLength(0);
			rmSync(snapshot.root, { recursive: true, force: true });
		}
		const copy = fs.cpSync;
		const failure = spyOn(fs, "cpSync").mockImplementation((source, target, options) => {
			if (String(source).startsWith(`${allocations}/`)) throw new Error("injected snapshot copy failure");
			return copy(source, target, options);
		});
		try {
			await expect(createWorkspaceSnapshot(root, join(root, "..", `snapshots-${basename(root)}`))).rejects.toThrow(
				"injected snapshot copy failure",
			);
			expect(readdirSync(allocations)).toHaveLength(0);
		} finally {
			failure.mockRestore();
			rmSync(join(root, "..", `snapshots-${basename(root)}`), { recursive: true, force: true });
		}
		expect(client.health().coreEpoch).toBe(epoch);
	} finally {
		if (originalUrl === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
		else process.env.SIGNET_DAEMON_URL = originalUrl;
		await server.stop(true);
	}
});
