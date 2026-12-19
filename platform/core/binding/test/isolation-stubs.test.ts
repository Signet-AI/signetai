import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	coreOperationMutates,
	isolationCall,
	open,
	type CoreHandle,
	type IsolationOperation,
	type IsolationPrincipal,
	type IsolationRequests,
	type MemorySearchFilters,
	type ReaderInput,
} from "@signet/core-binding";

const now = "2026-12-19T12:00:00.000Z";
const principal: IsolationPrincipal = { kind: "local" };
const reader: ReaderInput = {
	principal,
	requestedReach: { kind: "own", agentId: "agent-a" },
	projects: null,
};
const filters: MemorySearchFilters = {};
const budget = { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 1000, deadlineMs: 1000 };
const root = mkdtempSync(join(tmpdir(), "isolation-stubs-"));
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

function mutation(requestId: string) {
	return { requestId, now, principal };
}

const cases: { readonly [K in IsolationOperation]: readonly IsolationRequests[K][] } = {
	"scope.resolveWrite": [{ principal, agentId: "agent-a", destinations: [{ sessionKey: "session-a" }] }],
	"content.read": [
		{ reader, read: { op: "shards", base: "memories_fts" } },
		{ reader, read: { op: "sources.health_entities", agentId: "agent-a", sourceId: "source-a" } },
	],
	"content.publicResponse": [{ reader, value: { id: "memory-a" }, organizationMode: false }],
	"content.redactPointers": [{ reader, value: ["memory:memory-a"], organizationMode: false }],
	"classification.read": [{ reader, read: { op: "visibility" } }],
	"classification.mutate": [
		{
			op: "create",
			...mutation("classification-create"),
			name: "L1",
			color: null,
			description: null,
			audience: [],
			appliers: [],
		},
	],
	"classification.import": [
		{
			op: "import-document",
			...mutation("classification-import"),
			jobId: "job-a",
			agentId: "agent-a",
			sourceId: "source-a",
			duplicateSourceId: null,
			classificationId: null,
		},
	],
	"classification.reconcileSupersede": [
		{ ...mutation("classification-supersede"), memoryId: "memory-a", cause: "fixture" },
	],
	"index.project": [
		{
			...mutation("index-project"),
			mode: { kind: "sync", ids: ["embedding-a"] },
			store: "embeddings",
			projection: "vec_embeddings",
		},
	],
	"fts.partition": [{ ...mutation("fts-partition"), action: "ensure", base: "memories_fts", budget }],
	"search.keyword": [{ reader, query: "alpha", filters, limit: 10 }],
	"search.vector": [{ reader, queryEmbedding: [0.5, 0.5], filters, currentOnly: true, limit: 10, maxScanRows: 100 }],
	"search.hybrid": [{ reader, query: "alpha", filters, alpha: 0.5, minScore: 0, topK: 10, limit: 10 }],
};
const operations: readonly IsolationOperation[] = [
	"scope.resolveWrite",
	"content.read",
	"content.publicResponse",
	"content.redactPointers",
	"classification.read",
	"classification.mutate",
	"classification.import",
	"classification.reconcileSupersede",
	"index.project",
	"fts.partition",
	"search.keyword",
	"search.vector",
	"search.hybrid",
];

function expectUnsupported<K extends IsolationOperation>(handle: CoreHandle, op: K): void {
	for (const payload of cases[op]) {
		assert.equal(coreOperationMutates(op), "requestId" in payload, op);
		assert.throws(() => isolationCall(handle, op, payload), { code: "UNSUPPORTED" }, op);
	}
}

describe("isolation contract freeze", () => {
	test("every frozen operation decodes through the binding and reports UNSUPPORTED", () => {
		const handle = host();
		assert.equal(new Set(operations).size, Object.keys(cases).length);
		for (const op of operations) expectUnsupported(handle, op);
	});

	test("unwired operations are not advertised as implemented", () => {
		const handle = host();
		const advertised = handle.call<readonly { readonly name: string }[]>("operations", {});
		for (const op of operations)
			assert.equal(
				advertised.some((entry) => entry.name === op),
				false,
				op,
			);
	});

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
					filters,
					limit: 1,
				}),
			{ code: "INVALID_REQUEST" },
		);
		const fts = { ...mutation("fts-id"), action: "ensure", base: "memories_fts", budget };
		assert.throws(() => handle.call("fts.partition", fts), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", fts, "different-id"), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", { ...fts, requestId: "" }, ""), { code: "INVALID_REQUEST" });
		assert.throws(() => handle.call("fts.partition", { ...fts, now: "yesterday" }, "fts-id"), {
			code: "INVALID_REQUEST",
		});
		assert.throws(() => handle.call("fts.partition", fts, "fts-id"), { code: "UNSUPPORTED" });
	});
});
