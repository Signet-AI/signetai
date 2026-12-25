import { restoreBundle } from "./portable-import-fixture.ts";
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { maintenanceCall, open, MAINTENANCE_CAPS, type CoreHandle, type MaintenanceScope } from "../index.ts";

const root = mkdtempSync(join(tmpdir(), "export-resource-"));
const template = join(root, "template.db");
const now = "2026-12-12T12:00:00.000Z";
const budget = { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 };
const principal = { kind: "workspaceMaintenance", operatorId: "export-test", local: true } as const;
const scope: MaintenanceScope = { kind: "workspaceBackup", principal };
const handles: CoreHandle[] = [];
let sequence = 0;
before(() => open(template, { now, networkFilesystem: false }).close());
afterEach(() => {
	for (const core of handles.splice(0)) core.close();
});
after(() => rmSync(root, { recursive: true, force: true }));
function fixture(resourceIdleMs?: number) {
	const path = join(root, `${sequence++}.db`);
	copyFileSync(template, path);
	const core = open(path, { now, networkFilesystem: false, requireWorkspaceLock: true, resourceIdleMs });
	handles.push(core);
	return { core, path, scratch: `${path}.core-exports` };
}
function begin(core: CoreHandle) {
	return maintenanceCall(core, "offline.exportOpen", { scope, budget, now });
}
function page(core: CoreHandle, snapshotId: string, requestedScope = scope) {
	return maintenanceCall(core, "offline.exportPage", {
		scope: requestedScope,
		snapshotId,
		maxRows: 1,
		maxBytes: 1048576,
		includeEmbeddings: true,
	});
}

test("export capabilities match reader quotas without obsolete temp admission", () => {
	assert.equal(MAINTENANCE_CAPS.maxExportSnapshotsPerPrincipal, 4);
	assert.equal("maxExportTempBytes" in MAINTENANCE_CAPS, false);
});

test("independent client invocations share a bounded principal export quota", () => {
	const { core } = fixture();
	const tokens: string[] = [];
	for (let i = 0; i < 4; i++) {
		const result = core.call<{ snapshotId: string }>("offline.exportOpen", {
			scope,
			budget,
			now,
			clientNonce: `invocation-${i}`,
		});
		tokens.push(result.snapshotId);
	}
	assert.throws(
		() =>
			core.call("offline.exportOpen", {
				scope,
				budget,
				now,
				clientNonce: "invocation-4",
			}),
		{ code: "LIMIT_EXCEEDED" },
	);
	assert.throws(
		() =>
			core.call("offline.exportPage", {
				scope,
				snapshotId: tokens[0],
				clientNonce: "invocation-1",
				maxRows: 1,
				maxBytes: 1048576,
				includeEmbeddings: false,
			}),
		{ code: "INVALID_REQUEST" },
	);
	for (const [i, snapshotId] of tokens.entries()) {
		core.call("offline.exportClose", { scope, snapshotId, clientNonce: `invocation-${i}` });
	}
});

test("immutable export pages bind scope, admit one principal and close idempotently", () => {
	const { core, scratch } = fixture();
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('before','before','default','now','now');INSERT INTO compartments(id,key) VALUES(901,'export-classified');INSERT INTO entities(id,name,entity_type,agent_id,compartment_id,created_at,updated_at) VALUES('classified-entity','Classified','concept','default',901,'now','now')",
		);
	assert.throws(() => page(core, "invented"), { code: "INVALID_REQUEST", message: "unknown export token" });
	const resource = begin(core);
	assert.equal(Date.parse(resource.expiresAt) - Date.parse(now), 300000);
	assert.equal(existsSync(scratch), false);
	assert.throws(() => begin(core), { code: "LIMIT_EXCEEDED" });
	const changedScope: MaintenanceScope = { kind: "agent", agentId: "other", visibility: "private", principal };
	assert.throws(() => page(core, resource.snapshotId, changedScope), {
		code: "INVALID_REQUEST",
		message: "unknown export token",
	});
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('after','after','default','now','now')",
		);
	const first = page(core, resource.snapshotId);
	assert.equal(first.rows.length, 1);
	assert.equal(first.rows[0]?.row.id, "before");
	core
		.connection()
		.exec(
			"UPDATE entities SET name='Changed' WHERE id='classified-entity'; INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('later','later','default','now','now')",
		);
	const rest = maintenanceCall(core, "offline.exportPage", {
		scope,
		snapshotId: resource.snapshotId,
		cursor: first.nextCursor,
		maxRows: 1000,
		maxBytes: 1048576,
		includeEmbeddings: false,
	});
	assert.equal(
		rest.rows.some((row) => row.row.id === "after"),
		false,
	);
	assert.equal(rest.complete, true);
	const entity = rest.rows.find((row) => row.kind === "entity");
	assert.equal(entity?.row.compartment_id, 901);
	assert.equal(entity?.row.name, "Classified");
	assert.equal(
		rest.rows.some((row) => row.row.id === "later"),
		false,
	);
	if (entity?.kind !== "entity") throw new Error("Missing classified export entity");
	const target = fixture().core;
	assert.throws(
		() =>
			restoreBundle(target, {
				requestId: "classified-restore",
				now,
				principal,
				bundle: { memories: [], entities: [entity.row], relations: [] },
			}),
		{ code: "classified_destination" },
	);
	assert.equal(
		target.connection().query("SELECT count(*) n FROM entities WHERE id='classified-entity'").get<{ n: number }>()?.n,
		0,
	);
	assert.deepEqual(maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId }), {
		closed: true,
	});
	assert.deepEqual(maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId }), {
		closed: true,
	});
	assert.equal(existsSync(scratch), false);
	assert.throws(() => page(core, resource.snapshotId), { code: "SNAPSHOT_EXPIRED" });
});

test("byte-bounded export batches preserve every cursor continuation", () => {
	const { core, scratch } = fixture();
	const expected = Array.from({ length: 12 }, (_, index) => `bounded-${String(index).padStart(2, "0")}`);
	const insert = core
		.connection()
		.prepare("INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES(?,?,'default','now','now')");
	core.connection().transaction(() => {
		for (const id of expected) insert.run(id, '"λ\n'.repeat(100));
	})();
	const resource = begin(core);
	const ids: string[] = [];
	let cursor: string | undefined;
	let complete = false;
	for (let turn = 0; turn < 20 && !complete; turn++) {
		const result = maintenanceCall(core, "offline.exportPage", {
			scope,
			snapshotId: resource.snapshotId,
			cursor,
			maxRows: 4,
			maxBytes: 1400,
			includeEmbeddings: false,
		});
		assert.ok(result.rows.length <= 4);
		assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1400);
		ids.push(...result.rows.map((row) => row.row.id));
		cursor = result.nextCursor;
		complete = result.complete;
	}
	assert.equal(complete, true);
	assert.deepEqual(ids, expected);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	assert.equal(existsSync(scratch), false);
});

test("rollback-journal exports require the offline workspace lock", () => {
	const { core, path } = fixture();
	core.connection().exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('rollback','rollback','default','now','now')",
		);
	core.close();
	const online = open(path, { now, networkFilesystem: true });
	handles.push(online);
	assert.throws(() => begin(online), { code: "INVALID_REQUEST", message: "Export requires WAL snapshot isolation" });
	online.close();
	const offline = open(path, { now, networkFilesystem: true, readonly: true, requireWorkspaceLock: true });
	handles.push(offline);
	assert.throws(() => open(path, { now, networkFilesystem: true }), { code: "WORKSPACE_LOCK" });
	const resource = begin(offline);
	const result = page(offline, resource.snapshotId);
	assert.equal(result.rows[0]?.row.id, "rollback");
	assert.deepEqual(maintenanceCall(offline, "offline.exportClose", { scope, snapshotId: resource.snapshotId }), {
		closed: true,
	});
	assert.equal(
		offline.connection().query("PRAGMA journal_mode").get<{ journal_mode: string }>()?.journal_mode,
		"delete",
	);
});

test("export emits one oversize record above its usual page budget", () => {
	for (const content of ["x".repeat(1048577), "\n".repeat(700000)]) {
		const { core } = fixture();
		core
			.connection()
			.prepare(
				"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('large',?,'default','now','now')",
			)
			.run(content);
		const resource = begin(core);
		const result = page(core, resource.snapshotId);
		assert.equal(result.rows.length, 1);
		const row = result.rows[0];
		assert.equal(row?.kind, "memory");
		if (row?.kind !== "memory") throw new Error("Missing oversize memory");
		assert.equal(row.row.content, content);
		assert.ok(Buffer.byteLength(JSON.stringify(result)) > 1048576);
		maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	}
});

test("unrestorable export rows fail with the table and row identity", () => {
	for (const bytes of [16 * 1024 * 1024, 64 * 1024 * 1024]) {
		const { core } = fixture();
		core
			.connection()
			.prepare(
				"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('too-large',?,'default','now','now')",
			)
			.run("x".repeat(bytes));
		core
			.connection()
			.exec(
				"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('before','small','default','now','now')",
			);
		const resource = begin(core);
		assert.throws(() => page(core, resource.snapshotId), /memories.*too-large.*record byte limit/);
		maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	}
});

test("malformed export cells identify the table and row", () => {
	const { core } = fixture();
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,pinned,created_at,updated_at) VALUES('malformed','bad','default','yes','now','now')",
		);
	const resource = begin(core);
	assert.throws(() => page(core, resource.snapshotId), /memories.*malformed/);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
});

test("foreign workspace export tokens are unknown, not a restart signal", () => {
	const a = fixture().core;
	const b = fixture().core;
	const resource = begin(a);
	assert.throws(() => page(b, resource.snapshotId), { code: "INVALID_REQUEST", message: "unknown export token" });
});

test("restart invalidates resources and releases pinned readers", () => {
	const { core, path, scratch } = fixture();
	const resource = begin(core);
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('restart','evidence','default','now','now')",
		);
	core.close();
	const replacement = open(path, { now, networkFilesystem: false });
	handles.push(replacement);
	assert.equal(existsSync(scratch), false);
	assert.equal(replacement.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 0);
	assert.throws(() => page(replacement, resource.snapshotId), { code: "RESTART_REQUIRED" });
	assert.throws(() => maintenanceCall(replacement, "offline.exportClose", { scope, snapshotId: resource.snapshotId }), {
		code: "RESTART_REQUIRED",
	});
});

test("export uses no scratch artifact or temporary-byte admission", () => {
	const { core, path, scratch } = fixture();
	core.close();
	writeFileSync(scratch, "unowned");
	const replacement = open(path, { now, networkFilesystem: false });
	handles.push(replacement);
	const resource = maintenanceCall(replacement, "offline.exportOpen", { scope, budget, now });
	assert.equal(page(replacement, resource.snapshotId).complete, true);
	maintenanceCall(replacement, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	assert.equal(replacement.connection().query("SELECT 1 n").get<{ n: number }>()?.n, 1);
});

test("pinned export blocks truncation without blocking writes and close releases it", () => {
	const { core } = fixture();
	core.connection().exec("PRAGMA busy_timeout=0");
	const resource = begin(core);
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('pinned','new','default','now','now')",
		);
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 1);
	assert.equal(page(core, resource.snapshotId).rows.length, 0);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 0);
	const fresh = begin(core);
	assert.equal(page(core, fresh.snapshotId).rows[0]?.row.id, "pinned");
});

test("agent visibility export excludes ontology without visibility provenance", () => {
	const { core } = fixture();
	core.connection().exec(`
		INSERT INTO memories(id,content,agent_id,visibility,created_at,updated_at) VALUES
		('public','public','agent-a','global','now','now'),('private','secret','agent-a','private','now','now');
		INSERT INTO memories(id,content,agent_id,project,visibility,created_at,updated_at) VALUES('project-public','public','agent-a','other-project','global','now','now');
		INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at) VALUES
		('private-entity','Secret','concept','agent-a','now','now'),('other-entity','Other','concept','agent-a','now','now');
		INSERT INTO memory_entity_mentions(memory_id,entity_id) VALUES('private','private-entity');
		INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,created_at) VALUES('private-relation','private-entity','other-entity','secret','now');
	`);
	const scoped: MaintenanceScope = { kind: "agent", agentId: "agent-a", visibility: "global", principal };
	const opened = maintenanceCall(core, "offline.exportOpen", { scope: scoped, budget, now });
	const result = maintenanceCall(core, "offline.exportPage", {
		scope: scoped,
		snapshotId: opened.snapshotId,
		maxRows: 1000,
		maxBytes: 1048576,
		includeEmbeddings: false,
	});
	assert.deepEqual(
		result.rows.map((r) => r.row.id),
		["public"],
	);
	assert.equal(
		maintenanceCall(core, "offline.inspect", { scope: scoped, includeMemoryCount: true }).memoryCount,
		result.rows.length,
	);
});

test("agent export resources select only admitted evidence and reject changed principals", () => {
	const { core } = fixture();
	core
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,author_user_id,visibility,created_at,updated_at) VALUES('a','a','agent-a','reader','private','now','now'),('b','b','agent-b','reader','private','now','now')",
		);
	const principal = { kind: "agent", agentId: "agent-a", userId: "reader" } as const;
	const scope: MaintenanceScope = { kind: "agent", agentId: "agent-a", visibility: "private", principal };
	const opened = maintenanceCall(core, "offline.exportOpen", { scope, budget, now });
	const first = page(core, opened.snapshotId, scope);
	assert.deepEqual(
		first.rows.map((row) => row.row.id),
		["a"],
	);
	assert.throws(() => page(core, opened.snapshotId, { ...scope, principal: { ...principal, userId: "other" } }), {
		code: "INVALID_REQUEST",
	});
	assert.throws(
		() =>
			maintenanceCall(core, "offline.exportOpen", {
				scope: { kind: "workspaceBackup", principal },
				budget,
				now,
			}),
		{ code: "INVALID_REQUEST" },
	);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: opened.snapshotId });
});

test("export close releases its reader even when the obsolete scratch is inaccessible", () => {
	const { core, scratch } = fixture();
	const opened = begin(core);
	writeFileSync(scratch, "unowned");
	core
		.connection()
		.exec(
			"PRAGMA busy_timeout=0; INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('close','new','default','now','now')",
		);
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 1);
	assert.deepEqual(maintenanceCall(core, "offline.exportClose", { scope, snapshotId: opened.snapshotId }), {
		closed: true,
	});
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 0);
	assert.throws(() => page(core, opened.snapshotId), { code: "SNAPSHOT_EXPIRED" });
	const next = begin(core);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: next.snapshotId });
});

test("a resource idle lifetime can only shorten the five-minute default", () => {
	for (const resourceIdleMs of [0, 300001])
		assert.throws(() => fixture(resourceIdleMs), { code: "INVALID_REQUEST", message: /resourceIdleMs/ });
});

test("export lifetime expires on the real monotonic clock and releases the reader", {
	timeout: 30000,
}, async () => {
	const resourceIdleMs = 1500;
	const { core, scratch } = fixture(resourceIdleMs);
	const resource = begin(core);
	assert.equal(Date.parse(resource.expiresAt) - Date.parse(now), resourceIdleMs);
	core
		.connection()
		.exec(
			"PRAGMA busy_timeout=0; INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('expiry','new','default','now','now')",
		);
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 1);
	await new Promise((resolve) => setTimeout(resolve, resourceIdleMs + 1100));
	assert.equal(core.connection().query("PRAGMA wal_checkpoint(TRUNCATE)").get<{ busy: number }>()?.busy, 0);
	assert.equal(existsSync(scratch), false);
	assert.throws(() => page(core, resource.snapshotId), { code: "SNAPSHOT_EXPIRED" });
	assert.deepEqual(maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId }), {
		closed: true,
	});
});
test("ten thousand memories export within independent page work budgets", () => {
	const { core, scratch } = fixture();
	core.connection().exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<10000)
		INSERT INTO memories(id,content,agent_id,created_at,updated_at)
		SELECT printf('memory-%05d',x),printf('Evidence %d',x),'default','now','now' FROM n`);
	const resource = begin(core);
	const ids: string[] = [];
	let cursor: string | undefined;
	try {
		for (let i = 0; i < 11; i++) {
			const result = maintenanceCall(core, "offline.exportPage", {
				scope,
				snapshotId: resource.snapshotId,
				cursor,
				maxRows: 10000,
				maxBytes: 1048576,
				includeEmbeddings: false,
			});
			assert.ok(result.rows.length <= 10000);
			assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1048576);
			ids.push(...result.rows.map((row) => row.row.id));
			if (result.complete) break;
			assert.ok(result.nextCursor);
			cursor = result.nextCursor ?? undefined;
		}
		assert.deepEqual(
			ids,
			Array.from({ length: 10000 }, (_, i) => `memory-${String(i + 1).padStart(5, "0")}`),
		);
	} finally {
		maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	}
	assert.equal(existsSync(scratch), false);
});

test("export totals have no cap across memories, entities and relations", () => {
	const { core, scratch } = fixture();
	core
		.connection()
		.exec(`INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('m','evidence','default','now','now');
		WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<9998)
		INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at)
		SELECT printf('entity-%05d',x),printf('Entity %d',x),'concept','default','now','now' FROM n;
		INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,created_at) VALUES('r','entity-00001','entity-00002','knows','now')`);
	const read = (snapshotId: string) => {
		let cursor: string | undefined;
		let total = 0;
		for (;;) {
			const input: import("../index.ts").OfflineExportPageRequest = {
				scope,
				snapshotId,
				cursor,
				maxRows: 1000,
				maxBytes: 1048576,
				includeEmbeddings: false,
			};
			const result = maintenanceCall(core, "offline.exportPage", input);
			assert.deepEqual(maintenanceCall(core, "offline.exportPage", input), result);
			total += result.rows.length;
			if (result.complete) return total;
			assert.ok(result.nextCursor);
			cursor = result.nextCursor ?? undefined;
		}
	};
	let resource = begin(core);
	assert.equal(read(resource.snapshotId), 10000);
	maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	core
		.connection()
		.exec(
			"INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at) VALUES('c','C','concept','default','now','now')",
		);
	resource = begin(core);
	try {
		assert.equal(read(resource.snapshotId), 10001);
	} finally {
		maintenanceCall(core, "offline.exportClose", { scope, snapshotId: resource.snapshotId });
	}
	assert.equal(existsSync(scratch), false);
});

const liveRowChanges = [
	["unchanged page", "", ""],
	["deleted memory", "", "DELETE FROM memories WHERE id='m'"],
	["memory agent", "", "UPDATE memories SET agent_id='other' WHERE id='m'"],
	["memory compartment", "", "UPDATE memories SET compartment_id=901 WHERE id='m'"],
	["memory visibility", "", "UPDATE memories SET visibility='private' WHERE id='m'"],
	["memory project NULL to empty text", "", "UPDATE memories SET project='' WHERE id='m'"],
	[
		"memory project empty text to NULL",
		"UPDATE memories SET project='' WHERE id='m'",
		"UPDATE memories SET project=NULL WHERE id='m'",
	],
	["entity agent", "", "UPDATE entities SET agent_id='other' WHERE id='e1'"],
	["entity compartment", "", "UPDATE entities SET compartment_id=901 WHERE id='e1'"],
	["relation source", "", "UPDATE relations SET source_entity_id='e3' WHERE id='r'"],
	["relation target", "", "UPDATE relations SET target_entity_id='e3' WHERE id='r'"],
];
for (const [name, setup, change] of liveRowChanges) {
	test(`pinned export rechecks live rows: ${name}`, () => {
		const { core } = fixture();
		const db = core.connection();
		db.exec(`INSERT INTO compartments(id,key) VALUES(901,'classified');
			INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('m','evidence','default','now','now');
			INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at) VALUES
			('e1','E1','concept','default','now','now'),('e2','E2','concept','default','now','now'),('e3','E3','concept','default','now','now');
			INSERT INTO relations(id,source_entity_id,target_entity_id,relation_type,created_at) VALUES('r','e1','e2','knows','now');`);
		if (setup) db.exec(setup);
		const { snapshotId } = begin(core);
		if (change) db.exec(change);
		const read = () =>
			maintenanceCall(core, "offline.exportPage", {
				scope,
				snapshotId,
				maxRows: 10,
				maxBytes: 1048576,
				includeEmbeddings: false,
			});
		if (change) assert.throws(read, { code: "AUTHORITY_CHANGED" });
		else
			assert.deepEqual(
				read().rows.map(({ row }) => row.id),
				["m", "e1", "e2", "e3", "r"],
			);
	});
}

test("an export page after an authority change fails and drops the resource", () => {
	const { core } = fixture();
	const db = core.connection();
	db.exec(`INSERT INTO users(id,username,display_name,role,compliance,status) VALUES('u1','u1','u1','member',0,'active');
		INSERT INTO groups(id,name) VALUES('g1','g1');
		INSERT INTO group_members(group_id,user_id,role) VALUES('g1','u1','member');
		INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind,owner_user_id) VALUES('agent-a','agent-a','isolated','${now}','${now}','personal','u1'),('agent-b','agent-b','isolated','${now}','${now}','personal','u1')`);
	const scopes: readonly [MaintenanceScope, string][] = [
		[
			{
				kind: "agent",
				agentId: "agent-a",
				visibility: "global",
				principal: { kind: "agent", agentId: "agent-a", userId: "u1" },
			},
			"DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'",
		],
		[
			{
				kind: "agent",
				agentId: "agent-a",
				visibility: "global",
				principal: { kind: "agent", agentId: "agent-a", userId: "u1" },
			},
			`UPDATE agents SET archived_at='${now}' WHERE id='agent-a'`,
		],
		[
			{ kind: "workspaceBackup", principal, audienceUserId: "u1" },
			"DELETE FROM group_members WHERE user_id='u1' AND group_id='g1'",
		],
	];
	for (const [requested, revoke] of scopes) {
		db.exec(
			`UPDATE agents SET archived_at=NULL,name=id; INSERT OR IGNORE INTO group_members(group_id,user_id,role) VALUES('g1','u1','member')`,
		);
		const { snapshotId } = maintenanceCall(core, "offline.exportOpen", { scope: requested, budget, now });
		const read = () =>
			maintenanceCall(core, "offline.exportPage", {
				scope: requested,
				snapshotId,
				maxRows: 1,
				maxBytes: 1048576,
				includeEmbeddings: false,
			});
		read();
		db.exec("UPDATE agents SET name='renamed' WHERE id='agent-b'");
		read();
		db.exec(revoke);
		assert.throws(read, { code: "AUTHORITY_CHANGED" });
		assert.throws(read, { code: "SNAPSHOT_EXPIRED" });
	}
});
