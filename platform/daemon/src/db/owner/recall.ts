import type { DbOwnerClient } from "./client";
import type { DbOwnerParameter } from "./protocol";
import { DB_OWNER_MAX_WORK_UNITS } from "./protocol";
import type { SearchCompleteness, SearchDegradation, SearchVectorRequest } from "@signet/core-binding";
import type { RecallParams, RecallResponse } from "../../recall/search/memory-search";
import type { ResolvedMemoryConfig } from "../../config/memory-config";
import { effectiveRecallLimit, recordRecallPerformed } from "../../telemetry/search/recall";
export async function recallThroughDbOwner<Row extends object>(
	client: DbOwnerClient,
	sql: string,
	params: readonly DbOwnerParameter[] = [],
	options: { readonly deadlineMs?: number } = {},
): Promise<readonly Row[]> {
	const handle = client.submit<Row[]>(
		{ kind: "query", statement: { sql, params, result: "all" } },
		{ operation: "recall.read", lane: "read", deadlineMs: options.deadlineMs ?? 5_000 },
	);
	return await client.awaitResult(handle);
}
export async function hybridRecallThroughDbOwner(
	client: DbOwnerClient,
	params: RecallParams,
	config: ResolvedMemoryConfig,
	options: { readonly deadlineMs?: number; readonly queryEmbedding?: readonly number[] | null } = {},
): Promise<RecallResponse> {
	const handle = client.submit<RecallResponse>(
		{
			kind: "recall",
			payload: {
				params,
				config,
				...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
				query: params.query,
				...(options.queryEmbedding !== undefined ? { queryEmbedding: options.queryEmbedding } : {}),
			},
		},
		{
			operation: "recall.hybrid",
			lane: "read",
			deadlineMs: options.deadlineMs ?? 30_000,
			estimatedWorkUnits: Math.max(1, Math.min(10_000, (params.limit ?? 10) * 100)),
		},
	);
	const response = await client.awaitResult(handle);
	recordRecallPerformed(response, params.telemetrySurface ?? "other", effectiveRecallLimit(params.limit));
	return response;
}
export interface RedactedRecallResponse {
	readonly recall: RecallResponse;
	readonly response: import("@signet/core-binding").JsonValue;
}
export async function hybridRecallResponseThroughDbOwner(
	client: DbOwnerClient,
	params: RecallParams,
	config: ResolvedMemoryConfig,
	redactPointers: import("../../recall/scope/pointers").PointerRedaction,
): Promise<RedactedRecallResponse> {
	const handle = client.submit<RedactedRecallResponse>(
		{
			kind: "recall",
			payload: {
				params,
				config,
				...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
				query: params.query,
				redactPointers,
			},
		},
		{
			operation: "recall.hybrid",
			lane: "read",
			deadlineMs: 30_000,
			estimatedWorkUnits: Math.max(1, Math.min(10_000, (params.limit ?? 10) * 100)),
		},
	);
	const result = await client.awaitResult(handle);
	recordRecallPerformed(result.recall, params.telemetrySurface ?? "other", effectiveRecallLimit(params.limit));
	return result;
}
export interface RecallVectorResponse {
	readonly results: ReadonlyArray<{ readonly id: string; readonly score: number }>;
	readonly completeness: SearchCompleteness;
	readonly searchedWindow?: number;
	readonly degraded?: readonly SearchDegradation[];
}
export async function vectorSearchThroughDbOwner(
	client: DbOwnerClient,
	request: SearchVectorRequest,
): Promise<RecallVectorResponse> {
	const maxScanRows = Math.max(1, Math.min(request.maxScanRows, DB_OWNER_MAX_WORK_UNITS));
	const handle = client.submit<import("@signet/core-binding").SearchVectorResponse>(
		{ kind: "vector_search", command: { op: "search.vector", payload: { ...request, maxScanRows } } },
		{
			operation: "recall.vector-search",
			lane: "read",
			deadlineMs: 30_000,
			estimatedWorkUnits: maxScanRows,
		},
	);
	const response = await client.awaitResult(handle);
	return {
		results: response.results,
		completeness: response.completeness,
		...(typeof response.searchedWindow === "number" ? { searchedWindow: response.searchedWindow } : {}),
		...(response.degraded && response.degraded.length > 0 ? { degraded: response.degraded } : {}),
	};
}
