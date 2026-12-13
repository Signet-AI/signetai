import { describe, expect, it } from "bun:test";
import { maintenanceCall, open } from "@signet/core-binding";
import { workspaceInspectionSummary } from "./status-summary.js";

function summary(columns: string, rows: string) {
	const core = open(":memory:", { networkFilesystem: false, repair: true, now: new Date().toISOString() });
	try {
		if (columns) core.connection().exec(`CREATE TABLE memories(${columns});${rows}`);
		return workspaceInspectionSummary(
			maintenanceCall(core, "offline.inspect", {
				scope: {
					kind: "workspaceBackup",
					principal: { kind: "workspaceMaintenance", operatorId: "status-test", local: true },
				},
				includeMemoryCount: true,
				diagnosticAgentId: "agent-a",
			}),
		);
	} finally {
		core.close();
	}
}

describe("native workspace inspection summary", () => {
	it("scopes by agent and excludes soft-deleted rows on the core schema", () => {
		expect(
			summary(
				"id,content,category,confidence,source_id,vector_clock,agent_id,is_deleted",
				"INSERT INTO memories(id,agent_id,is_deleted) VALUES('a','agent-a',0),('b','agent-b',0),('deleted','agent-a',1)",
			),
		).toEqual({ schema: "core", memoryCount: 1 });
	});
	it("counts unscoped on a legacy python schema so the summary still reports", () => {
		expect(summary("id,content,who,why,created_at", "INSERT INTO memories(id) VALUES('a'),('b')")).toEqual({
			schema: "python",
			memoryCount: 2,
		});
	});
	it("counts unscoped on a legacy cli-v1 schema", () => {
		expect(summary("id,content,source,accessed_at", "INSERT INTO memories(id) VALUES('a')")).toEqual({
			schema: "cli-v1",
			memoryCount: 1,
		});
	});
	it("filters by agent without an is_deleted clause when only agent scoping exists", () => {
		expect(
			summary(
				"id,content,category,confidence,source_id,vector_clock,agent_id",
				"INSERT INTO memories(id,agent_id) VALUES('a','agent-a'),('b','agent-b')",
			),
		).toEqual({ schema: "core", memoryCount: 1 });
	});
	it("throws when the memories table is absent", () => {
		expect(() => summary("", "")).toThrow("memories table");
	});
});
