import { resolveImportSourceIdentity } from "./source-identity";
import { randomUUID } from "node:crypto";
import type { IsolationPrincipal } from "@signet/core-binding";
import { importClassification } from "../../memory/classifications/classifications";
import { addImportedSource, markSourceIndexed, removeSourceIfGeneration, resolveWorkspacePath } from "@signet/core";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { requireWriteAuthor, type WriteAuthor } from "../../auth/audit-owner";
import { getDbAccessor, runWriteTxAsync } from "../../db/owner/accessor";
import {
	IMPORT_MAX_BATCH_BYTES,
	IMPORT_MAX_FILE_BYTES,
	type NormalizedImport,
	normalizeImportedFile,
} from "./normalizer";
import { markImportedSourceUnsupported } from "../lifecycle/imported-lifecycle";
import {
	type ImportExtractionOutcome,
	persistImportedSourceOutcomeInTx,
	readImportedSourceOutcome,
} from "../lifecycle/imported-outcome";
import { logger } from "../../runtime/logging/logger";
import { indexExternalMemoryArtifact } from "../lifecycle/memory-lineage";
import { enqueueDreamingAttentionInTx } from "../../dreaming/passes/attention";
import { indexSourceArtifactStructureInTx } from "../lifecycle/artifact-graph";
import { purgeSourceOwnedRowsInTx } from "../lifecycle/purge";
import { leaseSourceMutation } from "../lifecycle/source-removal";

export type ImportDuplicateMode = "skip" | "replace" | "reimport";

export type DocumentImportStatus =
	| {
			readonly fileName: string;
			readonly status: "imported";
			readonly sourceId: string;
			readonly format: string;
			readonly duplicate: boolean;
			readonly extraction: ImportExtractionOutcome;
	  }
	| {
			readonly fileName: string;
			readonly status: "duplicate";
			readonly sourceId: string;
			readonly extraction?: ImportExtractionOutcome;
	  }
	| { readonly fileName: string; readonly status: "failed"; readonly error: string; readonly retryable?: true };

export interface DocumentImportInput {
	readonly author: WriteAuthor;
	readonly fileName: string;
	readonly bytes: Uint8Array;
	readonly contentType?: string;
	readonly duplicateMode?: ImportDuplicateMode;
	readonly maxPersistedBytes?: number;
	readonly agentId?: string;
	readonly workspaceRoot?: string;
	readonly classificationId?: string;
	readonly principal: IsolationPrincipal;
	readonly admitOriginal?: () => Promise<void>;
}

export interface DocumentImportResult {
	readonly status: DocumentImportStatus;
	readonly persistedBytes: number;
}
export async function importDocument(input: DocumentImportInput): Promise<DocumentImportResult> {
	requireWriteAuthor(input.author);
	if (input.bytes.byteLength === 0)
		return { status: { fileName: input.fileName, status: "failed", error: "File is empty" }, persistedBytes: 0 };
	if (input.bytes.byteLength > IMPORT_MAX_FILE_BYTES)
		return {
			status: {
				fileName: input.fileName,
				status: "failed",
				error: `File exceeds the ${IMPORT_MAX_FILE_BYTES} byte limit`,
			},
			persistedBytes: 0,
		};
	if (/\.jsonl$/i.test(input.fileName))
		return {
			status: {
				fileName: input.fileName,
				status: "failed",
				error: "Transcript JSONL must use the canonical transcript importer",
			},
			persistedBytes: 0,
		};

	const normalized = await normalizeImportedFile(input.fileName, input.bytes, input.contentType ?? "");
	if (normalized.ok === false)
		return { status: { fileName: input.fileName, status: "failed", error: normalized.error }, persistedBytes: 0 };
	const persistedBytes = persistedImportBytes(normalized.value);
	if (persistedBytes > (input.maxPersistedBytes ?? IMPORT_MAX_BATCH_BYTES))
		return {
			status: {
				fileName: input.fileName,
				status: "failed",
				error: `Normalized import batch exceeds the ${IMPORT_MAX_BATCH_BYTES} byte limit`,
			},
			persistedBytes: 0,
		};

	const agentsDir = input.workspaceRoot ?? resolveWorkspacePath().path;
	const agentId = input.agentId ?? resolveDaemonAgentId();
	const duplicateMode = input.duplicateMode ?? "skip";
	const identity = await resolveImportSourceIdentity({
		...input,
		agentId,
		contentHash: normalized.value.contentHash,
		newGeneration: duplicateMode !== "skip",
		workspaceRoot: agentsDir,
	});
	const release = leaseSourceMutation(identity.sourceId, agentsDir);
	if (typeof release !== "function")
		return {
			status: { fileName: input.fileName, status: "failed", error: release.error, retryable: true },
			persistedBytes,
		};
	try {
		return await storeDocument(input, normalized.value, {
			agentsDir,
			agentId,
			duplicateMode,
			identity,
			persistedBytes,
		});
	} finally {
		release();
	}
}

async function storeDocument(
	input: DocumentImportInput,
	document: NormalizedImport,
	{
		agentsDir,
		agentId,
		duplicateMode,
		identity,
		persistedBytes,
	}: {
		readonly agentsDir: string;
		readonly agentId: string;
		readonly duplicateMode: ImportDuplicateMode;
		readonly identity: Awaited<ReturnType<typeof resolveImportSourceIdentity>>;
		readonly persistedBytes: number;
	},
): Promise<DocumentImportResult> {
	const duplicateSource = identity.duplicate;
	const replacedSource = duplicateMode === "replace" ? duplicateSource : undefined;
	const sourceId = identity.sourceId;
	await importClassification({
		op: "import-document",
		principal: input.principal,
		jobId: randomUUID(),
		agentId,
		sourceId,
		duplicateSourceId: duplicateSource?.id ?? null,
		classificationId: input.classificationId ?? null,
	});
	await input.admitOriginal?.();
	const added = addImportedSource(
		{
			writeIdentity: input.author
				? { agentId, authorUserId: input.author.userId, authorCredential: input.author.credential }
				: undefined,
			fileName: document.fileName,
			classificationKey: identity.classificationKey,
			contentRegistry: true,
			duplicateSourceId: duplicateSource?.id ?? null,
			contentHash: document.contentHash,
			format: document.format,
			agentId,
			duplicateMode: replacedSource === undefined ? duplicateMode : "reimport",
			sourceId,
		},
		agentsDir,
	);
	if (added.ok === false)
		return {
			status: { fileName: input.fileName, status: "failed", error: added.error, retryable: true },
			persistedBytes,
		};
	if (added.source.id !== sourceId)
		await importClassification({
			op: "import-document",
			principal: input.principal,
			jobId: randomUUID(),
			agentId,
			sourceId: added.source.id,
			duplicateSourceId: null,
			classificationId: input.classificationId ?? null,
		});
	const existingOutcome =
		added.duplicate && duplicateMode === "skip" && added.source.lastIndexedAt !== undefined
			? readImportedSourceOutcome(added.source.id, agentId)
			: undefined;
	if (existingOutcome !== undefined)
		return {
			status: {
				fileName: input.fileName,
				status: "duplicate",
				sourceId: added.source.id,
				extraction: existingOutcome,
			},
			persistedBytes,
		};

	try {
		const sourcePath = `imports/${added.source.id}/${document.fileName}`;
		const sourceKind = `source_import_${document.format}`;
		const now = new Date().toISOString();
		await indexExternalMemoryArtifact({
			author: input.author,
			agentId,
			sourcePath,
			sourceKind: document.format === "json" ? "source_import_json_projection" : sourceKind,
			harness: "dashboard-import",
			content: document.content,
			sourceMtimeMs: Date.now(),
			capturedAt: now,
			sourceId: added.source.id,
			sourceRoot: document.fileName,
			sourceExternalId: document.contentHash,
			sourceMeta: document.sourceMeta,
		});
		if (document.format === "json")
			await indexExternalMemoryArtifact({
				author: input.author,
				agentId,
				sourcePath: `${sourcePath}#canonical`,
				sourceKind: "source_import_json_canonical",
				harness: "dashboard-import",
				content: document.canonicalContent ?? document.content,
				sourceMtimeMs: Date.now(),
				capturedAt: now,
				sourceId: added.source.id,
				sourceRoot: document.fileName,
				sourceExternalId: document.contentHash,
				sourceMeta: { ...document.sourceMeta, representation: "structured-json-canonical" },
			});
		const extraction = await runWriteTxAsync(getDbAccessor(), (db) => {
			const result = indexSourceArtifactStructureInTx(db, {
				agentId,
				sourceId: added.source.id,
				sourceKind,
				sourceRoot: document.fileName,
				sourcePath,
				displayName: document.fileName,
				content: document.content,
			});
			persistImportedSourceOutcomeInTx(db, {
				agentId,
				sourceId: added.source.id,
				sourcePath,
				outcome: { documentEntityId: result.documentEntityId },
			});
			return result;
		});
		for (const chunk of document.searchChunks) {
			const rowStart = typeof chunk.sourceMeta.rowStart === "number" ? chunk.sourceMeta.rowStart : 0;
			const rowEnd = typeof chunk.sourceMeta.rowEnd === "number" ? chunk.sourceMeta.rowEnd : rowStart;
			await indexExternalMemoryArtifact({
				author: input.author,
				agentId,
				sourcePath: `${sourcePath}#rows-${rowStart}-${rowEnd}`,
				sourceKind: "source_import_csv_chunk",
				harness: "dashboard-import",
				content: chunk.content,
				sourceMtimeMs: Date.now(),
				capturedAt: now,
				sourceId: added.source.id,
				sourceRoot: document.fileName,
				sourceExternalId: document.contentHash,
				sourceMeta: { ...document.sourceMeta, ...chunk.sourceMeta },
			});
		}
		await runWriteTxAsync(getDbAccessor(), (db) => {
			enqueueDreamingAttentionInTx(db, {
				agentId,
				kind: "hygiene",
				subjectRef: `source:${added.source.id}`,
				details: { sourceId: added.source.id, sourceKind, reason: "import-completed" },
				priority: 40,
			});
		});
		if (replacedSource !== undefined) {
			await markImportedSourceUnsupported({
				sourceId: replacedSource.id,
				agentId,
				principal: input.principal,
				reason: "imported source replaced",
			});
			const removed = removeSourceIfGeneration(replacedSource.id, replacedSource.generation, agentsDir);
			if (removed.ok === false) throw new Error(`Replaced dashboard import config cleanup failed: ${removed.error}`);
		}
		markSourceIndexed(added.source.id, now, agentsDir);
		return {
			status: {
				fileName: input.fileName,
				status: "imported",
				sourceId: added.source.id,
				format: document.format,
				duplicate: added.duplicate,
				extraction: { documentEntityId: extraction.documentEntityId },
			},
			persistedBytes,
		};
	} catch (error) {
		const primaryError = error instanceof Error ? error.message : String(error);
		let failure = primaryError;
		if (added.created)
			try {
				await runWriteTxAsync(getDbAccessor(), (db) =>
					purgeSourceOwnedRowsInTx(db, { sourceId: added.source.id, agentId }),
				);
				const removed = removeSourceIfGeneration(added.source.id, added.source.generation, agentsDir);
				if (removed.ok === false) throw new Error(removed.error);
			} catch (cleanupError) {
				const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
				failure = `${primaryError}; cleanup failed: ${cleanupMessage}`;
				logger.warn("documents", "Dashboard import cleanup failed", {
					sourceId: added.source.id,
					error: cleanupMessage,
					primaryError,
				});
			}
		logger.warn("documents", "Dashboard import failed after source registration", {
			sourceId: added.source.id,
			error: failure,
		});
		return { status: { fileName: input.fileName, status: "failed", error: failure, retryable: true }, persistedBytes };
	}
}

function persistedImportBytes(value: {
	readonly content: string;
	readonly canonicalContent?: string;
	readonly format: string;
	readonly searchChunks: readonly { readonly content: string }[];
}): number {
	const encoder = new TextEncoder();
	const contentBytes = encoder.encode(value.content).byteLength;
	const canonicalBytes = value.format === "json" ? encoder.encode(value.canonicalContent ?? "").byteLength : 0;
	const chunkBytes = value.searchChunks.reduce((total, chunk) => total + encoder.encode(chunk.content).byteLength, 0);
	return contentBytes + canonicalBytes + chunkBytes;
}
