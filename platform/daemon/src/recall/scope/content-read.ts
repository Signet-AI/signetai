import type { ContentRead, ContentReadResponse, ReaderInput } from "@signet/core-binding";
import { getDbAccessor } from "../../db/owner/accessor";
import type { DbOwnerClient, DbOwnerSubmitOptions } from "../../db/owner/client";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";

export type ContentReadOp = ContentRead["op"];
export type ContentReadOf<K extends ContentReadOp> = Extract<ContentRead, { readonly op: K }>;
export type ContentReadAnswer<K extends ContentReadOp> = Extract<ContentReadResponse, { readonly op: K }>;

function answered<K extends ContentReadOp>(response: ContentReadResponse, op: K): response is ContentReadAnswer<K> {
	return response.op === op;
}

function estimatedReadWork(read: ContentRead): number {
	switch (read.op) {
		case "sources.import.export":
			return 1 + (read.cursor ? 0 : read.offset);
		case "memory.projection.ledger":
			return 5000;
		case "sources.health_orphan_chunks":
		case "sources.health_live_paths":
		case "sources.health_artifacts":
		case "sources.health_failures":
		case "sources.health_discord":
		case "sources.health_entities":
		case "sources.health_document_entity":
		case "sources.health_aspects":
		case "sources.health_attributes":
		case "sources.health_dependencies":
		case "sources.health_communities":
		case "sources.stats_artifacts":
		case "sources.stats_chunks":
			return 10000;
		case "sources.import.list":
		case "sources.import.rejections":
			return 100;
		case "sources.import.files":
			return 1000;
		case "sources.import.export.content":
		case "sources.import.status":
		case "sources.import.reconciliation":
		case "memory.projection.threads":
		case "memory.projection.top":
		case "memory.projection.temporal":
			return 32;
		case "export_content":
			return Math.ceil(read.length / 65536);
		case "readable_pointers":
			return read.references.length;
		case "projection_rows":
			return (read.query.limit ?? 100) + (read.query.offset ?? 0);
		case "result_attribution":
			return read.authors.length + read.agents.length + read.memories.length + read.artifactPaths.length + 1;
		case "dream_pass_review":
			return Math.max(1, read.ids.length);
		case "forget_candidates":
			return Math.min(read.query.limit, 200);
		case "documents":
			return read.mode === "detail" ? 1 : read.mode === "chunks" ? 1000 : read.limit + read.offset;
		case "transcripts":
			return read.mode === "detail" ? 1 : read.limit;
		case "export":
			return Math.min(read.limit, 200);
		case "source_snapshot":
			return 1000;
		case "memory_list":
		case "embeddings":
		case "summaries":
			return read.limit + read.offset;
		case "fts_candidates":
		case "transcript_fts_candidates":
		case "source_vector_candidates":
		case "continuity":
		case "blackbox_list":
		case "blackbox":
		case "similar":
		case "checkpoints":
			return read.limit;
		case "dedupe_compartment":
		case "timeline":
		case "import_file":
		case "import_bytes":
		case "source_access":
		case "summary_expand":
		case "shards":
		case "dreaming_reviewed":
			return 1;
	}
}

export async function ownerContentRead<K extends ContentReadOp>(
	owner: DbOwnerClient,
	reader: ReaderInput,
	read: ContentReadOf<K>,
	options: Omit<DbOwnerSubmitOptions, "estimatedWorkUnits">,
): Promise<ContentReadAnswer<K>> {
	const response = await owner.submit<ContentReadResponse>(
		{ kind: "content_read", command: { op: "content.read", payload: { reader, read } } },
		{ ...options, estimatedWorkUnits: estimatedReadWork(read) },
	).result;
	if (!answered(response, read.op)) throw new Error(`content.read answered ${response.op} for ${read.op}`);
	return response;
}

export async function contentRead<K extends ContentReadOp>(
	reader: ReaderInput,
	read: ContentReadOf<K>,
	signal?: AbortSignal,
	options: { readonly deadlineMs?: number } = {},
): Promise<ContentReadAnswer<K>> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	const handle = owner.submit<ContentReadResponse>(
		{ kind: "content_read", command: { op: "content.read", payload: { reader, read } } },
		{
			operation: `content.read.${read.op}`,
			lane: "read",
			deadlineMs: options.deadlineMs ?? 5000,
			estimatedWorkUnits: estimatedReadWork(read),
		},
	);
	const abort = () => handle.cancel();
	if (signal?.aborted) abort();
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const response = await handle.result;
		if (!answered(response, read.op)) throw new Error(`content.read answered ${response.op} for ${read.op}`);
		return response;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}
