import { type Context, type Fixtures, local, page, payload, workspace } from "./ordering-domain-fixtures";

export function memoryFixtures({ handle, memory, now }: Context): Fixtures {
	return {
		"memory.remember": () =>
			payload({
				op: "memory.remember",
				input: {
					input: { content: "native remember replay fixture" },
					maxContentChars: 800,
					chunkTargetChars: 600,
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
