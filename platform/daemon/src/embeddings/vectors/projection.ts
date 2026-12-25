import { randomUUID } from "node:crypto";
import { FTS_BASES, type FtsBase } from "@signet/core";
import type { IndexProjectMode, IndexProjectRequest, IndexProjectResponse } from "@signet/core-binding";
import type { DbOwnerClient, DbOwnerJobHandle } from "../../db/owner/client";
export interface EmbeddingProjectionRequest {
	readonly store: "embeddings" | "embeddings_staging";
	readonly projection: "vec_embeddings" | "vec_embeddings_staging";
	readonly ids: readonly string[];
	readonly resetDimensions?: number;
	readonly repair?: boolean;
	readonly ftsBase?: FtsBase;
	readonly expectedGeneration?: number;
}
export function indexProjectMode(request: EmbeddingProjectionRequest): IndexProjectMode {
	if (request.repair) {
		if (request.ids.length !== 0 || request.resetDimensions !== undefined) throw new Error("invalid_repair_request");
		return { kind: "repair", ftsBase: request.ftsBase ?? null };
	}
	return request.resetDimensions === undefined
		? { kind: "sync", ids: [...request.ids] }
		: { kind: "reset", ids: [...request.ids], dimensions: request.resetDimensions };
}
function indexProjectRequest(request: EmbeddingProjectionRequest): IndexProjectRequest {
	return {
		requestId: randomUUID(),
		now: new Date().toISOString(),
		principal: { kind: "local" },
		mode: indexProjectMode(request),
		store: request.store,
		projection: request.projection,
		...(request.expectedGeneration === undefined ? {} : { expectedGeneration: request.expectedGeneration }),
	};
}
function submitProjection(
	owner: DbOwnerClient,
	request: EmbeddingProjectionRequest,
	operation: string,
	deadlineMs: number,
) {
	return owner.submit<IndexProjectResponse>(
		{ kind: "embedding_projection", command: { op: "index.project", payload: indexProjectRequest(request) } },
		{ operation, lane: "write", workloadClass: "maintenance", deadlineMs, estimatedWorkUnits: 100 },
	);
}
export async function projectEmbeddingRows(
	owner: DbOwnerClient,
	request: EmbeddingProjectionRequest,
): Promise<IndexProjectResponse> {
	return await submitProjection(owner, request, "embedding-index.project-shards", 60000).result;
}

async function projectionResult<T>(handle: DbOwnerJobHandle<T>, signal?: AbortSignal): Promise<T> {
	const cancel = () => handle.cancel();
	signal?.addEventListener("abort", cancel, { once: true });
	if (signal?.aborted) cancel();
	try {
		return await handle.result;
	} finally {
		signal?.removeEventListener("abort", cancel);
	}
}

export async function repairFtsAdmissionThroughOwner(owner: DbOwnerClient, signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + 300_000;
	for (const ftsBase of FTS_BASES) {
		let finished = false;
		for (let page = 0; page < 10_000; page++) {
			signal?.throwIfAborted();
			if (Date.now() >= deadline) throw new Error("fts_admission_repair_deadline");
			const handle = submitProjection(
				owner,
				{ projection: "vec_embeddings", store: "embeddings", ids: [], repair: true, ftsBase },
				"embedding-index.repair-fts-admission",
				Math.min(5000, deadline - Date.now()),
			);
			const result = await projectionResult(handle, signal);
			if (result.phase === "ready" || result.phase === "unavailable" || result.phase === "busy") {
				finished = true;
				break;
			}
			if (result.phase !== "copying" && result.phase !== "verify" && result.phase !== "prepared")
				throw new Error("invalid_fts_admission_phase");
		}
		if (!finished) throw new Error("fts_admission_repair_page_limit");
	}
}
export async function repairVectorAdmissionThroughOwner(owner: DbOwnerClient, signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + 300_000;
	for (const [projection, store] of [
		["vec_embeddings", "embeddings"],
		["vec_embeddings_staging", "embeddings_staging"],
	] as const) {
		signal?.throwIfAborted();
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error("vector_admission_repair_deadline");
		const needed = await projectionResult(
			owner.submit<boolean>(
				{
					kind: "embedding_projection",
					command: { op: "index.vectorRepairNeeded", payload: { principal: { kind: "local" }, projection } },
				},
				{
					operation: "embedding-index.vector-repair-needed",
					lane: "read",
					workloadClass: "maintenance",
					deadlineMs: Math.min(60_000, remaining),
					estimatedWorkUnits: 1,
				},
			),
			signal,
		);
		if (needed === false) continue;
		if (needed !== true) throw new Error("invalid_vector_admission_readiness");
		let finished = false;
		for (let page = 0; page < 10_000; page++) {
			signal?.throwIfAborted();
			if (Date.now() > deadline) throw new Error("vector_admission_repair_deadline");
			const handle = submitProjection(
				owner,
				{ projection, store, ids: [], repair: true },
				"embedding-index.repair-admission",
				60_000,
			);
			const result = await projectionResult(handle, signal);
			if (result.phase === "ready" || result.phase === "unavailable" || result.phase === "busy") {
				finished = true;
				break;
			}
			if (result.phase !== "copying" && result.phase !== "verify" && result.phase !== "prepared")
				throw new Error("invalid_vector_admission_phase");
		}
		if (!finished) throw new Error("vector_admission_repair_page_limit");
	}
}
