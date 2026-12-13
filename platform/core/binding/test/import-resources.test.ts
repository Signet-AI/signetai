import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, type CoreHandle } from "../index.ts";

const now = "2026-12-13T00:00:00.000Z";
const principal = { kind: "workspaceMaintenance", operatorId: "restore-test", local: true };
const fixtures: Array<{ root: string; handle: CoreHandle }> = [];
function owner() {
	const root = mkdtempSync(join(tmpdir(), "import-resource-"));
	const handle = open(join(root, "signet.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	fixtures.push({ root, handle });
	return handle;
}
afterEach(() => {
	for (const { root, handle } of fixtures.splice(0)) {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});
function start(handle: CoreHandle): string {
	return handle.call<{ importId: string }>("offline.importOpen", { now, principal }).importId;
}
test("an ordinary live-owner open cannot admit an offline import transaction", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		expect(() => start(handle)).toThrow("offline workspace lock");
	} finally {
		handle.close();
	}
});
function apply(handle: CoreHandle, importId: string, requestId: string, id: string, content = "restored evidence") {
	return handle.call(
		"offline.importChunk",
		{
			now,
			principal,
			importId,
			requestId,
			bundle: { memories: [{ id, content, agent_id: "alice", visibility: "private" }], entities: [], relations: [] },
		},
		requestId,
	);
}
test("chunks stay atomic through final failure and commit has a durable replay receipt", () => {
	const handle = owner();
	handle
		.connection()
		.exec(
			"INSERT INTO memories(id,content,agent_id,created_at,updated_at) VALUES('existing','keep','alice','fixed','fixed')",
		);
	const first = start(handle);
	const result = apply(handle, first, "chunk-a", "a");
	expect(apply(handle, first, "chunk-a", "a")).toEqual(result);
	expect(() => apply(handle, first, "chunk-b", "b", " ")).toThrow("content");
	expect(handle.connection().query("SELECT id,content FROM memories").all()).toEqual([
		{ id: "existing", content: "keep" },
	]);
	expect(
		handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='chunk-a'").get(),
	).toEqual({ n: 0 });
	const second = start(handle);
	apply(handle, second, "chunk-c", "c");
	const commit = { now, principal, importId: second, requestId: "commit-c" };
	const receipt = handle.call("offline.importCommit", commit, "commit-c");
	expect(receipt).toMatchObject({ memoriesImported: 1, memoriesSkipped: 0 });
	expect(handle.call("offline.importCommit", commit, "commit-c")).toEqual(receipt);
	expect(handle.connection().query("SELECT id FROM memories ORDER BY id").all()).toEqual([
		{ id: "c" },
		{ id: "existing" },
	]);
	const fixture = fixtures.find((item) => item.handle === handle);
	if (fixture === undefined) throw new Error("Missing import fixture");
	handle.close();
	const reopened = open(join(fixture.root, "signet.db"), { now, networkFilesystem: false, requireWorkspaceLock: true });
	fixture.handle = reopened;
	expect(reopened.call("offline.importCommit", commit, "commit-c")).toEqual(receipt);
});

test("unrelated calls are rejected without silently rolling back an active import", () => {
	const handle = owner();
	const importId = start(handle);
	apply(handle, importId, "held-chunk", "held");
	expect(() => handle.call("operations", {})).toThrow("import transaction is active");
	const committed = handle.call(
		"offline.importCommit",
		{ now, principal, importId, requestId: "held-commit" },
		"held-commit",
	);
	expect(committed).toMatchObject({ memoriesImported: 1 });
	expect(handle.connection().query("SELECT id FROM memories").all()).toEqual([{ id: "held" }]);
});

test("mismatched content hashes reject the complete import", () => {
	const handle = owner();
	const importId = start(handle);
	const requestId = "forged-hash";
	expect(() =>
		handle.call(
			"offline.importChunk",
			{
				now,
				principal,
				importId,
				requestId,
				bundle: {
					memories: [
						{
							id: "forged",
							content: "evidence",
							content_hash: "not-the-content-hash",
							agent_id: "alice",
							visibility: "private",
						},
					],
					entities: [],
					relations: [],
				},
			},
			requestId,
		),
	).toThrow("content_hash");
	expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
});

test("abort and conflicting chunk replay discard the complete import", () => {
	const handle = owner();
	const first = start(handle);
	apply(handle, first, "chunk", "a");
	expect(() => apply(handle, first, "chunk", "changed")).toThrow(
		"request id chunk already belongs to operation offline.importChunk",
	);
	expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
	const second = start(handle);
	apply(handle, second, "other", "b");
	handle.call("offline.importAbort", { principal, importId: second });
	expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
});

test("SIGKILL rolls back all chunks and releases the canonical core lock", async () => {
	const root = mkdtempSync(join(tmpdir(), "import-killed-"));
	const path = join(root, "signet.db");
	const script = join(root, "child.ts");
	writeFileSync(
		script,
		`
		import { open, maintenanceCall } from ${JSON.stringify(new URL("../index.ts", import.meta.url).href)};
		const now = ${JSON.stringify(now)};
		const principal = ${JSON.stringify(principal)};
		const handle = open(${JSON.stringify(path)}, { now, networkFilesystem: false, requireWorkspaceLock: true });
		const { importId } = maintenanceCall(handle, "offline.importOpen", { now, principal });
		maintenanceCall(handle, "offline.importChunk", { now, principal, importId, requestId: "killed-chunk", bundle: {
			memories: [{ id: "uncommitted", content: "never durable", agent_id: "alice", visibility: "private" }], entities: [], relations: []
		} });
		console.log("ready");
		setInterval(() => {}, 1000);
	`,
	);
	const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
	try {
		const ready = await child.stdout.getReader().read();
		expect(new TextDecoder().decode(ready.value)).toContain("ready");
		child.kill("SIGKILL");
		await child.exited;
		const restored = open(path, { now, networkFilesystem: false, requireWorkspaceLock: true });
		try {
			expect(restored.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
			expect(
				restored
					.connection()
					.query("SELECT count(*) n FROM core_request_results WHERE request_id='killed-chunk'")
					.get(),
			).toEqual({ n: 0 });
		} finally {
			restored.close();
		}
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		rmSync(root, { recursive: true, force: true });
	}
}, 15000);
