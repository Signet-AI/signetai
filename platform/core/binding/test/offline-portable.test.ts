import { afterEach, describe, expect, test } from "bun:test";
import { open, maintenanceCall, type CoreHandle, type MaintenancePrincipal } from "../index.ts";

const now = "2026-12-12T00:00:00.000Z";
const principal: MaintenancePrincipal = { kind: "workspaceMaintenance", operatorId: "portable-test", local: true };
const handles: CoreHandle[] = [];
function owner(): CoreHandle {
	const handle = open(":memory:", { networkFilesystem: false, now });
	handles.push(handle);
	return handle;
}
afterEach(() => {
	for (const handle of handles.splice(0)) handle.close();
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
	test("log imports commit memory and history once, including after receipt expiry", () => {
		const handle = owner();
		const request = chunk("first");
		const result = maintenanceCall(handle, "offline.importLogChunk", request);
		expect(result).toMatchObject({ imported: true, skipped: false });
		expect(maintenanceCall(handle, "offline.importLogChunk", request)).toEqual(result);
		expect(() => maintenanceCall(handle, "offline.importLogChunk", { ...request, text: "changed" })).toThrow();
		const duplicate = maintenanceCall(handle, "offline.importLogChunk", {
			...chunk("later"),
			now: "2026-12-12T02:00:00.000Z",
		});
		expect(duplicate).toEqual({ imported: false, skipped: true, memoryId: result.memoryId });
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 1 });
		expect(handle.connection().query("SELECT count(*) n FROM memory_history").get()).toEqual({ n: 1 });
		expect(
			handle.connection().query("SELECT agent_id,author_user_id,source_id,visibility FROM memories").get(),
		).toEqual({ agent_id: "alice", author_user_id: "author", source_id: "2026-12-11.md", visibility: "private" });
	});
	test("a history failure rolls back memory, compartment writes and receipt", () => {
		const handle = owner();
		handle
			.connection()
			.exec(
				"CREATE TRIGGER fail_history BEFORE INSERT ON memory_history BEGIN SELECT RAISE(ABORT,'history failed'); END",
			);
		expect(() => maintenanceCall(handle, "offline.importLogChunk", chunk("failed"))).toThrow("history failed");
		expect(handle.connection().query("SELECT count(*) n FROM memories").get()).toEqual({ n: 0 });
		expect(
			handle.connection().query("SELECT count(*) n FROM core_request_results WHERE request_id='failed'").get(),
		).toEqual({ n: 0 });
	});
	test("bundle denial is atomic for cross-agent relations", () => {
		const handle = owner();
		expect(() =>
			maintenanceCall(handle, "offline.importBundle", {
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
