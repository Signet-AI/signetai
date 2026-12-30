import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	type Connection,
	compartmentForWrite,
	type CoreHandle,
	type DomainWriteHeader,
	domainCall,
	domainParentCall,
	maintenanceCall,
	open,
	type PurgeProgress,
	syncEmbeddingCompartment,
} from "@signet/core-binding";
import { type VectorParity, vectorParity } from "./vector-parity";

const now = "2026-12-30T00:00:00.000Z";
const profileId = JSON.stringify({ model: "parity", dimensions: 3 });
const profile = JSON.stringify({ fingerprint: profileId, model: "parity", dimensions: 3 });
const vector = [1, 0, 0];
const intact = (rows: number): VectorParity => ({ rows, classified: rows, missing: [], orphaned: [] });
let handle: CoreHandle;
let db: Connection;
let compartmentId: number;

const header = (workspace = false): DomainWriteHeader => ({
	requestId: crypto.randomUUID(),
	now,
	deadlineMs: 5000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: workspace
		? { kind: "workspace" }
		: { kind: "agent", scope: { agentId: "writer", project: null, compartmentId, sessionKey: null } },
});

beforeEach(() => {
	handle = open(":memory:", { networkFilesystem: false, now });
	db = handle.connection();
	db.exec(`DROP TABLE vec_embeddings;
		CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
		CREATE VIRTUAL TABLE vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
		INSERT INTO agents(id,name,created_at,updated_at) VALUES('writer','writer','now','now');
		INSERT INTO classifications(id,name) VALUES('cls_parity','Parity');
		INSERT INTO classification_assignments VALUES('agent','writer','writer','cls_parity',NULL,'now')`);
	db.prepare(
		"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
	).run(profile, now, now);
	const compartment = compartmentForWrite(db, { agentId: "writer" });
	if (compartment === null) throw new Error("classified fixture has no compartment");
	compartmentId = compartment;
	for (const id of ["first", "second"])
		db.prepare(
			"INSERT INTO memories(id,content,content_hash,agent_id,compartment_id,type,created_at,updated_at) VALUES(?1,?1,?1||'-hash','writer',?2,'fact',?3,?3)",
		).run(id, compartmentId, now);
});

afterEach(() => handle.close());

function apply(id: string, storeId: "embeddings" | "embeddings_staging" = "embeddings"): void {
	expect(
		domainCall(handle, "memory.applyEmbedding", {
			...header(),
			input: {
				items: [
					{
						memory: { id, version: 1 },
						contentHash: `${id}-hash`,
						storeId,
						profileId,
						model: "parity",
						dimensions: 3,
						vector,
					},
				],
			},
		}),
	).toMatchObject({ written: 1 });
}

function beginBuild(): void {
	db.prepare("UPDATE embedding_index_state SET state='building',staging_profile_json=? WHERE id=1").run(profile);
}

test("applying an embedding twice keeps one shard entry per row", () => {
	apply("first");
	apply("second");
	apply("first");
	expect(vectorParity(db)).toEqual(intact(2));
});

for (const [name, embedding, rows] of [
	[
		"with its vector",
		{ embeddingConfig: { model: "parity", dimensions: 3, profile: profileId }, embeddingVector: [0, 1, 0] },
		2,
	],
	["without a vector", {}, 1],
] as const)
	test(`modifying content ${name} retires the old shard entry`, () => {
		apply("first");
		apply("second");
		expect(
			domainCall(handle, "memory.modify", {
				...header(),
				input: {
					memory: { id: "first", version: 1 },
					changedBy: "test",
					reason: "test",
					patch: { content: "edited" },
					...embedding,
					...("embeddingVector" in embedding ? { embeddingVector: [...embedding.embeddingVector] } : {}),
				},
			}),
		).toMatchObject({ status: "updated" });
		expect(vectorParity(db)).toEqual(intact(rows));
	});

test("repairing a drifted embedding replaces its row and shard entry", () => {
	apply("first");
	db.exec("UPDATE memories SET content='drifted',content_hash='drifted-hash' WHERE id='first'");
	const repaired = db
		.transaction(() =>
			domainParentCall(db, "memory.repairEmbeddings", header(true), {
				profileId,
				model: "parity",
				dimensions: 3,
				items: [{ id: "first", agentId: "writer", content: "drifted", contentHash: "drifted-hash", vector }],
			}),
		)
		.immediate();
	expect(repaired).toMatchObject({ count: 1 });
	expect(vectorParity(db)).toEqual(intact(1));
});

test("purging a memory removes its active and staged shard entries", () => {
	apply("first");
	apply("second");
	beginBuild();
	apply("first", "embeddings_staging");
	expect(vectorParity(db)).toEqual(intact(3));
	db.transaction(() => domainParentCall(db, "memory.purge", header(), { id: "first", version: 1 })).immediate();
	expect(vectorParity(db)).toEqual(intact(1));
});

test("tombstone retention removes expired shard entries", () => {
	apply("first");
	apply("second");
	db.exec("UPDATE memories SET is_deleted=1,deleted_at='2020-01-01T00:00:00.000Z' WHERE id='first'");
	expect(
		domainCall(handle, "memory.retentionPage", {
			...header(),
			actor: { kind: "scheduler" },
			input: { cutoff: now, phase: "tombstones", page: { limit: 10, cursor: null } },
		}),
	).toMatchObject({ tombstonesPurged: 1, embeddingsPurged: 1 });
	expect(vectorParity(db)).toEqual(intact(1));
});

test("staging and pruning an active row moves its shard entry with it", () => {
	apply("first");
	beginBuild();
	const row = db.prepare("SELECT id,content_hash,chunk_text FROM embeddings").get();
	const stage = (empty: boolean) =>
		domainCall(handle, "memory.stageEmbeddings", {
			...header(true),
			input: {
				profileId,
				model: "parity",
				dimensions: 3,
				slot: "staging",
				items: empty
					? []
					: [
							{
								activeId: String(row?.id),
								agentId: "writer",
								compartmentId,
								sourceType: "memory",
								sourceId: "first",
								contentHash: String(row?.content_hash),
								chunkText: String(row?.chunk_text),
								vector,
							},
						],
			},
		});
	expect(stage(false)).toEqual({ changed: 1 });
	expect(vectorParity(db)).toEqual(intact(2));
	domainCall(handle, "memory.modify", {
		...header(),
		input: { memory: { id: "first", version: 1 }, changedBy: "test", reason: "test", patch: { content: "edited" } },
	});
	stage(true);
	expect(vectorParity(db)).toEqual(intact(0));
});

test("startup recovery drops a duplicate staged row with its shard entry", () => {
	apply("first");
	beginBuild();
	apply("first", "embeddings_staging");
	db.exec("UPDATE embedding_index_state SET state='ready',staging_profile_json=NULL WHERE id=1");
	expect(vectorParity(db)).toEqual(intact(2));
	expect(
		maintenanceCall(handle, "recovery.startupStep", {
			requestId: crypto.randomUUID(),
			now,
			principal: { kind: "workspaceMaintenance", operatorId: "startup-recovery", local: true },
			recoveryEpoch: handle.epoch,
			phase: "staging_duplicates",
			limit: 10,
		}).affected,
	).toBe(1);
	expect(vectorParity(db)).toEqual(intact(1));
});

test("deleting a transcript removes its derived shard entries", () => {
	db.exec(`UPDATE memories SET source_type='transcript',source_id='sess' WHERE id='first';
		INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,hard,phase) VALUES('writer','sess','${now}',0,'memories');
		INSERT INTO session_transcript_deleted_sources(agent_id,session_key,generation,kind,id) VALUES('writer','sess',1,'transcript','sess')`);
	apply("first");
	apply("second");
	expect(
		db
			.transaction(() =>
				domainParentCall(
					db,
					"lineage.detachTranscript",
					{
						...header(),
						target: { kind: "agent", scope: { agentId: "writer", project: null, compartmentId, sessionKey: "sess" } },
					},
					{
						sessionKey: "sess",
						generation: 1,
						changedBy: "test",
						page: { limit: 64, cursor: null },
					},
				),
			)
			.immediate(),
	).toMatchObject({ changed: 1 });
	expect(vectorParity(db)).toEqual(intact(1));
});

test("purging an agent removes memory and source shard entries", () => {
	apply("first");
	db.prepare(
		"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES('chunk','chunk',?,3,'source_chunk','vault:note#1','chunk',?,'writer',?)",
	).run(new Float32Array(vector), now, compartmentId);
	syncEmbeddingCompartment(db, "embeddings", "chunk", "vec_embeddings");
	expect(vectorParity(db)).toEqual(intact(2));
	const target = {
		kind: "agent",
		scope: { agentId: "writer", project: null, compartmentId: null, sessionKey: null },
	} as const;
	domainCall(handle, "agent.purgeBegin", { ...header(), target, input: { jobId: "parity", removeRoster: true } });
	let progress: PurgeProgress | undefined;
	for (let step = 0; step < 40 && progress?.phase !== "artifacts"; step++)
		progress = domainCall(handle, "agent.purgeNext", {
			...header(),
			target,
			actor: { kind: "scheduler" },
			input: { jobId: "parity", generation: 1, page: { cursor: progress?.cursor ?? null, limit: 10 } },
		});
	expect(vectorParity(db)).toEqual(intact(0));
});
