import { restoreBundle } from "./portable-import-fixture.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OfflineCoreHost } from "../index.ts";
import { importMemoryLogs } from "../../../../surfaces/cli/src/lib/import-log.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { open, maintenanceCall, type CoreHandle, type MaintenancePrincipal } from "../index.ts";

const now = "2026-12-12T00:00:00.000Z";
const principal: MaintenancePrincipal = { kind: "workspaceMaintenance", operatorId: "portable-test", local: true };
const handles: CoreHandle[] = [];
const directories: string[] = [];
function owner(path?: string): CoreHandle {
	if (path === undefined) {
		const directory = mkdtempSync(join(tmpdir(), "portable-offline-"));
		directories.push(directory);
		path = join(directory, "signet.db");
	}
	const handle = open(path, { networkFilesystem: false, now, requireWorkspaceLock: true });
	handles.push(handle);
	return handle;
}
afterEach(() => {
	for (const handle of handles.splice(0)) handle.close();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function chunk(requestId: string) {
	return {
		requestId,
		now,
		principal,
		agentId: "alice",
		authorUserId: "author",
		file: "2026-12-11.md",
		date: "2026-12-11",
		sourceHash: "a".repeat(64),
		chunkOrdinal: 0,
		text: "source evidence",
	};
}
describe("offline portable transactions", () => {
	test("setup log import preserves the default agent, global visibility and absent author", () => {
		const handle = owner();
		const request = { ...chunk("legacy-log"), agentId: "default", authorUserId: null };
		const first = maintenanceCall(handle, "offline.importLogChunk", request);
		expect(first.imported).toBe(true);
		expect(handle.connection().query("SELECT agent_id,visibility,author_user_id FROM memories").get()).toEqual({
			agent_id: "default",
			visibility: "global",
			author_user_id: null,
		});
		expect(
			maintenanceCall(handle, "offline.importLogChunk", {
				...request,
				requestId: "legacy-retry",
				now: "2026-12-12T05:00:00.000Z",
			}),
		).toEqual({ imported: false, skipped: true, memoryId: first.memoryId });
		expect(handle.connection().query("SELECT count(*) n FROM memory_history").get()?.n).toBe(1);
	});
	test("log imports commit memory and history once, including after receipt expiry", () => {
		const root = mkdtempSync(join(tmpdir(), "signet-durable-log-"));
		const path = join(root, "memory.db");
		let handle = owner(path);
		try {
			const request = chunk("first");
			const result = maintenanceCall(handle, "offline.importLogChunk", request);
			expect(result).toMatchObject({ imported: true, skipped: false });
			expect(maintenanceCall(handle, "offline.importLogChunk", request)).toEqual(result);
			expect(() => maintenanceCall(handle, "offline.importLogChunk", { ...request, text: "changed" })).toThrow();
			const epoch = handle.epoch;
			handles.splice(handles.indexOf(handle), 1);
			handle.close();
			handle = owner(path);
			expect(handle.epoch).toBeGreaterThan(epoch);
			expect(maintenanceCall(handle, "offline.importLogChunk", request)).toEqual(result);
			const duplicate = maintenanceCall(handle, "offline.importLogChunk", {
				...chunk("later"),
				now: "2026-12-12T02:00:00.000Z",
			});
			expect(duplicate).toEqual({ imported: false, skipped: true, memoryId: result.memoryId });
			expect(() =>
				maintenanceCall(handle, "offline.importLogChunk", { ...chunk("conflicting-source"), text: "different chunk" }),
			).toThrow("identity conflicts");
			expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 1 });
			expect(handle.connection().query("SELECT count(*) n FROM memory_history").get()).toEqual({ n: 1 });
			expect(
				handle.connection().query("SELECT agent_id,author_user_id,source_id,visibility FROM memories").get(),
			).toEqual({ agent_id: "alice", author_user_id: "author", source_id: "2026-12-11.md", visibility: "global" });
		} finally {
			handles.splice(handles.indexOf(handle), 1);
			handle.close();
			rmSync(root, { recursive: true, force: true });
		}
	});
	test("native chunk row caps admit the boundary and reject oversize atomically", () => {
		const handle = owner();
		const memory = { id: "bounded", content: "bounded", agent_id: "alice", visibility: "private" as const, type: null };
		const bundle = { memories: Array.from({ length: 1000 }, () => memory), entities: [], relations: [] };
		const opened = maintenanceCall(handle, "offline.importOpen", { now, principal });
		expect(() =>
			maintenanceCall(handle, "offline.importChunk", {
				requestId: "oversize",
				importId: opened.importId,
				now,
				principal,
				bundle: { ...bundle, memories: [...bundle.memories, memory] },
			}),
		).toThrow("cap");
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
		expect(restoreBundle(handle, { requestId: "boundary", now, principal, bundle })).toEqual({
			embeddingsRestored: 0,
			embeddingsSkipped: 0,
			memoriesImported: 1,
			memoriesSkipped: 999,
			entitiesImported: 0,
			relationsImported: 0,
		});
		expect(
			maintenanceCall(handle, "offline.importLogChunk", { ...chunk("chunk-boundary"), text: "x".repeat(65536) })
				.imported,
		).toBe(true);
	});
	test("principal, agent and ordinal remain part of durable log identity", () => {
		const handle = owner();
		const request = chunk("identity");
		maintenanceCall(handle, "offline.importLogChunk", request);
		expect(() =>
			maintenanceCall(handle, "offline.importLogChunk", {
				...request,
				principal: { ...principal, operatorId: "other" },
			}),
		).toThrow();
		expect(maintenanceCall(handle, "offline.importLogChunk", { ...chunk("bob"), agentId: "bob" }).imported).toBe(true);
		expect(maintenanceCall(handle, "offline.importLogChunk", { ...chunk("ordinal"), chunkOrdinal: 1 }).imported).toBe(
			true,
		);
		expect(() =>
			restoreBundle(handle, {
				requestId: "unauthorized",
				now,
				principal: { kind: "agent", agentId: "alice", userId: "author" },
				targetAgentId: "bob",
				bundle: { memories: [], entities: [], relations: [] },
			}),
		).toThrow("principal");
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 3 });
	});
	test("unadmitted export tokens never select from the live workspace", () => {
		const handle = owner();
		maintenanceCall(handle, "offline.importLogChunk", chunk("export-seed"));
		expect(() =>
			maintenanceCall(handle, "offline.exportPage", {
				scope: { kind: "workspaceBackup", principal },
				snapshotId: "invented",
				maxRows: 10,
				maxBytes: 4096,
				includeEmbeddings: false,
			}),
		).toThrow("unknown export token");
	});
	test("a history failure rolls back memory, compartment writes and receipt", () => {
		const handle = owner();
		const compartments = handle.connection().query("SELECT count(*) n FROM compartments").get();
		handle
			.connection()
			.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_log','Log'); INSERT INTO classification_assignments VALUES('agent','alice','alice','cls_log','author','fixed')",
			);
		handle
			.connection()
			.exec(
				"CREATE TRIGGER fail_history BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'history failed'); END",
			);
		expect(() => maintenanceCall(handle, "offline.importLogChunk", chunk("failed"))).toThrow("history failed");
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
		expect(handle.connection().query("SELECT count(*) n FROM compartments").get()).toEqual(compartments);
		expect(
			handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='failed'").get(),
		).toEqual({ n: 0 });
	});
	test("session-scoped bundle imports inherit the canonical session classification", () => {
		const handle = owner();
		handle
			.connection()
			.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_session','Session'); INSERT INTO classification_assignments VALUES('session','session-key','alice','cls_session','author','fixed')",
			);
		expect(
			restoreBundle(handle, {
				requestId: "session",
				now,
				principal,
				bundle: {
					memories: [
						{
							id: "session-memory",
							content: "session secret",
							agent_id: "alice",
							visibility: "private",
							type: null,
							source_id: "session-key",
							session_key: "session-key",
						},
					],
					entities: [],
					relations: [],
				},
			}),
		).toMatchObject({ memoriesImported: 1 });
		expect(handle.connection().query("SELECT compartment_id FROM memories WHERE id='session-memory'").get()).toEqual({
			compartment_id: expect.any(Number),
		});
		expect(
			handle.connection().query("SELECT count(*) n FROM memories_fts WHERE memories_fts MATCH 'secret'").get(),
		).toEqual({ n: 0 });
	});
	test("bundle denial is atomic for cross-agent relations", () => {
		const handle = owner();
		expect(() =>
			restoreBundle(handle, {
				requestId: "mixed",
				now,
				principal,
				bundle: {
					memories: [{ id: "memory", content: "valid", agent_id: "alice", visibility: "private", type: null }],
					entities: [
						{ id: "a", name: "A", agent_id: "alice" },
						{ id: "b", name: "B", agent_id: "bob" },
					],
					relations: [{ id: "r", source_entity_id: "a", target_entity_id: "b" }],
				},
			}),
		).toThrow("scope");
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
		expect(handle.connection().query("SELECT count(*) n FROM entities").get()).toEqual({ n: 0 });
	});
	test("chunk boundaries reject invalid identity, dates, hashes and oversize without writes", () => {
		const handle = owner();
		for (const override of [
			{ agentId: " " },
			{ authorUserId: "" },
			{ date: "2026-02-30" },
			{ sourceHash: "no" },
			{ file: "../2026-12-11.md" },
			{ text: "x".repeat(65537) },
		]) {
			expect(() =>
				maintenanceCall(handle, "offline.importLogChunk", { ...chunk(crypto.randomUUID()), ...override }),
			).toThrow();
		}
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
	});
});
test("log migration preserves chunk error continuation and durable dedup", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-log-runner-"));
	const handle = open(":memory:", { networkFilesystem: false, now: "2026-12-12T00:00:00.000Z" });
	const host: OfflineCoreHost = {
		mode: "offline",
		epoch: handle.epoch,
		call: async (op, payload) => maintenanceCall(handle, op, payload),
		initialize: async (now) => handle.connection().migrate({ now }),
		close: async () => handle.close(),
	};
	try {
		mkdirSync(join(root, "memory"));
		writeFileSync(join(root, "memory", "2026-12-11.md"), `${"a".repeat(2048)}\n\nrejected chunk`);
		writeFileSync(join(root, "memory", "2026-12-10.md"), " ");
		writeFileSync(join(root, "memory", "invalid.md"), "invalid file");
		handle
			.connection()
			.exec(
				"CREATE TRIGGER reject_log BEFORE INSERT ON memories WHEN NEW.content='rejected chunk' BEGIN SELECT RAISE(ABORT,'chunk rejected'); END",
			);
		const identity = {
			agentId: "alice",
			authorUserId: "source-author",
			principal: { kind: "workspaceMaintenance" as const, operatorId: "setup", local: true },
		};
		const first = await importMemoryLogs(root, host, identity);
		expect(first).toMatchObject({ imported: 1, skipped: 2 });
		expect(first.errors).toHaveLength(2);
		expect(first.errors.some((error) => error.includes("chunk rejected"))).toBe(true);
		const retry = await importMemoryLogs(root, host, identity);
		expect(retry).toMatchObject({ imported: 0, skipped: 3 });
		expect(retry.errors).toHaveLength(2);
		expect(handle.connection().query("SELECT count(*) n FROM memory_history").get()).toEqual({ n: 1 });
	} finally {
		await host.close();
		rmSync(root, { recursive: true, force: true });
	}
});
