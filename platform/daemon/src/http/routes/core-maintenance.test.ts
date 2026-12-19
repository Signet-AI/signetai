import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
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
import { request as httpRequest } from "node:http";
import { bindLocalEndpoint, localTransportIdentity } from "../server/local-endpoint";
import { prepareJsonBody } from "../server/request-body";
import { registerCoreMaintenanceRoutes } from "./core-maintenance";
import { logger } from "../../runtime/logging/logger";

const warningSpies: { mockRestore(): void }[] = [];

let owner: DbOwnerClient | undefined;
let root: string | undefined;
afterEach(async () => {
	await owner?.close();
	owner = undefined;
	for (const warning of warningSpies.splice(0)) warning.mockRestore();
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
		INSERT INTO users(id,username,display_name,role,status) VALUES('owner','owner','Owner','admin','active'),('non-owner','non-owner','Non-owner','member','active');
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
	const people = seed
		.connection()
		.query("SELECT id FROM entities WHERE entity_type='person' ORDER BY id")
		.all<{ id: string }>()
		.map(({ id }) => id);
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
		c.set(
			"principal",
			localTransportIdentity()
				? localPrincipal()
				: { ...localPrincipal(), kind: "user", userId, credential: { kind: "session", id: userId } },
		);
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
	expect(rows.rows.map(({ row }) => row.id)).toEqual([
		"readable-memory",
		...people,
		"readable-entity",
		"readable-relation",
	]);
	expect((await request("offline.exportClose", { scope, snapshotId: token.snapshotId }, true)).status).toBe(200);
	const agentScope = { kind: "agent", agentId: "agent-a", visibility: "global" };
	const agentOpened = await request("offline.exportOpen", { scope: agentScope, budget }, true);
	expect(agentOpened.status).toBe(200);
	const agentToken: { snapshotId: string; audienceScoped: boolean } = await agentOpened.json();
	expect(agentToken.audienceScoped).toBe(true);
	const agentPage = await request(
		"offline.exportPage",
		{
			scope: agentScope,
			snapshotId: agentToken.snapshotId,
			maxRows: 1000,
			maxBytes: 1048576,
			includeEmbeddings: false,
		},
		true,
	);
	expect(agentPage.status).toBe(200);
	const agentRows: { rows: readonly { row: { id: string } }[] } = await agentPage.json();
	expect(agentRows.rows.map(({ row }) => row.id)).toEqual(["readable-memory"]);
	expect(
		(await request("offline.exportClose", { scope: agentScope, snapshotId: agentToken.snapshotId }, true)).status,
	).toBe(200);
	const ownerSnapshot = await request("storage.snapshot", { budget }, true);
	expect(ownerSnapshot.status).toBe(403);
	expect(await ownerSnapshot.text()).toContain("host-private");
	if (process.platform !== "win32") {
		const socketPath = join(root, "s");
		const endpoint = await bindLocalEndpoint(socketPath, (request, env) => app.fetch(request, env));
		try {
			const status = await new Promise<number>((resolve, reject) => {
				const request = httpRequest(
					{
						socketPath,
						path: "/api/maintenance/core",
						method: "POST",
						headers: { "Content-Type": "application/json" },
					},
					(response) => {
						response.resume();
						response.once("end", () => resolve(response.statusCode ?? 0));
					},
				);
				request.once("error", reject);
				request.end(JSON.stringify({ op: "storage.snapshot", payload: { budget } }));
			});
			expect(status).toBe(200);
		} finally {
			await endpoint.close();
		}
	}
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
	expect((await request("offline.importOpen", {})).status).toBe(403);
	expect((await request("offline.importChunk", {})).status).toBe(403);
	expect((await request("offline.importCommit", {})).status).toBe(403);
	expect((await request("offline.importAbort", {})).status).toBe(403);
	expect((await request("storage.snapshot", { destination: "/arbitrary/server.db" })).status).toBe(400);
	const inspected = await request("offline.inspect", { scope, includeMemoryCount: true });
	expect(inspected.status).toBe(200);
	expect(existsSync(stale)).toBe(true);
	rmSync(stale);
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
		const copy = fsPromises.cp;
		const failure = spyOn(fsPromises, "cp").mockImplementation(async (source, target, options) => {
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

async function snapshotFixture() {
	const warning = spyOn(logger, "warn").mockImplementation(() => {});
	warningSpies.push(warning);
	root = mkdtempSync(join(tmpdir(), "snapshot-allocation-"));
	mkdirSync(join(root, "memory"));
	const database = join(root, "memory", "memories.db");
	open(database, { networkFilesystem: false, now: new Date().toISOString() }).close();
	owner = createDbOwnerClient({ dbPath: database });
	await owner.initialize(root);
	const client = owner;
	const workspace = root;
	const app = (beforeOwner?: () => void, clock?: () => number) => {
		const instance = new Hono();
		instance.use("*", async (c, next) => {
			c.set("principal", localPrincipal());
			await next();
		});
		registerCoreMaintenanceRoutes(instance, {
			workspace,
			clock,
			owner: async () => {
				beforeOwner?.();
				return client;
			},
		});
		return instance;
	};
	return { workspace, app, warning };
}
function maintenanceRequest(app: Hono, op = "storage.snapshot") {
	return app.request(
		"http://localhost/api/maintenance/core",
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				op,
				payload:
					op === "storage.snapshot"
						? { budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 } }
						: { scope: { kind: "workspaceBackup" }, includeMemoryCount: true },
			}),
		},
		{ incoming: { socket: { remoteAddress: "127.0.0.1" } } },
	);
}

test("an unavailable snapshot directory does not poison inspection and can be repaired without restart", async () => {
	const fixture = await snapshotFixture();
	const previous = await maintenanceRequest(fixture.app());
	expect(previous.status).toBe(200);
	const abandoned: { snapshotPath: string } = await previous.json();
	const directory = join(fixture.workspace, "backups", "core");
	fs.renameSync(directory, `${directory}.held`);
	writeFileSync(directory, "not a directory");
	const app = fixture.app();
	expect((await maintenanceRequest(app, "offline.inspect")).status).toBe(200);
	expect((await maintenanceRequest(app)).status).toBe(503);
	rmSync(directory);
	fs.renameSync(`${directory}.held`, directory);
	const retried = await maintenanceRequest(app);
	expect(retried.status).toBe(200);
	expect(existsSync(abandoned.snapshotPath)).toBe(false);
	expect(fixture.warning).toHaveBeenCalledWith("maintenance", "Snapshot allocation cleanup skipped", {
		error: expect.any(String),
	});
});

test("restart cleanup removes recorded allocations but preserves unowned UUID files and skips a bad entry", async () => {
	const fixture = await snapshotFixture();
	const first = await maintenanceRequest(fixture.app());
	expect(first.status).toBe(200);
	const allocation: { snapshotPath: string } = await first.json();
	const directory = join(fixture.workspace, "backups", "core");
	const foreign = join(directory, "00000000-0000-4000-8000-000000000002.db");
	writeFileSync(foreign, "user data");
	writeFileSync(join(directory, "00000000-0000-4000-8000-000000000003.allocation"), "malformed");
	const restarted = fixture.app();
	expect((await maintenanceRequest(restarted)).status).toBe(200);
	expect(existsSync(allocation.snapshotPath)).toBe(false);
	expect(fs.readFileSync(foreign, "utf8")).toBe("user data");
	expect(fixture.warning).toHaveBeenCalledWith("maintenance", "Snapshot allocation cleanup skipped", {
		error: expect.stringContaining("Invalid snapshot allocation record"),
	});
});

test("failed snapshot creations do not consume expiry receipts", async () => {
	const fixture = await snapshotFixture();
	let failing = true;
	const app = fixture.app(
		() => {
			if (failing) throw new Error("injected owner failure");
		},
		() => 0,
	);
	for (let attempt = 0; attempt < 4097; attempt++) {
		const response = await maintenanceRequest(app);
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ error: { message: "injected owner failure" } });
	}
	expect(readdirSync(join(fixture.workspace, "backups", "core"))).toEqual([]);
	failing = false;
	const response = await maintenanceRequest(app);
	expect(response.status).toBe(200);
	const snapshot: { snapshotPath: string } = await response.json();
	expect(existsSync(snapshot.snapshotPath)).toBe(true);
}, 90000);

test("snapshot creation time does not consume the client's allocation lifetime", async () => {
	const fixture = await snapshotFixture();
	const start = performance.now();
	const clock = spyOn(performance, "now").mockReturnValue(start);
	try {
		const app = fixture.app(() => clock.mockReturnValue(start + 300001));
		const response = await maintenanceRequest(app);
		expect(response.status).toBe(200);
		const snapshot: { snapshotPath: string } = await response.json();
		expect((await maintenanceRequest(app)).status).toBe(200);
		expect(existsSync(snapshot.snapshotPath)).toBe(true);
	} finally {
		clock.mockRestore();
	}
});

test("snapshot renewal cannot exceed six hours and reclaimed allocations remain distinguishable", async () => {
	const fixture = await snapshotFixture();
	let elapsed = 0;
	const app = fixture.app(undefined, () => elapsed);
	const snapshot: { snapshotPath: string } = await (await maintenanceRequest(app)).json();
	const path = `/api/maintenance/core/snapshots/${basename(snapshot.snapshotPath, ".db")}`;
	const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
	for (elapsed = 200000; elapsed < 21600000; elapsed += 200000) {
		expect((await app.request(path, { method: "POST" }, local)).status).toBe(200);
	}
	elapsed = 21600000;
	expect((await maintenanceRequest(app)).status).toBe(200);
	expect(existsSync(snapshot.snapshotPath)).toBe(false);
	const closed = await app.request(path, { method: "DELETE" }, local);
	expect(closed.status).toBe(409);
	expect(await closed.json()).toMatchObject({ error: { code: "SNAPSHOT_EXPIRED" } });
});

test("snapshot renewals keep an allocation alive past its initial release deadline", async () => {
	const fixture = await snapshotFixture();
	const app = fixture.app();
	const response = await maintenanceRequest(app);
	const snapshot: { snapshotPath: string } = await response.json();
	const start = performance.now();
	const clock = spyOn(performance, "now").mockReturnValue(start + 200000);
	try {
		const path = `/api/maintenance/core/snapshots/${basename(snapshot.snapshotPath, ".db")}`;
		const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
		expect((await app.request(path, { method: "POST" }, local)).status).toBe(200);
		clock.mockReturnValue(start + 310000);
		expect((await maintenanceRequest(app)).status).toBe(200);
		expect(existsSync(snapshot.snapshotPath)).toBe(true);
		expect((await app.request(path, { method: "DELETE" }, local)).status).toBe(200);
	} finally {
		clock.mockRestore();
	}
});

test.each([false, true])(
	"snapshot hosts renew later allocations after an earlier failure: %s",
	async (failFirst) => {
		const fixture = await snapshotFixture();
		const app = fixture.app();
		const renewed = new Set<string>();
		let failedPath: string | undefined;
		const warning = spyOn(console, "warn").mockImplementation(() => {});
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const path = new URL(request.url).pathname;
				if (path === "/health")
					return Response.json({ agentsDir: fixture.workspace, epoch: owner?.health().coreEpoch });
				if (failFirst && request.method === "POST" && path === failedPath)
					return Response.json({ error: { code: "UNAVAILABLE", message: "renewal failed" } }, { status: 503 });
				const response = await app.fetch(request, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
				if (request.method === "POST" && path.includes("/snapshots/") && response.ok) renewed.add(path);
				return response;
			},
		});
		const previous = process.env.SIGNET_DAEMON_URL;
		process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
		const host = await openOfflineCoreHost(
			{
				workspace: fixture.workspace,
				principal: { kind: "workspaceMaintenance", local: true, operatorId: "copy-renewal" },
				access: "read",
				online: "prefer",
				now: new Date().toISOString(),
				networkFilesystem: false,
			},
			10,
		);
		const start = performance.now();
		const clock = spyOn(performance, "now");
		try {
			const payload = {
				principal: { kind: "workspaceMaintenance", local: true, operatorId: "copy-renewal" },
				destination: join(fixture.workspace, "unused.db"),
				now: new Date().toISOString(),
				freeBytes: 1,
				budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
			} as const;
			const first = await host.call("storage.snapshot", payload);
			failedPath = `/api/maintenance/core/snapshots/${basename(first.snapshotPath, ".db")}`;
			const snapshot = await host.call("storage.snapshot", payload);
			const renewedPath = `/api/maintenance/core/snapshots/${basename(snapshot.snapshotPath, ".db")}`;
			renewed.clear();
			clock.mockReturnValue(start + 200000);
			for (let attempts = 0; attempts < 1000 && !renewed.has(renewedPath); attempts++) await Bun.sleep(10);
			expect(renewed.has(renewedPath)).toBe(true);
			if (failFirst) expect(warning).toHaveBeenCalledWith(expect.stringContaining(basename(first.snapshotPath, ".db")));
			const copied = join(fixture.workspace, "copied.db");
			await fsPromises.cp(snapshot.snapshotPath, copied);
			clock.mockReturnValue(start + 310000);
			expect((await maintenanceRequest(app)).status).toBe(200);
			expect(existsSync(snapshot.snapshotPath)).toBe(true);
			await host.close();
			expect(existsSync(snapshot.snapshotPath)).toBe(false);
			expect(existsSync(copied)).toBe(true);
			if (failFirst) expect(warning).toHaveBeenCalledWith(expect.stringContaining("SNAPSHOT_EXPIRED"));
		} finally {
			warning.mockRestore();
			clock.mockRestore();
			try {
				await host.close();
			} finally {
				if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
				else process.env.SIGNET_DAEMON_URL = previous;
				await server.stop(true);
			}
		}
	},
	70000,
);

test("snapshot close releases later allocations and reports every failed id", async () => {
	const fixture = await snapshotFixture();
	const app = fixture.app();
	const failures = new Set<string>();
	const attempted: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => {
			const path = new URL(request.url).pathname;
			if (path === "/health") return Response.json({ agentsDir: fixture.workspace, epoch: owner?.health().coreEpoch });
			if (request.method === "DELETE") {
				const id = basename(path);
				attempted.push(id);
				if (failures.has(id))
					return Response.json({ error: { code: "UNAVAILABLE", message: "release failed" } }, { status: 503 });
			}
			return app.fetch(request, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
		},
	});
	const previous = process.env.SIGNET_DAEMON_URL;
	process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
	const principal = { kind: "workspaceMaintenance", local: true, operatorId: "close-all" } as const;
	const host = await openOfflineCoreHost({
		workspace: fixture.workspace,
		principal,
		access: "read",
		online: "prefer",
		now: new Date().toISOString(),
		networkFilesystem: false,
	});
	try {
		const snapshots: string[] = [];
		for (let i = 0; i < 3; i++) {
			const snapshot = await host.call("storage.snapshot", {
				principal,
				destination: "unused.db",
				now: new Date().toISOString(),
				freeBytes: 1,
				budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
			});
			snapshots.push(snapshot.snapshotPath);
			if (i < 2) failures.add(basename(snapshot.snapshotPath, ".db"));
		}
		let failure: unknown;
		try {
			await host.close();
		} catch (error) {
			failure = error;
		}
		expect(attempted).toEqual(snapshots.map((path) => basename(path, ".db")));
		for (const id of failures) expect(String(failure)).toContain(id);
		expect(snapshots.map(existsSync)).toEqual([true, true, false]);
		attempted.length = 0;
		failures.clear();
		await host.close();
		expect(attempted).toEqual(snapshots.slice(0, 2).map((path) => basename(path, ".db")));
		expect(snapshots.map(existsSync)).toEqual([false, false, false]);
	} finally {
		failures.clear();
		try {
			await host.close();
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_DAEMON_URL");
			else process.env.SIGNET_DAEMON_URL = previous;
			await server.stop(true);
		}
	}
});

test("expired snapshot allocations release artifacts and the entire admission cap without client cleanup", async () => {
	const fixture = await snapshotFixture();
	const app = fixture.app();
	const paths: string[] = [];
	for (let i = 0; i < 64; i++) {
		const response = await maintenanceRequest(app);
		expect(response.status).toBe(200);
		const result: { snapshotPath: string } = await response.json();
		paths.push(result.snapshotPath);
	}
	expect((await maintenanceRequest(app)).status).toBe(503);
	const clock = spyOn(performance, "now").mockReturnValue(performance.now() + 300001);
	try {
		expect((await maintenanceRequest(app)).status).toBe(200);
		for (const path of paths) expect(existsSync(path)).toBe(false);
	} finally {
		clock.mockRestore();
	}
}, 30000);
