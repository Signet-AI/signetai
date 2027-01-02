import { indexTranscripts, transcriptPlaces } from "../../../test-support/transcript-evidence";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { purgeFtsAgentPartitionsInTx } from "@signet/core";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WriteDb } from "../../db/owner/accessor";

const workspace = join(tmpdir(), `signet-agent-removal-${Date.now()}`);
mkdirSync(join(workspace, "memory"), { recursive: true });
process.env.SIGNET_PATH = workspace;

let closeDb: (() => Promise<void>) | undefined;
let app: InstanceType<typeof import("hono").Hono>;
let write: <T>(fn: (db: WriteDb) => T) => Promise<T>;

const NOW = "2026-10-01T00:00:00.000Z";

beforeAll(async () => {
	const { Hono } = await import("hono");
	const db = await import("../../db/owner/accessor");
	await db.closeDbAccessor();
	await initTestDbAccessor(join(workspace, "memory", "memories.db"));
	closeDb = db.closeDbAccessor;
	write = (fn) => db.runWriteTxAsync(db.getDbAccessor(), fn);
	const { registerMiscRoutes } = await import("../../http/routes/misc-routes");
	const { localPrincipal } = await import("../../auth/principal");
	app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		await next();
	});
	registerMiscRoutes(app);
});

afterAll(async () => {
	await closeDb?.();
	rmSync(workspace, { recursive: true, force: true });
});

function seedAgent(db: WriteDb, agent: string): void {
	db.prepare(
		"INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at) VALUES (?, ?, 'isolated', NULL, ?, ?)",
	).run(agent, agent, NOW, NOW);
	for (const n of [1, 2]) {
		const memoryId = `${agent}-mem-${n}`;
		db.prepare(
			"INSERT INTO memories (id, content, agent_id, visibility, created_at, updated_at) VALUES (?, ?, ?, 'global', ?, ?)",
		).run(memoryId, `${agent} fact ${n}`, agent, NOW, NOW);
		db.prepare(
			`INSERT INTO embeddings (id, content_hash, vector, dimensions, source_type, source_id, chunk_text, created_at, agent_id)
			 VALUES (?, ?, ?, 1, 'memory', ?, 'chunk', ?, ?)`,
		).run(`${memoryId}-emb`, `${memoryId}-hash`, new Uint8Array(4), memoryId, NOW, agent);
		db.prepare("INSERT INTO memory_hints (id, memory_id, agent_id, hint, created_at) VALUES (?, ?, ?, 'hint', ?)").run(
			`${memoryId}-hint`,
			memoryId,
			agent,
			NOW,
		);
		db.prepare(
			"INSERT INTO memory_history (id, memory_id, event, old_content, new_content, changed_by, created_at) VALUES (?, ?, 'created', NULL, ?, 'test', ?)",
		).run(`${memoryId}-hist`, memoryId, `${agent} fact ${n}`, NOW);
		db.prepare(
			"INSERT INTO memory_jobs (id, memory_id, job_type, status, created_at, updated_at) VALUES (?, ?, 'extract', 'pending', ?, ?)",
		).run(`${memoryId}-job`, memoryId, NOW, NOW);
	}
	for (const name of ["alpha", "beta"]) {
		db.prepare(
			"INSERT INTO entities (id, name, entity_type, agent_id, mentions, status, created_at, updated_at) VALUES (?, ?, 'concept', ?, 2, 'active', ?, ?)",
		).run(`${agent}-${name}`, `${agent} ${name}`, agent, NOW, NOW);
	}
	db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, ?)").run(
		`${agent}-mem-1`,
		`${agent}-alpha`,
	);
	db.prepare(
		"INSERT INTO entity_aspects (id, entity_id, agent_id, name, canonical_name, status, created_at, updated_at) VALUES (?, ?, ?, 'traits', 'traits', 'active', ?, ?)",
	).run(`${agent}-aspect`, `${agent}-alpha`, agent, NOW, NOW);
	db.prepare(
		`INSERT INTO entity_attributes (id, aspect_id, agent_id, memory_id, kind, content, normalized_content, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'attribute', 'likes tea', 'likes tea', 'active', ?, ?)`,
	).run(`${agent}-attr`, `${agent}-aspect`, agent, `${agent}-mem-1`, NOW, NOW);
	db.prepare(
		`INSERT INTO entity_dependencies (id, source_entity_id, target_entity_id, agent_id, dependency_type, reason, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'related_to', 'seeded', 'active', ?, ?)`,
	).run(`${agent}-dep`, `${agent}-alpha`, `${agent}-beta`, agent, NOW, NOW);
	db.prepare(
		"INSERT INTO entity_aliases (id, entity_id, agent_id, alias, canonical_alias, created_at, updated_at) VALUES (?, ?, ?, 'a', 'a', ?, ?)",
	).run(`${agent}-alias`, `${agent}-alpha`, agent, NOW, NOW);
	db.prepare(
		`INSERT INTO epistemic_assertions (id, subject_entity_id, agent_id, predicate, content, normalized_content, asserted_at, created_at, updated_at)
		 VALUES (?, ?, ?, 'claims', 'x', 'x', ?, ?, ?)`,
	).run(`${agent}-assertion`, `${agent}-alpha`, agent, NOW, NOW, NOW);
	db.prepare(
		"INSERT INTO relations (id, source_entity_id, target_entity_id, relation_type, created_at) VALUES (?, ?, ?, 'knows', ?)",
	).run(`${agent}-rel`, `${agent}-alpha`, `${agent}-beta`, NOW);
	db.prepare(
		"INSERT INTO session_transcripts (session_key, agent_id, content, created_at) VALUES (?, ?, 'transcript', ?)",
	).run(`${agent}-session`, agent, NOW);
	db.prepare(
		"INSERT INTO session_transcripts(session_key,agent_id,content,created_at,turn_storage,turn_revision,turn_count,content_bytes) VALUES (?,?,'',?,1,0,1,19)",
	).run(`${agent}-rows`, agent, NOW);
	db.prepare(
		"INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,role,content) VALUES (?,?,x'80',1,'user',char(10)||'User: rowtranscript')",
	).run(agent, `${agent}-rows`);
	db.prepare("UPDATE session_transcripts SET turn_revision=1 WHERE session_key=?").run(`${agent}-rows`);
	db.prepare(
		"INSERT INTO session_summaries (id, kind, agent_id, content, earliest_at, latest_at, created_at) VALUES (?, 'session', ?, 'summary', ?, ?, ?)",
	).run(`${agent}-summary`, agent, NOW, NOW, NOW);
}

function agentScopedTables(db: WriteDb): string[] {
	const tables = db
		.prepare(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'",
		)
		.all() as Array<{ name: string }>;
	return tables
		.map((row) => row.name)
		.filter((name) =>
			(db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>).some(
				(column) => column.name === "agent_id",
			),
		);
}

async function fenceAgent(agentId: string): Promise<void> {
	const { getDbOwner } = await import("../../db/owner/runtime");
	const { agentLifecycleHeader } = await import("./removal");
	const { localPrincipal } = await import("../../auth/principal");
	const op = "agent.purgeBegin";
	const header = agentLifecycleHeader(localPrincipal(), agentId);
	const result = await (await getDbOwner()).submit(
		{
			kind: "domain",
			ownerKind: "operator_job",
			command: { op, payload: { ...header, input: { jobId: header.requestId, removeRoster: true } } },
		},
		{ operation: op, lane: "write", deadlineMs: header.deadlineMs },
	).result;
	expect(result).toMatchObject({ phase: "fenced", generation: 1 });
}

describe("DELETE /api/agents/:name", () => {
	beforeEach(async () => {
		await write((db) => {
			db.prepare("DELETE FROM org_jobs WHERE kind='agent_purge'").run();
			db.prepare("UPDATE session_transcripts SET turn_storage = 2 WHERE turn_storage = 1").run();
			db.prepare("DELETE FROM session_transcript_turns WHERE id > 0").run();
			for (const table of agentScopedTables(db)) {
				if (table !== "fts_shard_keys") db.prepare(`DELETE FROM "${table}"`).run();
			}
			for (const table of ["agents", "memory_history", "memory_jobs", "memory_entity_mentions", "relations"]) {
				db.prepare(`DELETE FROM ${table}`).run();
			}
			for (const row of db.prepare("SELECT DISTINCT agent_id FROM fts_shard_keys").all() as Array<{
				agent_id: string;
			}>) {
				purgeFtsAgentPartitionsInTx(db, row.agent_id);
			}
			seedAgent(db, "doomed");
			seedAgent(db, "keeper");
			db.prepare(
				"INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES ('doomed-mem-2', 'keeper-beta')",
			).run();
		});
	});

	it("rejects a running Dreaming pass committing a head after the agent fence", async () => {
		const { commitCuratedMemoryHead, readCuratedMemoryHead } = await import("../../dreaming/head/head");
		const agents = ["doomed", "keeper"];
		await write((db) => {
			for (const id of agents) {
				db.prepare("UPDATE memories SET memory_kind='episodic', visibility='private' WHERE id=?").run(`${id}-mem-1`);
				db.prepare(
					"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental-content', 'running')",
				).run(`${id}-head`, id);
			}
		});
		for (const id of agents) await readCuratedMemoryHead(id, `${id}-head`);
		await fenceAgent("doomed");
		const commit = (id: string) =>
			commitCuratedMemoryHead({
				agentId: id,
				passId: `${id}-head`,
				entries: [
					{
						entryId: "fact",
						text: `${id} fact 1`,
						support: [{ source_ref: `memory:${id}-mem-1`, quote: `${id} fact 1` }],
					},
				],
			});
		expect(await commit("keeper")).toMatchObject({ ok: true, revision: 1 });
		await expect(commit("doomed")).rejects.toThrow("org_policy");
		const revisions = await write((db) =>
			db.prepare("SELECT agent_id, revision FROM memory_head_revisions ORDER BY agent_id").all(),
		);
		expect(revisions).toEqual([{ agent_id: "keeper", revision: 1 }]);
	});

	it("a real document worker skips a fenced queued job and finishes its peer", async () => {
		const { getDbAccessor } = await import("../../db/owner/accessor");
		const { startDocumentWorker } = await import("../../workers/document");
		const { DEFAULT_PIPELINE_V2 } = await import("../../config/memory-config");
		await write((db) => {
			for (const id of ["doomed", "keeper"]) {
				db.prepare(
					"INSERT INTO documents(id,agent_id,source_type,content_type,raw_content,status,created_at,updated_at) VALUES (?1||'-doc',?1,'text','text/plain',?1||' document','queued',?2,?2)",
				).run(id, NOW);
				db.prepare(
					"INSERT INTO memory_jobs(id,document_id,job_type,status,created_at,updated_at) VALUES (?1||'-document-job',?1||'-doc','document_ingest','pending',?2,?2)",
				).run(id, NOW);
			}
		});
		await fenceAgent("doomed");
		const worker = startDocumentWorker({
			accessor: getDbAccessor(),
			embeddingCfg: { provider: "none", model: "test", dimensions: 1, base_url: "" },
			pipelineCfg: {
				...DEFAULT_PIPELINE_V2,
				documents: { ...DEFAULT_PIPELINE_V2.documents, workerIntervalMs: 10, chunkSize: 1000, chunkOverlap: 0 },
			},
			fetchEmbedding: async () => null,
		});
		const rows = () =>
			write((db) =>
				db
					.prepare("SELECT id, status, lease_generation FROM memory_jobs WHERE job_type='document_ingest' ORDER BY id")
					.all(),
			);
		const expected = [
			{ id: "doomed-document-job", status: "pending", lease_generation: 0 },
			{ id: "keeper-document-job", status: "completed", lease_generation: 1 },
		];
		try {
			const until = Date.now() + 2000;
			while (Date.now() < until) {
				if (JSON.stringify(await rows()) === JSON.stringify(expected)) break;
				await Bun.sleep(10);
			}
			expect(await rows()).toEqual(expected);
		} finally {
			await worker.stop();
		}
		expect(
			await write((db) => db.prepare("SELECT document_id FROM document_memories ORDER BY document_id").all()),
		).toEqual([{ document_id: "keeper-doc" }]);
	});

	it("the transcript purge owner erases fenced transcript and audit bytes without touching a peer", async () => {
		const { writeCanonicalTranscriptFromSnapshot } = await import("../../transcripts/capture/capture");
		const { writeTranscriptAudit } = await import("../../transcripts/store/audit");
		const { canonicalTranscriptPath } = await import("../../transcripts/store/jsonl");
		const sessionKey = "shared-session-for-agent-purge";
		const path = canonicalTranscriptPath(workspace, "codex");
		const expectedPeer = "User: keep this other agent's original transcript";
		const target = "User: erase this fenced agent's original transcript";
		const audits = new Map<string, { path: string; original: string }>();
		for (const [agentId, transcript] of [
			["keeper", expectedPeer],
			["doomed", target],
		] as const) {
			const { latestPath } = await writeTranscriptAudit({
				basePath: workspace,
				agentId,
				sourceIdentity: sessionKey,
				sourcePath: null,
				sourceSha256: null,
				sourceSizeBytes: null,
				sourceFormat: null,
				sessionId: sessionKey,
				sessionKey,
				preview: transcript,
				capturedAt: NOW,
			});
			audits.set(agentId, { path: latestPath, original: await Bun.file(latestPath).text() });
			await write((db) => {
				db.prepare(
					"INSERT INTO session_transcripts (session_key, agent_id, harness, content, created_at) VALUES (?, ?, 'codex', ?, ?)",
				).run(agentId === "doomed" ? `session:${sessionKey}` : sessionKey, agentId, transcript, NOW);
				db.prepare(`INSERT INTO transcript_capture_jobs
					(id,agent_id,harness,session_key,session_id,transcript,captured_at,summary_status,status,attempts,max_attempts,created_at,updated_at,audit_path)
					VALUES (?1,?2,'codex',?3,?3,?4,?5,'not_requested','done',1,5,?5,?5,?6)`).run(
					`audit-${agentId}`,
					agentId,
					sessionKey,
					transcript,
					NOW,
					latestPath,
				);
			});
			await writeCanonicalTranscriptFromSnapshot({
				basePath: workspace,
				agentId,
				harness: "codex",
				sessionKey,
				sessionId: sessionKey,
				transcript,
				rawTranscript: transcript,
				capturedAt: NOW,
			});
		}
		const before = (await Bun.file(path).text()).trimEnd().split("\n");
		const peer = before.filter((line) => line.includes('"agent_id":"keeper"'));
		const targetAudit = audits.get("doomed");
		const peerAudit = audits.get("keeper");
		if (!targetAudit || !peerAudit) throw new Error("Missing audit fixture");
		expect(targetAudit.original).toContain(target);
		expect(peerAudit.original).toContain(expectedPeer);
		expect(peer).toHaveLength(1);
		expect(before.some((line) => line.includes('"agent_id":"doomed"'))).toBe(true);
		const response = await app.request("/api/agents/doomed?purge=true", { method: "DELETE" });
		expect(response.status).toBe(200);
		const rows = await write((db) =>
			db
				.prepare("SELECT agent_id, content FROM session_transcripts WHERE session_key IN (?,?) ORDER BY agent_id")
				.all(sessionKey, `session:${sessionKey}`),
		);
		expect(rows).toEqual([{ agent_id: "keeper", content: expectedPeer }]);
		expect(await Bun.file(path).text()).toBe(`${peer.join("\n")}\n`);
		const targetFile = Bun.file(targetAudit.path);
		expect((await targetFile.exists()) ? await targetFile.text() : "").toBe("");
		expect(await Bun.file(peerAudit.path).text()).toBe(peerAudit.original);
		expect(
			await write((db) =>
				db.prepare("SELECT agent_id FROM transcript_capture_jobs WHERE session_key=?").all(sessionKey),
			),
		).toEqual([{ agent_id: "keeper" }]);
	});

	it("keeps keyword partitions writable after purging the newest agent", async () => {
		await write((db) => seedAgent(db, "newest"));
		const response = await app.request("/api/agents/newest?purge=true", { method: "DELETE" });
		expect(response.status).toBe(200);

		await write((db) => {
			const partitions = (
				db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%\\_\\_admission\\_%' ESCAPE '\\' AND sql LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
					)
					.all() as Array<{ name: string }>
			).map((row) => row.name);
			const keys = (
				db.prepare("SELECT base, id FROM fts_shard_keys ORDER BY base, id").all() as Array<{ base: string; id: number }>
			).map((row) => `${row.base}__admission_${row.id}`);
			expect(partitions).toEqual([...keys].sort());
			db.prepare(
				"INSERT INTO agents (id, name, read_policy, policy_group, created_at, updated_at) VALUES ('later', 'later', 'isolated', NULL, ?, ?)",
			).run(NOW, NOW);
			db.prepare(
				"INSERT INTO memories (id, content, agent_id, visibility, created_at, updated_at) VALUES ('later-mem', 'later fact', 'later', 'global', ?, ?)",
			).run(NOW, NOW);
			const member = db
				.prepare(
					"SELECT k.agent_id FROM fts_shard_members m JOIN fts_shard_keys k ON k.id = m.partition_id WHERE m.base = 'memories_fts' AND m.rowid = (SELECT rowid FROM memories WHERE id = 'later-mem')",
				)
				.get();
			expect(member).toEqual({ agent_id: "later" });
		});
	});

	it("purges every agent-scoped row and records the purge", async () => {
		await write((db) => {
			for (const memory of ["doomed-mem-1", "keeper-mem-1", "keeper-mem-2"]) {
				db.prepare("INSERT INTO memory_entity_mentions (memory_id, entity_id) VALUES (?, 'keeper-beta')").run(memory);
			}
			db.prepare("UPDATE entities SET mentions = 4 WHERE id = 'keeper-beta'").run();
		});
		const partitions = (agent: string) =>
			write((db) =>
				db
					.prepare(
						"SELECT count(*) AS n FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='session_transcript_turns_fts' AND k.agent_id=?",
					)
					.get(agent),
			);
		await write(indexTranscripts);
		expect(await partitions("doomed")).toEqual({ n: 1 });
		const response = await app.request("/api/agents/doomed?purge=true", { method: "DELETE" });
		expect(response.status).toBe(200);
		const body = (await response.json()) as { success: boolean; purged: boolean; rows: Record<string, number> };
		expect(body.success).toBe(true);
		expect(body.purged).toBe(true);
		expect(await partitions("doomed")).toEqual({ n: 0 });
		expect(await partitions("keeper")).toEqual({ n: 1 });
		expect(
			await write((db) => transcriptPlaces(db, "rowtranscript").filter((place) => /without|dirty/.test(place))),
		).toEqual([]);
		expect(body.rows.memories).toBe(2);
		expect(body.rows.embeddings).toBe(2);
		expect(body.rows.entities).toBe(2);
		expect(body.rows.agents).toBe(1);
		expect(body.rows["memory_history.purged"]).toBe(2);

		await write((db) => {
			expect(db.prepare("SELECT phase,generation FROM agent_purge_progress WHERE agent_id='doomed'").get()).toEqual({
				phase: "complete",
				generation: 1,
			});
			for (const table of agentScopedTables(db)) {
				const left = db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE agent_id = 'doomed'`).get() as {
					n: number;
				};
				expect({ table, n: left.n }).toEqual({ table, n: table === "agent_purge_progress" ? 1 : 0 });
			}
			for (const [table, column] of [
				["memory_entity_mentions", "memory_id"],
				["memory_jobs", "memory_id"],
				["memory_hints", "memory_id"],
				["embeddings", "source_id"],
			] as const) {
				const left = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE 'doomed-%'`).get() as {
					n: number;
				};
				expect({ table, n: left.n }).toEqual({ table, n: 0 });
			}
			expect(
				db.prepare("SELECT COUNT(*) AS n FROM memory_entity_mentions WHERE entity_id LIKE 'doomed-%'").get(),
			).toEqual({ n: 0 });
			expect(db.prepare("SELECT COUNT(*) AS n FROM relations WHERE id = 'doomed-rel'").get()).toEqual({ n: 0 });
			expect(
				db
					.prepare(
						"SELECT memory_id, event, old_content, new_content FROM memory_history WHERE memory_id LIKE 'doomed-%' ORDER BY memory_id",
					)
					.all(),
			).toEqual([]);
			expect(db.prepare("SELECT mentions FROM entities WHERE id = 'keeper-beta'").get()).toEqual({ mentions: 4 });
			expect(
				db
					.prepare("SELECT memory_id FROM memory_entity_mentions WHERE entity_id = 'keeper-beta' ORDER BY memory_id")
					.all(),
			).toEqual([{ memory_id: "keeper-mem-1" }, { memory_id: "keeper-mem-2" }]);
			expect(db.prepare("SELECT COUNT(*) AS n FROM memories WHERE agent_id = 'keeper'").get()).toEqual({ n: 2 });
			expect(db.prepare("SELECT COUNT(*) AS n FROM embeddings WHERE agent_id = 'keeper'").get()).toEqual({ n: 2 });
			expect(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE agent_id = 'keeper'").get()).toEqual({ n: 2 });
			expect(db.prepare("SELECT COUNT(*) AS n FROM relations WHERE id = 'keeper-rel'").get()).toEqual({ n: 1 });
			expect(db.prepare("SELECT COUNT(*) AS n FROM memory_history WHERE memory_id LIKE 'keeper-%'").get()).toEqual({
				n: 2,
			});
		});
	});

	it("archives memories and ontology rows together and records the archive", async () => {
		const config = join(workspace, "agent.yaml");
		await Bun.write(
			config,
			"name: Fixture\nagents:\n  roster:\n    # Retain this comment\n    - name: keeper\n    - name: doomed\n",
		);
		const response = await app.request("/api/agents/doomed", { method: "DELETE" });
		const saved = await Bun.file(config).text();
		expect(saved).not.toContain("name: doomed");
		expect(saved).toContain("# Retain this comment\n    - name: keeper");
		expect(response.status).toBe(200);
		const body = (await response.json()) as { success: boolean; purged: boolean; rows: Record<string, number> };
		expect(body).toMatchObject({ success: true, purged: false, mode: "archive" });
		expect(body.rows.memories).toBe(2);
		expect(body.rows.entities).toBe(2);
		expect(body.rows["memory_history.archived"]).toBe(2);

		await write((db) => {
			expect(db.prepare("SELECT COUNT(*) AS n FROM agents WHERE id = 'doomed'").get()).toEqual({ n: 0 });
			expect(db.prepare("SELECT DISTINCT visibility FROM memories WHERE agent_id = 'doomed'").all()).toEqual([
				{ visibility: "archived" },
			]);
			for (const table of ["entities", "entity_aspects", "entity_attributes", "entity_dependencies"]) {
				expect({
					table,
					statuses: db.prepare(`SELECT DISTINCT status FROM ${table} WHERE agent_id = 'doomed'`).all(),
				}).toEqual({ table, statuses: [{ status: "archived" }] });
			}
			expect(
				db
					.prepare(
						"SELECT memory_id, event FROM memory_history WHERE memory_id LIKE 'doomed-%' AND event = 'archived' ORDER BY memory_id",
					)
					.all(),
			).toEqual([
				{ memory_id: "doomed-mem-1", event: "archived" },
				{ memory_id: "doomed-mem-2", event: "archived" },
			]);
			expect(db.prepare("SELECT DISTINCT visibility FROM memories WHERE agent_id = 'keeper'").all()).toEqual([
				{ visibility: "global" },
			]);
		});
	});

	it("purges 8,500 memories in one admitted job", async () => {
		await write((db) => {
			db.prepare("INSERT INTO agents (id,name,created_at,updated_at) VALUES ('large-purge','large-purge',?1,?1)").run(
				NOW,
			);
			db.prepare(`WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<8500)
				INSERT INTO memories (id,agent_id,content,created_at,updated_at)
				SELECT 'large-'||i,'large-purge','purge fixture '||i,?1,?1 FROM batch`).run(NOW);
			db.prepare(`INSERT INTO memory_hints (id,memory_id,agent_id,hint,created_at)
				SELECT 'hint-'||id,id,agent_id,'purge fixture',?1 FROM memories WHERE agent_id='large-purge'`).run(NOW);
			db.prepare(`INSERT INTO embeddings (id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id)
				SELECT 'emb-'||id,id,zeroblob(4),1,'memory',id,'purge fixture',?1,agent_id FROM memories WHERE agent_id='large-purge'`).run(
				NOW,
			);
		});
		const response = await app.request("/api/agents/large-purge?purge=true", { method: "DELETE" });
		const body: unknown = await response.json();
		expect(response.status, JSON.stringify(body)).toBe(200);
		expect(body).toMatchObject({ purged: true, rows: { memories: 8500 } });
		expect(
			await write((db) => db.prepare("SELECT COUNT(*) AS count FROM memories WHERE agent_id='large-purge'").get()),
		).toEqual({ count: 0 });
		expect(
			await write((db) =>
				db.prepare("SELECT generation,phase FROM agent_purge_progress WHERE agent_id='large-purge'").get(),
			),
		).toEqual({ generation: 1, phase: "complete" });
	}, 240_000);

	it("returns 404 for an unknown agent and refuses the default agent", async () => {
		expect((await app.request("/api/agents/missing?purge=true", { method: "DELETE" })).status).toBe(404);
		expect((await app.request("/api/agents/default?purge=true", { method: "DELETE" })).status).toBe(400);
	});
});
