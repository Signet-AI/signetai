import { openOfflineCoreHost, offlineCoreOptions } from "./lib/offline-core";
import { acquireSingleInstanceLock, releaseSingleInstanceLock } from "../../../tests/support/legacy-startup-lock";
import { reserveClosedPort } from "../../../tests/support/reserve-port";
import { expect, test } from "bun:test";

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	initializeDatabaseSchema,
	LATEST_SCHEMA_VERSION,
	open,
	openConnection,
	type Connection,
} from "@signet/core-binding";

test.each([
	{ readonly: false, journal: "wal" },
	{ readonly: true, journal: "delete" },
])("CLI file connection journal policy: %j", ({ readonly, journal }) => {
	const root = mkdtempSync(join(tmpdir(), "signet-cli-journal-"));
	const path = join(root, "workspace.db");
	let db: Connection | undefined;
	try {
		const seed = openConnection(path, {
			networkFilesystem: false,
			deferMigrations: true,
			now: new Date().toISOString(),
		});
		seed.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY); PRAGMA journal_mode=DELETE");
		seed.close();
		db = openConnection(path, {
			networkFilesystem: false,
			deferMigrations: true,
			readonly,
			now: new Date().toISOString(),
		});
		expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: journal });
	} finally {
		db?.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("direct CLI connections recursively purge dependent rows", () => {
	const db = openConnection(":memory:", {
		networkFilesystem: false,
		deferMigrations: true,
		now: new Date().toISOString(),
	});
	try {
		db.exec(
			"CREATE TABLE chain(id INTEGER PRIMARY KEY,parent INTEGER);CREATE TRIGGER purge_child AFTER DELETE ON chain BEGIN DELETE FROM chain WHERE parent=old.id;END;INSERT INTO chain VALUES(1,NULL),(2,1),(3,2);DELETE FROM chain WHERE id=1",
		);
		expect(db.prepare("SELECT count(*) n FROM chain").get()).toEqual({ n: 0 });
		expect(db.prepare("PRAGMA recursive_triggers").get()).toEqual({ recursive_triggers: 1 });
	} finally {
		db.close();
	}
});
test("offline CLI opens preserve the native owner lock and staged schema lifecycle", () => {
	const directory = mkdtempSync(join(tmpdir(), "signet-cli-core-"));
	const path = join(directory, "memory.db");
	try {
		const staged = openConnection(path, {
			networkFilesystem: false,
			deferMigrations: true,
			now: new Date().toISOString(),
		});
		try {
			expect(staged.query("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeNull();
			expect(initializeDatabaseSchema(staged).errors).toEqual([]);
			expect(staged.query("SELECT MAX(version) version FROM schema_migrations").get()).toEqual({
				version: LATEST_SCHEMA_VERSION,
			});
		} finally {
			staged.close();
		}
		const owner = open(path, { networkFilesystem: false, now: new Date().toISOString() });
		try {
			expect(() => openConnection(path, { networkFilesystem: false, now: new Date().toISOString() })).toThrow(/lock/i);
			const reader = openConnection(path, { networkFilesystem: false, readonly: true, now: new Date().toISOString() });
			try {
				expect(reader.query("PRAGMA query_only").get()).toEqual({ query_only: 1 });
				expect(() => reader.exec("DELETE FROM memories")).toThrow(/readonly/i);
			} finally {
				reader.close();
			}
		} finally {
			owner.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
const principal = { kind: "workspaceMaintenance", operatorId: "test-cli", local: true } as const;
const now = "2026-12-12T12:00:00.000Z";
const budget = { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 };

test.each(["read", "repairRead"] as const)("%s hosts recreate only the canonical core lock", async (access) => {
	const root = mkdtempSync(join(tmpdir(), "signet-read-lock-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	open(path, { networkFilesystem: false, now }).close();
	rmSync(`${path}.core.lock`);
	try {
		const host = await openOfflineCoreHost(offlineCoreOptions(root, access, "refuse"));
		try {
			expect(host.mode).toBe("offline");
			expect(existsSync(`${path}.core.lock`)).toBe(true);
			expect(existsSync(join(root, ".daemon"))).toBe(false);
			expect(() => open(path, { networkFilesystem: false, now })).toThrow("WORKSPACE_LOCK");
		} finally {
			await host.close();
		}
		open(path, { networkFilesystem: false, now }).close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"read-only workspace lock failures remain structured instead of probing an unavailable owner",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-readonly-lock-"));
		const memory = join(root, "memory");
		mkdirSync(memory);
		const path = join(memory, "memories.db");
		open(path, { networkFilesystem: false, now }).close();
		rmSync(`${path}.core.lock`);
		chmodSync(memory, 0o500);
		try {
			await expect(openOfflineCoreHost(offlineCoreOptions(root, "read"))).rejects.toMatchObject({
				code: "WORKSPACE_LOCK",
				message: expect.stringContaining("workspace is read-only: cannot take the workspace lock"),
			});
			expect(existsSync(join(root, ".daemon"))).toBe(false);
		} finally {
			chmodSync(memory, 0o700);
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a workspace that cannot be locked is not reported as held by another process (#2502)",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-unlockable-"));
		const lock = join(root, ".daemon", "daemon.lock");
		mkdirSync(join(root, "memory"));
		mkdirSync(join(root, ".daemon"));
		writeFileSync(lock, "", { mode: 0 });
		open(join(root, "memory", "memories.db"), { networkFilesystem: false, now }).close();
		const daemonUrl = process.env.SIGNET_DAEMON_URL;
		process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${await reserveClosedPort()}`;
		try {
			for (const [access, online] of [
				["write", "refuse"],
				["read", "prefer"],
			] as const)
				await expect(openOfflineCoreHost(offlineCoreOptions(root, access, online))).rejects.toMatchObject({
					code: "WORKSPACE_LOCK_UNAVAILABLE",
					message: expect.stringMatching(/^Signet cannot lock this workspace: .*Permission denied/),
				});
		} finally {
			if (daemonUrl === undefined) delete process.env.SIGNET_DAEMON_URL;
			else process.env.SIGNET_DAEMON_URL = daemonUrl;
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("offline hosts respect the daemon startup lock before taking the core lock", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-startup-lock-"));
	mkdirSync(join(root, "memory"));
	const database = join(root, "memory", "memories.db");
	open(database, { networkFilesystem: false, now }).close();
	const startup = acquireSingleInstanceLock(join(root, ".daemon", "daemon.lock"));
	if (!startup) throw new Error("Missing startup lock");
	try {
		for (const access of ["read", "currentWrite"] as const) {
			let admitted: import("@signet/core-binding").OfflineCoreHost | undefined;
			try {
				await expect(
					(async () => {
						admitted = await openOfflineCoreHost(offlineCoreOptions(root, access, "refuse"));
					})(),
				).rejects.toMatchObject({ code: "WORKSPACE_LOCK" });
			} finally {
				await admitted?.close();
			}
		}
	} finally {
		releaseSingleInstanceLock(startup);
		rmSync(root, { recursive: true, force: true });
	}
});

test("typed inspect is fresh, scoped, and does not migrate or bump the owner", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-inspect-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	try {
		const owner = open(path, { networkFilesystem: false, now });
		const epoch = owner.epoch;
		const db = owner.connection();
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,?,?,'2026-12-12','2026-12-12')",
		).run("a", "A", "agent-a", "global");
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES(?,?,?,?,'2026-12-12','2026-12-12')",
		).run("b", "B", "agent-b", "private");
		const all = owner.call<import("@signet/core-binding").OfflineInspectResponse>("offline.inspect", {
			scope: { kind: "workspaceBackup", principal },
			includeMemoryCount: true,
		});
		expect(all.current).toBe(true);
		expect(all.schemaKind).toBe("unified");
		expect(all.memoryCount).toBe(2);
		expect(all.latestVersion).toBe(LATEST_SCHEMA_VERSION);
		const scoped = owner.call<import("@signet/core-binding").OfflineInspectResponse>("offline.inspect", {
			scope: { kind: "agent", agentId: "agent-a", visibility: "global", principal },
			includeMemoryCount: true,
		});
		expect(scoped.memoryCount).toBe(1);
		db.exec("UPDATE memories SET project='project-a',source_id='session:session-a' WHERE id='a'");
		for (const [project, sessionKey, expected] of [
			["project-a", "session-a", 1],
			["project-b", "session-a", 0],
			["project-a", "session-b", 0],
		] as const) {
			const filtered = owner.call<import("@signet/core-binding").OfflineInspectResponse>("offline.inspect", {
				scope: { kind: "agent", agentId: "agent-a", project, sessionKey, visibility: "global", principal },
				includeMemoryCount: true,
			});
			expect(filtered.memoryCount).toBe(expected);
		}
		expect(() =>
			owner.call("offline.inspect", {
				scope: {
					kind: "agent",
					agentId: "agent-b",
					visibility: "global",
					principal: { kind: "agent", agentId: "agent-a", userId: "user-a" },
				},
				includeMemoryCount: true,
			}),
		).toThrow(/scope/i);
		expect(owner.epoch).toBe(epoch);
		owner.close();
		const { openOfflineCoreHost, offlineCoreOptions } = await import("./lib/offline-core.js");
		const host = await openOfflineCoreHost(offlineCoreOptions(root, "read", "refuse"));
		try {
			expect(host.epoch).toBe(0);
			expect(
				(
					await host.call("offline.inspect", {
						scope: { kind: "workspaceBackup", principal: offlineCoreOptions(root, "read").principal },
						includeMemoryCount: true,
					})
				).memoryCount,
			).toBe(2);
		} finally {
			await host.close();
		}
		const verify = open(path, { networkFilesystem: false, readonly: true, now });
		try {
			expect(verify.connection().query("SELECT epoch FROM core_owner").get()).toEqual({ epoch });
		} finally {
			verify.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("snapshot admission includes database, live WAL and free-space margin", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-snapshot-space-"));
	const path = join(root, "memories.db");
	const owner = open(path, { networkFilesystem: false, now });
	try {
		owner
			.connection()
			.exec("CREATE TABLE space_fixture(payload); INSERT INTO space_fixture VALUES(randomblob(100000))");
		const destination = join(root, "snapshot.db");
		expect(() => owner.call("storage.snapshot", { principal, destination, now, budget, freeBytes: 1 })).toThrow(
			"Snapshot free-space admission failed",
		);
		expect(existsSync(destination)).toBe(false);
		const logical = owner
			.connection()
			.query("SELECT page_count * page_size bytes FROM pragma_page_count(), pragma_page_size()")
			.get<{ bytes: number }>()?.bytes;
		if (logical === undefined) throw new Error("Missing database size");
		const reserved = Math.max(logical, statSync(path).size) + statSync(`${path}-wal`).size + 16 * 1024 * 1024;
		expect(() =>
			owner.call("storage.snapshot", { principal, destination, now, budget, freeBytes: reserved - 1 }),
		).toThrow("Snapshot free-space admission failed");
		expect(existsSync(destination)).toBe(false);
		expect(
			owner.call<{ complete: boolean }>("storage.snapshot", {
				principal,
				destination,
				now,
				budget,
				freeBytes: reserved,
			}).complete,
		).toBe(true);
	} finally {
		owner.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("native snapshots include committed WAL and reject overwrite, traversal, authority and interrupted artifacts", () => {
	const root = mkdtempSync(join(tmpdir(), "signet-snapshot-"));
	const path = join(root, "memories.db");
	const owner = open(path, { networkFilesystem: false, now });
	try {
		owner
			.connection()
			.exec(
				"CREATE TABLE snapshot_fixture(id INTEGER PRIMARY KEY, content TEXT); INSERT INTO snapshot_fixture VALUES(1,'committed WAL')",
			);
		const destination = join(root, "snapshot.db");
		const receipt = owner.call<import("@signet/core-binding").StorageSnapshotResponse>("storage.snapshot", {
			freeBytes: 10_000_000_000,
			principal,
			destination,
			now,
			budget,
		});
		expect(receipt.complete).toBe(true);
		expect(receipt.schemaVersion).toBe(LATEST_SCHEMA_VERSION);
		expect(receipt.snapshotPath).toBe(destination);
		const snapshot = open(destination, { networkFilesystem: false, readonly: true, now });
		try {
			expect(snapshot.connection().query("SELECT content FROM snapshot_fixture").get()).toEqual({
				content: "committed WAL",
			});
		} finally {
			snapshot.close();
		}
		const bytes = readFileSync(destination);
		expect(() =>
			owner.call("storage.snapshot", { freeBytes: 10_000_000_000, principal, destination, now, budget }),
		).toThrow();
		expect(readFileSync(destination)).toEqual(bytes);
		expect(() =>
			owner.call("storage.snapshot", {
				freeBytes: 10_000_000_000,
				principal,
				destination: `${root}/../escape.db`,
				now,
				budget,
			}),
		).toThrow(/traversal/i);
		expect(() =>
			owner.call("storage.snapshot", {
				freeBytes: 10_000_000_000,
				principal: { kind: "agent", agentId: "agent-a", userId: "user-a" },
				destination: join(root, "unauthorized.db"),
				now,
				budget,
			}),
		).toThrow(/principal/i);
		const interrupted = join(root, "interrupted.db");
		expect(() =>
			owner.call("storage.snapshot", {
				freeBytes: 10_000_000_000,
				principal,
				destination: interrupted,
				now,
				budget: { ...budget, maxWorkUnits: 1 },
			}),
		).toThrow();
		expect(existsSync(interrupted)).toBe(false);
		expect(() =>
			owner.call("storage.snapshot", {
				freeBytes: 10_000_000_000,
				principal,
				destination: join(root, "small.db"),
				now,
				budget: { ...budget, maxBytes: 1 },
			}),
		).toThrow(/budget/i);
		expect(existsSync(join(root, "small.db"))).toBe(false);
		expect(
			owner.call<import("@signet/core-binding").StorageSnapshotResponse>("storage.snapshot", {
				freeBytes: 10_000_000_000,
				principal,
				destination: join(root, "retry.db"),
				now,
				budget,
			}).complete,
		).toBe(true);
	} finally {
		owner.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("locked hosts route typed reads to the matching live owner and never fall back after owner failure", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-host-online-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	const owner = open(path, { networkFilesystem: false, now });
	const originalUrl = process.env.SIGNET_DAEMON_URL;
	let calls = 0;
	let probes = 0;
	let unavailable = false;
	let wrongWorkspace = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname === "/health") {
				probes++;
				return Response.json({ agentsDir: wrongWorkspace ? join(root, "other") : root, epoch: owner.epoch });
			}
			if (unavailable) return new Response("owner unavailable", { status: 503 });
			const body: unknown = await request.json();
			if (
				typeof body !== "object" ||
				body === null ||
				!("op" in body) ||
				body.op !== "offline.inspect" ||
				!("payload" in body)
			)
				return new Response("invalid operation", { status: 400 });
			calls++;
			return Response.json(owner.call("offline.inspect", body.payload));
		},
	});
	process.env.SIGNET_DAEMON_URL = `http://127.0.0.1:${server.port}`;
	try {
		const { openOfflineCoreHost, offlineCoreOptions } = await import("./lib/offline-core.js");
		const options = offlineCoreOptions(root, "read");
		const missing = join(root, "missing-workspace");
		mkdirSync(missing);
		await expect(openOfflineCoreHost(offlineCoreOptions(missing, "read"))).rejects.toThrow();
		expect(probes).toBe(0);
		const host = await openOfflineCoreHost(options);
		try {
			expect(host.mode).toBe("online");
			expect(
				(
					await host.call("offline.inspect", {
						scope: { kind: "workspaceBackup", principal: options.principal },
						includeMemoryCount: true,
					})
				).current,
			).toBe(true);
			expect(calls).toBe(1);
			await expect(host.initialize(now)).rejects.toThrow(/inspect-only/);
			unavailable = true;
			await expect(
				host.call("offline.inspect", {
					scope: { kind: "workspaceBackup", principal: options.principal },
					includeMemoryCount: true,
				}),
			).rejects.toThrow(/unavailable/);
			expect(() => open(path, { networkFilesystem: false, now })).toThrow(/lock/i);
		} finally {
			await host.close();
		}
		await expect(openOfflineCoreHost({ ...options, online: "refuse" })).rejects.toThrow(/lock/i);
		wrongWorkspace = true;
		await expect(openOfflineCoreHost(options)).rejects.toThrow(/another workspace/);
		process.env.SIGNET_DAEMON_URL = "http://example.invalid";
		await expect(openOfflineCoreHost(options)).rejects.toThrow(/local owner transport/);
	} finally {
		if (originalUrl === undefined) delete process.env.SIGNET_DAEMON_URL;
		else process.env.SIGNET_DAEMON_URL = originalUrl;
		await server.stop(true);
		owner.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("offline initialization holds one lock and releases it before the next owner", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-host-initialize-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	try {
		const { openOfflineCoreHost, offlineCoreOptions } = await import("./lib/offline-core.js");
		const options = offlineCoreOptions(root, "write", "refuse");
		const host = await openOfflineCoreHost(options);
		try {
			expect(host.epoch).toBe(0);
			const initial = await host.call("offline.inspect", {
				scope: { kind: "workspaceBackup", principal: options.principal },
				includeMemoryCount: false,
			});
			expect(initial.schemaKind).toBe("empty");
			expect(initial.current).toBe(false);
			const migrated = await host.initialize(now);
			expect(migrated.toVersion).toBe(LATEST_SCHEMA_VERSION);
			expect(host.epoch).toBeGreaterThan(0);
			expect(
				(
					await host.call("offline.inspect", {
						scope: { kind: "workspaceBackup", principal: options.principal },
						includeMemoryCount: false,
					})
				).current,
			).toBe(true);
			expect(() => open(path, { networkFilesystem: false, now })).toThrow(/lock/i);
		} finally {
			await host.close();
		}
		const next = open(path, { networkFilesystem: false, now });
		next.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
