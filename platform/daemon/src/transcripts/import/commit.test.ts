import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { openConnection } from "@signet/core-binding";
import {
	buildCompletedTranscriptCommit,
	canonicalTranscriptLine,
	commitCompletedTranscriptBatchInTx,
	purgeTranscriptImportSourceInTx,
	serializeCompletedTranscriptMessages,
} from "./commit";
import { signetExportV1Adapter } from "./adapter";
import { PART_BYTES } from "../store/turn-parts";
import { HIDDEN_DELETE } from "../store/turn-rows";
import { z } from "zod";

function uploadTables(db: Database): void {
	db.exec(`
		CREATE TABLE hook_transcript_uploads (id TEXT PRIMARY KEY,agent_id TEXT,session_key TEXT);
		CREATE TABLE hook_transcript_heads (agent_id TEXT,session_key TEXT);
		CREATE TABLE hook_transcript_receipts (id TEXT PRIMARY KEY,agent_id TEXT,session_key TEXT);
		CREATE TABLE hook_transcript_chunks (agent_id TEXT,file_id TEXT,generation INTEGER,byte_offset INTEGER);
		CREATE TABLE session_transcript_deleted_sources (agent_id TEXT,session_key TEXT,generation INTEGER,kind TEXT,id TEXT,PRIMARY KEY(agent_id,session_key,generation,kind,id));
	`);
}

const record = (agent_id: string, content = "  exact\n\ntext  ") =>
	signetExportV1Adapter.parse({
		source: "signet",
		id: "conversation-1",
		harness: "claude",
		agent_id,
		session_key: "same-session",
		project: null,
		timestamp: "2024-01-01T00:00:00.000Z",
		message_count: 3,
		messages: [
			{ role: "system", content: "system\nline" },
			{ role: "tool", content: '{"x":1}' },
			{ role: "user", content },
		],
	});

function addParts(db: ReturnType<typeof openConnection>, sessionKey: string, count: number, bytes: number): void {
	db.prepare(
		"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,retired,role,turn_hash,content) SELECT 'agent-a',?,x'01',i,2,NULL,'user',NULL,char(10)||printf('%.*c',?,'x') FROM n",
	).run(count, sessionKey, bytes);
}

let clock: ReturnType<typeof spyOn> | undefined;
function stopClock(tick: number): void {
	let now = 1;
	clock = spyOn(performance, "now").mockImplementation(() => (now += tick));
}
afterEach(() => {
	clock?.mockRestore();
	clock = undefined;
});

describe("transcript import invariants", () => {
	test("pending upload journal cleanup does not inflate the source purge count", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		try {
			const commit = buildCompletedTranscriptCommit(record("agent-a"), {
				author: { userId: null, credential: "local" },
				agentId: "agent-a",
				sourceId: "source-a",
				sourceRecordId: "record-a",
			});
			commitCompletedTranscriptBatchInTx(db, [commit]);
			db.prepare(
				"INSERT INTO session_transcript_deleted_sources (agent_id,session_key,generation,kind,id) VALUES ('agent-a',?,0,'hook-upload','detached-upload')",
			).run(commit.canonicalKey);
			stopClock(0);
			addParts(db, commit.canonicalKey, HIDDEN_DELETE.rows, 1);
			const first = db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))();
			expect(first).toBe(0);
			expect(db.prepare("SELECT turn_storage FROM session_transcripts").all()).toEqual([{ turn_storage: 2 }]);
			expect(db.prepare("SELECT COUNT(*) AS n FROM session_transcript_turns").get()).toEqual({ n: 3 });
			expect(db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))()).toBe(1);
			expect(db.prepare("SELECT COUNT(*) AS n FROM session_transcript_turns").get()).toEqual({ n: 0 });
			expect(db.prepare("SELECT session_key FROM session_transcripts").all()).toEqual([]);
			expect(db.prepare("SELECT state FROM transcript_import_conversations").get()).toEqual({ state: "committed" });
			expect(db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))()).toBe(1);
			expect(db.prepare("SELECT state FROM transcript_import_conversations").get()).toEqual({ state: "removed" });
		} finally {
			db.close();
		}
	});
	test.each([
		["rows", 2000, 1, 0, HIDDEN_DELETE.rows, 0],
		["bytes", 220, PART_BYTES - 1, 0, 0, HIDDEN_DELETE.bytes],
		["time", 300, 1, 0.6 * HIDDEN_DELETE.ms, 2 * HIDDEN_DELETE.stepRows, 0],
	] as const)(
		"one source purge job shares one budget of %s across sessions",
		(_name, parts, bytes, tick, rowsMost, bytesMost) => {
			stopClock(tick);
			const most = { rows: 0, bytes: 0 };
			const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
			try {
				for (let i = 0; i < 5; i++) {
					const commit = buildCompletedTranscriptCommit(record("agent-a"), {
						author: { userId: null, credential: "local" },
						agentId: "agent-a",
						sourceId: "source-a",
						sourceRecordId: `record-${i}`,
					});
					commitCompletedTranscriptBatchInTx(db, [{ ...commit, canonicalKey: `s${i}`, externalIdentity: `e${i}` }]);
					addParts(db, `s${i}`, parts, bytes);
				}
				const stored = () =>
					z
						.object({ rows: z.number(), bytes: z.number() })
						.parse(
							db
								.prepare(
									"SELECT COUNT(*) AS rows,COALESCE(SUM(octet_length(content)),0) AS bytes FROM session_transcript_turns",
								)
								.get(),
						);
				for (let before = stored(); before.rows; ) {
					db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))();
					const after = stored();
					expect(after.rows).toBeLessThan(before.rows);
					most.rows = Math.max(most.rows, before.rows - after.rows);
					most.bytes = Math.max(most.bytes, before.bytes - after.bytes);
					before = after;
				}
				if (rowsMost) expect(most.rows).toBe(rowsMost);
				if (bytesMost) {
					expect(most.bytes).toBeLessThanOrEqual(bytesMost);
					expect(most.bytes).toBeGreaterThan(bytesMost - PART_BYTES);
				}
				expect(db.prepare("SELECT session_key FROM session_transcripts").all()).toEqual([]);
			} finally {
				db.close();
			}
		},
	);
	test("source disconnect purges only uploads of the source-owned deleted sessions", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		try {
			const sha = "a".repeat(64);
			for (const [id, agentId, sessionKey, owner, actual] of [
				["removed", "agent-a", "x", "source-a", "source-a"],
				["aliased", "agent-a", "session:x", "source-a", "source-a"],
				["kept", "agent-a", "y", "source-b", "source-b"],
				["foreign", "agent-b", "x", "source-b", "source-b"],
				["replaced", "agent-a", "replaced", "source-a", "source-b"],
			]) {
				const commit = buildCompletedTranscriptCommit(record(agentId), {
					author: { userId: null, credential: "local" },
					agentId,
					sourceId: owner,
					sourceRecordId: id,
				});
				commitCompletedTranscriptBatchInTx(db, [{ ...commit, canonicalKey: sessionKey, externalIdentity: id }]);
				db.prepare("UPDATE session_transcripts SET source_id = ? WHERE agent_id = ? AND session_key = ?").run(
					actual,
					agentId,
					sessionKey,
				);
				db.prepare(
					"INSERT INTO hook_transcript_uploads (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,upload_offset,storage_state) VALUES (?,?,'alice','connector_key','key-a','claude-code',?,?,40,40,'consumed')",
				).run(id, agentId, sessionKey, sha);
				db.prepare(
					"INSERT INTO hook_transcript_heads (agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256,closed) VALUES (?,?,'alice','claude-code',?,40,?,1)",
				).run(agentId, sessionKey, id, sha);
				for (let i = 0; i < 40; i++)
					db.prepare(
						"INSERT INTO hook_transcript_chunks (agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?,?,0,?,?,?)",
					).run(agentId, id, i, sha, Buffer.from("x"));
				db.prepare(
					"INSERT INTO hook_transcript_receipts (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,result_json) VALUES (?,?,'alice','connector_key','key-a','claude-code',?,?,40,'{}')",
				).run(id, agentId, sessionKey, sha);
			}
			expect(db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))()).toBeGreaterThan(0);
			expect(db.prepare("SELECT upload_id FROM hook_transcript_heads WHERE upload_id = 'removed'").all()).toEqual([]);
			expect(db.prepare("SELECT session_key FROM hook_transcript_uploads WHERE id = 'removed'").all()).toEqual([]);
			expect(
				db.prepare("SELECT COUNT(*) AS count FROM hook_transcript_chunks WHERE file_id IN ('removed','aliased')").get(),
			).toEqual({ count: 48 });
			for (let i = 0; i < 20; i++) {
				db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-a"))();
				if (
					!db
						.prepare(
							"SELECT 1 FROM transcript_import_conversations WHERE owner_source_id='source-a' AND state!='removed'",
						)
						.get()
				)
					break;
			}
			expect(
				db
					.prepare(
						"SELECT state FROM transcript_import_conversations WHERE owner_source_id='source-a' AND state!='removed'",
					)
					.all(),
			).toEqual([]);
			expect(db.prepare("SELECT session_key FROM session_transcripts ORDER BY session_key").all()).toEqual([
				{ session_key: "replaced" },
				{ session_key: "x" },
				{ session_key: "y" },
			]);
			for (const [table, column] of [
				["hook_transcript_heads", "upload_id"],
				["hook_transcript_uploads", "id"],
				["hook_transcript_receipts", "id"],
			])
				expect(db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY id`).all()).toEqual([
					{ id: "foreign" },
					{ id: "kept" },
					{ id: "replaced" },
				]);
			expect(db.prepare("SELECT DISTINCT file_id FROM hook_transcript_chunks ORDER BY file_id").all()).toEqual([
				{ file_id: "foreign" },
				{ file_id: "kept" },
				{ file_id: "replaced" },
			]);
		} finally {
			db.close();
		}
	});
	test("lossless roles and whitespace are retained without role-prefixed text", () => {
		const commit = buildCompletedTranscriptCommit(record("agent-a"), {
			agentId: "agent-a",
			sourceId: "source-a",
			sourceRecordId: "record-a",
		});
		expect(commit.messages[0]).toEqual({ role: "system", content: "system\nline" });
		expect(serializeCompletedTranscriptMessages(commit.messages)).toContain("  exact\\n\\ntext  ");
		expect(canonicalTranscriptLine(commit)).toContain('"role":"tool"');
	});
	test("agent scope is part of deterministic identity", () => {
		const a = buildCompletedTranscriptCommit(record("agent-a"), {
			agentId: "agent-a",
			sourceId: "source-a",
			sourceRecordId: "record-a",
		});
		const b = buildCompletedTranscriptCommit(record("agent-b"), {
			agentId: "agent-b",
			sourceId: "source-a",
			sourceRecordId: "record-a",
		});
		expect(a.recordId).not.toBe(b.recordId);
		expect(a.canonicalId).not.toBe(b.canonicalId);
	});
	test("replay uses the same record id and canonical revision", () => {
		const input = { agentId: "agent-a", sourceId: "source-a", sourceRecordId: "record-a" } as const;
		expect(buildCompletedTranscriptCommit(record("agent-a"), input)).toEqual(
			buildCompletedTranscriptCommit(record("agent-a"), input),
		);
	});
	test("source purge refuses active leases before deleting source rows", () => {
		const db = new Database(":memory:");
		uploadTables(db);
		try {
			db.exec(`
				CREATE TABLE source_import_jobs (
					id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL,
					generation INTEGER NOT NULL, control_request TEXT,
					lease_token TEXT, lease_expires_at TEXT, updated_at TEXT
				);
				CREATE TABLE source_import_chunks (file_id TEXT NOT NULL,agent_id TEXT NOT NULL);
                CREATE TABLE source_import_files (
					id TEXT PRIMARY KEY, job_id TEXT NOT NULL, source_id TEXT NOT NULL,
					agent_id TEXT NOT NULL
				);
				CREATE TABLE source_import_records (
					id TEXT PRIMARY KEY, job_id TEXT NOT NULL, file_id TEXT NOT NULL,
					source_id TEXT NOT NULL, agent_id TEXT NOT NULL
				);
				CREATE TABLE transcript_import_conversations (
					agent_id TEXT NOT NULL, external_identity TEXT NOT NULL,
					canonical_key TEXT NOT NULL, owner_source_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'committed'
				);
			`);
			db.prepare(
				"INSERT INTO source_import_jobs (id, agent_id, state, generation, lease_token) VALUES ('purge-job', 'agent-a', 'running', 4, 'lease-a')",
			).run();
			db.prepare(
				"INSERT INTO source_import_files (id, job_id, source_id, agent_id) VALUES ('purge-file', 'purge-job', 'source-a', 'agent-a')",
			).run();
			db.prepare(
				"INSERT INTO source_import_records (id, job_id, file_id, source_id, agent_id) VALUES ('purge-record', 'purge-job', 'purge-file', 'source-a', 'agent-a')",
			).run();

			expect(() => purgeTranscriptImportSourceInTx(db as never, "agent-a", "source-a")).toThrow(
				"cancelled import leases",
			);
			db.exec("UPDATE source_import_jobs SET state = 'cancelled',generation = generation + 1,lease_token = NULL");
			purgeTranscriptImportSourceInTx(db as never, "agent-a", "source-a");

			expect(
				db.query("SELECT state, generation, lease_token FROM source_import_jobs WHERE id = 'purge-job'").get(),
			).toEqual({
				state: "cancelled",
				generation: 5,
				lease_token: null,
			});
			expect(db.query("SELECT COUNT(*) AS count FROM source_import_files").get()).toEqual({ count: 0 });
			expect(db.query("SELECT COUNT(*) AS count FROM source_import_records").get()).toEqual({ count: 0 });
		} finally {
			db.close();
		}
	});
	test("omitted agent scope purges every transcript-import owner", () => {
		const db = new Database(":memory:");
		uploadTables(db);
		try {
			db.exec(`
				CREATE TABLE source_import_jobs (
					id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, state TEXT NOT NULL,
					generation INTEGER NOT NULL, control_request TEXT,
					lease_token TEXT, lease_expires_at TEXT, updated_at TEXT
				);
				CREATE TABLE source_import_chunks (file_id TEXT NOT NULL,agent_id TEXT NOT NULL);
                CREATE TABLE source_import_files (
					id TEXT PRIMARY KEY, job_id TEXT NOT NULL, source_id TEXT NOT NULL,
					agent_id TEXT NOT NULL
				);
				CREATE TABLE source_import_records (
					id TEXT PRIMARY KEY, job_id TEXT NOT NULL, file_id TEXT NOT NULL,
					agent_id TEXT NOT NULL, external_identity TEXT NOT NULL,
					source_id TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL
				);
				CREATE TABLE session_transcripts (
					session_key TEXT NOT NULL, agent_id TEXT NOT NULL, source_id TEXT NOT NULL,
					turn_storage INTEGER NOT NULL DEFAULT 0, compartment_id INTEGER,
					PRIMARY KEY (agent_id, session_key)
				);
				CREATE TABLE transcript_import_conversations (
					agent_id TEXT NOT NULL, external_identity TEXT NOT NULL,
					canonical_key TEXT NOT NULL, owner_source_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT,
					PRIMARY KEY (agent_id, external_identity)
				);
			`);
			for (const agentId of ["agent-a", "agent-b"]) {
				const suffix = agentId.slice(-1);
				db.prepare(
					"INSERT INTO source_import_jobs (id, agent_id, state, generation, lease_token) VALUES (?, ?, 'running', 7, ?)",
				).run(`purge-job-${suffix}`, agentId, `lease-${suffix}`);
				db.prepare(
					"INSERT INTO source_import_files (id, job_id, source_id, agent_id) VALUES (?, ?, 'shared-source', ?)",
				).run(`purge-file-${suffix}`, `purge-job-${suffix}`, agentId);
				db.prepare(
					"INSERT INTO source_import_records (id, job_id, file_id, agent_id, external_identity, source_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'shared-source', 'imported', '2026-01-01T00:00:00Z')",
				).run(`purge-record-${suffix}`, `purge-job-${suffix}`, `purge-file-${suffix}`, agentId, `identity-${suffix}`);
				db.prepare(
					"INSERT INTO session_transcripts (session_key, agent_id, source_id) VALUES (?, ?, 'shared-source')",
				).run(`session-${suffix}`, agentId);
				db.prepare(
					"INSERT INTO transcript_import_conversations (agent_id, external_identity, canonical_key, owner_source_id, state) VALUES (?, ?, ?, 'shared-source', 'committed')",
				).run(agentId, `identity-${suffix}`, `session-${suffix}`);
			}

			expect(() => purgeTranscriptImportSourceInTx(db as never, undefined, "shared-source")).toThrow(
				"cancelled import leases",
			);
			db.exec("UPDATE source_import_jobs SET state = 'cancelled',generation = generation + 1,lease_token = NULL");
			expect(purgeTranscriptImportSourceInTx(db as never, undefined, "shared-source")).toBeGreaterThan(0);
			expect(
				db.prepare("SELECT agent_id, state, generation, lease_token FROM source_import_jobs ORDER BY agent_id").all(),
			).toEqual([
				{ agent_id: "agent-a", state: "cancelled", generation: 8, lease_token: null },
				{ agent_id: "agent-b", state: "cancelled", generation: 8, lease_token: null },
			]);
			expect(db.prepare("SELECT COUNT(*) AS count FROM source_import_files").get()).toEqual({ count: 0 });
			expect(db.prepare("SELECT COUNT(*) AS count FROM source_import_records").get()).toEqual({ count: 0 });
			expect(db.prepare("SELECT state FROM transcript_import_conversations ORDER BY agent_id").all()).toEqual([
				{ state: "removed" },
				{ state: "removed" },
			]);
			expect(db.prepare("SELECT COUNT(*) AS count FROM session_transcripts").get()).toEqual({ count: 0 });
		} finally {
			db.close();
		}
	});
	test("purge transfers duplicate ownership and permits lossless reimport", () => {
		const db = openConnection(":memory:", { networkFilesystem: false, now: new Date().toISOString() });
		try {
			db.exec(`INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state) VALUES ('job','import','agent-a','signet-export-v1',1,'completed');
				INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,state)
				VALUES ('file-a','job','source-a','agent-a',0,'a','a','completed'), ('file-b','job','source-b','agent-a',1,'b','b','completed');`);
			const first = buildCompletedTranscriptCommit(record("agent-a"), {
				author: { userId: null, credential: "local" },
				agentId: "agent-a",
				sourceId: "source-a",
				sourceRecordId: "record-a",
			});
			const second = buildCompletedTranscriptCommit(record("agent-a"), {
				author: { userId: null, credential: "local" },
				agentId: "agent-a",
				sourceId: "source-b",
				sourceRecordId: "record-b",
			});
			expect(commitCompletedTranscriptBatchInTx(db, [first])[0]?.outcome).toBe("imported");
			const saveRecord = db.prepare(
				"INSERT INTO source_import_records (id,job_id,file_id,agent_id,external_identity,source_id,ordinal,line_number,byte_offset,byte_length,raw_hash,canonical_key,status,updated_at) VALUES (?,'job',?,'agent-a',?,?,0,1,0,1,'hash',?,?,?)",
			);
			saveRecord.run(
				"record-a",
				"file-a",
				first.externalIdentity,
				"source-a",
				first.canonicalKey,
				"imported",
				"2026-01-01T00:00:00Z",
			);
			expect(commitCompletedTranscriptBatchInTx(db, [second])[0]?.outcome).toBe("duplicate");
			saveRecord.run(
				"record-b",
				"file-b",
				second.externalIdentity,
				"source-b",
				first.canonicalKey,
				"duplicate",
				"2026-01-01T00:00:01Z",
			);

			purgeTranscriptImportSourceInTx(db as never, "agent-a", "source-a");
			expect(
				db.prepare("SELECT owner_source_id, owner_record_id, state FROM transcript_import_conversations").get(),
			).toEqual({
				owner_source_id: "source-b",
				owner_record_id: "record-b",
				state: "committed",
			});
			expect(db.prepare("SELECT source_id, source_record_id FROM session_transcripts").get()).toEqual({
				source_id: "source-b",
				source_record_id: "record-b",
			});
			expect(
				db.prepare("SELECT COUNT(*) AS count FROM source_import_records WHERE source_id = 'source-a'").get(),
			).toEqual({
				count: 0,
			});

			for (let i = 0; i < 3; i++) db.transaction(() => purgeTranscriptImportSourceInTx(db, "agent-a", "source-b"))();
			expect(db.prepare("SELECT state FROM transcript_import_conversations").get()).toEqual({ state: "removed" });
			expect(db.prepare("SELECT COUNT(*) AS count FROM session_transcripts").get()).toEqual({ count: 0 });

			expect(commitCompletedTranscriptBatchInTx(db as never, [first])[0]?.outcome).toBe("imported");
			expect(
				db.prepare("SELECT owner_source_id, owner_record_id, state FROM transcript_import_conversations").get(),
			).toEqual({
				owner_source_id: "source-a",
				owner_record_id: "record-a",
				state: "committed",
			});
			expect(db.prepare("SELECT source_id, source_record_id FROM session_transcripts").get()).toEqual({
				source_id: "source-a",
				source_record_id: "record-a",
			});
		} finally {
			db.close();
		}
	});
});
