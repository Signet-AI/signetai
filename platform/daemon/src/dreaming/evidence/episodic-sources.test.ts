import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor, initDbAccessor } from "../../db/owner/accessor";
import {
	type EpisodicCursor,
	countEpisodicDreamingEvidenceSources,
	scanEpisodicSourceCandidates,
	resolveStrictEpisodicSourceRef,
	readEpisodicSource,
	readRecentEpisodicSources,
	searchEpisodicSources,
} from "./episodic-sources";
import { searchDreamingEvidenceInDb } from "../operations/capabilities";
import { createDreamingAgentEvidence } from "./evidence";
import { markSessionTranscriptCompleted, upsertSessionTranscript } from "../../transcripts/store/session-transcripts";

describe("episodic source selection", () => {
	let dir = "";

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "signet-episodic-sources-"));
		mkdirSync(join(dir, "memory"), { recursive: true });
		initDbAccessor(join(dir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	it("prefers the exact pass label then public evidence before direct and historical limits", () => {
		getDbAccessor().withWriteTx((db) => {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES('cls_prefer','Prefer'); INSERT INTO compartments(id,key) VALUES(18,'cls_prefer'); INSERT INTO compartment_members VALUES(18,'cls_prefer')",
			);
			for (const [path, label, time] of [
				["public.md", null, "2026-02-01"],
				["exact.md", 18, "2026-01-01"],
			] as const) {
				db.prepare(
					`INSERT INTO memory_artifacts(source_path,source_sha256,source_kind,source_node_id,session_id,session_token,content,agent_id,compartment_id,captured_at,ended_at,updated_at) VALUES(?,'','file','shared','session','token','preference evidence','ant',?,?,'2026-01-01T00:00:00.000Z',?)`,
				).run(path, label, time, time);
			}
			const readScope = { reach: { kind: "own", agentId: "ant" }, compartments: [18], projects: null } as const;
			expect(
				readEpisodicSource(db, { agentId: "ant", from: "artifact:shared", readScope, preferredCompartment: 18 })?.id,
			).toBe("exact.md");
			expect(
				searchEpisodicSources(db, {
					agentId: "ant",
					query: "preference",
					kind: "artifact",
					limit: 1,
					readScope,
					preferredCompartment: 18,
				}).map((row) => row.id),
			).toEqual(["exact.md"]);
			expect(
				searchEpisodicSources(db, {
					agentId: "ant",
					query: "preference",
					kind: "artifact",
					limit: 1,
					exactCompartment: null,
				}).map((row) => row.id),
			).toEqual(["public.md"]);
			expect(
				readEpisodicSource(db, {
					agentId: "ant",
					from: "artifact:shared",
					readScope: { ...readScope, compartments: [] },
					preferredCompartment: 18,
				})?.id,
			).toBe("public.md");
			expect(
				readEpisodicSource(db, { agentId: "other", from: "artifact:shared", readScope, preferredCompartment: 18 }),
			).toBeNull();
		});
	});

	it("filters every evidence branch before ranking, limits, counts and reference resolution", () => {
		getDbAccessor().withWriteTx((db) => {
			for (const [id, compartment, project] of [
				["public", null, "atlas"],
				["secret", 17, "atlas"],
				["elsewhere", null, "other"],
			] as const) {
				db.prepare("INSERT INTO compartments (id,key) VALUES (17,'secret') ON CONFLICT DO NOTHING").run();
				db.prepare(`INSERT INTO memories (id,content,agent_id,memory_kind,type,visibility,project,compartment_id,created_at,updated_at)
				 VALUES (?,?,'ant','episodic','fact','global',?,?,?,?)`).run(
					id,
					id === "secret" ? "needle needle" : "needle",
					project,
					compartment,
					id === "public" ? "2026-01-01" : "2026-02-01",
					"2026-02-01",
				);
				db.prepare(`INSERT INTO session_transcripts (session_key,content,agent_id,project,compartment_id,created_at,completed_at)
				 VALUES (?, 'needle', 'ant', ?, ?, ?, ?)`).run(
					id,
					project,
					compartment,
					id === "public" ? "2026-01-01" : "2026-02-01",
					id === "public" ? "2026-01-01" : "2026-02-01",
				);
				db.prepare(`INSERT INTO memory_artifacts (source_path,source_sha256,source_kind,session_id,session_token,content,agent_id,project,compartment_id,captured_at,ended_at,updated_at)
				 VALUES (?, '', 'note', ?, ?, 'needle', 'ant', ?, ?, ?, '2026-01-01T00:00:00.000Z', ?)`).run(
					id,
					id,
					id,
					project,
					compartment,
					id === "public" ? "2026-01-01" : "2026-02-01",
					"2026-02-01",
				);
				db.prepare(`INSERT INTO session_summaries (id,content,agent_id,project,compartment_id,depth,kind,token_count,earliest_at,latest_at,created_at)
				 VALUES (?, 'needle', 'ant', ?, ?, 0, 'session', 1, ?, ?, ?)`).run(
					id,
					project,
					compartment,
					"2026-01-01",
					id === "public" ? "2026-01-01" : "2026-02-01",
					"2026-02-01",
				);
			}
		});
		const readScope = { reach: { kind: "own", agentId: "ant" }, compartments: [], projects: ["atlas"] } as const;
		getDbAccessor().withReadDb((db) => {
			for (const kind of ["memory", "artifact", "transcript", "summary"] as const) {
				expect(
					searchEpisodicSources(db, { agentId: "ant", query: "needle", kind, limit: 1, readScope }).map(
						(row) => row.id,
					),
				).toEqual(["public"]);
				expect(readEpisodicSource(db, { agentId: "ant", from: `${kind}:secret`, readScope })).toBeNull();
				expect(
					resolveStrictEpisodicSourceRef(db, { agentId: "ant", sourceRef: `${kind}:secret`, readScope }).status,
				).toBe("not_found");
				expect(
					readRecentEpisodicSources(db, "ant", 1, [kind], null, "newest", null, undefined, { readScope }).map(
						(row) => row.id,
					),
				).toEqual(["public"]);
			}
			expect(
				countEpisodicDreamingEvidenceSources(db, "ant", ["memory", "artifact", "transcript", "summary"], 4, {
					readScope,
				}),
			).toEqual({ eligible: 4, bounded: true });
			expect(scanEpisodicSourceCandidates(db, "ant", 3, { readScope }).refs.map((row) => row.id)).toEqual([
				"public",
				"public",
				"public",
			]);
			expect(
				searchEpisodicSources(db, { agentId: "ant", query: "", exactCompartment: null }).some(
					(row) => row.id === "secret",
				),
			).toBe(false);
			expect(
				searchEpisodicSources(db, { agentId: "ant", query: "", exactCompartment: 17 }).map((row) => row.id),
			).toEqual(["secret", "secret", "secret"]);
		});
	});

	it("does not let a hidden artifact revision suppress the readable duplicate during classification", () => {
		getDbAccessor().withWriteTx((db) => {
			for (const id of ["visible", "hidden"]) {
				db.prepare(`INSERT INTO memory_artifacts (agent_id,source_path,source_sha256,source_kind,source_id,session_id,session_key,session_token,project,captured_at,ended_at,content,updated_at,is_deleted)
				VALUES ('ant',?,'same-hash','note','managed',?,?,?,'atlas',?,'2026-01-01T00:00:00.000Z','needle','2026-02-01',0)`).run(
					id,
					id,
					id,
					id,
					id === "visible" ? "2026-01-01" : "2026-02-01",
				);
			}
			db.prepare("INSERT INTO org_jobs (id,kind,status,params_json) VALUES ('classify','classify','pending',?)").run(
				JSON.stringify({ id: "secret", target: { kind: "session", id: "hidden", agentId: "ant" } }),
			);
		});
		const readScope = {
			reach: { kind: "own", agentId: "ant" },
			compartments: [],
			projects: ["atlas"],
			inFlightUserId: "reader",
		} as const;
		const snapshot = () =>
			getDbAccessor().withReadDb((db) => ({
				results: searchEpisodicSources(db, { agentId: "ant", query: "needle", kind: "artifact", limit: 1, readScope }),
				count: countEpisodicDreamingEvidenceSources(db, "ant", ["artifact"], 1, { readScope }),
			}));
		const hidden = snapshot();
		expect(hidden.results.map((row) => row.id)).toEqual(["visible"]);
		expect(hidden.count).toEqual({ eligible: 1, bounded: true });
		getDbAccessor().withWriteTx((db) => {
			db.prepare("DELETE FROM memory_artifacts WHERE source_path='hidden'").run();
			db.prepare("DELETE FROM org_jobs WHERE id='classify'").run();
		});
		expect(snapshot()).toEqual(hidden);
	});

	it("resolves artifacts, live transcripts, and compaction summaries without crossing agents", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  project, harness, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/note.md', 'sha', 'source_obsidian_markdown', 'session-a', 'session-a', 'token-a',
				  '/repo', 'obsidian', '2026-08-01T10:00:00.000Z', '2026-08-01T10:00:00.000Z', 'artifact evidence', '2026-08-01T10:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('live-a', 'live transcript evidence', 'pi', '/repo', 'ant', '2026-08-01T11:00:00.000Z', '2026-08-01T11:01:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, project, depth, kind, content, token_count, earliest_at, latest_at, session_key, harness,
				  agent_id, source_type, source_ref, meta_json, created_at)
				 VALUES ('compaction-a', '/repo', 0, 'session', 'compaction evidence', 3,
				  '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'session-a', 'pi',
				  'ant', 'compaction', 'session-a', '{}', '2026-08-01T12:00:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, project, depth, kind, content, token_count, earliest_at, latest_at, session_key, harness,
				  agent_id, source_type, source_ref, meta_json, created_at)
				 VALUES ('chunk-a', '/repo', 0, 'session', 'derived chunk', 2,
				  '2026-08-01T12:01:00.000Z', '2026-08-01T12:01:00.000Z', NULL, 'pi',
				  'ant', 'chunk', 'session-a', '{}', '2026-08-01T12:01:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at)
				 VALUES ('live-a', 'other agent transcript', 'pi', '/other', 'other', '2026-08-01T11:00:00.000Z', '2026-08-01T11:01:00.000Z')`,
			).run();
		});

		const read = (from: string) => getDbAccessor().withReadDb((db) => readEpisodicSource(db, { agentId: "ant", from }));

		expect(read("source:sources/note.md")).toMatchObject({
			kind: "artifact",
			sourceKind: "source_obsidian_markdown",
			sourcePath: "sources/note.md",
			content: "artifact evidence",
		});
		expect(read("transcript:live-a")).toMatchObject({
			kind: "transcript",
			harness: "pi",
			content: "live transcript evidence",
		});
		expect(read("summary:compaction-a")).toMatchObject({
			kind: "summary",
			sourceKind: "compaction",
			sourceId: "session-a",
			content: "compaction evidence",
		});
		expect(read("summary:chunk-a")).toBeNull();
		expect(getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10))).toMatchObject([
			{ kind: "summary", id: "compaction-a" },
			{ kind: "artifact", id: "sources/note.md" },
		]);
		expect(
			getDbAccessor().withReadDb((db) =>
				readRecentEpisodicSources(db, "ant", 10, undefined, "2026-08-01T10:30:00.000Z"),
			),
		).toMatchObject([{ kind: "summary", id: "compaction-a" }]);
	});

	it("marks transcripts completed by the session-end marker, independent of the retired summary queue", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES ('running-a', 'intermediate investigation states', 'pi', '/repo', 'ant',
				  '2026-08-07T06:14:00.000Z', '2026-08-07T06:30:00.000Z', NULL)`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES ('settled-b', 'settled outcome', 'pi', '/repo', 'ant',
				  '2026-08-07T05:00:00.000Z', '2026-08-07T05:20:00.000Z', '2026-08-07T05:20:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES ('timed-out-c', 'outcome despite summary timeout', 'pi', '/repo', 'ant',
				  '2026-08-07T04:00:00.000Z', '2026-08-07T04:30:00.000Z', '2026-08-07T04:30:00.000Z')`,
			).run();
		});

		const read = (from: string) => getDbAccessor().withReadDb((db) => readEpisodicSource(db, { agentId: "ant", from }));
		expect(read("transcript:running-a")).toMatchObject({ kind: "transcript", completed: false });
		expect(read("transcript:settled-b")).toMatchObject({ kind: "transcript", completed: true });
		expect(read("transcript:timed-out-c")).toMatchObject({ kind: "transcript", completed: true });

		const completedOnly = getDbAccessor().withReadDb((db) =>
			readRecentEpisodicSources(db, "ant", 10, ["transcript"], null, "oldest"),
		);
		expect(completedOnly.map((source) => source.id)).toEqual(["timed-out-c", "settled-b"]);
		upsertSessionTranscript("settled-b", "settled outcome", "pi", "/repo", "ant", "2026-08-07T07:05:00.000Z");
		const unchanged = getDbAccessor().withReadDb(
			(db) =>
				db
					.prepare(
						"SELECT updated_at, completed_at, content_hash FROM session_transcripts WHERE session_key = 'settled-b'",
					)
					.get() as {
					updated_at: string;
					completed_at: string;
					content_hash: string;
				},
		);
		expect(unchanged).toEqual({
			updated_at: "2026-08-07T05:20:00.000Z",
			completed_at: "2026-08-07T05:20:00.000Z",
			content_hash: expect.any(String),
		});
		expect(markSessionTranscriptCompleted("running-a", "ant", "2026-08-07T07:00:00.000Z")).toBe(true);
		expect(markSessionTranscriptCompleted("running-a", "ant", "2026-08-07T07:01:00.000Z")).toBe(false);
		const newlyCompleted = getDbAccessor().withReadDb((db) =>
			readRecentEpisodicSources(db, "ant", 10, ["transcript"], "2026-08-07T06:30:00.000Z", "oldest"),
		);
		expect(newlyCompleted.map((source) => source.id)).toEqual(["running-a"]);
	});

	it("redacts credentials in the evidence Dreaming receives while keeping the stored source and citations intact", () => {
		const stored = "Deploy notes: OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx1234 lives in the vault.";
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/deploy.md', 'sha-deploy', 'source_obsidian_markdown', 'session-deploy',
				  'session-deploy', 'token-deploy', '2026-08-08T10:00:00.000Z', '2026-08-08T10:00:00.000Z', ?,
				  '2026-08-08T10:00:00.000Z', 0)`,
			).run(stored);
		});

		const delivered = getDbAccessor().withReadDb((db) =>
			searchDreamingEvidenceInDb(db, { agentId: "ant", sourceRef: "artifact:sources/deploy.md" }),
		);
		const content = (delivered.items as Array<{ content: string }>)[0]?.content;
		expect(content).toBe("Deploy notes: OPENAI_API_KEY=[redacted credential] lives in the vault.");
		const source = getDbAccessor().withReadDb((db) =>
			readEpisodicSource(db, { agentId: "ant", from: "artifact:sources/deploy.md" }),
		);
		expect(source?.content).toBe(stored);
		const [citable] = createDreamingAgentEvidence(source === null ? [] : [source]);
		expect(citable?.content.includes("lives in the vault.")).toBe(true);
		expect(
			(
				getDbAccessor().withReadDb((db) =>
					db.prepare("SELECT content FROM memory_artifacts WHERE source_path = ?").get("sources/deploy.md"),
				) as { content: string }
			).content,
		).toBe(stored);
	});

	it("keeps uncapped newest-first ordering across source kinds and equivalent timezone offsets", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories
				 (id, content, type, importance, agent_id, visibility, memory_kind, created_at, updated_at)
				 VALUES ('a-memory', 'memory evidence', 'fact', 0.8, 'ant', 'global', 'episodic',
				 '2026-08-01T02:30:00-04:00', '2026-08-01T02:30:00-04:00')`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'z-artifact.md', 'sha-newest-tie', 'source_markdown', 'session-tie', 'token-tie',
				 '2026-08-01T06:30:00Z',
				 '2026-08-01T06:30:00Z', 'artifact evidence', '2026-08-01T06:30:00Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES ('transcript', 'transcript evidence', 'pi', '/repo', 'ant',
				 '2026-08-01T05:00:00Z', '2026-08-01T05:00:00Z', '2026-08-01T05:00:00Z')`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, agent_id, content, token_count, depth, kind, source_type, earliest_at, latest_at, created_at)
				 VALUES ('latest-summary', 'ant', 'summary evidence', 2, 0, 'session', 'summary',
				 '2026-08-01T08:00:00Z', '2026-08-01T08:00:00Z', '2026-08-01T08:00:00Z')`,
			).run();
		});

		const sources = getDbAccessor().withReadDb((db) =>
			readRecentEpisodicSources(db, "ant", null, undefined, null, "newest"),
		);
		expect(sources.map((source) => `${source.kind}:${source.id}`)).toEqual([
			"summary:latest-summary",
			"artifact:z-artifact.md",
			"memory:a-memory",
			"transcript:transcript",
		]);
	});

	it("orders timezone-less artifact timestamps like SQLite's UTC cursor", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/older.md', 'sha', 'source_obsidian_markdown', 'session-a', 'token-a',
				  '2026-07-31 23:00:00',
				  '2026-07-31 23:00:00', 'older artifact', '2026-07-31 23:00:00', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, agent_id, content, token_count, depth, kind, source_type, earliest_at, latest_at, created_at)
				 VALUES ('newer-summary', 'ant', 'newer summary', 2, 0, 'session', 'summary',
				  '2026-08-01T03:00:00.000Z', '2026-08-01T03:00:00.000Z', '2026-08-01T03:00:00.000Z')`,
			).run();
		});
		expect(
			getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10, undefined, null, "oldest")),
		).toMatchObject([
			{ kind: "artifact", id: "sources/older.md" },
			{ kind: "summary", id: "newer-summary" },
		]);
	});

	it("uses the temporal-DAG node once for canonical session evidence", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories
				 (id, content, type, importance, agent_id, visibility, created_at, updated_at, memory_kind)
				 VALUES ('compaction-recall-projection', 'compaction evidence', 'session_summary', 0.8,
				 'ant', 'global', '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'episodic')`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/compaction.md', 'sha-compaction', 'compaction', 'session-a', 'session-a', 'token-a',
				  '2026-08-01T12:00:00.000Z',
				  '2026-08-01T12:00:00.000Z', 'compaction evidence', '2026-08-01T12:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, content, token_count, depth, kind, source_type, earliest_at, latest_at, session_key, created_at, agent_id)
				 VALUES ('compaction-node', 'compaction evidence', 2, 0, 'session', 'compaction',
				  '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'session-a', '2026-08-01T12:00:00.000Z', 'ant')`,
			).run();
		});

		expect(
			getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10, undefined, null, "oldest")),
		).toMatchObject([{ kind: "summary", id: "compaction-node", sourceKind: "compaction" }]);
	});

	it("uses the temporal-DAG node once for sessionless compaction evidence", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/sessionless-compaction.md', 'sha-sessionless', 'compaction', 'sessionless',
				 'token-sessionless', '2026-08-01T12:30:00.000Z', '2026-08-01T12:30:00.000Z', 'sessionless compaction evidence',
				 '2026-08-01T12:30:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, content, token_count, depth, kind, source_type, earliest_at, latest_at, created_at, agent_id)
				 VALUES ('sessionless-compaction-node', 'sessionless compaction evidence', 2, 0, 'session', 'compaction',
				  '2026-08-01T12:30:00.000Z', '2026-08-01T12:30:00.000Z', '2026-08-01T12:30:00.000Z', 'ant')`,
			).run();
		});

		expect(
			getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10, undefined, null, "oldest")),
		).toMatchObject([{ kind: "summary", id: "sessionless-compaction-node", sourceKind: "compaction" }]);
	});

	it("retains a session artifact when its canonical transcript is unavailable", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/recovery-manifest.md', 'sha-manifest', 'manifest', 'session-recovery',
				 'token-recovery', '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'structural metadata only',
				 '2026-08-01T12:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/recovery-transcript.md', 'sha-recovery', 'transcript', 'session-recovery',
				 'session-recovery', 'token-recovery', '2026-08-01T13:00:00.000Z', '2026-08-01T13:00:00.000Z', 'recovered transcript',
				 '2026-08-01T13:00:00.000Z', 0)`,
			).run();
		});

		expect(
			getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10, undefined, null, "oldest")),
		).toMatchObject([{ kind: "artifact", id: "sessions/recovery-transcript.md", sourceKind: "transcript" }]);
	});

	it("queues a captured session once when both its artifact and transcript exist", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/paired.md', 'sha-paired', 'transcript', 'session-paired', 'session-paired',
				  'token-paired', '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'paired session evidence', '2026-08-01T12:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_transcripts
				 (session_key, content, harness, project, agent_id, created_at, updated_at, completed_at)
				 VALUES ('session-paired', 'paired session evidence', 'pi', '/repo', 'ant',
				  '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sessions/orphan.md', 'sha-orphan', 'transcript', 'session-orphan', 'session-orphan',
				  'token-orphan', '2026-08-01T13:00:00.000Z', '2026-08-01T13:00:00.000Z', 'orphan session evidence', '2026-08-01T13:00:00.000Z', 0)`,
			).run();
		});

		const refs = (sources: ReadonlyArray<{ kind: string; id: string }>) =>
			sources.map((source) => `${source.kind}:${source.id}`).sort();
		const expected = ["artifact:sessions/orphan.md", "transcript:session-paired"];
		expect(
			refs(
				getDbAccessor().withReadDb((db) =>
					searchEpisodicSources(db, { agentId: "ant", query: "", excludeDelivered: true }),
				),
			),
		).toEqual(expected);
		expect(
			refs(
				getDbAccessor().withReadDb((db) => searchEpisodicSources(db, { agentId: "ant", query: "session evidence" })),
			),
		).toEqual(expected);
		expect(
			refs(getDbAccessor().withReadDb((db) => readRecentEpisodicSources(db, "ant", 10, undefined, null, "oldest"))),
		).toEqual(expected);
	});

	it("searches only live episodic evidence across source stores", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memories
				 (id, content, type, agent_id, visibility, memory_kind, created_at, updated_at)
				 VALUES ('matching-memory', 'Needle in a manual memory', 'fact', 'ant', 'global', 'episodic',
				  '2026-08-01T10:00:00.000Z', '2026-08-01T10:00:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/needle.md', 'needle-sha', 'source_markdown', 'session-a', 'token-a',
				  '2026-08-01T11:00:00.000Z',
				  '2026-08-01T11:00:00.000Z', 'Needle in source evidence', '2026-08-01T11:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO memories
				 (id, content, type, agent_id, visibility, memory_kind, created_at, updated_at)
				 VALUES ('derived-memory', 'Needle in derived state', 'fact', 'ant', 'global', 'semantic',
				  '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z')`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('other', 'sources/other.md', 'other-sha', 'source_markdown', 'session-b', 'token-b',
				  '2026-08-01T13:00:00.000Z',
				  '2026-08-01T13:00:00.000Z', 'Needle for another agent', '2026-08-01T13:00:00.000Z', 0)`,
			).run();
		});

		const matches = getDbAccessor().withReadDb((db) => searchEpisodicSources(db, { agentId: "ant", query: "Needle" }));
		expect(matches).toMatchObject([
			{ kind: "artifact", id: "sources/needle.md", content: "Needle in source evidence" },
			{ kind: "memory", id: "matching-memory", content: "Needle in a manual memory" },
		]);
	});

	it("keeps an unfinished artifact out of every Dreaming evidence path until it ends", () => {
		const finish = () =>
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					"UPDATE memory_artifacts SET ended_at = '2026-08-01T12:00:00.000Z' WHERE source_path = 'live.md'",
				).run();
			});
		const observe = () =>
			getDbAccessor().withReadDb((db) => ({
				read: readEpisodicSource(db, { agentId: "ant", from: "artifact:live.md" })?.completed,
				explicit: searchDreamingEvidenceInDb(db, { agentId: "ant", sourceRef: "artifact:live.md" }).ok,
				searched: searchEpisodicSources(db, { agentId: "ant", query: "Needle", kind: "artifact" }).length,
				listed: readRecentEpisodicSources(db, "ant", 20, ["artifact"]).length,
				counted: countEpisodicDreamingEvidenceSources(db, "ant", ["artifact"], 10).eligible,
				scanned: scanEpisodicSourceCandidates(db, "ant", 10).refs.length,
			}));
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'live.md', 'live-sha', 'transcript', 'live-session', 'live-token',
				  '2026-08-01T11:00:00.000Z', 'Needle still being written', '2026-08-01T11:00:00.000Z', 0)`,
			).run();
		});
		expect(observe()).toEqual({ read: false, explicit: false, searched: 0, listed: 0, counted: 0, scanned: 0 });
		finish();
		expect(observe()).toEqual({ read: true, explicit: true, searched: 1, listed: 1, counted: 1, scanned: 1 });
	});

	it("dedupes content-identical artifacts by source and agent", () => {
		getDbAccessor().withWriteTx((db) => {
			const insert = db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES (?, ?, 'same-content', 'source_markdown', ?, 'session-a', 'token-a', ?, '2026-01-01T00:00:00.000Z', ?, ?, ?)`,
			);
			for (const [agentId, sourceId, sourcePath, capturedAt, content, isDeleted] of [
				["ant", null, "imports/old.md", "2026-08-01T10:00:00.000Z", "old", 0],
				["ant", "", "imports/tie-z.md", "2026-08-01T11:00:00.000Z", "z", 0],
				["ant", null, "imports/tie-a.md", "2026-08-01T11:00:00.000Z", "a", 0],
				["ant", "import-a", "imports/deleted.md", "2026-08-01T12:00:00.000Z", "deleted", 1],
				["ant", "import-b", "imports/b.md", "2026-08-01T09:00:00.000Z", "b", 0],
				["other", "import-a", "imports/other.md", "2026-08-01T13:00:00.000Z", "other", 0],
				["ant", "import-a", "imports/empty.md", "2026-08-01T08:00:00.000Z", "", 0],
			] as const) {
				insert.run(agentId, sourcePath, sourceId, capturedAt, content, capturedAt, isDeleted);
			}
		});

		const matches = getDbAccessor().withReadDb((db) =>
			searchEpisodicSources(db, { agentId: "ant", query: "", kind: "artifact", limit: null }),
		);
		expect(matches.map((match) => ({ id: match.id, sourceEntryId: match.sourceEntryId }))).toEqual([
			{ id: "imports/tie-a.md", sourceEntryId: null },
			{ id: "imports/b.md", sourceEntryId: "import-b" },
		]);
	});

	it("re-lists an artifact revision when its captured time is unchanged", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, source_id, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'imports/revised.md', 'sha-old', 'source_markdown', 'import-a', 'session-a', 'token-a',
				  '2026-08-01T11:00:00.000Z',
				  '2026-08-01T11:00:00.000Z', 'Old fact', '2026-08-01T11:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO dreaming_evidence_consumption
				 (agent_id, source_kind, source_id, source_captured_at, source_entry_id, source_revision,
				  delivered_offset, source_length, pass_id, updated_at)
				 VALUES ('ant', 'artifact', 'imports/revised.md', '2026-08-01T11:00:00.000Z', 'import-a',
				  'sha-old', 8, 8, 'pass-old', '2026-08-01T11:01:00.000Z')`,
			).run();
			db.prepare(
				`UPDATE memory_artifacts
				 SET source_sha256 = 'sha-new', content = 'New fact', updated_at = '2026-08-01T12:00:00.000Z'
				 WHERE agent_id = 'ant' AND source_path = 'imports/revised.md'`,
			).run();
		});

		const matches = getDbAccessor().withReadDb((db) =>
			searchEpisodicSources(db, { agentId: "ant", query: "", kind: "artifact", excludeDelivered: true }),
		);
		expect(matches).toMatchObject([{ id: "imports/revised.md", sourceRevision: "sha-new", content: "New fact" }]);
	});

	it("re-lists corrupt pre-epoch artifacts behind the since watermark (#1149)", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/sentinel.md', 'sha-sentinel', 'source_obsidian_markdown', 'session-a',
				  'token-a', '1980-01-01T06:00:00.000Z', '1980-01-01T06:00:00.000Z', 'sentinel artifact evidence',
				  '2026-08-01T10:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/modern.md', 'sha-modern', 'source_obsidian_markdown', 'session-a',
				  'token-a', '2026-08-01T11:00:00.000Z', '2026-08-01T11:00:00.000Z', 'modern artifact evidence',
				  '2026-08-01T11:00:00.000Z', 0)`,
			).run();
		});

		const since = "2026-08-01T10:30:00.000Z";
		const listed = getDbAccessor().withReadDb((db) =>
			readRecentEpisodicSources(db, "ant", 10, undefined, since, "oldest"),
		);
		expect(listed.map((source) => source.id)).toEqual(
			expect.arrayContaining(["sources/sentinel.md", "sources/modern.md"]),
		);

		const searched = getDbAccessor().withReadDb((db) =>
			searchEpisodicSources(db, { agentId: "ant", query: "", since }),
		);
		expect(searched.map((source) => source.id)).toEqual(
			expect.arrayContaining(["sources/sentinel.md", "sources/modern.md"]),
		);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/space-format.md', 'sha-space', 'source_obsidian_markdown', 'session-a',
				  'token-a', '2026-08-01 12:00:00', '2026-08-01 12:00:00', 'space format artifact evidence',
				  '2026-08-01 12:00:00', 0)`,
			).run();
			db.prepare(
				`INSERT INTO session_summaries
				 (id, project, depth, kind, content, token_count, earliest_at, latest_at, session_key, harness,
				  agent_id, source_type, source_ref, meta_json, created_at)
				 VALUES ('space-summary', '/repo', 0, 'session', 'space format summary evidence', 3,
				  '2026-08-01 12:00:00', '2026-08-01 12:00:00', 'session-a', 'pi',
				  'ant', 'summary', 'session-a', '{}', '2026-08-01 12:00:00')`,
			).run();
		});
		const isoSearched = getDbAccessor().withReadDb((db) =>
			searchEpisodicSources(db, { agentId: "ant", query: "", since: "2026-08-01T11:00:00.000Z" }),
		);
		expect(isoSearched.map((source) => source.id)).toEqual(
			expect.arrayContaining(["sources/space-format.md", "sources/modern.md", "sources/sentinel.md"]),
		);
		const bounded = getDbAccessor().withReadDb((db) =>
			searchEpisodicSources(db, {
				agentId: "ant",
				query: "",
				since: "2026-08-01T11:00:00.000Z",
				before: "2026-08-01 12:30:00",
			}),
		);
		expect(bounded.map((source) => source.id)).toEqual(
			expect.arrayContaining(["sources/space-format.md", "sources/modern.md", "sources/sentinel.md"]),
		);
	});

	it("pages cursor listings past pre-epoch sentinel rows without re-listing them (#1149)", () => {
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/sentinel.md', 'sha-sentinel', 'source_obsidian_markdown', 'session-a',
				  'token-a', '1980-01-01T06:00:00.000Z', '1980-01-01T06:00:00.000Z', 'sentinel artifact evidence',
				  '2026-08-01T10:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/first.md', 'sha-first', 'source_obsidian_markdown', 'session-a',
				  'token-a', '2026-08-01T11:00:00.000Z', '2026-08-01T11:00:00.000Z', 'first artifact evidence',
				  '2026-08-01T11:00:00.000Z', 0)`,
			).run();
			db.prepare(
				`INSERT INTO memory_artifacts
				 (agent_id, source_path, source_sha256, source_kind, session_id, session_token,
				  captured_at, ended_at, content, updated_at, is_deleted)
				 VALUES ('ant', 'sources/second.md', 'sha-second', 'source_obsidian_markdown', 'session-a',
				  'token-a', '2026-08-01T12:00:00.000Z', '2026-08-01T12:00:00.000Z', 'second artifact evidence',
				  '2026-08-01T12:00:00.000Z', 0)`,
			).run();
		});

		const page = (cursor: EpisodicCursor | null) =>
			getDbAccessor().withReadDb((db) =>
				readRecentEpisodicSources(db, "ant", 2, undefined, "2026-08-01T00:00:00.000Z", "oldest", cursor),
			);

		const pageOne = page(null);
		expect(pageOne.map((source) => source.id)).toEqual(["sources/sentinel.md", "sources/first.md"]);

		const last = pageOne[pageOne.length - 1];
		if (!last) throw new Error("page one empty");
		const pageTwo = page({ capturedAt: last.capturedAt, kind: last.kind, id: last.id });
		expect(pageTwo.map((source) => source.id)).not.toContain("sources/sentinel.md");
		expect(pageTwo.map((source) => source.id)).toEqual(["sources/second.md"]);
	});

	it("pages cursor-only past requeued rows so every page advances without repeats", () => {
		getDbAccessor().withWriteTx((db) => {
			for (let i = 0; i < 120; i += 1) {
				const at = `2026-08-01T${String(Math.floor(i / 60) + 10).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
				db.prepare(
					`INSERT INTO memories (id, content, source_type, memory_kind, visibility, agent_id, created_at, updated_at)
					 VALUES (?, ?, 'manual', 'episodic', 'normal', 'ant', ?, ?)`,
				).run(`mem-requeue-${i}`, "requeued evidence", at, at);
				db.prepare(
					`INSERT INTO dreaming_evidence_exclusions
					 (agent_id, source_kind, source_id, reason, pass_id, requeue_requested_at, resolved_at)
					 VALUES ('ant', 'memory', ?, 'fixture', 'fixture-pass', datetime('now'), NULL)`,
				).run(`mem-requeue-${i}`);
			}
		});

		const page = (pageCursor: EpisodicCursor | null) =>
			getDbAccessor().withReadDb((db) =>
				readRecentEpisodicSources(db, "ant", 100, undefined, null, "oldest", pageCursor),
			);
		const first = page(null);
		expect(first).toHaveLength(100);
		const seen = new Set(first.map((source) => source.id));
		const last = first[first.length - 1];
		if (!last) throw new Error("empty page");
		const second = page({ capturedAt: last.capturedAt, kind: last.kind, id: last.id });
		const secondIds = second.map((source) => source.id);
		for (const id of secondIds) expect(seen.has(id)).toBe(false);
		expect(secondIds.length).toBeGreaterThan(0);
		for (const id of secondIds) seen.add(id);
		expect(seen.size).toBe(120);
	});
});
