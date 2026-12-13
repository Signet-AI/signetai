import { after, afterEach, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	open,
	maintenanceCall,
	type CoreHandle,
	type CliTelemetryEvent,
	type MaintenancePrincipal,
	type MaintenanceCommand,
	type TelemetryCliEnqueueRequest,
	type TelemetryCliClaimRequest,
} from "@signet/core-binding";

const now = "2026-12-12T12:00:00.000Z";
const principal: MaintenancePrincipal = { kind: "workspaceMaintenance", operatorId: "telemetry-test", local: true };
const root = mkdtempSync(join(tmpdir(), "cli-telemetry-core-"));
const template = join(root, "template.db");
let handle: CoreHandle;
let sequence = 0;
let path = "";
before(() => open(template, { networkFilesystem: false, now }).close());
beforeEach(() => {
	path = join(root, `case-${sequence++}.db`);
	copyFileSync(template, path);
	handle = open(path, { networkFilesystem: false, now });
});
afterEach(() => handle.close());
after(() => rmSync(root, { recursive: true, force: true }));
function event(id: string): CliTelemetryEvent {
	return {
		id,
		event: "command.invoked",
		timestamp: now,
		properties: { command: "status", count: 1, flag: true, nil: null },
	};
}
function enqueue(id: string, extra: Partial<TelemetryCliEnqueueRequest> = {}) {
	return maintenanceCall(handle, "telemetry.cliEnqueue", {
		requestId: `enqueue-${id}`,
		now,
		principal,
		installCandidateId: `install-${id}`,
		event: event(id),
		maxPending: 5000,
		...extra,
	});
}
function claim(token: string, extra: Partial<TelemetryCliClaimRequest> = {}) {
	return maintenanceCall(handle, "telemetry.cliClaim", {
		installCandidateId: "claim-install",
		requestId: `claim-${token}`,
		now,
		principal,
		token,
		staleBefore: "2026-12-12T11:50:00.000Z",
		limit: 500,
		...extra,
	});
}
function finish(token: string, outcome: "sent" | "release") {
	return maintenanceCall(handle, "telemetry.cliFinish", {
		requestId: `finish-${token}-${outcome}`,
		now,
		principal,
		token,
		outcome,
	});
}
function rows() {
	return handle
		.connection()
		.query("SELECT id, source, sent_to_posthog, claim_token FROM telemetry_events ORDER BY id")
		.all();
}

test("enqueue chooses the earliest persisted install id and deduplicates event ids", () => {
	handle
		.connection()
		.exec(
			"INSERT INTO telemetry_install(id,created_at) VALUES ('daemon-first','2026-01-01'), ('daemon-later','2026-02-01')",
		);
	assert.deepEqual(enqueue("one"), { installId: "daemon-first", queued: true, pruned: 0 });
	assert.deepEqual(enqueue("one", { requestId: "another-request" }), {
		installId: "daemon-first",
		queued: false,
		pruned: 0,
	});
	assert.equal(rows().length, 1);
	assert.deepEqual(claim("batch").events, [event("one")]);
});

test("malformed stored events are quarantined without blocking later claims", () => {
	const db = handle.connection();
	for (const [id, timestamp, properties] of [
		["bad-time", "0000-invalid", "{}"],
		["bad-json", "2020-01-01T00:00:00Z", "{"],
		["bad-size", "2021-01-01T00:00:00Z", JSON.stringify({ text: "x".repeat(65536) })],
		[null, "2022-01-01T00:00:00Z", "{}"],
	])
		db.query(
			"INSERT INTO telemetry_events(id,event,timestamp,properties,source,created_at) VALUES(?,'command.invoked',?,?,'cli',?)",
		).run(id, timestamp, properties, now);
	enqueue("valid");
	assert.deepEqual(claim("first").events, [event("valid")]);
	assert.equal(
		db
			.query(
				"SELECT count(*) AS n FROM telemetry_events WHERE source='cli-invalid' AND claim_token IS NULL AND sent_to_posthog=0",
			)
			.get<{ n: number }>()?.n,
		3,
	);
	finish("first", "sent");
	assert.deepEqual(claim("second").events, []);
	assert.equal(enqueue("retention", { maxPending: 1 }).pruned, 4);
	assert.equal(
		db.query("SELECT count(*) AS n FROM telemetry_events WHERE source='cli-invalid'").get<{ n: number }>()?.n,
		0,
	);
	assert.deepEqual(
		rows().map((row) => row.id),
		["retention", "valid"],
	);
});

test("future-dated quarantined rows cannot evict live pending events", () => {
	enqueue("live-a", { maxPending: 2 });
	handle
		.connection()
		.exec(
			"INSERT INTO telemetry_events(id,event,timestamp,properties,source,created_at) VALUES('invalid','command.invoked','9999-invalid','{}','cli-invalid','garbage')",
		);
	enqueue("live-b", { maxPending: 2 });
	assert.deepEqual(
		claim("live").events.map((value) => value.id),
		["live-a", "live-b"],
	);
});

test("an empty claim establishes an install and replays without adding events", () => {
	assert.deepEqual(claim("empty"), { installId: "claim-install", token: "empty", events: [] });
	assert.deepEqual(claim("empty"), { installId: "claim-install", token: "empty", events: [] });
	assert.deepEqual(handle.connection().query("SELECT id,created_at FROM telemetry_install").all(), [
		{ id: "claim-install", created_at: now },
	]);
	assert.deepEqual(rows(), []);
});

test("pending cap prunes only oldest unclaimed unsent CLI rows", () => {
	enqueue("a");
	enqueue("b");
	claim("held", { limit: 1 });
	handle
		.connection()
		.exec(
			"INSERT INTO telemetry_events(id,event,timestamp,properties,sent_to_posthog,created_at,source) VALUES ('daemon','command.invoked','2025','{}',0,'fixed','daemon'), ('sent','command.invoked','2025','{}',1,'fixed','cli')",
		);
	assert.deepEqual(enqueue("c", { maxPending: 1 }), { installId: "install-a", queued: true, pruned: 1 });
	assert.deepEqual(
		rows().map((row) => row.id),
		["a", "c", "daemon", "sent"],
	);
	assert.equal(claim("other").events[0]?.id, "c");
});

test("RFC3339 offsets preserve chronological pruning and claim expiry", () => {
	enqueue("later", {
		now: "2026-12-12T07:00:00-05:00",
		event: { ...event("later"), timestamp: "2026-12-12T07:01:00-05:00" },
	});
	assert.equal(
		enqueue("earlier", { maxPending: 1, event: { ...event("earlier"), timestamp: "2026-12-12T14:00:00+02:00" } })
			.pruned,
		1,
	);
	assert.deepEqual(
		rows().map((row) => row.id),
		["later"],
	);
	assert.deepEqual(handle.connection().query("SELECT created_at FROM telemetry_install").get(), { created_at: now });
	assert.deepEqual(claim("offset", { now: "2026-12-12T07:02:00-05:00" }).events, [
		{ ...event("later"), timestamp: "2026-12-12T12:01:00.000Z" },
	]);
	assert.deepEqual(
		claim("offset-replacement", {
			now: "2026-12-12T12:12:00.001Z",
			staleBefore: "2026-12-12T07:02:00.001-05:00",
		}).events.map((row) => row.id),
		["later"],
	);
	assert.deepEqual(finish("offset", "sent"), { affected: 0 });
	assert.deepEqual(finish("offset-replacement", "sent"), { affected: 1 });
});

test("competing tokens exclude active claims, expire strictly before the cutoff, and fence old finishes", () => {
	enqueue("a");
	enqueue("b");
	assert.deepEqual(
		claim("first", { limit: 1 }).events.map((row) => row.id),
		["a"],
	);
	assert.deepEqual(
		claim("second").events.map((row) => row.id),
		["b"],
	);
	assert.deepEqual(claim("boundary", { now: "2026-12-12T12:10:00.000Z", staleBefore: now }).events, []);
	assert.deepEqual(
		claim("replacement", { now: "2026-12-12T12:10:00.001Z", staleBefore: "2026-12-12T12:00:00.001Z" }).events.map(
			(row) => row.id,
		),
		["a", "b"],
	);
	assert.deepEqual(finish("first", "sent"), { affected: 0 });
	assert.deepEqual(finish("replacement", "sent"), { affected: 2 });
	assert.deepEqual(
		rows().map((row) => [row.sent_to_posthog, row.claim_token]),
		[
			[1, null],
			[1, null],
		],
	);
});

test("release permits retry and finish cannot affect daemon or other event types", () => {
	enqueue("a");
	claim("failed");
	handle
		.connection()
		.exec(
			"INSERT INTO telemetry_events(id,event,timestamp,properties,sent_to_posthog,created_at,source,claim_token) VALUES ('daemon','command.invoked','2025','{}',0,'fixed','daemon','failed'), ('other','another.event','2025','{}',0,'fixed','cli','failed')",
		);
	assert.deepEqual(finish("failed", "release"), { affected: 1 });
	assert.deepEqual(claim("retry").events, [event("a")]);
	assert.deepEqual(finish("retry", "sent"), { affected: 1 });
	assert.deepEqual(
		rows()
			.filter((row) => row.id !== "a")
			.map((row) => [row.sent_to_posthog, row.claim_token]),
		[
			[0, "failed"],
			[0, "failed"],
		],
	);
});

test("replays survive reopening and bind receipts to operation, payload and principal", () => {
	const first = enqueue("durable");
	const claimed = claim("durable");
	handle.close();
	handle = open(path, { networkFilesystem: false, now });
	assert.deepEqual(enqueue("durable"), first);
	assert.deepEqual(claim("durable"), claimed);
	assert.throws(() => enqueue("durable", { maxPending: 1 }), { code: "REQUEST_ID_CONFLICT" });
	assert.throws(() => enqueue("durable", { principal: { ...principal, operatorId: "another" } }), {
		code: "REQUEST_ID_CONFLICT",
	});
	assert.deepEqual(finish("durable", "sent"), { affected: 1 });
	assert.deepEqual(finish("durable", "sent"), { affected: 1 });
	assert.equal(rows().length, 1);
});

test("claim tokens cannot merge a second active batch and expired enqueue receipts still deduplicate", () => {
	enqueue("a");
	claim("active");
	enqueue("b");
	assert.throws(() => claim("active", { requestId: "reused-token" }), /already active/);
	assert.deepEqual(enqueue("a", { now: "2026-12-12T13:00:00.001Z" }), {
		installId: "install-a",
		queued: false,
		pruned: 0,
	});
	assert.equal(rows().length, 2);
});

test("invalid principals, event shapes and caps leave domain storage unchanged", () => {
	for (const extra of [
		{ principal: { kind: "agent", agentId: "a", userId: "u" } as const },
		{ principal: { kind: "workspaceMaintenance", operatorId: "remote", local: false } as const },
		{ maxPending: 0 },
		{ maxPending: 5001 },
		{ installCandidateId: "" },
		{ event: { ...event("bad"), event: "daemon.event" } },
		{ event: { ...event("bad"), timestamp: "invalid" } },
		{ event: { ...event("bad"), properties: { command: "x".repeat(65536) } } },
	])
		assert.throws(() => enqueue("bad", extra));
	assert.deepEqual(rows(), []);
	assert.deepEqual(handle.connection().query("SELECT * FROM telemetry_install").all(), []);
	enqueue("ok");
	for (const extra of [
		{ limit: 0 },
		{ limit: 501 },
		{ token: "" },
		{ staleBefore: "invalid" },
		{ staleBefore: "2027-01-01T00:00:00Z" },
	]) {
		assert.throws(() => claim("bad", extra));
	}
	assert.equal(claim("good").events.length, 1);
});

test("each telemetry mutation requires matching request ids, replays once, and fences an old owner", () => {
	const commands = [
		{
			op: "telemetry.cliEnqueue",
			payload: {
				requestId: "matrix-enqueue",
				now,
				principal,
				installCandidateId: "matrix-install",
				event: event("matrix-event"),
				maxPending: 5000,
			},
		},
		{
			op: "telemetry.cliClaim",
			payload: {
				requestId: "matrix-claim",
				installCandidateId: "matrix-install",
				now,
				principal,
				token: "matrix-token",
				staleBefore: "2026-12-12T11:50:00Z",
				limit: 1,
			},
		},
		{
			op: "telemetry.cliFinish",
			payload: { requestId: "matrix-finish", now, principal, token: "matrix-token", outcome: "sent" },
		},
	] satisfies readonly MaintenanceCommand[];
	for (const command of commands) {
		const before = handle.connection().query("SELECT total_changes() AS n").get();
		const withoutId = Object.fromEntries(Object.entries(command.payload).filter(([key]) => key !== "requestId"));
		assert.throws(() => handle.call(command.op, withoutId, command.payload.requestId), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call(command.op, command.payload), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call(command.op, command.payload, "different-id"), { code: "INVALID_REQUEST" });
		assert.deepEqual(handle.connection().query("SELECT total_changes() AS n").get(), before);
		const first = maintenanceCall(handle, command.op, command.payload);
		const after = handle.connection().query("SELECT total_changes() AS n").get();
		assert.deepEqual(maintenanceCall(handle, command.op, command.payload), first);
		assert.deepEqual(handle.connection().query("SELECT total_changes() AS n").get(), after);
		assert.throws(
			() =>
				maintenanceCall(handle, command.op, { ...command.payload, principal: { ...principal, operatorId: "changed" } }),
			{ code: "REQUEST_ID_CONFLICT" },
		);
	}
	assert.equal(rows()[0]?.sent_to_posthog, 1);
	const old = handle;
	handle = open(path, { networkFilesystem: false, now, lock: "external" });
	try {
		for (const command of commands)
			assert.throws(() => maintenanceCall(old, command.op, command.payload), { code: "STALE_EPOCH" });
	} finally {
		old.close();
	}
});

test("a failed stored-event quarantine rolls the whole claim back", () => {
	enqueue("a");
	handle
		.connection()
		.exec(
			"UPDATE telemetry_events SET properties='[1,2]' WHERE id='a'; CREATE TRIGGER deny_invalid_telemetry BEFORE UPDATE OF source ON telemetry_events BEGIN SELECT RAISE(ABORT,'quarantine unavailable'); END",
		);
	assert.throws(() => claim("bad"), /quarantine unavailable/);
	assert.equal(rows()[0]?.claim_token, null);
	assert.equal(rows()[0]?.source, "cli");
	assert.equal(
		handle
			.connection()
			.query("SELECT count(*) AS n FROM core_request_results WHERE request_id='claim-bad'")
			.get<{ n: number }>()?.n,
		0,
	);
});

test("a crashed Node claimant releases its native lock and only stale claims can be reclaimed", () => {
	enqueue("crash");
	handle.close();
	const binding = new URL("../dist/index.js", import.meta.url).href;
	const child = spawnSync(
		"node",
		[
			"--input-type=module",
			"-e",
			`
		import { open, maintenanceCall } from ${JSON.stringify(binding)};
		const handle = open(${JSON.stringify(path)}, { networkFilesystem: false, now: ${JSON.stringify(now)} });
		maintenanceCall(handle, "telemetry.cliClaim", {
			installCandidateId: "crashed-install", requestId: "crashed-claim", now: ${JSON.stringify(now)}, principal: ${JSON.stringify(principal)},
			token: "crashed-token", staleBefore: "2026-12-12T11:50:00.000Z", limit: 1,
		});
		process.exit(17);
	`,
		],
		{ encoding: "utf8", timeout: 10000 },
	);
	handle = open(path, { networkFilesystem: false, now });
	assert.equal(child.status, 17, child.stderr);
	assert.equal(rows()[0]?.claim_token, "crashed-token");
	assert.deepEqual(claim("too-early").events, []);
	assert.deepEqual(
		claim("recovered", {
			now: "2026-12-12T12:11:00.000Z",
			staleBefore: "2026-12-12T12:01:00.000Z",
		}).events,
		[event("crash")],
	);
	assert.deepEqual(finish("crashed-token", "sent"), { affected: 0 });
	assert.deepEqual(finish("recovered", "sent"), { affected: 1 });
});

test("enqueue and pruning roll back together on storage failure", () => {
	enqueue("a");
	handle
		.connection()
		.exec(
			"CREATE TRIGGER reject_telemetry_prune BEFORE DELETE ON telemetry_events BEGIN SELECT RAISE(ABORT,'prune failed'); END",
		);
	assert.throws(() => enqueue("b", { maxPending: 1 }), /prune failed/);
	assert.deepEqual(
		rows().map((row) => row.id),
		["a"],
	);
	assert.deepEqual(
		handle.connection().query("SELECT request_id FROM core_request_results WHERE request_id='enqueue-b'").all(),
		[],
	);
});
