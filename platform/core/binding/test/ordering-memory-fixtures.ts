import { type Context, type Fixtures, local, page, payload, scope, workspace } from "./ordering-domain-fixtures";

export function memoryFixtures({ handle, now }: Context): Fixtures {
	const memory = "ordering-memory-write-seed";
	handle
		.connection()
		.prepare(
			"INSERT INTO memories(id,type,content,agent_id,visibility,created_at,updated_at,version) VALUES(?,'fact','memory write fixture','fixture','global',?,?,1)",
		)
		.run(memory, now, now);
	const lineageMemory = "ordering-lineage-seed";
	handle
		.connection()
		.prepare(
			"INSERT INTO memories(id,type,content,agent_id,visibility,created_at,updated_at) VALUES(?,'fact','lineage fixture','fixture','global',?,?)",
		)
		.run(lineageMemory, now, now);
	const sessionTarget = { kind: "agent", scope: { ...scope, sessionKey: "ordering-lineage" } } as const;
	handle
		.connection()
		.prepare(
			"INSERT INTO session_memories(id,session_key,agent_id,memory_id,source,final_score,rank,was_injected,created_at) VALUES ('ordering-feedback','ordering-lineage','fixture',?,'effective',0.5,0,1,?)",
		)
		.run(lineageMemory, now);
	return {
		"memory.purgeAuthoredPage": () => {
			handle
				.connection()
				.prepare(
					"INSERT INTO memories(id,type,content,agent_id,author_user_id,created_at,updated_at) VALUES('ordering-authored','fact','authored fixture','fixture','ordering-author',?,?)",
				)
				.run(now, now);
			return payload({
				op: "memory.purgeAuthoredPage",
				input: { authorUserId: "ordering-author", classificationId: null, page },
			});
		},
		"memory.saveAggregate": () =>
			payload({
				op: "memory.saveAggregate",
				input: {
					id: "ordering-aggregate",
					query: "Ordering aggregate evidence",
					key: "ordering-aggregate-key",
					contentHash: "ordering-aggregate-hash",
					normalizedContent: "stable aggregate snapshot",
					input: { content: "Stable aggregate snapshot" },
					sourceUses: [{ sourceKind: "memory", sourceId: lineageMemory, sourcePath: null }],
					scope: {
						principal: local.principal,
						now,
						requestedReach: { kind: "own", agentId: scope.agentId },
						projects: null,
					},
					author: { userId: null, credential: "local" },
				},
			}),
		"lineage.invalidate": () =>
			payload({ op: "lineage.invalidate", input: { evidence: { kind: "memory", id: lineageMemory } } }),
		"lineage.recordSessionCandidates": () =>
			payload(
				{
					op: "lineage.recordSessionCandidates",
					input: {
						candidates: [{ id: lineageMemory, effScore: 0.5, source: "effective" }],
						injectedIds: [lineageMemory],
					},
				},
				local,
				{ kind: "agent", scope: { ...scope, sessionKey: "ordering-candidate" } },
			),
		"lineage.trackFts": () =>
			payload({ op: "lineage.trackFts", input: { memoryIds: [lineageMemory] } }, local, sessionTarget),
		"lineage.sessionFeedback": () =>
			payload({ op: "lineage.sessionFeedback", input: { feedback: { [lineageMemory]: 0.5 } } }, local, sessionTarget),
		"recall.claim": () =>
			payload({
				op: "recall.claim",
				input: {
					reader: {
						principal: local.principal,
						now,
						requestedReach: { kind: "own", agentId: scope.agentId },
						projects: null,
					},
					sessionKey: "ordering-recall",
					items: [{ id: lineageMemory }],
					surface: "test",
					mode: "direct",
					includeRecalled: false,
				},
			}),
		"recall.advanceEpoch": () =>
			payload({
				op: "recall.advanceEpoch",
				input: { sessionKey: "ordering-recall", reason: "test", sourceRef: null },
			}),
		"recall.recordSearchObservation": () =>
			payload({
				op: "recall.recordSearchObservation",
				input: {
					route: "test",
					sessionKey: null,
					project: null,
					query: "ordering",
					keywordQuery: null,
					filtersJson: "{}",
					method: "hybrid",
					topScore: 0.5,
					noHits: false,
					durationMs: 1,
					timingsJson: "{}",
					resultsJson: "[]",
					results: [{ id: lineageMemory }],
					cutoff: "2000-01-01T00:00:00.000Z",
				},
			}),
		"memory.commitCompaction": () =>
			payload(
				{
					op: "memory.commitCompaction",
					input: {
						input: {
							summaryId: "ordering-compaction",
							summary: "Ordering compaction fixture",
							harness: "test",
							author: { userId: null, credential: "local" },
						},
					},
				},
				local,
				{ kind: "agent", scope: { ...scope, sessionKey: "ordering-compaction" } },
			),
		"agent.ensureLegacyRegistration": () =>
			payload({ op: "agent.ensureLegacyRegistration", input: {} }, { kind: "scheduler" }),
		"memory.remember": () =>
			payload({
				op: "memory.remember",
				input: {
					input: { content: "native remember replay fixture" },
					maxContentChars: 800,
					chunkTargetChars: 600,
				},
			}),
		"memory.modify": () =>
			payload({
				op: "memory.modify",
				input: { changedBy: "fixture", memory: { id: memory }, patch: { tags: "fixture" }, reason: "fixture" },
			}),
		"memory.forget": () =>
			payload({ op: "memory.forget", input: { changedBy: "fixture", memory: { id: memory }, reason: "fixture" } }),
		"memory.recover": () =>
			payload({
				op: "memory.recover",
				input: { changedBy: "fixture", memory: { id: memory }, reason: "fixture", retentionWindowMs: 1000 },
			}),
		"memory.supersede": () =>
			payload({
				op: "memory.supersede",
				input: { changedBy: "fixture", memoryId: memory, supersededBy: "missing", reason: null },
			}),
		"memory.deduplicate": () =>
			payload({
				op: "memory.deduplicate",
				input: {
					keeper: { id: memory },
					duplicates: [],
					audit: { actor: "fixture", actorType: "operator", reason: "fixture" },
				},
			}),
		"memory.forgetStaleBatch": () =>
			payload({
				op: "memory.forgetStaleBatch",
				input: { memoryIds: [memory], audit: { actor: "fixture", actorType: "operator", reason: "fixture" } },
			}),
		"memory.answerReflection": () =>
			payload({
				op: "memory.answerReflection",
				input: {
					reflectionId: "missing",
					memoryId: "answer",
					sourceAgentId: "fixture",
					author: { userId: null, credential: "local" },
					answer: "Fixture answer",
				},
			}),
		"memory.recordAccess": () => payload({ op: "memory.recordAccess", input: { memoryIds: [memory] } }),
		"memory.setEmbeddingModel": () =>
			payload({ op: "memory.setEmbeddingModel", input: { memories: [{ id: memory, version: 1 }], model: "fixture" } }),
		"memory.applyEmbedding": () =>
			payload({
				op: "memory.applyEmbedding",
				input: {
					items: [
						{
							memory: { id: memory, version: 1 },
							contentHash: "nonmatching",
							storeId: "embeddings",
							profileId: "unprovisioned",
							model: "fixture",
							vector: [1, 0, 0],
						},
					],
				},
			}),
		"memory.retireLegacyExtraction": () => {
			handle
				.connection()
				.prepare(
					"INSERT INTO memory_jobs(id,memory_id,job_type,status,created_at,updated_at) VALUES ('legacy-extractor',?,'extract','pending',?,?)",
				)
				.run(memory, now, now);
			return payload({ op: "memory.retireLegacyExtraction", input: { page } }, local, workspace);
		},
	};
}
