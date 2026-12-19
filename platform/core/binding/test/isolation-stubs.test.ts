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

type Unwired = Exclude<
	IsolationOperation,
	| "scope.resolveWrite"
	| "index.project"
	| "fts.partition"
	| "classification.read"
	| "classification.mutate"
	| "classification.import"
	| "classification.reconcileSupersede"
	| "content.read"
	| "content.publicResponse"
	| "content.redactPointers"
>;
const cases: { readonly [K in Unwired]: readonly IsolationRequests[K][] } = {
	"search.keyword": [{ reader, query: "alpha", filters, limit: 10 }],
	"search.vector": [{ reader, queryEmbedding: [0.5, 0.5], filters, currentOnly: true, limit: 10, maxScanRows: 100 }],
	"search.hybrid": [{ reader, query: "alpha", filters, alpha: 0.5, minScore: 0, topK: 10, limit: 10 }],
};
const operations: readonly Unwired[] = ["search.keyword", "search.vector", "search.hybrid"];

function expectUnsupported<K extends Unwired>(handle: CoreHandle, op: K): void {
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
});
