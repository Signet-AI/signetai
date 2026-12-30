import { expect, test } from "bun:test";
import {
	type DomainActor,
	type DomainWriteHeader,
	type ReaderInput,
	domainCall,
	domainParentCall,
	open,
} from "@signet/core-binding";

test("compaction persists one scoped summary and replays without rewriting it", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		for (const agent of ["writer", "neighbor"]) {
			db.prepare(
				"INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at) VALUES('shared',?,'alpha','test','transcript',?,?)",
			).run(agent, now, now);
		}
		const commit = (agent: string, project = "alpha", summary = "Committed compaction evidence.") =>
			domainCall(handle, "memory.commitCompaction", {
				...header(agent, project, "shared"),
				requestId: `compact-${agent}`,
				input: {
					input: {
						summaryId: `${agent}-summary`,
						summary,
						harness: "test",
						author: { credential: "local", userId: null },
					},
				},
			});
		expect(() => commit("writer", "beta")).toThrow("scope");
		expect(commit("writer")).toBe(true);
		expect(commit("writer")).toBe(true);
		expect(() => commit("writer", "alpha", "Changed body.")).toThrow("request id");
		db.exec(
			"INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','shared','alpha','2026-12-27T00:00:00.000Z',1,'memories')",
		);
		expect(() => commit("writer")).toThrow("AUTHORITY_CHANGED");
		db.exec("DELETE FROM session_transcript_deletions WHERE agent_id='writer' AND session_key='shared'");
		expect(commit("neighbor")).toBe(true);
		expect(
			db
				.prepare(
					"SELECT action, target_id FROM audit_events WHERE target_id IN ('neighbor-summary','writer-summary') ORDER BY target_id",
				)
				.all(),
		).toEqual([
			{ action: "summary.created", target_id: "neighbor-summary" },
			{ action: "summary.created", target_id: "writer-summary" },
		]);
		expect(db.prepare("SELECT agent_id,session_key FROM session_summaries ORDER BY agent_id").all()).toEqual([
			{ agent_id: "neighbor", session_key: "shared" },
			{ agent_id: "writer", session_key: "shared" },
		]);
		expect(db.prepare("SELECT agent_id FROM memory_thread_heads ORDER BY agent_id").all()).toEqual([
			{ agent_id: "neighbor" },
			{ agent_id: "writer" },
		]);
		expect(db.prepare("SELECT count(*) AS n FROM evidence_citations WHERE evidence_kind='summary'").get()).toEqual({
			n: 2,
		});
		const node = db.prepare("SELECT id FROM session_summaries WHERE agent_id='writer'").get<{ id: string }>();
		if (!node) throw new Error("Missing summary witness");
		for (const agent of ["writer", "neighbor"]) {
			const id = `${agent}-archived-summary`;
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,cold_source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,?,?,?,?,?,?,'fixture','{}',1)",
			).run(id, id, "archived summary", agent, "alpha", node.id, now, now);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)",
			).run(id, id, now, agent);
		}
		const purge = (agent: string) =>
			db
				.transaction(() =>
					domainParentCall(db, "lineage.purgeSummary", header(agent, "alpha", "shared"), { summaryId: node.id }),
				)
				.immediate();
		expect(() => purge("neighbor")).toThrow("not_found");
		expect(purge("writer")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT agent_id FROM memories_cold").all()).toEqual([{ agent_id: "neighbor" }]);
		expect(db.prepare("SELECT agent_id FROM memory_history WHERE memory_id LIKE '%-archived-summary'").all()).toEqual([
			{ agent_id: "neighbor" },
		]);
		expect(db.prepare("SELECT agent_id FROM memory_thread_heads").all()).toEqual([{ agent_id: "neighbor" }]);
		expect(db.prepare("SELECT agent_id FROM memories ORDER BY agent_id").all()).toEqual([
			{ agent_id: "neighbor" },
			{ agent_id: "writer" },
		]);
		expect(db.prepare("SELECT stale_at FROM memories WHERE id='writer-summary'").get()).toEqual({ stale_at: now });
	} finally {
		handle.close();
	}
});

const now = "2026-12-27T00:00:00.000Z";
const header = (
	agentId: string,
	project: string | null = "alpha",
	sessionKey: string | null = null,
): DomainWriteHeader => ({
	requestId: "lineage-parent",
	now,
	deadlineMs: 5000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope: { agentId, project, compartmentId: null, sessionKey } },
});

test.each([
	["project omitted", "alpha", false],
	["forgotten", null, true],
	["superseded", null, false],
])("feedback accepts a recorded rating: %s", (label, project, forgotten) => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('shared','writer',?,'codex','evidence',?,?)`).run(project, now, now);
		const insert = db.prepare(`INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at)
			VALUES (?,'writer',?,?,'fact',?,?)`);
		for (const id of ["hit", "replacement"]) insert.run(id, project, id, now, now);
		expect(
			domainCall(handle, "lineage.trackFts", {
				...header("writer", project, "shared"),
				requestId: "hits",
				input: { memoryIds: ["hit"] },
			}),
		).toEqual({ changed: 1 });
		if (forgotten) db.exec("UPDATE memories SET is_deleted=1 WHERE id='hit'");
		if (label === "superseded") db.exec("UPDATE memories SET superseded_by='replacement' WHERE id='hit'");
		expect(
			domainCall(handle, "lineage.sessionFeedback", {
				...header("writer", null, "shared"),
				requestId: "rating",
				input: { feedback: { hit: 1, replacement: 1 } },
			}),
		).toEqual({ changed: 1 });
		expect(db.prepare("SELECT memory_id,agent_feedback_count FROM session_memories").all()).toEqual([
			{ memory_id: "hit", agent_feedback_count: 1 },
		]);
	} finally {
		handle.close();
	}
});

test("project token records and rates only its project before transcript capture", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at) VALUES
			('hit','writer','alpha','target','fact','now','now'),
			('foreign','writer','beta','other project','fact','now','now'),
			('projectless','writer',NULL,'no project','fact','now','now'),
			('peer','neighbor','alpha','other agent','fact','now','now');`);
		const request = { ...header("writer", "alpha", "shared"), actor: legacy("agent", ["recall"], ["alpha"]) };
		const ids = ["hit", "foreign", "projectless", "peer"];
		const candidates = ids.map((id) => ({ id, source: "effective", effScore: 0.5 }) as const);
		const reader = reading(request.actor, ["alpha"]);
		expect(
			domainCall(handle, "lineage.recordSessionCandidates", {
				...request,
				requestId: "candidates",
				input: { candidates, injectedIds: ids, reader },
			}),
		).toEqual({ changed: 1 });
		expect(
			domainCall(handle, "lineage.trackFts", {
				...request,
				requestId: "hits",
				input: { memoryIds: ids, reader },
			}),
		).toEqual({ changed: 1 });
		expect(
			domainCall(handle, "lineage.sessionFeedback", {
				...request,
				requestId: "rating",
				input: { feedback: { hit: 1, foreign: 1, peer: 1, projectless: 1 }, reader },
			}),
		).toEqual({ changed: 1 });
		expect(db.prepare("SELECT memory_id,fts_hit_count,agent_feedback_count FROM session_memories").all()).toEqual([
			{ memory_id: "hit", fts_hit_count: 1, agent_feedback_count: 1 },
		]);
		db.prepare(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('shared','writer','beta','codex','foreign evidence',?,?)`).run(now, now);
		expect(() =>
			domainCall(handle, "lineage.trackFts", {
				...request,
				requestId: "foreign-hits",
				input: { memoryIds: ids, reader },
			}),
		).toThrow("AUTHORITY_CHANGED");
	} finally {
		handle.close();
	}
});

test.each([null, "alpha"])(
	"a project-listed key records and rates projectless memories in session project %p",
	(project) => {
		const handle = open(":memory:", { networkFilesystem: false, now });
		try {
			const db = handle.connection();
			const actor = listedKey(db, "agent", ["recall"]);
			db.exec(`INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at) VALUES
			('listed','writer','alpha','target','fact','now','now'),
			('projectless','writer',NULL,'no project','fact','now','now'),
			('foreign','writer','beta','other project','fact','now','now'),
			('peer','neighbor',NULL,'other agent','fact','now','now');`);
			db.prepare(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('shared','writer',?,'codex','evidence',?,?)`).run(project, now, now);
			const request = { ...header("writer", project, "shared"), actor };
			const reader = reading(actor, null);
			const ids = ["listed", "projectless", "foreign", "peer"];
			const candidates = ids.map((id) => ({ id, source: "effective", effScore: 0.5 }) as const);
			expect(
				domainCall(handle, "lineage.recordSessionCandidates", {
					...request,
					requestId: "candidates",
					input: { candidates, injectedIds: ids, reader },
				}),
			).toEqual({ changed: 2 });
			const feedback = Object.fromEntries(ids.map((id) => [id, 1]));
			expect(
				domainCall(handle, "lineage.sessionFeedback", { ...request, requestId: "rating", input: { feedback, reader } }),
			).toEqual({ changed: 2 });
			expect(db.prepare("SELECT memory_id FROM session_memories ORDER BY memory_id").all()).toEqual([
				{ memory_id: "listed" },
				{ memory_id: "projectless" },
			]);
		} finally {
			handle.close();
		}
	},
);

test("an unrestricted session records and rates across a project change", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('shared','writer','alpha','codex','evidence',?,?)`).run(now, now);
		db.exec(`INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at) VALUES
			('alpha-note','writer','alpha','first project','fact','now','now'),
			('beta-note','writer','beta','second project','fact','now','now'),
			('peer','neighbor','beta','other agent','fact','now','now');`);
		const request = header("writer", "beta", "shared");
		const ids = ["alpha-note", "beta-note", "peer"];
		expect(
			domainCall(handle, "lineage.recordSessionCandidates", {
				...request,
				requestId: "candidates",
				input: {
					candidates: ids.map((id) => ({ id, source: "effective", effScore: 0.5 }) as const),
					injectedIds: ids,
				},
			}),
		).toEqual({ changed: 2 });
		expect(
			domainCall(handle, "lineage.trackFts", { ...request, requestId: "hits", input: { memoryIds: ids } }),
		).toEqual({ changed: 2 });
		expect(
			domainCall(handle, "lineage.sessionFeedback", {
				...request,
				requestId: "rating",
				input: { feedback: { "alpha-note": 1, "beta-note": 1, peer: 1 } },
			}),
		).toEqual({ changed: 2 });
	} finally {
		handle.close();
	}
});

test("legacy token rates recorded private memories without author matching", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO memories(id,agent_id,project,content,type,visibility,author_user_id,created_at,updated_at) VALUES
			('hit','writer','alpha','private note','fact','private',NULL,'now','now'),
			('attributed','writer','alpha','attributed note','fact','private','actor-u1','now','now'),
			('peer','neighbor','alpha','other agent','fact','private',NULL,'now','now');`);
		const request = { ...header("writer", "alpha", "shared"), actor: legacy("agent", ["recall"]) };
		const reader = reading(request.actor, null);
		expect(
			domainCall(handle, "lineage.trackFts", {
				...request,
				requestId: "hits",
				input: { memoryIds: ["hit", "attributed", "peer"], reader },
			}),
		).toEqual({ changed: 2 });
		const input = { feedback: { hit: 1, attributed: 0.5, peer: 1 }, reader };
		expect(domainCall(handle, "lineage.sessionFeedback", { ...request, requestId: "rating", input })).toEqual({
			changed: 2,
		});
		expect(
			[...db.transaction(() => domainParentCall(db, "lineage.sessionFeedback", request, input)).immediate()].sort(),
		).toEqual(["attributed", "hit"]);
		expect(db.prepare("SELECT memory_id,agent_feedback_count FROM session_memories ORDER BY memory_id").all()).toEqual([
			{ memory_id: "attributed", agent_feedback_count: 2 },
			{ memory_id: "hit", agent_feedback_count: 2 },
		]);
	} finally {
		handle.close();
	}
});

test.each([
	[true, null],
	[false, null],
	[false, "beta"],
])(
	"hard deletion removes session compaction (transcript first: %s, project: %s)",
	(transcriptFirst, transcriptProject) => {
		const handle = open(":memory:", { networkFilesystem: false, now });
		try {
			const db = handle.connection();
			const storeTranscript = () =>
				db
					.prepare(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('shared','writer',?,'codex','evidence',?,?)`)
					.run(transcriptProject, now, now);
			if (transcriptFirst) storeTranscript();
			const summary = "Project summary for a projectless transcript.";
			const commit = (agent: string) =>
				domainCall(handle, "memory.commitCompaction", {
					...header(agent, "alpha", "shared"),
					requestId: `compaction-${agent}`,
					input: {
						input: {
							summaryId: `${agent}-summary`,
							summary,
							harness: "codex",
							author: { credential: "local", userId: null },
						},
					},
				});
			expect(commit("writer")).toBe(true);
			expect(commit("neighbor")).toBe(true);
			if (!transcriptFirst) storeTranscript();
			expect(db.prepare("SELECT agent_id,project,content FROM session_summaries ORDER BY agent_id").all()).toEqual([
				{ agent_id: "neighbor", project: "alpha", content: summary },
				{ agent_id: "writer", project: "alpha", content: summary },
			]);
			db.prepare(
				`INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','shared',?,'2026-12-27T00:00:00.000Z',1,'memories')`,
			).run(transcriptProject);
			db.exec(`INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','shared',1,'transcript','shared');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) SELECT agent_id,session_key,1,'summary',id FROM session_summaries WHERE agent_id='writer'`);
			const detach = (cleanup: boolean) =>
				db
					.transaction(() =>
						domainParentCall(db, "lineage.detachTranscript", header("writer", transcriptProject, "shared"), {
							sessionKey: "shared",
							generation: 1,
							changedBy: "fixture",
							cleanup,
							page: { limit: 64, cursor: null },
						}),
					)
					.immediate();
			expect(detach(false).complete).toBe(true);
			expect(detach(true).complete).toBe(true);
			for (const table of ["memories", "session_summaries", "memory_thread_heads"]) {
				expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
			}
		} finally {
			handle.close();
		}
	},
);

test("lineage invalidation stales only dependents in its exact scope", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const insert = db.prepare(
			"INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at) VALUES (?,?,?,?,'fact',?,?)",
		);
		for (const [id, agent, project] of [
			["premise", "writer", "alpha"],
			["dependent", "writer", "alpha"],
			["other-project", "writer", "beta"],
			["neighbor-copy", "neighbor", "alpha"],
		])
			insert.run(id, agent, project, id, now, now);
		for (const [id, agent] of [
			["dependent", "writer"],
			["other-project", "writer"],
			["neighbor-copy", "neighbor"],
		]) {
			db.prepare(
				"INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?,'memory','premise',?,?)",
			).run(id, agent, now);
		}
		const invalidate = (agent: string, project: string, requestId: string) =>
			domainCall(handle, "lineage.invalidate", {
				...header(agent, project),
				requestId,
				input: { evidence: { kind: "memory", id: "premise" } },
			});
		expect(invalidate("writer", "alpha", "invalidate-once")).toEqual({ changed: 1 });
		expect(invalidate("writer", "alpha", "invalidate-once")).toEqual({ changed: 1 });
		expect(() => invalidate("writer", "beta", "wrong-project")).toThrow("not_found");
		expect(() => invalidate("neighbor", "alpha", "wrong-agent")).toThrow("not_found");
		expect(db.prepare("SELECT id,stale_at FROM memories ORDER BY id").all()).toEqual([
			{ id: "dependent", stale_at: now },
			{ id: "neighbor-copy", stale_at: null },
			{ id: "other-project", stale_at: null },
			{ id: "premise", stale_at: null },
		]);
	} finally {
		handle.close();
	}
});

test("aggregate saves link admitted evidence and reject another agent's evidence", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO memories(id,type,content,agent_id,visibility,project,created_at,updated_at) VALUES ('aggregate-evidence','fact','Evidence','writer','global','alpha',?,?)",
		).run(now, now);
		const principal = { kind: "local" } as const;
		const save = (agentId: string, requestId: string, id: string) =>
			domainCall(handle, "memory.saveAggregate", {
				...header(agentId, "alpha"),
				requestId,
				input: {
					id,
					query: "Aggregate evidence query",
					key: "aggregate-key",
					contentHash: "aggregate-hash",
					normalizedContent: "an aggregate from evidence",
					input: { content: "An aggregate from evidence", memoryType: "semantic", visibility: "global" },
					sourceUses: [{ sourceKind: "memory", sourceId: "aggregate-evidence", sourcePath: null }],
					scope: { principal, now, requestedReach: { kind: "own", agentId }, projects: ["alpha"] },
					author: { userId: null, credential: "local" },
				},
			});
		const saved = save("writer", "aggregate-save", "aggregate-out");
		expect(saved).toMatchObject({ saved: true, deduplicated: false, memory: { id: "aggregate-out", version: 1 } });
		expect(save("writer", "aggregate-save", "aggregate-out")).toEqual(saved);
		expect(save("writer", "aggregate-dedupe", "aggregate-unused")).toMatchObject({
			saved: true,
			deduplicated: true,
			memory: { id: "aggregate-out" },
		});
		expect(() => save("neighbor", "aggregate-foreign", "aggregate-foreign")).toThrow("not_found");
		expect(db.prepare("SELECT agent_id, derived_memory_id, source_id FROM derived_memory_sources").all()).toEqual([
			{ agent_id: "writer", derived_memory_id: "aggregate-out", source_id: "aggregate-evidence" },
		]);
		expect(db.prepare("SELECT memory_id, hint FROM memory_hints").all()).toEqual([
			{ memory_id: "aggregate-out", hint: "Aggregate evidence query" },
		]);
		db.prepare("UPDATE memories SET stale_at=? WHERE id='aggregate-out'").run(now);
		expect(() => save("writer", "aggregate-save", "aggregate-out")).toThrow("AUTHORITY_CHANGED");
		expect(save("writer", "aggregate-refresh", "aggregate-unused")).toMatchObject({
			saved: true,
			refreshed: true,
			memory: { id: "aggregate-out", version: 2 },
		});
	} finally {
		handle.close();
	}
});

test("legacy aggregate recall retains its writer attribution and reuses a private saved answer", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO memories(id,type,content,agent_id,visibility,project,created_at,updated_at)
			VALUES ('claim-source','fact','Launch detail','writer','global','alpha',?,?)`).run(now, now);
		db.prepare(`INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at)
			VALUES ('rocket','Rocket','concept','writer',?,?)`).run(now, now);
		db.exec(`INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name)
			VALUES ('launch','rocket','writer','Launch','launch');
			INSERT INTO entity_attributes(id,aspect_id,agent_id,memory_id,kind,content,normalized_content)
			VALUES ('launch-claim','launch','writer','claim-source','fact','The launch is on Tuesday','the launch is on tuesday')`);
		const save = (requestId: string, userId: string | null, authorId = userId) => {
			const principal = {
				kind: "legacy",
				credential: { kind: "token", id: userId ?? "plain" },
				authorUserId: userId ?? undefined,
				role: "agent",
				permissions: ["recall", "remember"],
				boundAgentId: "writer",
				allowedProjects: null,
			} satisfies Extract<DomainActor, { kind: "principal" }>["principal"];
			return domainCall(handle, "memory.saveAggregate", {
				...header("writer", "alpha"),
				requestId,
				actor: { kind: "principal", principal },
				input: {
					id: requestId,
					query: "When is the launch?",
					key: "launch-answer",
					contentHash: "launch-answer-hash",
					normalizedContent: "the launch is on tuesday",
					input: { content: "The launch is on Tuesday", visibility: "private" },
					sourceUses: [{ sourceKind: "ontology_claim", sourceId: "launch-claim", sourcePath: null }],
					scope: { principal, now, requestedReach: { kind: "own", agentId: "writer" }, projects: ["alpha"] },
					author: { userId: authorId, credential: `token:${principal.credential.id}` },
				},
			});
		};
		expect(() => save("forged-author", "token-user", "someone-else")).toThrow("AUTHORITY_CHANGED");
		expect(save("first-answer", "token-user")).toMatchObject({
			saved: true,
			deduplicated: false,
			memory: { id: "first-answer" },
		});
		expect(save("retry-answer", null)).toMatchObject({
			saved: true,
			deduplicated: true,
			memory: { id: "first-answer" },
		});
		expect(
			db.prepare("SELECT author_user_id, visibility FROM memories WHERE source_type='aggregate-recall'").all(),
		).toEqual([{ author_user_id: "token-user", visibility: "private" }]);
	} finally {
		handle.close();
	}
});

test("session lineage preserves candidate rank and accumulates hits and feedback once per receipt", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at) VALUES ('shared','writer','alpha','codex','evidence',?,?)",
		).run(now, now);
		const insert = db.prepare(
			"INSERT INTO memories(id,agent_id,project,content,type,created_at,updated_at) VALUES (?,?,?,?,'fact',?,?)",
		);
		insert.run("hit", "writer", "alpha", "target", now, now);
		insert.run("peer", "neighbor", "alpha", "peer", now, now);
		const scope = header("writer", "alpha", "shared");
		const candidates = {
			candidates: [
				{ id: "hit", source: "ka_traversal_pinned", effScore: 0.5, finalScore: 0.75, pathJson: "[]" },
			] as const,
			injectedIds: ["hit"],
		};
		expect(
			domainCall(handle, "lineage.recordSessionCandidates", {
				...scope,
				requestId: "candidates",
				input: { ...candidates, candidates: [...candidates.candidates] },
			}),
		).toEqual({ changed: 1 });
		const fts = { ...scope, requestId: "hits", input: { memoryIds: ["hit", "hit", "peer"] } };
		expect(domainCall(handle, "lineage.trackFts", fts)).toEqual({ changed: 2 });
		expect(domainCall(handle, "lineage.trackFts", fts)).toEqual({ changed: 2 });
		const score = { ...scope, requestId: "score-1", input: { feedback: { hit: 0.5 } } };
		expect(domainCall(handle, "lineage.sessionFeedback", score)).toEqual({ changed: 1 });
		expect(domainCall(handle, "lineage.sessionFeedback", score)).toEqual({ changed: 1 });
		expect(
			domainCall(handle, "lineage.sessionFeedback", {
				...score,
				requestId: "score-2",
				input: { feedback: { hit: -0.5 } },
			}),
		).toEqual({ changed: 1 });
		expect(() =>
			domainCall(handle, "lineage.trackFts", {
				...header("writer", "beta", "shared"),
				actor: legacy("agent", ["recall"], ["beta"]),
				requestId: "foreign-project",
				input: { memoryIds: ["hit"] },
			}),
		).toThrow("AUTHORITY_CHANGED");
		expect(
			db
				.prepare(
					"SELECT agent_id,memory_id,source,rank,was_injected,final_score,fts_hit_count,agent_relevance_score,agent_feedback_count,path_json FROM session_memories",
				)
				.all(),
		).toEqual([
			{
				agent_id: "writer",
				memory_id: "hit",
				source: "ka_traversal_pinned",
				rank: 0,
				was_injected: 1,
				final_score: 0.75,
				fts_hit_count: 2,
				agent_relevance_score: 0,
				agent_feedback_count: 2,
				path_json: "[]",
			},
		]);
	} finally {
		handle.close();
	}
});

test("only the matching fenced agent purge can admit transcript erasure", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		for (const agent of ["writer", "neighbor"]) {
			db.prepare("INSERT INTO agents(id,created_at,updated_at) VALUES(?,?,?)").run(agent, now, now);
			db.prepare(
				"INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at) VALUES('shared',?,'alpha','test','transcript',?,?)",
			).run(agent, now, now);
			db.prepare("UPDATE agents SET archived_at=? WHERE id=?").run(now, agent);
		}
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job_writer','agent_purge','running',?,?)",
		).run(JSON.stringify({ agentId: "writer" }), now);
		db.prepare(
			"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,cursor,updated_at) VALUES('writer','job_writer',9,'transcripts','session:shared',?)",
		).run(now);
		const admit = (
			agentId: string,
			generation?: number,
			sessionKey = "shared",
			project = "alpha",
			actor: DomainActor = { kind: "principal", principal: { kind: "local" } },
		) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{ ...header(agentId, project, sessionKey), actor },
						{
							sessionKey,
							generation: 1,
							admitHard: true,
							purge: generation === undefined ? undefined : { kind: "agentPurge", jobId: "job_writer", generation },
							page: { limit: 1, cursor: null },
						},
					),
				)
				.immediate();
		expect(() => admit("writer")).toThrow();
		expect(() => admit("writer", 8)).toThrow();
		expect(() => admit("neighbor", 9)).toThrow();
		expect(() => admit("writer", 9, "another")).toThrow();
		expect(() => admit("writer", 9, "shared", "other")).toThrow();
		expect(admit("writer", 9)).toEqual({ changed: 0, complete: true, cursor: null });
		db.exec("UPDATE org_jobs SET created_by = 'initiating-user' WHERE id = 'job_writer'");
		const scheduler = { kind: "scheduler" } as const;
		expect(() => admit("writer", 9)).toThrow();
		expect(() => admit("writer", 8, "shared", "alpha", scheduler)).toThrow();
		expect(() => admit("neighbor", 9, "shared", "alpha", scheduler)).toThrow();
		expect(() => admit("writer", 9, "another", "alpha", scheduler)).toThrow();
		expect(() => admit("writer", 9, "shared", "other", scheduler)).toThrow();
		expect(admit("writer", 9, "shared", "alpha", scheduler)).toEqual({ changed: 0, complete: true, cursor: null });
		expect(db.prepare("SELECT agent_id FROM session_transcripts ORDER BY agent_id").all()).toEqual([
			{ agent_id: "neighbor" },
			{ agent_id: "writer" },
		]);
	} finally {
		handle.close();
	}
});

test.each(["token", "api_key"] as const)("compaction stores a legacy %s's attribution", (kind) => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO api_keys(id,prefix,name,key_hash,role,scope_json,permissions_json,agent_id,created_at)
			VALUES ('writer-key','writer','Writer','hash','agent','{"agent":"writer","user":"token-user"}','["remember"]','writer',?)`).run(
			now,
		);
		const commit = (requestId: string, userId: string) =>
			domainCall(handle, "memory.commitCompaction", {
				...header("writer", "alpha", "shared"),
				requestId,
				actor: {
					kind: "principal",
					principal: {
						kind: "legacy",
						credential: { kind, id: "writer-key" },
						...(kind === "token" ? { authorUserId: "token-user" } : {}),
						role: "agent",
						permissions: ["remember"],
						boundAgentId: "writer",
						allowedProjects: null,
					},
				},
				input: {
					input: {
						summaryId: requestId,
						summary: "Committed compaction evidence.",
						harness: "test",
						author: { userId, credential: `${kind}:writer-key` },
					},
				},
			});
		expect(() => commit("forged", "someone-else")).toThrow("AUTHORITY_CHANGED");
		expect(commit("summary", "token-user")).toBe(true);
		expect(db.prepare("SELECT id,author_user_id FROM memories").all()).toEqual([
			{ id: "summary", author_user_id: "token-user" },
		]);
	} finally {
		handle.close();
	}
});

test("classified compaction keeps content out of the unpartitioned thread projection", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO classifications(id,name) VALUES ('cls_compaction','Compaction label');
			INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_at)
			VALUES ('session','hidden-session','writer','cls_compaction','2026-12-27T00:00:00.000Z')`);
		expect(
			domainCall(handle, "memory.commitCompaction", {
				...header("writer", "alpha", "hidden-session"),
				input: {
					input: {
						summaryId: "classified-summary",
						summary: "Classified compaction sample",
						harness: "test",
						author: { userId: null, credential: "local" },
					},
				},
			}),
		).toBe(true);
		expect(db.prepare("SELECT compartment_id FROM session_summaries WHERE agent_id='writer'").get()).toEqual({
			compartment_id: expect.any(Number),
		});
		expect(db.prepare("SELECT sample FROM memory_thread_heads WHERE agent_id='writer'").all()).toEqual([]);
	} finally {
		handle.close();
	}
});

test("premise linking rejects foreign rows and rolls back a mixed batch", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		for (const [id, agent, project] of [
			["target", "writer", "alpha"],
			["premise", "writer", "alpha"],
			["sibling", "neighbor", "alpha"],
			["other-project", "writer", "beta"],
		] as const) {
			db.prepare("INSERT INTO memories(id,content,agent_id,project,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(
				id,
				id,
				agent,
				project,
				now,
				now,
			);
		}
		const link = (...ids: readonly string[]) =>
			db
				.transaction(() =>
					domainParentCall(db, "lineage.link", header("writer"), {
						memoryId: "target",
						premises: ids.map((id) => ({ kind: "memory", id })),
					}),
				)
				.immediate();
		expect(() => link("premise", "sibling")).toThrow("not_found");
		expect(() => link("premise", "other-project")).toThrow("not_found");
		expect(db.prepare("SELECT count(*) AS n FROM derived_memory_sources").get()).toEqual({ n: 0 });
		expect(link("premise", "premise")).toEqual({ changed: 1 });
		expect(link("premise")).toEqual({ changed: 0 });
		expect(db.prepare("SELECT agent_id,evidence_id FROM evidence_citations WHERE derived_id='target'").all()).toEqual([
			{ agent_id: "writer", evidence_id: "premise" },
		]);
	} finally {
		handle.close();
	}
});

test("legacy transcript deletion removes a private derived memory and its vectors", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`DROP TABLE vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
			INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',0,'memories');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
			INSERT INTO memories(id,agent_id,content,type,project,visibility,source_type,source_id,created_at,updated_at) VALUES
			('target','writer','private evidence','fact','alpha','private','transcript','sess','now','now'),
			('peer','neighbor','other evidence','fact','alpha','private','transcript','sess','now','now');`);
		const vector = new Float32Array([1, 0, 0]);
		for (const [id, agent] of [
			["target", "writer"],
			["peer", "neighbor"],
		]) {
			db.prepare(`INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text)
				VALUES(?,?,?,?,'memory',3,?,?,'')`).run(id, id, id, agent, vector, now);
			db.prepare("INSERT INTO vec_embeddings VALUES(?,?)").run(id, vector);
		}
		const request = { ...header("writer", "alpha", "sess"), actor: legacy("admin", ["admin", "forget"]) };
		expect(
			db
				.transaction(() =>
					domainParentCall(db, "lineage.detachTranscript", request, {
						sessionKey: "sess",
						generation: 1,
						changedBy: "fixture",
						page: { limit: 64, cursor: null },
					}),
				)
				.immediate(),
		).toEqual({ changed: 1, complete: true, cursor: null });
		expect(db.prepare("SELECT id,is_deleted FROM memories ORDER BY id").all()).toEqual([
			{ id: "peer", is_deleted: 0 },
			{ id: "target", is_deleted: 1 },
		]);
		expect(db.prepare("SELECT id FROM embeddings").all()).toEqual([{ id: "peer" }]);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toEqual([{ id: "peer" }]);
	} finally {
		handle.close();
	}
});

const legacy = (
	role: "admin" | "agent",
	permissions: ("admin" | "connectors" | "forget" | "recall")[],
	allowedProjects: string[] | null = null,
): Extract<DomainActor, { readonly kind: "principal" }> => ({
	kind: "principal",
	principal: {
		kind: "legacy",
		credential: { kind: "token", id: "lineage-token" },
		role,
		permissions,
		boundAgentId: role === "agent" ? "writer" : null,
		allowedProjects,
	},
});

const listedKey = (
	db: ReturnType<ReturnType<typeof open>["connection"]>,
	role: "admin" | "agent",
	permissions: ("admin" | "forget" | "recall")[],
): Extract<DomainActor, { readonly kind: "principal" }> => {
	db.prepare(`INSERT INTO api_keys(id,prefix,name,key_hash,role,scope_json,permissions_json,allowed_projects_json,created_at)
		VALUES ('listed-key','listed','Listed','hash',?,'{"agent":"writer"}','[]','["alpha"]',?)`).run(role, now);
	return {
		kind: "principal",
		principal: {
			kind: "legacy",
			credential: { kind: "api_key", id: "listed-key" },
			role,
			permissions,
			boundAgentId: "writer",
			allowedProjects: null,
		},
	};
};

const reading = (
	actor: Extract<DomainActor, { readonly kind: "principal" }>,
	projects: string[] | null,
): ReaderInput => ({
	principal: actor.principal,
	requestedReach: { kind: "own", agentId: "writer" },
	projects,
	now,
});

test("a project-listed key deletes a projectless session with everything derived from it", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const actor = listedKey(db, "admin", ["admin", "forget"]);
		db.exec(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at) VALUES ('sess','writer',NULL,'codex','evidence','now','now');
			INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess',NULL,'2026-12-27T00:00:00.000Z',1,'memories');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
			INSERT INTO memories(id,agent_id,content,type,project,source_type,source_id,created_at,updated_at) VALUES
			('derived','writer','derived','fact',NULL,'transcript','sess','now','now'),
			('peer','neighbor','derived','fact',NULL,'transcript','sess','now','now');
			INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved)
			VALUES ('cold','cold','archived','writer',NULL,'session:sess','now','now','fixture','{}',1);
			INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at)
			VALUES ('summary',NULL,0,'session','summary',1,'now','now','sess','test','writer','now');`);
		const detach = (input: { admitHard: true } | { changedBy: string; cleanup?: true }) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{ ...header("writer", null, "sess"), actor },
						{ sessionKey: "sess", generation: 1, page: { limit: 64, cursor: null }, ...input },
					),
				)
				.immediate();
		expect(detach({ admitHard: true })).toEqual({ changed: 0, complete: true, cursor: null });
		expect(detach({ changedBy: "fixture" })).toEqual({ changed: 1, complete: true, cursor: null });
		expect(detach({ changedBy: "fixture", cleanup: true })).toEqual({ changed: 2, complete: true, cursor: null });
		expect(db.prepare("SELECT id FROM memories").all()).toEqual([{ id: "peer" }]);
		expect(db.prepare("SELECT archive_id FROM memories_cold").all()).toEqual([]);
		expect(db.prepare("SELECT id FROM session_summaries").all()).toEqual([]);
	} finally {
		handle.close();
	}
});

test.each([
	["alone", []],
	["pinned", [{ id: "summary", is_deleted: 0 }]],
	["mixed", [{ id: "summary", is_deleted: 0 }]],
] as const)("a soft transcript deletion of a compaction memory: %s", (kind, left) => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		expect(
			domainCall(handle, "memory.commitCompaction", {
				...header("writer", "alpha", "sess"),
				requestId: "compaction",
				input: {
					input: {
						summaryId: "summary",
						summary: "Compacted evidence.",
						harness: "codex",
						author: { userId: null, credential: "local" },
					},
				},
			}),
		).toBe(true);
		if (kind === "pinned") db.exec("UPDATE memories SET pinned=1");
		if (kind === "mixed")
			db.exec(`INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at)
				VALUES ('summary','transcript','elsewhere','writer','now')`);
		db.exec(`INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',0,'memories');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) SELECT 'writer','sess',1,'summary',id FROM session_summaries;`);
		const detach = (cleanup: boolean) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{ ...header("writer", "alpha", "sess"), actor: legacy("agent", ["forget"]) },
						{ sessionKey: "sess", generation: 1, changedBy: "fixture", cleanup, page: { limit: 64, cursor: null } },
					),
				)
				.immediate();
		expect(detach(false)).toEqual({ changed: 1, complete: true, cursor: null });
		expect(detach(true)).toEqual({ changed: 1, complete: true, cursor: null });
		expect(db.prepare("SELECT id,is_deleted FROM memories").all()).toEqual([...left]);
		if (kind === "alone") expect(db.prepare("SELECT memory_id FROM memory_history").all()).toEqual([]);
	} finally {
		handle.close();
	}
});

test("a member deleting a session erases a colleague's private derivative", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`UPDATE organization SET claimed_at='2020-01-01T00:00:00.000Z',organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1;
			INSERT INTO users(id,username,display_name,role,status) VALUES('alice','alice','alice','member','active'),('bob','bob','bob','member','active');
			INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('alice-session','alice','browser','h','2099-01-01T00:00:00.000Z');
			INSERT INTO groups(id,name) VALUES('crew','crew');
			INSERT INTO group_members(group_id,user_id,role) VALUES('crew','alice','member'),('crew','bob','member');
			INSERT INTO agents(id,name,created_at,updated_at,kind,owner_group_id) VALUES('writer','writer','now','now','team','crew');
			INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',0,'memories');
			INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
			INSERT INTO memories(id,agent_id,content,type,project,visibility,author_user_id,source_type,source_id,created_at,updated_at) VALUES
			('colleague','writer','private evidence','fact','alpha','private','bob','transcript','sess','now','now');`);
		const actor: DomainActor = {
			kind: "principal",
			principal: {
				kind: "user",
				userId: "alice",
				credential: { kind: "session", id: "alice-session" },
				role: "member",
				permissions: ["forget"],
				compliance: false,
				sessionId: "alice-session",
				sourceKeyId: null,
				boundAgentId: null,
				allowedProjects: null,
			},
		};
		const detach = db.transaction(() =>
			domainParentCall(
				db,
				"lineage.detachTranscript",
				{ ...header("writer", "alpha", "sess"), actor },
				{ sessionKey: "sess", generation: 1, changedBy: "alice", page: { limit: 64, cursor: null } },
			),
		);
		expect(detach.immediate()).toEqual({ changed: 1, complete: true, cursor: null });
		expect(db.prepare("SELECT is_deleted FROM memories").all()).toEqual([{ is_deleted: 1 }]);
	} finally {
		handle.close();
	}
});

test.each([
	["summary", null, ["alpha"]],
	["summary", "beta", ["alpha"]],
	["memory", null, ["alpha"]],
	["memory", "beta", ["alpha"]],
	["linked", "beta", ["alpha"]],
	["cold", "beta", ["alpha"]],
	["capture", "beta", ["alpha"]],
	["memory", "beta", ["alpha", "beta"]],
	["memory", "beta", null],
] as const)("deletion admits only callers who own every derivative: %s in %s for %j", (kind, project, projects) => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO session_transcripts(session_key,agent_id,project,harness,content,created_at,updated_at)
			VALUES ('sess','writer','alpha','codex','evidence','now','now')`);
		if (kind === "summary")
			db.prepare(`INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at)
				VALUES ('row',?,0,'session','summary',1,'now','now','sess','test','writer','now')`).run(project);
		else if (kind === "cold")
			db.prepare(`INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved)
				VALUES ('row','row','archived','writer',?,'session:sess','now','now','fixture','{}',1)`).run(project);
		else if (kind === "capture")
			db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_key,session_id,transcript,source_identity,captured_at,created_at,updated_at)
				VALUES ('row','writer','codex',?,'sess','sess','evidence','row','now','now','now')`).run(project);
		else {
			db.prepare(`INSERT INTO memories(id,agent_id,content,type,project,source_type,source_id,created_at,updated_at)
				VALUES ('row','writer','derived','fact',?,'transcript',?,'now','now')`).run(
				project,
				kind === "memory" ? "sess" : null,
			);
			if (kind === "linked")
				db.exec(`INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at)
					VALUES ('row','transcript','sess','writer','now')`);
		}
		const admit = () =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{
							...header("writer", "alpha", "sess"),
							actor: legacy("admin", ["admin"], projects === null ? null : [...projects]),
						},
						{ sessionKey: "sess", generation: 1, admitHard: true, page: { limit: 1, cursor: null } },
					),
				)
				.immediate();
		if (projects?.length === 1) expect(admit).toThrow("project_not_permitted");
		else expect(admit()).toEqual({ changed: 0, complete: true, cursor: null });
	} finally {
		handle.close();
	}
});

test("transcript detach checks generation and keeps mixed and out-of-scope rows", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',1,'memories');
        INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES ('writer','sess',1,'transcript','sess');
        INSERT INTO memories(id,agent_id,content,type,project,source_type,source_id,created_at,updated_at) VALUES
        ('target','writer','target','fact','alpha','transcript','sess','now','now'),
        ('neighbor','neighbor','neighbor','fact','alpha','transcript','sess','now','now'),
        ('other-project','writer','other-project','fact','beta','transcript','sess','now','now'),
        ('mixed','writer','mixed','fact','alpha','transcript','sess','now','now');
        INSERT INTO derived_memory_sources(derived_memory_id,source_kind,source_id,agent_id,created_at)
        VALUES ('mixed','transcript','elsewhere','writer','now');`);
		const run = (generation: number) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{ ...header("writer", "alpha", "sess"), actor: legacy("admin", ["admin"], ["alpha"]) },
						{
							sessionKey: "sess",
							generation,
							changedBy: "fixture",
							page: { limit: 2, cursor: null },
						},
					),
				)
				.immediate();
		expect(() => run(2)).toThrow();
		expect(run(1)).toEqual({ changed: 2, complete: false, cursor: null });
		expect(run(1)).toEqual({ changed: 0, complete: true, cursor: null });
		expect(db.prepare("SELECT id, source_id, stale_at FROM memories ORDER BY id").all()).toEqual([
			{ id: "mixed", source_id: null, stale_at: now },
			{ id: "neighbor", source_id: "sess", stale_at: null },
			{ id: "other-project", source_id: "sess", stale_at: null },
		]);
	} finally {
		handle.close();
	}
});

test("transcript cleanup pages cold projections and summaries only inside the receipt scope", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(
			"INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',1,'cleanup')",
		);
		for (const [id, agent, project] of [
			["target", "writer", "alpha"],
			["peer", "neighbor", "alpha"],
			["sibling", "writer", "beta"],
		]) {
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,'archived',?,?,'session:sess',?,?,'fixture','{}',1)",
			).run(id, id, agent, project, now, now);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)",
			).run(id, id, now, agent);
			db.prepare(
				"INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at) VALUES(?,?,?,'session','summary',1,?,?,'session:sess','test',?,?)",
			).run(id, project, id === "sibling" ? 1 : 0, now, now, agent, now);
		}
		const cleanup = (generation: number) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"lineage.detachTranscript",
						{ ...header("writer", "alpha", "sess"), actor: legacy("admin", ["admin"], ["alpha"]) },
						{
							sessionKey: "sess",
							generation,
							changedBy: "fixture",
							cleanup: true,
							page: { limit: 1, cursor: null },
						},
					),
				)
				.immediate();
		expect(() => cleanup(2)).toThrow();
		expect(cleanup(1)).toEqual({ changed: 1, complete: false, cursor: null });
		expect(cleanup(1)).toEqual({ changed: 1, complete: false, cursor: null });
		expect(cleanup(1)).toEqual({ changed: 0, complete: true, cursor: null });
		for (const [table, key] of [
			["memories_cold", "archive_id"],
			["memory_history", "id"],
			["session_summaries", "id"],
		]) {
			expect(db.prepare(`SELECT ${key} AS id FROM ${table} ORDER BY id`).all()).toEqual([
				{ id: "peer" },
				{ id: "sibling" },
			]);
		}
	} finally {
		handle.close();
	}
});

test("source lineage pages erase only the admitted agent and roll back with the parent", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const add =
			db.prepare(`INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved)
			VALUES(?,?,'archived',?,'alpha','shared-source',?,?,'fixture','{}',1)`);
		for (const [id, agent] of [
			["a", "writer"],
			["b", "writer"],
			["c", "neighbor"],
		] as const) {
			add.run(id, id, agent, now, now);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)",
			).run(id, id, now, agent);
		}
		const purge = (generation = "source-generation") =>
			domainParentCall(
				db,
				"lineage.deleteSource",
				{
					...header("writer"),
					target: { kind: "agent", scope: { agentId: "writer", project: null, sessionKey: null, compartmentId: null } },
				},
				{ sourceId: "shared-source", generation, page: { limit: 1, cursor: null } },
			);
		expect(() => db.transaction(() => purge("")).immediate()).toThrow("generation");
		expect(() =>
			db
				.transaction(() => {
					purge();
					throw new Error("parent rollback");
				})
				.immediate(),
		).toThrow("parent rollback");
		expect(db.prepare("SELECT count(*) AS n FROM memories_cold").get()).toEqual({ n: 3 });
		expect(db.transaction(() => purge()).immediate()).toEqual({ changed: 1, complete: false, cursor: null });
		expect(db.transaction(() => purge()).immediate()).toEqual({ changed: 1, complete: false, cursor: null });
		expect(db.transaction(() => purge()).immediate()).toEqual({ changed: 0, complete: true, cursor: null });
		for (const table of ["memories_cold", "memory_history"]) {
			expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
		}
	} finally {
		handle.close();
	}
});

test("temporal lineage normalizes timestamps and rolls back a rejected range", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,project,created_at,updated_at) VALUES('timed','memory','writer','alpha',?,?)",
		).run(now, now);
		const write = (agent: string, validUntil: string) =>
			db
				.transaction(() =>
					domainParentCall(db, "lineage.temporal", header(agent), {
						memoryId: "timed",
						time: { observedAt: "2026-12-26T19:00:00-05:00", validFrom: now, validUntil },
					}),
				)
				.immediate();
		expect(() => write("neighbor", "2026-12-28T00:00:00Z")).toThrow("not_found");
		expect(() => write("writer", "2026-12-26T00:00:00Z")).toThrow("validUntil");
		expect(db.prepare("SELECT facet FROM temporal_edges").all()).toEqual([]);
		expect(write("writer", "2026-12-28T00:00:00Z")).toEqual({ changed: 2 });
		expect(db.prepare("SELECT facet,start_at,end_at FROM temporal_edges ORDER BY facet").all()).toEqual([
			{ facet: "observed", start_at: now, end_at: now },
			{ facet: "valid", start_at: now, end_at: "2026-12-28T00:00:00.000Z" },
		]);
	} finally {
		handle.close();
	}
});

test("authored purge rejects a foreign job target and erases only the admitted agent's projections", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(
			"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		const vector = new Float32Array([1, 0, 0]);
		for (const agent of ["writer", "neighbor"]) {
			const id = `${agent}-authored`;
			db.prepare("INSERT INTO agents(id,created_at,updated_at) VALUES(?,?,?)").run(agent, now, now);
			db.prepare("INSERT INTO memories(id,content,agent_id,project,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(
				id,
				`${agent} authoredsentinel`,
				agent,
				"alpha",
				now,
				now,
			);
			db.prepare("INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES(?,?,?,'hint',?)").run(
				id,
				id,
				agent,
				now,
			);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,agent_id,event,changed_by,created_at) VALUES(?,?,?,'created','fixture',?)",
			).run(id, id, agent, now);
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,?,?,?,?,?,'fixture','{}',1)",
			).run(id, id, "cold", agent, "alpha", now, now);
			db.prepare(
				"INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text) VALUES(?,?,?,?,'memory',3,?,?,'')",
			).run(id, id, id, agent, vector, now);
			db.prepare("INSERT INTO vec_embeddings VALUES(?,?)").run(id, vector);
			db.prepare("UPDATE agents SET archived_at=? WHERE id=?").run(now, agent);
		}
		db.prepare(
			"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('authored-job','agent_purge','running',?,?)",
		).run(JSON.stringify({ agentId: "writer", runtimeId: "owned-runtime" }), now);
		const purge = (agentId: string, requestId: string, runtimeId = "owned-runtime") =>
			domainCall(handle, "memory.purgeAuthoredPage", {
				...header(agentId),
				requestId,
				target: { kind: "agent", scope: { agentId, project: null, compartmentId: null, sessionKey: null } },
				input: {
					authorUserId: null,
					classificationId: null,
					jobId: "authored-job",
					runtimeId,
					page: { limit: 1, cursor: null },
				},
			});
		expect(() => purge("neighbor", "wrong-agent")).toThrow("AUTHORITY_CHANGED");
		expect(() => purge("writer", "wrong-runtime", "other-runtime")).toThrow("AUTHORITY_CHANGED");
		for (const table of ["memories", "memories_cold", "memory_hints", "memory_history", "embeddings"]) {
			expect(db.prepare(`SELECT agent_id FROM ${table} ORDER BY agent_id`).all()).toEqual([
				{ agent_id: "neighbor" },
				{ agent_id: "writer" },
			]);
		}
		const page = purge("writer", "first-page");
		expect(page).toMatchObject({
			counts: { memories: 1 },
			progress: { changed: 1, complete: false, cursor: "writer" },
		});
		expect(purge("writer", "first-page")).toEqual(page);
		expect(purge("writer", "next-page")).toMatchObject({ progress: { complete: true, cursor: null } });
		for (const table of ["memories", "memories_cold", "memory_hints", "memory_history", "embeddings"]) {
			expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
		}
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toEqual([{ id: "neighbor-authored" }]);
		expect(db.prepare("SELECT content FROM memories_fts WHERE memories_fts MATCH 'authoredsentinel'").all()).toEqual([
			{ content: "neighbor authoredsentinel" },
		]);
	} finally {
		handle.close();
	}
});

test("authored purge erases archives of its artifact whatever their project or provenance", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO agents(id,created_at,updated_at) VALUES('writer','now','now');
			INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('authored-job','agent_purge','running','{"agentId":"writer","runtimeId":"owned-runtime"}','now');`);
		for (const agent of ["writer", "neighbor"]) {
			db.prepare(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,captured_at,content,updated_at,project) VALUES(?,?,'hash','summary','sess','token','now','evidence','now','alpha')",
			).run(agent, `${agent}/note.md`);
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,cold_source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,'archived',?,'beta',?,'now','now','fixture','{}',0)",
			).run(agent, agent, agent, "writer/note.md");
		}
		db.exec("UPDATE agents SET archived_at='now' WHERE id='writer'");
		const page = domainCall(handle, "memory.purgeAuthoredPage", {
			...header("writer", null),
			input: {
				authorUserId: null,
				classificationId: null,
				jobId: "authored-job",
				runtimeId: "owned-runtime",
				page: { limit: 50, cursor: null },
			},
		});
		expect(page).toMatchObject({ counts: { memoryArtifacts: 1 }, progress: { complete: true } });
		for (const table of ["memory_artifacts", "memories_cold"])
			expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
	} finally {
		handle.close();
	}
});

test("legacy deletion removes private cold projections of the admitted evidence", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO session_transcript_deletions(agent_id,session_key,project,watermark,hard,phase) VALUES ('writer','sess','alpha','2026-12-27T00:00:00.000Z',1,'cleanup');
			INSERT INTO session_summaries(id,project,depth,kind,content,token_count,earliest_at,latest_at,session_key,harness,agent_id,created_at)
			VALUES ('summary','beta',0,'session','summary',1,'now','now','sess','test','writer','now');`);
		for (const [id, agent, project, source] of [
			["cold-session", "writer", "beta", "session:sess"],
			["cold-summary", "writer", "gamma", "summary"],
			["cold-memory", "writer", "alpha", "another-session"],
			["cold-peer", "neighbor", "beta", "session:sess"],
		]) {
			db.prepare(`INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,cold_source_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved,author_user_id)
				VALUES(?,?,'archived',?,?,?, ?,?,'fixture','{"visibility":"private"}',1,'fixture-user')`).run(
				id,
				id,
				agent,
				project,
				source,
				now,
				now,
			);
			db.prepare(
				`INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)`,
			).run(id, id, now, agent);
		}
		db.exec("UPDATE memories_cold SET provenance_resolved=0 WHERE archive_id='cold-session'");
		const request = { ...header("writer", "alpha", "sess"), actor: legacy("admin", ["admin", "connectors"]) };
		const cleanup = db.transaction(() =>
			domainParentCall(db, "lineage.detachTranscript", request, {
				sessionKey: "sess",
				generation: 1,
				changedBy: "fixture",
				cleanup: true,
				page: { limit: 64, cursor: null },
			}),
		);
		expect(cleanup.immediate()).toEqual({ changed: 2, complete: true, cursor: null });
		const purge = db.transaction(() =>
			domainParentCall(
				db,
				"memory.purgeCold",
				{ ...header("writer"), actor: request.actor },
				{ id: "cold-memory", version: 1 },
			),
		);
		expect(purge.immediate()).toEqual({ changed: 1 });
		for (const [table, key] of [
			["memories_cold", "archive_id"],
			["memory_history", "id"],
		]) {
			expect(db.prepare(`SELECT ${key} AS id FROM ${table}`).all()).toEqual([{ id: "cold-peer" }]);
		}
	} finally {
		handle.close();
	}
});

test("cold-only memory purge removes linked projections without touching other agents", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		for (const agent of ["writer", "neighbor"]) {
			const id = `${agent}-cold`;
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,?,?,?,?,?,'fixture','{}',1)",
			).run(id, id, "cold", agent, "alpha", now, now);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)",
			).run(id, id, now, agent);
		}
		const remove = (agent: string) =>
			db
				.transaction(() => domainParentCall(db, "memory.purgeCold", header(agent), { id: "writer-cold", version: 1 }))
				.immediate();
		expect(remove("neighbor")).toEqual({ changed: 0 });
		expect(remove("writer")).toEqual({ changed: 1 });
		for (const table of ["memories_cold", "memory_history"]) {
			expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
		}
	} finally {
		handle.close();
	}
});

test("hard purge removes only the exact memory and its hot and cold projections", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.core("shards.fts_prepare_writer", {});
		db.exec(
			`DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
			CREATE TABLE future_memory_projection(agent_id TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memories(id));`,
		);
		for (const agent of ["writer", "neighbor"]) {
			const id = `${agent}-note`;
			const vector = new Float32Array([1, 0, 0]);
			db.prepare("INSERT INTO memories(id,content,agent_id,project,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(
				id,
				`${agent} sentinel`,
				agent,
				"alpha",
				now,
				now,
			);
			db.prepare(`INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text)
			VALUES(?,?,?,?,'memory',3,?,?,'')`).run(id, id, id, agent, vector, now);
			db.prepare("INSERT INTO vec_embeddings VALUES(?,?)").run(id, vector);
			db.prepare("INSERT INTO future_memory_projection VALUES(?,?)").run(agent, id);
			db.prepare("INSERT INTO memory_hints(id,memory_id,agent_id,hint,created_at) VALUES(?,?,?,?,?)").run(
				id,
				`${agent}-note`,
				agent,
				"purge hint",
				now,
			);
			db.prepare(
				"INSERT INTO memory_history(id,memory_id,event,created_at,changed_by,agent_id) VALUES(?,?,'created',?,'fixture',?)",
			).run(id, id, now, agent);
			db.prepare(
				"INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved) VALUES(?,?,?,?,?,?,?,'fixture','{}',1)",
			).run(agent, id, "cold evidence", agent, "alpha", now, now);
		}
		db.exec(`INSERT INTO memories_cold(archive_id,memory_id,content,agent_id,project,author_user_id,original_created_at,archived_at,archived_reason,original_row_json,provenance_resolved)
			VALUES('earlier','writer-note','earlier copy','writer','beta','bob','now','now','fixture','{"visibility":"private","version":7}',0)`);
		const purge = (agent: string, project = "alpha", version = 1) =>
			db
				.transaction(() => domainParentCall(db, "memory.purge", header(agent, project), { id: "writer-note", version }))
				.immediate();
		expect(() => purge("neighbor")).toThrow("not_found");
		expect(() => purge("writer", "beta")).toThrow("not_found");
		expect(() => purge("writer", "alpha", 2)).toThrow("Memory version changed");
		expect(purge("writer")).toEqual({ changed: 1 });
		for (const table of [
			"memories",
			"memory_hints",
			"memory_history",
			"memories_cold",
			"embeddings",
			"future_memory_projection",
		]) {
			expect(db.prepare(`SELECT agent_id FROM ${table}`).all()).toEqual([{ agent_id: "neighbor" }]);
		}
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toEqual([{ id: "neighbor-note" }]);
		expect(db.prepare("SELECT content FROM memories_fts WHERE memories_fts MATCH 'sentinel'").all()).toEqual([
			{ content: "neighbor sentinel" },
		]);
	} finally {
		handle.close();
	}
});
