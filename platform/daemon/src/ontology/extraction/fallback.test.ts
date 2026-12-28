import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Connection, type CoreHandle, type DomainTarget, domainCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const workspace: DomainTarget = { kind: "workspace" };

describe("legacy extraction retirement", () => {
	let handle: CoreHandle;
	let db: Connection;

	beforeEach(() => {
		handle = open(":memory:", { networkFilesystem: false, now });
		db = handle.connection();
	});

	afterEach(() => handle.close());

	function retire(requestId: string, cursor: string | null, target = workspace) {
		return domainCall(handle, "memory.retireLegacyExtraction", {
			requestId,
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target,
			input: { page: { cursor, limit: 3 } },
		});
	}

	it("terminalizes every unfinished retired extraction job in pages without creating replacement work", () => {
		const memory = db.prepare(
			`INSERT INTO memories (id,content,agent_id,visibility,type,created_at,updated_at,extraction_status,memory_kind,source_type,is_deleted)
			 VALUES (?,?,'other','global','fact',?,?,?,?,?,?)`,
		);
		const job = db.prepare(
			`INSERT INTO memory_jobs (id,memory_id,job_type,status,created_at,updated_at) VALUES (?,?,'extract',?,?,?)`,
		);
		function seed(
			id: string,
			jobId: string,
			status: string,
			kind: string | null = null,
			source: string | null = null,
			deleted = 0,
		) {
			memory.run(id, id, now, now, status === "failed" ? "failed" : "queued", kind, source, deleted);
			job.run(jobId, id, status, now, now);
		}
		seed("pending-memory", "pending-job", "pending", "episodic", "manual");
		seed("leased-memory", "leased-job", "leased", "episodic");
		seed("failed-memory", "failed-job", "failed");
		seed("summary-projection", "summary-job", "pending");
		seed("deleted-memory", "deleted-job", "pending", "episodic", null, 1);
		for (const source of ["aggregate-recall", "session_end", "checkpoint", "extract"]) {
			seed(`derived-${source}`, `derived-${source}-job`, "pending", null, source);
		}
		const wrongTarget = {
			kind: "agent",
			scope: { agentId: "unrelated", project: null, compartmentId: null, sessionKey: null },
		} satisfies DomainTarget;
		expect(retire("wrong", null, wrongTarget)).toEqual({ changed: 0, cursor: null, complete: true });
		const first = retire("first", null);
		expect(first).toEqual({ changed: 3, cursor: "derived-checkpoint-job", complete: false });
		expect(retire("first", null)).toEqual(first);
		const second = retire("second", first.cursor);
		expect(second).toEqual({ changed: 3, cursor: "leased-job", complete: false });
		const last = retire("last", second.cursor);
		expect(last).toEqual({ changed: 2, cursor: null, complete: true });
		expect(first.changed + second.changed + last.changed).toBe(8);

		const jobs = db.prepare("SELECT id, status FROM memory_jobs ORDER BY id").all();
		expect(jobs).toEqual([
			{ id: "deleted-job", status: "dead" },
			{ id: "derived-aggregate-recall-job", status: "dead" },
			{ id: "derived-checkpoint-job", status: "dead" },
			{ id: "derived-extract-job", status: "dead" },
			{ id: "derived-session_end-job", status: "dead" },
			{ id: "failed-job", status: "failed" },
			{ id: "leased-job", status: "dead" },
			{ id: "pending-job", status: "dead" },
			{ id: "summary-job", status: "dead" },
		]);
		expect(db.prepare("SELECT extraction_status FROM memories WHERE id = ?").get("pending-memory")).toEqual({
			extraction_status: "retired",
		});
		expect(db.prepare("SELECT extraction_status FROM memories WHERE id = ?").get("leased-memory")).toEqual({
			extraction_status: "retired",
		});
		expect(db.prepare("SELECT memory_kind FROM memories WHERE id = ?").get("pending-memory")).toEqual({
			memory_kind: "episodic",
		});
		expect(db.prepare("SELECT memory_kind FROM memories WHERE id = ?").get("leased-memory")).toEqual({
			memory_kind: "episodic",
		});
		expect(db.prepare("SELECT memory_kind FROM memories WHERE id = ?").get("deleted-memory")).toEqual({
			memory_kind: "episodic",
		});
		expect(db.prepare("SELECT memory_kind FROM memories WHERE id = ?").get("summary-projection")).toEqual({
			memory_kind: null,
		});
		for (const sourceType of ["aggregate-recall", "session_end", "checkpoint", "extract"]) {
			expect(
				db.prepare("SELECT memory_kind, extraction_status FROM memories WHERE id = ?").get(`derived-${sourceType}`),
			).toEqual({
				memory_kind: null,
				extraction_status: "retired",
			});
		}
	});
});
