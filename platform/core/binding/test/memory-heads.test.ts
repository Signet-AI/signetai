import { expect, test } from "bun:test";
import { type DomainWriteHeader, domainCall, domainParentCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const scope = (agentId: string) => ({ agentId, project: null, compartmentId: null, sessionKey: null });
const header = (requestId: string, agentId = "default"): DomainWriteHeader => ({
	requestId,
	now,
	deadlineMs: 5000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope: scope(agentId) },
});

test("thread publication derives scope from its live summary and rolls back with the parent", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO session_summaries(id, agent_id, kind, content, project, session_key, source_type, source_ref, harness, earliest_at, latest_at, created_at)
			VALUES ('node','default','session','first sample','project','session','compaction','session','codex',?,?,?)`).run(
			now,
			now,
			now,
		);
		const node = { kind: "summary", id: "node" } as const;
		const upsert = (agent = "default", latestAt = now, summary = "first sample") =>
			domainParentCall(db, "head.upsertThread", header("thread", agent), {
				threadKey: "project:project|source:session|harness:codex",
				label: "project:project#source:session#harness:codex",
				node,
				summary,
				latestAt,
				authorUserId: null,
			});
		const rows = () =>
			db.prepare("SELECT agent_id, node_id, project, session_key, source_type, sample FROM memory_thread_heads").all();
		expect(() =>
			db
				.transaction(() => {
					expect(upsert()).toEqual({ changed: 1 });
					throw new Error("abort parent");
				})
				.immediate(),
		).toThrow("abort parent");
		expect(rows()).toEqual([]);
		expect(() => db.transaction(() => upsert("other")).immediate()).toThrow();
		expect(db.transaction(() => upsert("default", now, "unproven sample")).immediate()).toEqual({ changed: 1 });
		expect(db.transaction(() => upsert("default", "2026-12-26T00:00:00.000Z", "old sample")).immediate()).toEqual({
			changed: 0,
		});
		expect(rows()).toEqual([
			{
				agent_id: "default",
				node_id: "node",
				project: "project",
				session_key: "session",
				source_type: "compaction",
				sample: "first sample",
			},
		]);
		expect(db.transaction(() => domainParentCall(db, "head.unlinkThread", header("unlink"), node)).immediate()).toEqual(
			{ changed: 1 },
		);
		expect(rows()).toEqual([]);
	} finally {
		handle.close();
	}
});

test("publication accepts only a current public revision and a matching receipt", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO memory_md_heads(agent_id,revision,revision_id,content,content_hash,updated_at,is_current)
			VALUES ('default',1,'fixture','- current','current-hash',?,1)`).run(now);
		db.prepare(`INSERT INTO memory_head_publications(agent_id,revision,revision_id,status,created_at)
			VALUES ('default',1,'fixture','pending',?)`).run(now);
		const read = (agentId: string, revision: number | null = null, reach = agentId) =>
			domainCall(handle, "head.publicationPlan", {
				reader: { principal: { kind: "local" }, requestedReach: { kind: "own", agentId: reach }, now, projects: null },
				target: scope(agentId),
				input: { revision },
			});
		const ack = (requestId: string, contentHash: string) =>
			domainCall(handle, "head.ackPublication", {
				...header(requestId),
				input: { revision: 1, contentHash },
			});
		expect(read("default", 2)).toBeNull();
		expect(() => read("default", 1, "other")).toThrow(expect.objectContaining({ code: "agent_not_permitted" }));
		const current = { agentId: "default", revision: 1, content: "- current", hash: "current-hash" };
		expect(read("default")).toEqual(current);
		expect(() => ack("wrong", "wrong-hash")).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(ack("acked", "current-hash")).toEqual({ changed: 1 });
		expect(ack("acked", "current-hash")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT status, completed_at FROM memory_head_publications").get()).toEqual({
			status: "completed",
			completed_at: now,
		});
		expect(read("default")).toBeNull();
		expect(read("default", 1)).toEqual(current);
		db.exec("UPDATE memory_md_heads SET revision=2,is_current=0 WHERE agent_id='default'");
		expect(read("default", 1)).toBeNull();
		expect(() => ack("acked", "current-hash")).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
	} finally {
		handle.close();
	}
});
