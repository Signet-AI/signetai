import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { expect, test, beforeAll, afterAll } from "bun:test";
import { compartmentFor, ensureCompartmentShards } from "@signet/core";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	classificationCall,
	classify,
	continuation,
	executeClassificationJob,
	mutation,
} from "../../memory/classifications/classifications";
import { isolationPrincipal, rolePermissions } from "../../auth/principal";
import {
	localReaderScope,
	memberPrincipal,
	readerScope,
	seedUserSession,
	sessionPrincipal,
} from "../../../test-support/reader-scope";
import { closeDbAccessor } from "../../db/owner/accessor";
import { repairFtsAdmissionThroughOwner, repairVectorAdmissionThroughOwner } from "../../embeddings/vectors/projection";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import { getDbOwner } from "../../db/owner/runtime";
import { constructContextBlocksViaOwner } from "../context/construction";
import { handleUserPromptSubmit } from "../../http/hooks/hooks";
import { loadMemoryConfig } from "../../config/memory-config";
import { hybridRecall } from "./memory-search";
import { setFtsIndexIncomplete } from "../../db/integrity/fts-index-state";
import { NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID } from "../../sources/providers/native-memory/constants";
import { resolveReadScope, type ReadScope } from "../scope/read-scope";

const timestamp = "2026-11-25T12:00:00.000Z";
const keywordTemplate = mkdtempSync(join(tmpdir(), "keyword-schema-"));
beforeAll(async () => {
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = keywordTemplate;
	try {
		mkdirSync(join(keywordTemplate, "memory"));
		writeFileSync(join(keywordTemplate, "agent.yaml"), "name: Golden\nembedding:\n  provider: none\n");
		await initDbAccessor(join(keywordTemplate, "memory", "memories.db"));
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
	}
});
afterAll(async () => rmSync(keywordTemplate, { recursive: true, force: true }));

async function keywordObservation(hidden = 0, organizationMode = false) {
	const agentId = organizationMode ? "alice-agent" : "default";
	const dir = mkdtempSync(join(tmpdir(), "keyword-golden-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	try {
		mkdirSync(join(dir, "memory"));
		writeFileSync(join(dir, "agent.yaml"), "name: Golden\nembedding:\n  provider: none\n");
		copyFileSync(join(keywordTemplate, "memory", "memories.db"), join(dir, "memory", "memories.db"));
		await initDbAccessor(join(dir, "memory", "memories.db"));
		const raw = loadMemoryConfig(dir);
		const config = {
			...raw,
			search: { ...raw.search, rehearsal_enabled: false, temporal_prior_enabled: false, min_score: 0 },
			pipelineV2: {
				...raw.pipelineV2,
				graph: { ...raw.pipelineV2.graph, enabled: false },
				reranker: { ...raw.pipelineV2.reranker, enabled: false },
				continuity: { ...raw.pipelineV2.continuity, enabled: false },
				feedback: { ...raw.pipelineV2.feedback, enabled: false },
			},
		};
		const reader = organizationMode ? memberPrincipal("alice") : null;
		getSyncDbAccessor().withWriteTx((db) => {
			for (const agent of [agentId, "bob-agent"])
				db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING").run(
					agent,
					agent,
					timestamp,
					timestamp,
				);
			if (reader) db.prepare("UPDATE agents SET kind='personal',owner_user_id='alice' WHERE id=?").run(agentId);
			const insert = db.prepare(
				"INSERT INTO memories(id,content,type,agent_id,created_at,updated_at,updated_by,importance) VALUES (?,?,'fact',?,?,?,'t',0.5)",
			);
			for (const [id, content] of [
				["V1", "alpha alpha status report"],
				["V2", "beta status report notes"],
			])
				insert.run(id, content, agentId, timestamp, timestamp);
			for (let index = 0; index < hidden; index++)
				insert.run(`H${index}`, `alpha private ${index}`, "bob-agent", timestamp, timestamp);
		});
		if (organizationMode) await repairFtsAdmissionThroughOwner(await getDbOwner());
		setFtsIndexIncomplete(false);
		const response = await hybridRecall(
			{
				query: "alpha beta gamma delta",
				limit: 10,
				agentId,
				trackRecallAccess: false,
				readScope: reader
					? readerScope({ organizationMode, reach: { kind: "own", agentId }, compartments: [], projects: null }, reader)
					: localReaderScope({ reach: { kind: "own", agentId }, compartments: [], projects: null }),
			},
			config,
			async () => null,
		);
		expect(response.meta.partial).not.toBe(true);
		expect(response.meta.degradation).not.toBe("fts_incomplete");
		return {
			method: response.method,
			results: response.results.map(({ id, score, source }) => ({ id, score, source })),
		};
	} finally {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("local keyword recall matches the main ad5a3839e golden", async () => {
	expect(await keywordObservation()).toEqual({
		method: "keyword",
		results: [
			{ id: "V1", score: 1, source: "keyword" },
			{ id: "V2", score: 0.73, source: "keyword" },
		],
	});
});

test("keyword scores and ordering cannot observe another agent's corpus", async () => {
	const baseline = await keywordObservation(0, true);
	expect(baseline.results.map((row) => row.id)).toEqual(["V1", "V2"]);
	for (const hidden of [3, 300]) expect(await keywordObservation(hidden, true)).toEqual(baseline);
});

async function openNoninterferenceWorkspace(maintained: boolean) {
	const dir = mkdtempSync(join(tmpdir(), "signet-recall-noninterference-"));
	const previous = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	const close = async () => {
		await closeDbAccessor();
		if (previous === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = previous;
		rmSync(dir, { recursive: true, force: true });
	};
	try {
		mkdirSync(join(dir, "memory"));
		writeFileSync(
			join(dir, "agent.yaml"),
			"name: Noninterference\nembedding:\n  provider: none\nhooks:\n  userPromptSubmit:\n    minScore: 0\n",
		);
		await initDbAccessor(join(dir, "memory", "memories.db"));
		const raw = loadMemoryConfig(dir);
		const config = {
			...raw,
			search: { ...raw.search, rehearsal_enabled: false, min_score: 0 },
			pipelineV2: {
				...raw.pipelineV2,
				graph: { ...raw.pipelineV2.graph, enabled: true },
				traversal: raw.pipelineV2.traversal ? { ...raw.pipelineV2.traversal, enabled: true } : undefined,
				reranker: { ...raw.pipelineV2.reranker, enabled: false },
				continuity: { ...raw.pipelineV2.continuity, enabled: false },
				feedback: { ...raw.pipelineV2.feedback, enabled: false },
			},
		};
		const vector = new Float32Array(Array.from({ length: config.embedding.dimensions }, (_, i) => (i === 0 ? 1 : 0)));
		const seed = (prefix: string, compartment: number | null) =>
			getSyncDbAccessor().withWriteTx((db) => {
				db.prepare(
					"INSERT INTO memories(id,content,type,agent_id,compartment_id,created_at,updated_at,updated_by,importance) VALUES (?,?,'fact','default',?,?,?,'test',0.8)",
				).run(`${prefix}-memory`, `Atlas deployment pipeline ${prefix} evidence`, compartment, timestamp, timestamp);
				db.prepare(
					"INSERT INTO memory_hints(id,memory_id,agent_id,hint,compartment_id,created_at) VALUES (?,?,'default',?,?,?)",
				).run(`${prefix}-hint`, `${prefix}-memory`, `Atlas deployment ${prefix} hint`, compartment, timestamp);
				db.prepare(
					"INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,compartment_id,mentions,created_at,updated_at) VALUES (?,?,?,'project','default',?,10,?,?)",
				).run(
					`${prefix}-entity`,
					prefix === "visible" ? "Atlas deploy" : "Atlas classified",
					prefix === "visible" ? "atlas deploy" : "atlas classified",
					compartment,
					timestamp,
					timestamp,
				);
				db.prepare(
					"INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,weight,compartment_id,created_at,updated_at) VALUES (?,?,'default','deployment','deployment',0.9,?,?,?)",
				).run(`${prefix}-aspect`, `${prefix}-entity`, compartment, timestamp, timestamp);
				for (const linked of [true, false])
					db.prepare(
						"INSERT INTO entity_attributes(id,aspect_id,agent_id,memory_id,kind,content,normalized_content,confidence,importance,status,compartment_id,proposal_evidence,created_at,updated_at) VALUES (?,?,'default',?,'attribute',?,?,1,0.9,'active',?,?,?,?)",
					).run(
						`${prefix}-${linked ? "attribute" : "claim"}`,
						`${prefix}-aspect`,
						linked ? `${prefix}-memory` : null,
						`Atlas deployment pipeline ${prefix} claim`,
						`atlas deployment pipeline ${prefix} claim`,
						compartment,
						JSON.stringify([
							{
								source_kind: "memory",
								source_id: `${prefix}-memory`,
								quote: `Atlas deployment pipeline ${prefix} evidence`,
							},
						]),
						timestamp,
						timestamp,
					);
				db.prepare(
					"INSERT INTO memory_entity_mentions(memory_id,entity_id,mention_text,confidence,created_at) VALUES (?,?, 'Atlas',1,?)",
				).run(`${prefix}-memory`, `${prefix}-entity`, timestamp);
				db.prepare(
					"INSERT INTO session_transcripts(session_key,content,harness,agent_id,compartment_id,created_at,updated_at,completed_at) VALUES (?,?,'codex','default',?,?,?,?)",
				).run(
					`${prefix}-session`,
					`user: Atlas deployment pipeline ${prefix} transcript`,
					compartment,
					timestamp,
					timestamp,
					timestamp,
				);
				db.prepare(
					"INSERT INTO session_transcripts(session_key,content,harness,agent_id,compartment_id,created_at,updated_at,completed_at,turn_storage,turn_revision,turn_count,content_bytes) VALUES (?,'','codex','default',?,?,?,?,1,0,1,?)",
				).run(`${prefix}-rows`, compartment, timestamp, timestamp, timestamp, 44 + prefix.length);
				db.prepare(
					"INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,role,content) VALUES ('default',?,x'80',1,'user',char(10)||?)",
				).run(`${prefix}-rows`, `User: Atlas deployment pipeline ${prefix} row transcript`);
				db.prepare("UPDATE session_transcripts SET turn_revision=1 WHERE session_key=?").run(`${prefix}-rows`);
				for (const kind of ["transcript", "native_memory"])
					db.prepare(
						"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,harness,captured_at,content,updated_at,compartment_id,source_node_id) VALUES ('default',?,?,?,?,?,?,'codex',?,?,?,?,?)",
					).run(
						`${prefix}/${kind}.md`,
						`${prefix}-${kind}-hash`,
						kind,
						`${prefix}-session`,
						`${prefix}-session`,
						`${prefix}-token`,
						timestamp,
						`user: Atlas deployment pipeline ${prefix} ${kind} document`,
						timestamp,
						compartment,
						NATIVE_MEMORY_BRIDGE_SOURCE_NODE_ID,
					);
				db.prepare(
					"INSERT INTO embeddings(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id,compartment_id) VALUES (?,?,?,?, 'memory',?,?,?,'default',?)",
				).run(
					`${prefix}-embedding`,
					`${prefix}-hash`,
					vector,
					vector.length,
					`${prefix}-memory`,
					`Atlas ${prefix}`,
					timestamp,
					compartment,
				);
				const table = compartment === null ? "vec_embeddings" : `vec_embeddings__c${compartment}`;
				db.prepare(`INSERT INTO ${table}(id,embedding) VALUES (?,?)`).run(`${prefix}-embedding`, vector);
			});
		getSyncDbAccessor().withWriteTx((db) => {
			db.exec(
				"INSERT INTO classifications(id,name) VALUES ('cls_recall_hr','Recall HR'),('cls_recall_legal','Recall legal'); INSERT INTO classification_audience VALUES ('cls_recall_hr','user','carol'),('cls_recall_legal','user','carol')",
			);
			ensureEmbeddingIndexState(db, config.embedding);
		});
		seed("visible", null);
		await repairFtsAdmissionThroughOwner(await getDbOwner());
		setFtsIndexIncomplete(false);
		if (maintained) await repairVectorAdmissionThroughOwner(await getDbOwner());
		seedUserSession("carol", "reader-carol", "admin");
		getSyncDbAccessor().withWriteTx((db) => {
			db.prepare("UPDATE users SET compliance=1 WHERE id='carol'").run();
		});
		const compliance = isolationPrincipal({
			...sessionPrincipal("carol"),
			role: "admin",
			permissions: rolePermissions("admin", true),
			compliance: true,
		});
		const outsider = await resolveReadScope(
			{ reach: { kind: "own", agentId: "default" }, projects: null },
			sessionPrincipal("alice"),
		);
		const keywordConfig = {
			...config,
			pipelineV2: { ...config.pipelineV2, graph: { ...config.pipelineV2.graph, enabled: false } },
			search: { ...config.search, temporal_prior_enabled: false },
		};
		const recall = async (readScope: ReadScope, keywordOnly = false) => {
			const response = await hybridRecall(
				{ query: "Atlas deployment pipeline", limit: 10, agentId: "default", readScope, trackRecallAccess: false },
				keywordOnly ? keywordConfig : config,
				async () => (keywordOnly ? null : Array.from(vector)),
			);
			if (keywordOnly) {
				expect(response.method).toBe("keyword");
				expect(response.meta.partial).not.toBe(true);
			}
			return {
				...response,
				results: response.results.map((row) =>
					row.source === "constructed" ? { ...row, created_at: undefined } : row,
				),
				meta: { ...response.meta, timings: undefined },
			};
		};
		let promptSequence = 0;
		const prompt = async (readScope: ReadScope) => {
			const response = await handleUserPromptSubmit(
				{
					author: { userId: null, credential: "local" },
					harness: "codex",
					agentId: "default",
					sessionKey: `proof-${promptSequence++}`,
					userPrompt: "How does Atlas deploy its deployment pipeline?",
				},
				{
					now: () => Date.parse(timestamp),
					loadMemoryConfig: () => config,
					fetchEmbedding: async () => Array.from(vector),
					hybridRecall,
					trackFtsHits: () => {},
				},
				{ readScope },
			);
			return { inject: response.inject, dynamicContext: response.dynamicContext, memoryCount: response.memoryCount };
		};
		const constructed = async () =>
			constructContextBlocksViaOwner(
				await getDbOwner(),
				"default",
				["visible-entity", "hidden-entity"],
				10,
				undefined,
				true,
				outsider,
			);
		return { config, vector, seed, outsider, compliance, recall, prompt, constructed, close };
	} catch (error) {
		await close();
		throw error;
	}
}

test("hybrid recall and prompt injection cannot observe hidden corpus mutations", async () => {
	const workspace = await openNoninterferenceWorkspace(true);
	try {
		const { vector, seed, outsider, compliance, recall, prompt, constructed } = workspace;
		const before = {
			recall: await recall(outsider),
			keyword: await recall(outsider, true),
			prompt: await prompt(outsider),
			constructed: await constructed(),
		};
		expect(before.recall.results.map((r) => r.id)).toContain("visible-memory");
		expect(before.prompt.inject).toContain("visible");
		const compartment = getSyncDbAccessor().withWriteTx((db) => {
			const id = compartmentFor(db, ["cls_recall_hr"]);
			if (id === null) throw new Error("Missing fixture compartment");
			ensureCompartmentShards(db, id, vector.length);
			return id;
		});
		seed("hidden", compartment);
		const snapshot = async () => ({
			recall: await recall(outsider),
			keyword: await recall(outsider, true),
			prompt: await prompt(outsider),
			constructed: await constructed(),
		});
		expect(JSON.stringify(await snapshot())).toBe(JSON.stringify(before));
		getSyncDbAccessor().withWriteTx((db) => {
			for (const [table, key, column] of [
				["memories", "id", "content"],
				["memory_hints", "id", "hint"],
				["memory_artifacts", "source_path", "content"],
				["entities", "id", "name"],
				["entity_attributes", "id", "content"],
			] as const)
				db.prepare(
					`UPDATE ${table} SET ${column}=${column}||' Atlas deployment altered secret' WHERE ${key} LIKE 'hidden%'`,
				).run();
			db.prepare(
				"UPDATE session_transcripts SET content=content||' Atlas deployment altered secret' WHERE session_key='hidden-session'",
			).run();
			db.prepare(
				"INSERT INTO session_transcript_turns(agent_id,session_key,position,revision,role,content) VALUES ('default','hidden-rows',x'81',2,'user',char(10)||'User: Atlas deployment altered secret')",
			).run();
			db.prepare("UPDATE session_transcripts SET turn_revision=2,turn_count=2 WHERE session_key='hidden-rows'").run();
			db.prepare("UPDATE embeddings SET vector=? WHERE id='hidden-embedding'").run(vector);
		});
		expect(JSON.stringify(await snapshot())).toBe(JSON.stringify(before));
		await classify(compliance, { kind: "memory", id: "hidden-memory", agentId: "default" }, "cls_recall_legal");
		expect(JSON.stringify(await snapshot())).toBe(JSON.stringify(before));
		const audience = await resolveReadScope(
			{ reach: { kind: "own", agentId: "default" }, projects: null },
			sessionPrincipal("carol"),
		);
		const audienceResults = (await recall(audience)).results;
		expect(audienceResults.map((r) => r.id)).toContain("hidden-memory");
		expect(audienceResults.map((r) => r.id)).toContain("ontology-claim:hidden-claim");
		expect(audienceResults.some((r) => r.source_path === "hidden/native_memory.md")).toBe(true);
		expect((await prompt(audience)).inject).toContain("hidden");
	} finally {
		await workspace.close();
	}
}, 60000);

test("a hidden classification cannot build a missing vector projection", async () => {
	const observe = async (classified: boolean) => {
		const workspace = await openNoninterferenceWorkspace(false);
		try {
			const { vector, seed, outsider, compliance, recall, prompt, constructed } = workspace;
			const compartment = getSyncDbAccessor().withWriteTx((db) => {
				const id = compartmentFor(db, ["cls_recall_hr"]);
				if (id === null) throw new Error("Missing fixture compartment");
				ensureCompartmentShards(db, id, vector.length);
				return id;
			});
			seed("hidden", compartment);
			const projection = () =>
				getSyncDbAccessor().withReadDb((db) => ({
					repairs: db.prepare("SELECT * FROM vector_shard_repairs ORDER BY projection").all(),
					tables: db
						.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'vec_embeddings%admission%' ORDER BY name")
						.all(),
				}));
			const snapshot = async () => {
				const started = performance.now();
				const outsiderRecall = await recall(outsider);
				const recallMs = performance.now() - started;
				return {
					observed: {
						recall: outsiderRecall,
						keyword: await recall(outsider, true),
						prompt: await prompt(outsider),
						constructed: await constructed(),
						projection: projection(),
					},
					recallMs,
				};
			};
			const initial = await snapshot();
			expect(initial.observed.recall.method).toBe("keyword");
			let phases: string[] = [];
			if (classified) {
				const enqueued = await classificationCall(
					mutation({
						op: "enqueue",
						principal: compliance,
						id: "cls_recall_legal",
						target: { kind: "memory", id: "hidden-memory", agentId: "default" },
						remove: false,
					}),
				);
				if (enqueued.op !== "enqueue") throw new Error("classification_response_mismatch");
				const { jobId } = enqueued.result;
				for (let turn = 0; turn < 20; turn++) {
					const executed = await classificationCall(
						mutation({ op: "execute", principal: continuation(jobId, "default"), jobId }),
					);
					if (executed.op !== "execute") throw new Error("classification_response_mismatch");
					const result = executed.result;
					phases.push(`${result.status}/${result.phase ?? ""}`);
					if (result.status === "complete") break;
				}
				const waiting = await snapshot();
				await repairVectorAdmissionThroughOwner(await getDbOwner());
				const maintained = await snapshot();
				if (phases.at(-1) !== "complete/") await executeClassificationJob(jobId, "default");
				const finished = await snapshot();
				return { initial, waiting, maintained, finished, phases };
			}
			const waiting = await snapshot();
			await repairVectorAdmissionThroughOwner(await getDbOwner());
			const maintained = await snapshot();
			const finished = await snapshot();
			phases = [];
			return { initial, waiting, maintained, finished, phases };
		} finally {
			await workspace.close();
		}
	};
	const control = await observe(false);
	const treated = await observe(true);
	for (const point of ["initial", "waiting", "maintained"] as const)
		expect(JSON.stringify(treated[point].observed)).toBe(JSON.stringify(control[point].observed));
	const { projection: _treatedProjection, ...treatedFinished } = treated.finished.observed;
	const { projection: _controlProjection, ...controlFinished } = control.finished.observed;
	expect(JSON.stringify(treatedFinished)).toBe(JSON.stringify(controlFinished));
	expect(new Set(treated.phases)).toEqual(new Set(["running/waiting-vector-projection"]));
	expect(treated.waiting.observed.recall.method).toBe("keyword");
	expect(treated.maintained.observed.recall.method).toBe("hybrid");
	expect(treated.waiting.recallMs).toBeLessThan(control.waiting.recallMs * 5 + 250);
}, 120000);
