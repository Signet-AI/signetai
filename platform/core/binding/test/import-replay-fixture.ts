import assert from "node:assert/strict";
import { maintenanceCall, open, type CoreHandle } from "../index.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function verifyImportReplay(operation: string, index: number) {
	const root = mkdtempSync(join(tmpdir(), "import-replay-"));
	const handle = open(join(root, "signet.db"), {
		now: "2026-12-09T00:00:00.000Z",
		networkFilesystem: false,
		requireWorkspaceLock: true,
	});
	try {
		verify(handle, operation, index);
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
}

function verify(handle: CoreHandle, operation: string, index: number) {
	const now = "2026-12-09T00:00:00.000Z";
	const principal = { kind: "workspaceMaintenance", operatorId: "ordering", local: true } as const;
	const requestId = `enumerated-${index}`;
	const db = handle.connection();
	const invalid = { now, principal, importId: "unknown", bundle: { memories: [], entities: [], relations: [] } };
	const before = db.query("SELECT total_changes() n").get();
	assert.throws(() => handle.call(operation, invalid, requestId), { code: "INVALID_REQUEST" });
	assert.deepEqual(db.query("SELECT total_changes() n").get(), before);
	const opened = maintenanceCall(handle, "offline.importOpen", { now, principal });
	const payload =
		operation === "offline.importChunk"
			? {
					now,
					principal,
					importId: opened.importId,
					requestId,
					bundle: {
						memories: [
							{ id: `portable-${index}`, content: "portable replay", agent_id: "fixture", visibility: "private" },
						],
						entities: [],
						relations: [],
					},
				}
			: { now, principal, importId: opened.importId, requestId };
	const first = handle.call(operation, payload, requestId);
	const changes = db.query("SELECT total_changes() n").get();
	assert.deepEqual(handle.call(operation, payload, requestId), first);
	assert.deepEqual(handle.call(operation, { ...payload, now: "2026-12-09T00:00:01.000Z" }, requestId), first);
	assert.deepEqual(db.query("SELECT total_changes() n").get(), changes);
	if (operation === "offline.importChunk")
		maintenanceCall(handle, "offline.importCommit", {
			now,
			principal,
			importId: opened.importId,
			requestId: `${requestId}:commit`,
		});
	assert.deepEqual(
		db
			.query(
				"SELECT count(*) n FROM core_request_results WHERE request_id=? AND committed_at IS NOT NULL AND length(fingerprint)=64",
			)
			.get(requestId),
		{ n: 1 },
	);
	assert.throws(() => handle.call("queue.expire", { op: "queue.expire", requestId, now: 2000 }, requestId), {
		code: "REQUEST_ID_CONFLICT",
	});
	const staleImport = maintenanceCall(handle, "offline.importOpen", { now, principal });
	db.exec("UPDATE core_owner SET epoch=epoch+1 WHERE id=1");
	assert.throws(
		() =>
			handle.call(
				operation,
				{ ...payload, requestId: `${requestId}:stale`, importId: staleImport.importId },
				`${requestId}:stale`,
			),
		{ code: "STALE_EPOCH" },
	);
	const current = handle.epoch;
	db.query("UPDATE core_owner SET epoch=? WHERE id=1").run(current + 1);
	assert.throws(() => maintenanceCall(handle, "offline.importOpen", { now, principal }), { code: "STALE_EPOCH" });
	assert.throws(() => handle.call(operation, payload, requestId), { code: "STALE_EPOCH" });
}
