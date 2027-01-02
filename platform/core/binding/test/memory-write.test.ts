import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type DomainWriteHeader,
	type StagedTranscript,
	domainCall,
	domainParentCall,
	open,
} from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const header = (requestId: string, agentId = "writer", project: string | null = "alpha"): DomainWriteHeader => ({
	requestId,
	now,
	deadlineMs: 5000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: { kind: "agent", scope: { agentId, project, compartmentId: null, sessionKey: null } },
});

function seed(db: ReturnType<ReturnType<typeof open>["connection"]>) {
	const insert = db.prepare(
		`INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted)
		 VALUES (?, ?, ?, ?, 'global', 'fact', ?, ?, ?, ?)`,
	);
	for (const row of [
		["in-scope", "writer", "alpha", 2, 0],
		["other-agent", "another", "alpha", 2, 0],
		["other-project", "writer", "beta", 2, 0],
		["deleted", "writer", "alpha", 2, 1],
	] as const) {
		const [id, agent, project, version, deleted] = row;
		insert.run(id, id, agent, project, now, now, version, deleted);
	}
}

const ids = ["in-scope", "other-agent", "other-project", "deleted"];

const mutation = { changedBy: "operator label", reason: "test correction" };
const audit = { actor: "operator label", actorType: "operator", reason: "maintenance" } as const;

test("a project-limited administrator can mutate a projectless memory", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.prepare("UPDATE memories SET project=NULL WHERE id='in-scope'").run();
		const request = (requestId: string): DomainWriteHeader => ({
			...header(requestId),
			actor: {
				kind: "principal",
				principal: {
					kind: "legacy",
					credential: { kind: "token", id: "scoped-admin" },
					role: "admin",
					permissions: ["modify", "forget"],
					allowedProjects: ["alpha"],
					boundAgentId: null,
				},
			},
			target: { kind: "memory", agentId: null, project: null },
		});
		const forget = (id: string) =>
			domainCall(handle, "memory.forget", {
				...request(`forget-${id}`),
				input: { ...mutation, memory: { id } },
			});
		expect(() => forget("other-project")).toThrow("not_found");
		expect(
			domainCall(handle, "memory.modify", {
				...request("pin"),
				input: { ...mutation, memory: { id: "in-scope" }, patch: { pinned: 1 } },
			}).status,
		).toBe("updated");
		expect(db.prepare("SELECT pinned FROM memories WHERE id='in-scope'").get()).toEqual({ pinned: 1 });
		expect(
			domainCall(handle, "memory.modify", {
				...request("unpin"),
				input: { ...mutation, memory: { id: "in-scope" }, patch: { pinned: 0 } },
			}).status,
		).toBe("updated");
		expect(forget("in-scope").status).toBe("deleted");
		expect(db.prepare("SELECT project,is_deleted FROM memories WHERE id='in-scope'").get()).toEqual({
			project: null,
			is_deleted: 1,
		});
	} finally {
		handle.close();
	}
});

test("remember registers the exact local agent only if its memory write commits", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const agent = (id: string) => db.prepare("SELECT id, read_policy FROM agents WHERE id=?").get(id);
		const remember = (id: string, supersedes: string | null = null) =>
			domainCall(handle, "memory.remember", {
				...header(id, id, null),
				input: {
					maxContentChars: 100,
					chunkTargetChars: 50,
					input: { content: "A new local memory." },
					supersede: supersedes ? { memory: { id: supersedes }, reason: null } : null,
				},
			});
		expect(() => remember("failed-remember-agent", "no-such-memory")).toThrow("not_found");
		expect(agent("failed-remember-agent")).toBeNull();
		db.core("shards.fts_prepare_writer", {});
		const saved = remember("new-remember-agent");
		expect(saved.memories).toHaveLength(1);
		expect(agent("new-remember-agent")).toEqual({ id: "new-remember-agent", read_policy: "isolated" });
		expect(
			db
				.prepare(`SELECT k.agent_id FROM fts_shard_members f
				JOIN fts_shard_keys k ON k.id=f.partition_id AND k.retired_generation IS NULL
				JOIN memories m ON m.rowid=f.rowid WHERE f.base='memories_fts' AND m.id=?`)
				.get(saved.memories[0]?.id ?? ""),
		).toEqual({ agent_id: "new-remember-agent" });
	} finally {
		handle.close();
	}
});

test("remember stores UTF-8 replacement bytes for unpaired input without changing paired emoji", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		domainCall(handle, "memory.remember", {
			...header("cut-emoji", "default", null),
			input: {
				maxContentChars: 100,
				chunkTargetChars: 50,
				input: { content: "A \ud83d B \udc00 C 🙂" },
			},
		});
		expect(handle.connection().prepare("SELECT hex(content) AS bytes FROM memories").all()).toEqual([
			{ bytes: "4120EFBFBD204220EFBFBD204320F09F9982" },
		]);
	} finally {
		handle.close();
	}
});

test("remember supersedes while an old narrowing link awaits repair", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const insert = db.prepare(`INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,version)
			VALUES (?,?,'default',?,'fact',?,?,2)`);
		insert.run("predecessor", "Public predecessor", "global", now, now);
		insert.run("narrowing", "Former replacement with a narrower audience", "private", now, now);
		db.prepare("UPDATE organization SET claimed_at=? WHERE id=1").run(now);
		db.prepare("UPDATE memories SET superseded_by=? WHERE id=?").run("narrowing", "predecessor");
		const remember = (requestId: string, version: number, visibility: "global" | "private" = "global") =>
			domainCall(handle, "memory.remember", {
				...header(requestId, "default", null),
				input: {
					input: { content: "A new replacement", visibility },
					maxContentChars: 100,
					chunkTargetChars: 50,
					supersede: { memory: { id: "predecessor", version }, reason: null },
				},
			});
		const successor = () => db.prepare("SELECT superseded_by FROM memories WHERE id='predecessor'").get();
		const detachments = () => db.prepare("SELECT memory_id FROM memory_history WHERE event='supersede_detached'").all();
		expect(() => remember("rejected-replacement", 1)).toThrow("version_conflict");
		expect(successor()).toEqual({ superseded_by: "narrowing" });
		expect(detachments()).toEqual([]);
		expect(() => remember("wrong-visibility", 2, "private")).toThrow("supersedes target rejected: scope_mismatch");
		expect(successor()).toEqual({ superseded_by: "narrowing" });
		expect(detachments()).toEqual([]);
		expect(db.prepare("SELECT id FROM memories ORDER BY id").all()).toEqual([
			{ id: "narrowing" },
			{ id: "predecessor" },
		]);
		const saved = remember("same-audience-replacement", 2);
		expect(saved.superseded).toBe("superseded");
		expect(saved.memories).toHaveLength(1);
		expect(successor()).toEqual({ superseded_by: saved.memories[0]?.id });
		expect(detachments()).toEqual([{ memory_id: "narrowing" }]);
	} finally {
		handle.close();
	}
});

test("remember stores raw structured evidence without applying graph mutations", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const structured = {
			entities: [{ source: "planet", relationship: "orbits", target: "star", note: "context" }],
			aspects: [
				{ entity: "planet", aspect: "surface", value: "rocky" },
				{ entityName: "planet", aspect: "orbit" },
			],
		};
		expect(
			handle.call(
				"memory.remember",
				{
					...header("structured-evidence"),
					operation: {
						op: "memory.remember",
						input: {
							maxContentChars: 100,
							chunkTargetChars: 50,
							input: { content: "Structured astronomical observation", structured },
						},
					},
				},
				"structured-evidence",
			),
		).toMatchObject({ structured: true });
		const db = handle.connection();
		const saved = db.prepare("SELECT evidence_meta FROM memories WHERE agent_id='writer'").get();
		if (typeof saved?.evidence_meta !== "string") throw new Error("Missing structured evidence");
		expect(JSON.parse(saved.evidence_meta)).toEqual(structured);
		expect(db.prepare("SELECT COUNT(*) AS count FROM entities").get()).toEqual({ count: 0 });
	} finally {
		handle.close();
	}
});

test("legacy agent registration is limited to scheduler-owned agent-only requests", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const run = (requestId: string, actor: DomainWriteHeader["actor"], project: string | null) =>
			handle.call(
				"agent.ensureLegacyRegistration",
				{
					...header(requestId, "registry-target", project),
					actor,
					operation: { op: "agent.ensureLegacyRegistration", input: {} },
				},
				requestId,
			);
		expect(() => run("registry-unauthorized", header("x").actor, null)).toThrow("permission");
		expect(() => run("registry-ambiguous", { kind: "scheduler" }, "alpha")).toThrow("agent-only");
		expect(run("registry-create", { kind: "scheduler" }, null)).toEqual({ changed: 1 });
		db.exec("UPDATE agents SET read_policy='shared' WHERE id='registry-target'");
		expect(run("registry-existing", { kind: "scheduler" }, null)).toEqual({ changed: 0 });
		expect(db.prepare("SELECT read_policy FROM agents WHERE id='registry-target'").get()).toEqual({
			read_policy: "shared",
		});
	} finally {
		handle.close();
	}
});

test("object-targeted memory writes resolve the row and fence receipt replay to its resolved scope", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		const modify = (requestId: string, agentId: string | null, project: string | null) =>
			handle.call(
				"memory.modify",
				{
					...header(requestId),
					target: { kind: "memory", agentId, project },
					operation: {
						op: "memory.modify",
						input: { ...mutation, memory: { id: "in-scope", version: 2 }, patch: { tags: "changed" } },
					},
				},
				requestId,
			);
		expect(() => modify("wrong-agent", "another", "alpha")).toThrow("not_found");
		expect(() => modify("wrong-project", "writer", "beta")).toThrow("not_found");
		const saved = modify("resolved-scope", null, null);
		expect(saved).toMatchObject({ status: "updated", newVersion: 3 });
		expect(modify("resolved-scope", null, null)).toEqual(saved);
		db.exec("UPDATE memories SET project='beta' WHERE id='in-scope'");
		expect(() => modify("resolved-scope", null, null)).toThrow("AUTHORITY_CHANGED");
		expect(db.prepare("SELECT version, tags FROM memories WHERE id='in-scope'").get()).toEqual({
			version: 3,
			tags: "changed",
		});
	} finally {
		handle.close();
	}
});

const cases = [
	[
		"modify",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.modify", {
				...header("modify"),
				input: { ...mutation, memory: { id: "in-scope", version: 2 }, patch: { tags: "changed" } },
			}),
		{ status: "updated", newVersion: 3 },
	],
	[
		"forget",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.forget", {
				...header("forget"),
				input: { ...mutation, memory: { id: "in-scope", version: 2 } },
			}),
		{ status: "deleted", newVersion: 3 },
	],
	[
		"recover",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.recover", {
				...header("recover"),
				input: { ...mutation, memory: { id: "deleted", version: 2 }, retentionWindowMs: 86_400_000 },
			}),
		{ status: "recovered", newVersion: 3 },
	],
	[
		"supersede",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.supersede", {
				...header("supersede"),
				input: { ...mutation, memoryId: "in-scope", supersededBy: "successor" },
			}),
		{ status: "superseded", newVersion: 3 },
	],
	[
		"deduplicate",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.deduplicate", {
				...header("deduplicate"),
				input: { keeper: { id: "successor", version: 2 }, duplicates: [{ id: "in-scope", version: 2 }], audit },
			}),
		{ keeperId: "successor", removed: 1 },
	],
	[
		"forget stale",
		(h: ReturnType<typeof open>) =>
			domainCall(h, "memory.forgetStaleBatch", {
				...header("stale"),
				input: { memoryIds: ["in-scope", "other-project"], audit, maxConfidence: 0.5, maxAccessDays: 10, limit: 2 },
			}),
		1,
	],
] as const;

for (const [name, perform, expected] of cases) {
	test(`native ${name} settles exact-scope state and replays its receipt`, () => {
		const handle = open(":memory:", { networkFilesystem: false, now });
		try {
			const db = handle.connection();
			seed(db);
			db.prepare("UPDATE memories SET deleted_at=? WHERE id='deleted'").run(now);
			db.exec(`INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted)
			SELECT 'successor',content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted FROM memories WHERE id='in-scope';
			UPDATE memories SET confidence=0.1, last_accessed='2025-01-01T00:00:00.000Z' WHERE id IN ('in-scope','other-project');`);
			const result = perform(handle);
			if (typeof expected === "number") expect(result).toBe(expected);
			else expect(result).toMatchObject(expected);
			expect(perform(handle)).toEqual(result);
			expect(db.prepare("SELECT version,is_deleted FROM memories WHERE id='other-project'").get()).toEqual({
				version: 2,
				is_deleted: 0,
			});
		} finally {
			handle.close();
		}
	});
}

test("deduplication preserves a manual override on either cluster member", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.exec(`INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted)
			SELECT 'copy',content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted FROM memories WHERE id='in-scope'`);
		const deduplicate = (requestId: string, keeper: string, duplicate: string) =>
			domainCall(handle, "memory.deduplicate", {
				...header(requestId),
				input: { keeper: { id: keeper, version: 2 }, duplicates: [{ id: duplicate, version: 2 }], audit },
			});
		db.exec("UPDATE memories SET manual_override=1 WHERE id='copy'");
		expect(deduplicate("protected-loser", "in-scope", "copy")).toBeNull();
		expect(deduplicate("protected-keeper", "copy", "in-scope")).toBeNull();
		expect(db.prepare("SELECT COUNT(*) n FROM memory_history WHERE memory_id IN ('copy','in-scope')").get()).toEqual({
			n: 0,
		});
		db.exec("UPDATE memories SET manual_override=0 WHERE id='copy'");
		expect(deduplicate("unprotected", "in-scope", "copy")).toEqual({ keeperId: "in-scope", removed: 1 });
		expect(
			db
				.prepare(
					"SELECT actor_type,json_extract(metadata,'$.duplicateOf') AS keeper FROM memory_history WHERE memory_id='copy' AND event='deleted'",
				)
				.get(),
		).toEqual({ actor_type: "operator", keeper: "in-scope" });
	} finally {
		handle.close();
	}
});

test("exact deduplication rechecks the selected hash even at the same revision", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.exec(`INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted,content_hash)
			SELECT 'repair-copy',content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted,'witnessed-hash' FROM memories WHERE id='in-scope';
			UPDATE memories SET content_hash='changed-hash' WHERE id='in-scope'`);
		const payload = {
			...header("same-version-stale-hash"),
			operation: {
				op: "memory.deduplicate",
				input: {
					keeper: { id: "repair-copy", version: 2 },
					duplicates: [{ id: "in-scope", version: 2 }],
					contentHash: "witnessed-hash",
					audit,
				},
			},
		};
		expect(handle.call("memory.deduplicate", payload, payload.requestId)).toBeNull();
		expect(db.prepare("SELECT is_deleted,version FROM memories WHERE id='in-scope'").get()).toEqual({
			is_deleted: 0,
			version: 2,
		});
		db.exec(`DROP INDEX idx_memories_content_hash_unique;
			UPDATE memories SET content_hash='witnessed-hash' WHERE id IN ('in-scope','other-project')`);
		const requestId = "same-version-current-hash";
		const current = {
			...payload,
			requestId,
			actor: { kind: "scheduler" },
			operation: {
				...payload.operation,
				input: {
					...payload.operation.input,
					audit: { ...audit, actorType: "daemon" },
					duplicates: [...payload.operation.input.duplicates, { id: "other-project", version: 2 }],
				},
			},
		};
		expect(handle.call("memory.deduplicate", current, requestId)).toEqual({ keeperId: "repair-copy", removed: 1 });
		expect(db.prepare("SELECT is_deleted,version FROM memories WHERE id='other-project'").get()).toEqual({
			is_deleted: 0,
			version: 2,
		});
		db.prepare("UPDATE organization SET claimed_at=? WHERE id=1").run(now);
		expect(() => handle.call("memory.deduplicate", current, requestId)).toThrow("permission");
	} finally {
		handle.close();
	}
});

test("semantic dedup checks the current vectors rather than trusting compared IDs", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.exec(`DROP TABLE IF EXISTS vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);
			INSERT INTO memories(id,content,agent_id,project,visibility,type,created_at,updated_at,version,is_deleted)
			SELECT 'semantic-copy', 'comparison text',agent_id,project,visibility,type,created_at,updated_at,version,is_deleted FROM memories WHERE id='in-scope'`);
		const insert =
			db.prepare(`INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text)
			VALUES(?,?,?,'writer','memory',3,?,?,'')`);
		for (const [id, memory, vector] of [
			["keeper-vector", "in-scope", new Float32Array([1, 0, 0])],
			["copy-vector", "semantic-copy", new Float32Array([0, 1, 0])],
		] as const) {
			insert.run(id, memory, id, vector, now);
			db.prepare("INSERT INTO vec_embeddings VALUES(?,?)").run(id, vector);
		}
		const run = (requestId: string) =>
			handle.call(
				"memory.deduplicate",
				{
					...header(requestId),
					operation: {
						op: "memory.deduplicate",
						input: {
							keeper: { id: "in-scope", version: 2 },
							duplicates: [{ id: "semantic-copy", version: 2 }],
							audit,
							semantic: {
								seedId: "in-scope",
								threshold: 0.9,
								members: [
									{ memoryId: "in-scope", embeddingId: "keeper-vector", content: "in-scope" },
									{ memoryId: "semantic-copy", embeddingId: "copy-vector", content: "comparison text" },
								],
							},
						},
					},
				},
				requestId,
			);
		expect(run("vectors-diverged")).toBeNull();
		expect(db.prepare("SELECT is_deleted FROM memories WHERE id='semantic-copy'").get()).toEqual({ is_deleted: 0 });
		const matching = new Float32Array([1, 0, 0]);
		db.prepare("UPDATE embeddings SET vector=? WHERE id='copy-vector'").run(matching);
		db.prepare("UPDATE vec_embeddings SET embedding=? WHERE id='copy-vector'").run(matching);
		expect(run("vectors-current")).toEqual({ keeperId: "in-scope", removed: 1 });
	} finally {
		handle.close();
	}
});

test("reflection answer and its episodic memory are one native parent effect", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		db.prepare(`INSERT INTO daily_reflections(id,agent_id,date,question,memory_ids,summary_ids,created_at)
		 VALUES ('reflection','writer','2026-12-27','Why?','[]','[]',?)`).run(now);
		db.exec("BEGIN IMMEDIATE");
		const input = {
			reflectionId: "reflection",
			sourceAgentId: "writer",
			memoryId: "answer-memory",
			author: { userId: null, credential: "system" },
			answer: "An answer",
		};
		const answer = () => domainParentCall(db, "memory.answerReflection", header("reflection", "writer", null), input);
		expect(answer()).toBe(true);
		expect(answer()).toBe(false);
		expect(db.prepare("SELECT content,memory_kind FROM memories WHERE id='answer-memory'").get()).toEqual({
			content: "An answer",
			memory_kind: "episodic",
		});
		db.exec("ROLLBACK");
		expect(db.prepare("SELECT answer FROM daily_reflections WHERE id='reflection'").get()).toEqual({ answer: null });
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("semantic archive and restore apply only to the witnessed projection", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		seed(db);
		db.exec("UPDATE memories SET memory_kind='derived' WHERE id='in-scope'; BEGIN IMMEDIATE;");
		const apply = (kind: "archive" | "restore", version: number) =>
			domainParentCall(db, "memory.applySemanticEffect", header("semantic"), {
				kind,
				attributeId: "in-scope",
				memory: { id: "in-scope", version },
			});
		expect(apply("archive", 2)).toMatchObject({ id: "in-scope", version: 3 });
		expect(db.prepare("SELECT is_deleted FROM memories WHERE id='in-scope'").get()).toEqual({ is_deleted: 1 });
		expect(
			db.core("domain.parent", {
				header: header("semantic"),
				operation: {
					op: "memory.applySemanticEffect",
					input: {
						kind: "restore",
						attributeId: "in-scope",
						memory: { id: "in-scope", version: 3 },
						changedBy: "proposal reviewer",
						reason: "Restore authoritative claim",
					},
				},
			}),
		).toMatchObject({ id: "in-scope", version: 4 });
		expect(db.prepare("SELECT changed_by, reason FROM memory_history WHERE event='recovered'").get()).toEqual({
			changed_by: "proposal reviewer",
			reason: "Restore authoritative claim",
		});
		db.exec("ROLLBACK");
		expect(db.prepare("SELECT version FROM memories WHERE id='in-scope'").get()).toEqual({ version: 2 });
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("staging settles only the witnessed source vector under the current staging profile", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		const profileId = JSON.stringify({ model: "test-model", dimensions: 3 });
		const profile = JSON.stringify({ fingerprint: profileId, model: "test-model", dimensions: 3 });
		db.exec(
			"CREATE VIRTUAL TABLE IF NOT EXISTS vec_embeddings_staging USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		db.prepare(
			"INSERT INTO embedding_index_state(id,active_profile_json,staging_profile_json,state,created_at,updated_at) VALUES(1,?,?,'building',?,?)",
		).run(profile, profile, now, now);
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at) VALUES('base','hash',zeroblob(12),3,'source_chunk','source:chunk','text','default',?)",
		).run(now);
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES('archived','Archived',?,?)").run(now, now);
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,agent_id,created_at) VALUES('archive-base','hash',zeroblob(12),3,'source_chunk','source:chunk','text','archived',?)",
		).run(now);
		db.prepare("UPDATE agents SET archived_at=? WHERE id='archived'").run(now);
		db.prepare(
			"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES('archived','legacy-archive:archived',1,'fenced',?)",
		).run(now);
		const stage = (agentId: string, witness = profileId, activeId: string | null = "base") =>
			domainCall(handle, "memory.stageEmbeddings", {
				...header(crypto.randomUUID()),
				target: { kind: "workspace" },
				input: {
					profileId: witness,
					model: "test-model",
					dimensions: 3,
					slot: "staging",
					items:
						activeId === null
							? []
							: [
									{
										activeId,
										agentId,
										compartmentId: null,
										sourceType: "source_chunk",
										sourceId: "source:chunk",
										contentHash: "hash",
										chunkText: "text",
										vector: [0, 1, 0],
									},
								],
				},
			});
		expect(stage("other")).toMatchObject({ changed: 0 });
		expect(stage("default", "{}")).toMatchObject({ changed: 0 });
		expect(stage("default")).toMatchObject({ changed: 1 });
		expect(
			db.prepare("SELECT agent_id,source_type,source_id,hex(vector) vector FROM embeddings_staging").all(),
		).toEqual([
			{
				agent_id: "default",
				source_type: "source_chunk",
				source_id: "source:chunk",
				vector: "000000000000803F00000000",
			},
		]);
		expect(db.prepare("SELECT count(*) n FROM vec_embeddings_staging").get()).toEqual({ n: 1 });
		expect(stage("archived", profileId, "archive-base")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT agent_id FROM embeddings_staging WHERE id='archive-base'").get()).toEqual({
			agent_id: "archived",
		});
		expect(db.prepare("SELECT count(*) n FROM vec_embeddings_staging").get()).toEqual({ n: 2 });
		db.prepare("UPDATE agent_purge_progress SET job_id='purge-fixture' WHERE agent_id='archived'").run();
		expect(stage("archived", profileId, "archive-base")).toEqual({ changed: 0 });
		expect(stage("archived", profileId, null)).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id FROM embeddings_staging").all()).toEqual([{ id: "base" }]);
		expect(db.prepare("SELECT count(*) n FROM vec_embeddings_staging").get()).toEqual({ n: 1 });
	} finally {
		handle.close();
	}
});

test("repair vectors use the active profile and cannot cross the selected agent", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		const profile = JSON.stringify({ model: "test-model", dimensions: 3 });
		db.exec(
			"DROP TABLE vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
		);
		db.prepare(
			"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
		).run(JSON.stringify({ fingerprint: profile, model: "test-model", dimensions: 3 }), now, now);
		db.prepare(
			"INSERT INTO memories(id,type,content,content_hash,agent_id,created_at,updated_at) VALUES('repair-target','fact','legacy content',NULL,'default',?,?)",
		).run(now, now);
		db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES('archived','Archived',?,?)").run(now, now);
		db.prepare(
			"INSERT INTO memories(id,type,content,content_hash,agent_id,created_at,updated_at) VALUES('archive-target','fact','archived content',NULL,'archived',?,?)",
		).run(now, now);
		db.prepare("UPDATE agents SET archived_at=? WHERE id='archived'").run(now);
		db.prepare(
			"INSERT INTO agent_purge_progress(agent_id,job_id,generation,phase,updated_at) VALUES('archived','legacy-archive:archived',1,'fenced',?)",
		).run(now);
		db.exec("BEGIN IMMEDIATE");
		const repair = (agentId: string, profileId: string, leaseId?: string, includeArchived = false) =>
			db.core("domain.parent", {
				header: { ...header("repair-vector"), target: { kind: "workspace" } },
				operation: {
					op: "memory.repairEmbeddings",
					input: {
						profileId,
						model: "test-model",
						dimensions: 3,
						leaseId,
						items: [
							...(includeArchived
								? [
										{
											id: "archive-target",
											agentId: "archived",
											content: "archived content",
											contentHash: null,
											vector: [1, 0, 0],
										},
									]
								: []),
							{ id: "repair-target", agentId, content: "legacy content", contentHash: null, vector: [1, 0, 0] },
						],
					},
				},
			});
		expect(repair("default", profile, "missing-lease")).toMatchObject({ count: 0, leaseLost: true });
		expect(repair("default", "{}")).toMatchObject({ count: 0, profileChanged: true });
		expect(repair("other", profile)).toMatchObject({ count: 0, stale: 1 });
		expect(db.prepare("SELECT content_hash FROM memories WHERE id='repair-target'").get()).toEqual({
			content_hash: null,
		});
		expect(repair("default", profile, undefined, true)).toMatchObject({
			count: 2,
			successful: [
				{ id: "archive-target", contentHash: expect.any(String) },
				{ id: "repair-target", contentHash: expect.any(String) },
			],
		});
		expect(db.prepare("SELECT agent_id FROM embeddings WHERE source_id='archive-target'").get()).toEqual({
			agent_id: "archived",
		});
		const row = db
			.prepare(
				"SELECT e.agent_id,e.content_hash=m.content_hash hash_matches,hex(e.vector) vector FROM embeddings e JOIN memories m ON m.id=e.source_id WHERE m.id='repair-target'",
			)
			.get();
		expect(row).toEqual({ agent_id: "default", hash_matches: 1, vector: "0000803F0000000000000000" });
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("workspace repair history cannot be redirected into an agent partition", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		db.exec("BEGIN IMMEDIATE");
		const request = (target: DomainWriteHeader["target"]) =>
			db.core("domain.parent", {
				header: { ...header("repair-audit"), target },
				operation: {
					op: "memory.workspaceRepairAudit",
					input: { repairAction: "resync", audit, affected: 4, message: "Recovered projections" },
				},
			});
		expect(() => request(header("repair-audit").target)).toThrow();
		expect(request({ kind: "workspace" })).toEqual({ changed: 1 });
		expect(
			db
				.prepare(
					"SELECT memory_id,agent_id,compartment_id,json_extract(metadata,'$.affected') affected FROM memory_history",
				)
				.all(),
		).toEqual([{ memory_id: "system", agent_id: null, compartment_id: null, affected: 4 }]);
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("proposal authorship comes from the exact pending projection, not its applying actor", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		seed(db);
		db.exec(`BEGIN IMMEDIATE;
			UPDATE memories SET memory_kind='derived', author_user_id='applicant' WHERE id='in-scope';
			INSERT INTO ontology_proposals(id,agent_id,operation,payload,author_user_id) VALUES
			 ('valid','writer','add_claim_value','{}','source-author'),('unrelated','writer','add_claim_value','{}','other-author');
			INSERT INTO entity_attributes(id,agent_id,kind,content,normalized_content,memory_id,proposal_id)
			 VALUES('in-scope','writer','fact','claim','claim','in-scope','valid');`);
		const attribute = (proposalId: string) =>
			db.core("domain.parent", {
				header: header("proposal-author"),
				operation: {
					op: "memory.applySemanticEffect",
					input: { kind: "attributeAuthor", memoryId: "in-scope", proposalId },
				},
			});
		const stored = () => db.prepare("SELECT author_user_id FROM memories WHERE id='in-scope'").get();
		expect(() => attribute("unrelated")).toThrow();
		expect(stored()).toEqual({ author_user_id: "applicant" });
		expect(attribute("valid")).toMatchObject({ id: "in-scope", version: 2 });
		expect(stored()).toEqual({ author_user_id: "source-author" });
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

function legacyWriter(authorUserId?: string, boundAgentId: string | null = "writer"): DomainWriteHeader["actor"] {
	return {
		kind: "principal",
		principal: {
			kind: "legacy",
			credential: { kind: "token", id: boundAgentId === null ? "admin-token" : "writer-token" },
			role: boundAgentId === null ? "admin" : "agent",
			permissions: ["remember", "modify", "forget", "recover"],
			authorUserId,
			boundAgentId,
			allowedProjects: null,
		},
	};
}

test("reflection answers store a legacy token's attribution and refuse another author", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		db.prepare(`INSERT INTO daily_reflections(id,agent_id,date,question,memory_ids,summary_ids,created_at)
		 VALUES ('reflection','writer','2026-12-27','Why?','[]','[]',?)`).run(now);
		db.exec("BEGIN IMMEDIATE");
		const answer = (userId: string) =>
			domainParentCall(
				db,
				"memory.answerReflection",
				{ ...header("reflection", "writer", null), actor: legacyWriter("token-user") },
				{
					reflectionId: "reflection",
					sourceAgentId: "writer",
					memoryId: "answer-memory",
					author: { userId, credential: "token:writer-token" },
					answer: "An answer",
				},
			);
		expect(() => answer("someone-else")).toThrow("AUTHORITY_CHANGED");
		expect(answer("token-user")).toBe(true);
		expect(db.prepare("SELECT author_user_id FROM memories WHERE id='answer-memory'").get()).toEqual({
			author_user_id: "token-user",
		});
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

for (const kind of ["key", "hash", "source", "chunks"] as const) {
	test(`private ${kind} replay uses the legacy agent, not token author attribution`, () => {
		const handle = open(":memory:", { networkFilesystem: false, now });
		try {
			const input = {
				input: {
					content:
						kind === "chunks"
							? "A first independent paragraph with enough words.\n\nA second independent paragraph with more words."
							: "Shared private fact",
					visibility: "private" as const,
					idempotencyKey: kind === "key" || kind === "chunks" ? "private-replay" : undefined,
					sourceId: kind === "source" ? "private-import" : undefined,
				},
				maxContentChars: kind === "chunks" ? 50 : 800,
				chunkTargetChars: kind === "chunks" ? 50 : 600,
			};
			const remember = (requestId: string, actor: DomainWriteHeader["actor"]) =>
				domainCall(handle, "memory.remember", {
					...header(requestId),
					actor,
					input: {
						...input,
						input: {
							...input.input,
							content:
								requestId !== "original" && (kind === "key" || kind === "source")
									? `Different replay text ${requestId}`
									: input.input.content,
						},
					},
				});
			const saved = remember("original", legacyWriter("writer-user"));
			expect(saved.memories).toHaveLength(kind === "chunks" ? 2 : 1);
			for (const [requestId, actor] of [
				["no-author", legacyWriter()],
				["different-author", legacyWriter("other-user")],
				["unbound-admin", legacyWriter(undefined, null)],
			] as const) {
				const replay = remember(requestId, actor);
				expect(replay.deduplicated).toBe(true);
				expect(replay.memories.map(({ id }) => id)).toEqual(saved.memories.map(({ id }) => id));
			}
			expect(handle.connection().prepare("SELECT DISTINCT author_user_id FROM memories").all()).toEqual([
				{ author_user_id: "writer-user" },
			]);
		} finally {
			handle.close();
		}
	});
}

test("legacy token attribution does not own an agent's private memory or tombstone", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.exec("UPDATE memories SET visibility='private',author_user_id='writer-user'");
		const target = { kind: "memory", agentId: null, project: null } as const;
		const edit = (requestId: string, actor: DomainWriteHeader["actor"], id: string) =>
			domainCall(handle, "memory.modify", {
				...header(requestId),
				actor,
				target,
				input: { ...mutation, memory: { id, version: 2 }, patch: { tags: "corrected" } },
			});
		expect(() => edit("wrong-agent", legacyWriter(), "other-agent")).toThrow();
		expect(edit("edit", legacyWriter("different-user"), "in-scope")).toMatchObject({
			status: "updated",
			newVersion: 3,
		});
		const forget = (requestId: string, id: string) =>
			domainCall(handle, "memory.forget", {
				...header(requestId),
				actor: legacyWriter(undefined, null),
				target,
				input: { ...mutation, memory: { id } },
			});
		expect(forget("forget", "in-scope")).toMatchObject({ status: "deleted" });
		expect(forget("tombstone", "in-scope")).toMatchObject({ status: "already_deleted" });
		expect(db.prepare("SELECT is_deleted,author_user_id FROM memories WHERE id='in-scope'").get()).toEqual({
			is_deleted: 1,
			author_user_id: "writer-user",
		});
	} finally {
		handle.close();
	}
});

test("legacy remember can supersede another token's private memory in its agent", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const remember = (requestId: string, actor: DomainWriteHeader["actor"], id?: string) =>
			domainCall(handle, "memory.remember", {
				...header(requestId),
				actor,
				input: {
					input: { content: `Private fact ${requestId}`, visibility: "private" },
					maxContentChars: 800,
					chunkTargetChars: 600,
					supersede: id ? { memory: { id }, reason: null } : null,
				},
			});
		const original = remember("original", legacyWriter("writer-user")).memories[0];
		if (!original) throw new Error("Missing original memory");
		const replacement = remember("replacement", legacyWriter(), original.id);
		expect(replacement.superseded).toBe("superseded");
		expect(handle.connection().prepare("SELECT superseded_by FROM memories WHERE id=?").get(original.id)).toEqual({
			superseded_by: replacement.memories[0]?.id,
		});
	} finally {
		handle.close();
	}
});

test("native remember does not reuse a sibling project's memory", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const input = {
			input: { content: "Shared text", idempotencyKey: "writer-key" },
			maxContentChars: 800,
			chunkTargetChars: 600,
		};
		const alpha = domainCall(handle, "memory.remember", { ...header("alpha"), input });
		const beta = domainCall(handle, "memory.remember", { ...header("beta", "writer", "beta"), input });
		expect(alpha.deduplicated).toBe(false);
		expect(beta.deduplicated).toBe(false);
		expect(beta.memories[0]?.id).not.toBe(alpha.memories[0]?.id);
		const replay = domainCall(handle, "memory.remember", { ...header("retry-alpha"), input });
		expect(replay.deduplicated).toBe(true);
		expect(replay.memories).toEqual(alpha.memories);
	} finally {
		handle.close();
	}
});

test("remember attaches only the witnessed reopened transcript generation", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.exec(`INSERT INTO session_transcript_deletions
			(agent_id,session_key,project,generation,receipt_generation,watermark,opened_at,blocked,ended,phase,counts,hard)
			VALUES ('writer','example','alpha',2,1,'2026-12-25T00:00:00.000Z','2026-12-26T00:00:00.000Z',0,0,'complete','{}',0)`);
		function remember(
			id: string,
			generation?: number,
			capturedAt?: string,
			project = "alpha",
			staged?: StagedTranscript,
		) {
			return domainCall(handle, "memory.remember", {
				...header(id, "writer", project),
				input: {
					input: { content: `memory ${id}`, sourceId: "example", scope: id },
					maxContentChars: 800,
					chunkTargetChars: 600,
					transcript: { content: `transcript ${id}`, harness: "claude-code", generation, capturedAt, staged },
				},
			});
		}
		const transcripts = db.prepare(
			"SELECT session_key,turn_storage,turn_revision,turn_count,project FROM session_transcripts WHERE turn_revision>0",
		);
		const stored = [{ session_key: "example", turn_storage: 1, turn_revision: 1, turn_count: 1, project: "alpha" }];
		const staged = {
			token: "stage",
			revision: 0,
			generation: 2,
			batchCount: 1,
			turnCount: 1,
			bytes: 4,
			change: "change",
		};
		const required = expect.objectContaining({ code: "TRANSCRIPT_STAGE_REQUIRED" });
		remember("before-reopen", 2, "2026-12-25T12:00:00.000Z");
		for (const attempt of [
			() => remember("old-generation", 1, now),
			() => remember("missing-generation", undefined, now),
			() => remember("missing-clock", 2),
			() => remember("other-project", 2, now, "beta"),
			() => remember("unstaged", 2, now),
		])
			expect(attempt).toThrow(required);
		expect(transcripts.all()).toEqual([]);
		expect(db.prepare("SELECT scope FROM memories").all()).toEqual([{ scope: "before-reopen" }]);
		db.exec(`INSERT INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage,turn_staging)
			VALUES('writer','example','','2026-12-27',2,'stage:1');
			INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,role,turn_hash,content)
			VALUES('writer','example',x'80',1,'user',zeroblob(32),char(10)||'User: text')`);
		for (const change of [{ token: "other" }, { revision: 1 }, { generation: 1 }, { batchCount: 2 }])
			expect(() => remember("stale-stage", 2, now, "alpha", { ...staged, ...change })).toThrow(
				expect.objectContaining({ code: "TRANSCRIPT_STAGE_REQUIRED" }),
			);
		expect(db.prepare("SELECT id FROM memories WHERE scope IN ('unstaged','stale-stage')").all()).toEqual([]);
		remember("current", 2, now, "alpha", staged);
		expect(transcripts.all()).toEqual(stored);
		db.exec("UPDATE session_transcript_deletions SET generation=3,blocked=1,phase='prefix'");
		remember("blocked", 3, now);
		expect(transcripts.all()).toEqual(stored);
	} finally {
		handle.close();
	}
});

test("recover keeps old tombstones and restores only a recent, authorized tombstone", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.prepare("UPDATE memories SET deleted_at=? WHERE id='deleted'").run("2026-11-20T00:00:00.000Z");
		const restore = {
			changedBy: "operator",
			reason: "mistake rollback",
			retentionWindowMs: 30 * 86_400_000,
			memory: { id: "deleted", version: 2 },
		};
		expect(() => Reflect.apply(domainCall, undefined, [handle, "memory.recover", { now, input: restore }])).toThrow();
		expect(
			domainCall(handle, "memory.recover", { ...header("sibling-project", "writer", "beta"), input: restore }),
		).toMatchObject({
			status: "not_found",
			memoryId: "deleted",
		});
		db.exec("INSERT INTO compartments(id,key) VALUES(1,'hr'); UPDATE memories SET compartment_id=1 WHERE id='deleted'");
		expect(domainCall(handle, "memory.recover", { ...header("hidden-compartment"), input: restore })).toMatchObject({
			status: "not_found",
			memoryId: "deleted",
		});
		db.exec("UPDATE memories SET compartment_id=NULL WHERE id='deleted'");
		expect(domainCall(handle, "memory.recover", { ...header("outside-retention"), input: restore })).toMatchObject({
			status: "retention_expired",
		});
		expect(db.prepare("SELECT is_deleted,version FROM memories WHERE id='deleted'").get()).toEqual({
			is_deleted: 1,
			version: 2,
		});
		db.prepare("UPDATE memories SET deleted_at=? WHERE id='deleted'").run("2026-12-26T00:00:00.000Z");
		expect(domainCall(handle, "memory.recover", { ...header("inside-retention"), input: restore })).toMatchObject({
			status: "recovered",
			newVersion: 3,
		});
		expect(db.prepare("SELECT is_deleted,deleted_at,version FROM memories WHERE id='deleted'").get()).toEqual({
			is_deleted: 0,
			deleted_at: null,
			version: 3,
		});
		expect(db.prepare("SELECT event,reason FROM memory_history WHERE memory_id='deleted'").all()).toEqual([
			{ event: "recovered", reason: "mistake rollback" },
		]);
	} finally {
		handle.close();
	}
});

test("native insert preserves the producer ID, author, and scoped evidence in its parent transaction", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		seed(db);
		function insert(evidenceId: string) {
			return domainParentCall(db, "memory.insert", header("parent-insert"), {
				id: "producer-id",
				contentHash: "producer-hash",
				normalizedContent: "producer normalized",
				author: { userId: null, credential: "system" },
				evidence: [{ kind: "memory", id: evidenceId }],
				input: { content: "evidence-derived record", scope: "producer-scope", createdAt: now },
			});
		}
		db.exec("BEGIN IMMEDIATE");
		expect(insert("in-scope")).toMatchObject({ id: "producer-id", version: 1, embedded: false });
		expect(
			db
				.prepare("SELECT content_hash,normalized_content,scope,agent_id,project FROM memories WHERE id='producer-id'")
				.get(),
		).toEqual({
			content_hash: "producer-hash",
			normalized_content: "producer normalized",
			scope: "producer-scope",
			agent_id: "writer",
			project: "alpha",
		});
		expect(db.prepare("SELECT actor_credential FROM audit_events WHERE target_id='producer-id'").get()).toEqual({
			actor_credential: "system",
		});
		expect(db.prepare("SELECT evidence_id FROM evidence_citations WHERE derived_id='producer-id'").get()).toEqual({
			evidence_id: "in-scope",
		});
		db.exec("ROLLBACK");
		expect(db.prepare("SELECT id FROM memories WHERE id='producer-id'").all()).toEqual([]);
		expect(db.prepare("SELECT evidence_id FROM evidence_citations WHERE derived_id='producer-id'").all()).toEqual([]);
		for (const bad of ["other-agent", "other-project", "deleted"]) {
			db.exec("BEGIN IMMEDIATE");
			expect(() => insert(bad)).toThrow(/evidence missing from target scope/);
			db.exec("ROLLBACK");
		}
		db.exec("UPDATE memories SET visibility='private',author_user_id='previous-writer' WHERE id='in-scope'");
		db.exec("BEGIN IMMEDIATE");
		const derived = domainParentCall(
			db,
			"memory.insert",
			{ ...header("legacy-citation"), actor: legacyWriter() },
			{
				id: "legacy-derived",
				contentHash: "legacy-derived-hash",
				normalizedContent: "derived from private evidence",
				author: { userId: null, credential: "token:writer-token" },
				evidence: [{ kind: "memory", id: "in-scope" }],
				input: { content: "derived from private evidence", createdAt: now },
			},
		);
		expect(derived.id).toBe("legacy-derived");
		db.exec("COMMIT");
		expect(db.prepare("SELECT evidence_id FROM evidence_citations WHERE derived_id='legacy-derived'").get()).toEqual({
			evidence_id: "in-scope",
		});
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("records scoped access once across owner restart and refuses changed request contents", () => {
	const dir = mkdtempSync(join(tmpdir(), "memory-access-"));
	const path = join(dir, "signet.db");
	try {
		const first = open(path, { networkFilesystem: false, now });
		const input = { memoryIds: [...ids, "in-scope"] };
		try {
			seed(first.connection());
			expect(domainCall(first, "memory.recordAccess", { ...header("access"), input })).toEqual({ changed: 1 });
		} finally {
			first.close();
		}
		const second = open(path, { networkFilesystem: false, now });
		try {
			expect(domainCall(second, "memory.recordAccess", { ...header("access"), input })).toEqual({ changed: 1 });
			expect(() =>
				domainCall(second, "memory.recordAccess", { ...header("access"), input: { memoryIds: ["in-scope"] } }),
			).toThrow(/request id|REQUEST_ID_CONFLICT/i);
			expect(() => domainCall(second, "memory.recordAccess", { ...header("access", "another"), input })).toThrow();
			expect(
				second.connection().prepare("SELECT id,access_count,last_accessed FROM memories ORDER BY id").all(),
			).toEqual([
				{ id: "deleted", access_count: 0, last_accessed: null },
				{ id: "in-scope", access_count: 1, last_accessed: "2026-12-27 00:00:00" },
				{ id: "other-agent", access_count: 0, last_accessed: null },
				{ id: "other-project", access_count: 0, last_accessed: null },
			]);
		} finally {
			second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("recording delivered recall honors reader reach and search filters", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		const input = {
			memoryIds: [...ids],
			recall: {
				reader: {
					principal: { kind: "local" },
					requestedReach: { kind: "own", agentId: "writer" },
					projects: null,
					now,
				},
				filters: { project: "alpha" },
			},
		} as const;
		expect(() =>
			domainCall(handle, "memory.recordAccess", {
				...header("wrong-access-agent", "another", null),
				input: { ...input, memoryIds: [...ids] },
			}),
		).toThrow("AUTHORITY_CHANGED");
		expect(
			domainCall(handle, "memory.recordAccess", {
				...header("recall-access", "writer", null),
				input: { ...input, memoryIds: [...ids] },
			}),
		).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id FROM memories WHERE access_count=1 ORDER BY id").all()).toEqual([{ id: "in-scope" }]);
	} finally {
		handle.close();
	}
});

test("promoted model metadata requires matching vector ownership and active profile", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	const db = handle.connection();
	try {
		seed(db);
		db.prepare(
			"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
		).run(JSON.stringify({ fingerprint: "selected-profile", model: "selected-model", dimensions: 3 }), now, now);
		const insert =
			db.prepare(`INSERT INTO embeddings(id,source_id,content_hash,agent_id,source_type,dimensions,vector,created_at,chunk_text)
			VALUES(?,?,?,'writer','memory',3,X'0000803F0000000000000000',?,'fixture')`);
		insert.run("owns-vector", "in-scope", "hash1", now);
		insert.run("foreign-vector", "other-agent", "hash2", now);
		db.exec("BEGIN IMMEDIATE");
		const promote = (promotionFingerprint: string) =>
			domainParentCall(
				db,
				"memory.setEmbeddingModel",
				{
					...header("promote-embedding-model"),
					target: { kind: "workspace" },
				},
				{ memories: [], model: "selected-model", promotionFingerprint },
			);
		expect(() => promote("stale-profile")).toThrow("AUTHORITY_CHANGED");
		expect(promote("selected-profile")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id FROM memories WHERE embedding_model='selected-model' ORDER BY id").all()).toEqual([
			{ id: "in-scope" },
		]);
		db.exec("ROLLBACK");
		expect(db.prepare("SELECT id FROM memories WHERE embedding_model='selected-model'").all()).toEqual([]);
	} finally {
		if (db.inTransaction) db.exec("ROLLBACK");
		handle.close();
	}
});

test("sets model metadata for live memories in the exact partition at the witnessed version", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		const request = (requestId: string, version: number, model: string | null) =>
			domainCall(handle, "memory.setEmbeddingModel", {
				...header(requestId),
				input: { memories: ids.map((id) => ({ id, version })), model },
			});
		expect(request("stale", 1, "model-old")).toEqual({ changed: 0 });
		expect(request("commit", 2, "model-current")).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id,embedding_model,version FROM memories ORDER BY id").all()).toEqual([
			{ id: "deleted", embedding_model: null, version: 2 },
			{ id: "in-scope", embedding_model: "model-current", version: 2 },
			{ id: "other-agent", embedding_model: null, version: 2 },
			{ id: "other-project", embedding_model: null, version: 2 },
		]);
		expect(request("reset", 2, null)).toEqual({ changed: 1 });
		expect(request("reset", 2, null)).toEqual({ changed: 1 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id='in-scope'").get()).toEqual({
			embedding_model: null,
		});
	} finally {
		handle.close();
	}
});

test("applies only a current embedding witness to the exact live memory version and partition", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		seed(db);
		db.prepare("UPDATE memories SET content_hash = 'body-hash'").run();
		const dimensions = 3;
		db.exec(`DROP TABLE vec_embeddings;
			CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)`);
		const profileId = JSON.stringify({
			profile: "custom:ollama:fixture",
			provider: "ollama",
			model: "fixture",
			dimensions,
		});
		db.prepare(
			"INSERT INTO embedding_index_state(id,active_profile_json,state,created_at,updated_at) VALUES(1,?,'ready',?,?)",
		).run(JSON.stringify({ fingerprint: profileId, model: "fixture", dimensions, provider: "ollama" }), now, now);
		const base = {
			memory: { id: "in-scope", version: 2 },
			model: "fixture",
			contentHash: "body-hash",
			storeId: "embeddings",
			profileId,
			vector: Array.from({ length: dimensions }, (_, index) => (index === 0 ? 1 : 0)),
			dimensions,
		};
		const write = (requestId: string, item = base) =>
			domainCall(handle, "memory.applyEmbedding", {
				...header(requestId),
				input: { items: [item] },
			});
		for (const [name, item] of [
			["wrong agent", { ...base, memory: { id: "other-agent", version: 2 } }],
			["wrong project", { ...base, memory: { id: "other-project", version: 2 } }],
			["deleted", { ...base, memory: { id: "deleted", version: 2 } }],
			["stale version", { ...base, memory: { id: "in-scope", version: 1 } }],
			["stale hash", { ...base, contentHash: "old-hash" }],
			["stale profile", { ...base, profileId: profileId.replace("custom:", "stale:") }],
			["inactive store", { ...base, storeId: "embeddings_staging" }],
		] as const) {
			expect(write(name, item)).toEqual({ written: 0, selected: 1, crossAgentHashConflicts: 0 });
		}
		db.exec(`INSERT INTO classifications(id,name) VALUES ('new-session-label','New session label');
			INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_at)
			VALUES ('session','classified-capture','writer','new-session-label','2026-12-27T00:00:00.000Z')`);
		expect(
			domainCall(handle, "memory.applyEmbedding", {
				...header("session-strengthened-during-provider"),
				target: {
					kind: "agent",
					scope: { agentId: "writer", project: "alpha", compartmentId: null, sessionKey: "classified-capture" },
				},
				input: { items: [base] },
			}),
		).toEqual({ written: 0, selected: 1, crossAgentHashConflicts: 0 });
		expect(db.prepare("SELECT id FROM embeddings").all()).toEqual([]);
		db.exec("UPDATE memories SET visibility='private',author_user_id='previous-writer' WHERE id='in-scope'");
		const writePrivate = () =>
			domainCall(handle, "memory.applyEmbedding", {
				...header("current"),
				actor: legacyWriter(),
				input: { items: [base] },
			});
		const saved = writePrivate();
		expect(saved).toEqual({ written: 1, selected: 1, crossAgentHashConflicts: 0 });
		expect(writePrivate()).toEqual(saved);
		expect(db.prepare("SELECT source_id,dimensions,agent_id FROM embeddings").all()).toEqual([
			{ source_id: "in-scope", dimensions, agent_id: "writer" },
		]);
		expect(db.prepare("SELECT count(*) AS count FROM vec_embeddings").get()).toEqual({ count: 1 });
		expect(db.prepare("SELECT embedding_model FROM memories WHERE id='in-scope'").get()).toEqual({
			embedding_model: "fixture",
		});
		const previous = db.prepare("SELECT id FROM embeddings WHERE source_id='in-scope'").get();
		if (!previous) throw new Error("Missing seeded embedding");
		const changed = domainCall(handle, "memory.modify", {
			...header("same-hash-edit"),
			input: {
				...mutation,
				memory: base.memory,
				patch: { content: "changed representation", contentHash: "body-hash" },
				embeddingConfig: { model: "fixture", dimensions, profile: profileId },
				embeddingVector: [0, 0, 1],
			},
		});
		expect(changed).toMatchObject({ status: "updated", newVersion: 3 });
		expect(db.prepare("SELECT id FROM embeddings WHERE source_id='in-scope'").get()).toEqual(previous);
		expect(db.prepare("SELECT id FROM vec_embeddings").all()).toEqual([previous]);
		expect(db.prepare("SELECT hex(vector) AS vector FROM embeddings WHERE source_id='in-scope'").get()).toEqual({
			vector: "00000000000000000000803F",
		});
	} finally {
		handle.close();
	}
});
