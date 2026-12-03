import type { RecallResponse, RecallResult } from "./memory-search";

export type PublicRecallResult = Omit<RecallResult, "readProvenance">;

export type PublicRecallResponse = Omit<RecallResponse, "results" | "meta"> & {
	results: PublicRecallResult[];
	meta: Omit<RecallResponse["meta"], "sourceVectorSearch">;
};

export function publicRecallResult(row: RecallResult): PublicRecallResult {
	const { readProvenance, ...visible } = row;
	return visible;
}

export function publicRecallResponse(response: RecallResponse): PublicRecallResponse {
	const { sourceVectorSearch, ...meta } = response.meta;
	return { ...response, meta, results: response.results.map(publicRecallResult) };
}
