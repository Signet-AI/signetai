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

test("requires exact evidence for every head support and denies another agent's pass", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO memories(id,agent_id,memory_kind,type,visibility,content,created_at,updated_at)
			VALUES ('memo','default','episodic','fact','private','Meeting is Tuesday.',?,?)`).run(now, now);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key) VALUES('pass','default','incremental-content','running','default')",
		);
		function commit(id: string, quote: string | undefined, agentId = "default") {
			return handle.call(
				"head.commit",
				{
					...header(id, agentId),
					operation: {
						op: "head.commit",
						input: {
							input: {
								passId: "pass",
								entries: [
									{
										entryId: "meeting",
										text: "Meeting is Tuesday.",
										support: [
											{ source_ref: "memory:memo", quote: "Meeting" },
											{ source_ref: "memory:memo", ...(quote === undefined ? {} : { quote }) },
										],
									},
								],
							},
						},
					},
				},
				id,
			);
		}
		function read(agentId: string) {
			return domainCall(handle, "head.read", {
				reader: { principal: { kind: "local" }, requestedReach: { kind: "own", agentId }, now, projects: null },
				target: scope(agentId),
				input: { passId: "pass" },
			});
		}
		const revisions = () => db.prepare("SELECT agent_id, revision, content FROM memory_head_revisions").all();
		expect(() => commit("missing", undefined)).toThrow();
		for (const [id, quote] of [
			["inexact", "meeting"],
			["empty", "   "],
			["fabricated", "Wednesday"],
		] as const) {
			expect(commit(id, quote)).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		}
		expect(() => read("other")).toThrow(expect.objectContaining({ code: "agent_not_permitted" }));
		expect(() => commit("foreign", "Tuesday", "other")).toThrow(
			expect.objectContaining({ code: "agent_not_permitted" }),
		);
		expect(revisions()).toEqual([]);
		const committed = commit("valid", "  Tuesday  ");
		expect(committed).toMatchObject({ ok: true, code: "COMMITTED", revision: 1 });
		expect(commit("valid", "  Tuesday  ")).toEqual(committed);
		expect(read("default")).toMatchObject({
			revision: 1,
			status: "current",
			content: "- Meeting is Tuesday.",
			tokens: 5,
			committedEntries: [{ entryId: "meeting", support: [{ quote: "Meeting" }, { quote: "  Tuesday  " }] }],
		});
		const inspect = (agentId: string) =>
			domainCall(handle, "head.inspect", {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "own", agentId: "default" },
					now,
					projects: null,
				},
				target: scope(agentId),
				input: { content: "" },
			});
		expect(inspect("default")).toEqual({ generated: true, status: "current", content: "- Meeting is Tuesday." });
		expect(() => inspect("other")).toThrow(expect.objectContaining({ code: "agent_not_permitted" }));
		expect(revisions()).toEqual([{ agent_id: "default", revision: 1, content: "- Meeting is Tuesday." }]);
	} finally {
		handle.close();
	}
});

test("head support matches rendered transcript evidence, not excluded records or raw credentials", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const transcript = [
			{ role: "user", content: "Visible evidence" },
			{ type: "tool_result", content: "Excluded evidence" },
			{ role: "assistant", content: "token=syntheticExample12345" },
		]
			.map((record) => JSON.stringify(record))
			.join("\n");
		db.prepare(`INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at,completed_at)
			VALUES ('session',?,'default',?,?,?)`).run(transcript, now, now, now);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key) VALUES('pass','default','incremental-content','running','default')",
		);
		const commit = (id: string, quote: string) =>
			domainCall(handle, "head.commit", {
				...header(id),
				input: {
					input: {
						passId: "pass",
						entries: [
							{
								entryId: "visible",
								text: "Visible evidence",
								support: [{ source_ref: "transcript:session", quote }],
							},
						],
					},
				},
			});
		expect(commit("hidden", "Excluded evidence")).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		expect(commit("raw", "syntheticExample12345")).toMatchObject({ ok: false, code: "INVALID_PROVENANCE" });
		expect(commit("rendered", "User: Visible evidence\nAssistant: token=[redacted credential]")).toMatchObject({
			ok: true,
			revision: 1,
		});
	} finally {
		handle.close();
	}
});

test("head provenance preserves exact UTF-16 units in rendered transcript quotes", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const transcript = JSON.stringify({ role: "user", content: "cut emoji \ud83d end" });
		db.prepare(`INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at,completed_at)
			VALUES ('cut',?,'default',?,?,?)`).run(transcript, now, now, now);
		db.exec(`INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key)
			VALUES('pass','default','incremental-content','running','default')`);
		const quote = "User: cut emoji \ud83d end";
		const commit = (requestId: string, text: string) =>
			domainCall(handle, "head.commit", {
				...header(requestId),
				input: {
					input: {
						passId: "pass",
						entries: [{ entryId: "cut", text: "Cut emoji", support: [{ source_ref: "transcript:cut", quote: text }] }],
					},
				},
			});
		expect(commit("replacement", quote.replace("\ud83d", "\ufffd"))).toMatchObject({
			ok: false,
			code: "INVALID_PROVENANCE",
		});
		expect(commit("different-surrogate", quote.replace("\ud83d", "\ud83e"))).toMatchObject({
			ok: false,
			code: "INVALID_PROVENANCE",
		});
		expect(commit("exact", quote)).toMatchObject({ ok: true, code: "COMMITTED", revision: 1 });
		expect(db.prepare("SELECT provenance_json FROM memory_head_revision_entries").get()).toEqual({
			provenance_json: JSON.stringify([{ source_ref: "transcript:cut", quote }]),
		});
		const current = domainCall(handle, "head.read", {
			reader: {
				principal: { kind: "local" },
				requestedReach: { kind: "own", agentId: "default" },
				now,
				projects: null,
			},
			target: scope("default"),
			input: { passId: "pass" },
		});
		expect(current).toMatchObject({ committedEntries: [{ support: [{ source_ref: "transcript:cut", quote }] }] });
	} finally {
		handle.close();
	}
});

test("Dreaming head finalization rejects invalid evidence atomically and records its native result", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const transcript = JSON.stringify({ role: "user", content: "Meeting is Tuesday \ud83d." });
		const quote = "User: Meeting is Tuesday \ud83d.";
		db.prepare(`INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at,completed_at)
			VALUES ('cut',?,'default',?,?,?)`).run(transcript, now, now, now);
		db.exec(`INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key,runbook_json)
			VALUES('pass','default','incremental-content','running','default','{"existing":true}')`);
		const finalize = (quote: string) =>
			domainParentCall(db, "head.finalizeDreaming", header("finalize"), {
				head: {
					passId: "pass",
					entries: [{ entryId: "meeting", text: "Tuesday", support: [{ source_ref: "transcript:cut", quote }] }],
				},
				threads: [],
			});
		const state = () => db.prepare("SELECT status,runbook_json FROM dreaming_passes WHERE id='pass'").get();
		const before = state();
		expect(() =>
			db
				.transaction(() => {
					db.exec("UPDATE dreaming_passes SET runbook_json='{}' WHERE id='pass'");
					finalize("Wednesday");
				})
				.immediate(),
		).toThrow("INVALID_PROVENANCE");
		expect(state()).toEqual(before);
		const result = db.transaction(() => finalize(quote)).immediate();
		expect(result).not.toHaveProperty("committedEntries");
		expect(result).toMatchObject({
			revision: 1,
			status: "current",
			content: "- Tuesday",
		});
		expect(state()).toMatchObject({ status: "running", runbook_json: expect.stringContaining('"code":"COMMITTED"') });
		expect(db.prepare("SELECT provenance_json FROM memory_head_revision_entries").get()).toEqual({
			provenance_json: JSON.stringify([{ source_ref: "transcript:cut", quote }]),
		});
		expect(
			db.prepare("SELECT json_extract(runbook_json,'$.existing') AS kept FROM dreaming_passes WHERE id='pass'").get(),
		).toEqual({ kept: 1 });
	} finally {
		handle.close();
	}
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
