import { expect, test } from "bun:test";
import { publicRecallResponse } from "./recall-public-response";
import type { RecallResponse } from "./memory-search";

test("public recall never exposes source vector work counters", () => {
	const response: RecallResponse = {
		query: "alpha",
		method: "keyword",
		results: [],
		meta: {
			totalReturned: 0,
			hasSupplementary: false,
			noHits: true,
			timings: { totalMs: 0, stages: [] },
			sourceVectorSearch: {
				indexedQueries: 2,
				fallbackBatches: 0,
				candidateRows: 3,
				retainedCandidates: 3,
				materializedBodies: 3,
				materializedBodyBytes: 60,
				workUnits: 50,
				termination: "exhausted",
			},
		},
	};
	expect(publicRecallResponse(response).meta).not.toHaveProperty("sourceVectorSearch");
	expect(response.meta.sourceVectorSearch?.workUnits).toBe(50);
});
