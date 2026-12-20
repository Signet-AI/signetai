import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, type CoreHandle, type IsolationPrincipal, type ReaderInput } from "@signet/core-binding";

const now = "2026-12-19T12:00:00.000Z";
const principal: IsolationPrincipal = { kind: "local" };
const reader: ReaderInput = { principal, requestedReach: { kind: "own", agentId: "agent-a" }, projects: null, now };
const budget = { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 1000, deadlineMs: 1000 };
const root = mkdtempSync(join(tmpdir(), "isolation-contract-"));
const handles: CoreHandle[] = [];
let sequence = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
after(() => rmSync(root, { recursive: true, force: true }));

function host(): CoreHandle {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	return handle;
}

describe("isolation contract", () => {
	test("closed payloads and request id rules fail before the operation runs", () => {
		const handle = host();
		const read = { reader, read: { op: "shards", base: "memories_fts" } };
		assert.throws(() => handle.call("content.read", read, "read-id"), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("content.read", { ...read, scope: "all" }), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("content.read", { reader, read: { op: "unknown_variant" } }), {
			code: "INVALID_REQUEST",
		});
		assert.throws(
			() =>
				handle.call("search.keyword", {
					reader: { ...reader, principal: { local: true } },
					query: "",
					filters: {},
					limit: 1,
				}),
			{ code: "INVALID_REQUEST" },
		);
		const fts = { requestId: "fts-id", now, principal, action: "ensure", base: "memories_fts", budget };
		assert.throws(() => handle.call("fts.partition", fts), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", fts, "different-id"), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", { ...fts, requestId: "" }, ""), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", { ...fts, now: "yesterday" }, "fts-id"), {
			code: "INVALID_REQUEST",
		});
	});

	test("a local principal carries no fields", () => {
		const handle = host();
		const write = { agentId: "agent-a", destinations: [], now };
		for (const forged of [
			{ kind: "local", local: true },
			{ kind: "local", userId: "u1" },
			{ kind: "local", permissions: ["admin"] },
		]) {
			assert.throws(() => handle.call("scope.resolveWrite", { ...write, principal: forged }), {
				code: "INVALID_REQUEST",
			});
			assert.throws(
				() =>
					handle.call(
						"fts.partition",
						{ requestId: "f", now, principal: forged, action: "ensure", base: "memories_fts", budget },
						"f",
					),
				{ code: "INVALID_REQUEST" },
			);
		}
	});
});
