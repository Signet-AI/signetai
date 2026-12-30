import { failure } from "../../auth/identity-middleware";
import { classifyCoreIsolationError } from "../../auth/write-destination";
import { resolveImportSourceIdentity } from "../../sources/imports/source-identity";
import { logger } from "../../runtime/logging/logger";
import { encodeTranscriptExport } from "../../embeddings/vectors/projection-worker-client";
import { readPointerMiddleware } from "../../recall/scope/pointers";
import type { ImportFileRow, ImportJobRow, ImportRecordRow, TranscriptExportTurn } from "@signet/core-binding";
import {
	contentRead,
	type ContentReadAnswer,
	type ContentReadOf,
	type ContentReadOp,
} from "../../recall/scope/content-read";
import { type ReadScope, scopeReader } from "../../recall/scope/read-scope";
import { resolveRouteReadScope } from "./read-scope";
import { IdentityError } from "../../auth/organization-store";
import { importPrincipal } from "../../memory/classifications/classifications";
import { randomUUID } from "node:crypto";
import { addImportedSource, loadSourcesConfig, resolveWorkspacePath } from "@signet/core";
import { type Context, Hono } from "hono";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { type AuthMode, requirePermission, type TokenClaims } from "../../auth";
import { DbOwnerError, isDbOwnerUnavailable } from "../../db/owner/client";
import { dbOwnerQuery, dbOwnerTransaction } from "../../db/owner/runtime";
import { jsonBody } from "../server/request-body";
import { respondInvalid } from "../server/outcome";
import { InvalidUploadError } from "../../transcripts/import/staged-upload-owner";
import { resolveScopedAgent } from "../server/request-scope";
import { leaseSourceMutation } from "../../sources/lifecycle/source-removal";
import {
	appendTranscriptChunk,
	beginTranscriptUpload,
	bindTranscriptSource,
	cleanupCancelledTranscriptImport,
	purgeTranscriptBytes,
	readTranscriptBytes,
	sealTranscriptUpload,
	TRANSCRIPT_FILE_BYTES,
	TRANSCRIPT_UPLOAD_BYTES,
	type TranscriptUploadScope,
	transcriptUpload,
	uploadTranscriptStream,
} from "../../transcripts/import/bytes";
import { withTranscriptImportOperationLock } from "../../transcripts/import/operation-lock";
import { controlImport, createJob, createOwnerTranscriptImportStore } from "../../transcripts/import/store";
import { authConfig } from "./state";
import { resolveScopedAgentId } from "./utils";

const MAX_FILES_PER_IMPORT = 25;
const IMPORT_DUPLICATE_MODES = ["skip", "replace", "reimport"] as const;
type ImportDuplicateMode = (typeof IMPORT_DUPLICATE_MODES)[number];
const TRANSCRIPT_IMPORT_OPERATION_KEY = "transcript-import";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDuplicateMode(value: unknown): value is ImportDuplicateMode {
	return typeof value === "string" && (IMPORT_DUPLICATE_MODES as readonly string[]).includes(value);
}
const importReadScopes = new WeakMap<Context, ReadScope>();
async function readImport<K extends ContentReadOp>(c: Context, read: ContentReadOf<K>): Promise<ContentReadAnswer<K>> {
	const scope = importReadScopes.get(c);
	if (!scope) throw new Error("Import read scope missing");
	return contentRead(scopeReader(scope), read, c.req.raw.signal);
}

function importJobRecord(row: ImportJobRow): Record<string, unknown> {
	return {
		id: row.id,
		kind: row.kind,
		agent_id: row.agentId,
		schema_id: row.schemaId,
		adapter_version: row.adapterVersion,
		state: row.state,
		control_request: row.controlRequest,
		generation: row.generation,
		...row.counts,
		error: row.error,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
		started_at: row.startedAt,
		completed_at: row.completedAt,
		reconciled_at: row.reconciledAt,
	};
}

function importFileRecord(row: ImportFileRow): Record<string, unknown> {
	return {
		id: row.id,
		job_id: row.jobId,
		source_id: row.sourceId,
		agent_id: row.agentId,
		ordinal: row.ordinal,
		name: row.name,
		size_bytes: row.sizeBytes,
		state: row.state,
		record_count: row.recordCount,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
		upload_generation: row.uploadGeneration,
		upload_offset: row.uploadOffset,
		upload_size: row.uploadSize,
		upload_digest: row.uploadDigest,
		storage_state: row.storageState,
	};
}

function importRecordRecord(row: ImportRecordRow): Record<string, unknown> {
	return {
		id: row.id,
		job_id: row.jobId,
		file_id: row.fileId,
		source_id: row.sourceId,
		agent_id: row.agentId,
		ordinal: row.ordinal,
		line_number: row.lineNumber,
		byte_length: row.byteLength,
		status: row.status,
		canonical_id: row.canonicalId,
		canonical_key: row.canonicalKey,
		rejection_code: row.rejectionCode,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
	};
}

export function resolveTranscriptImportAgent(
	claims: TokenClaims | null,
	authMode: AuthMode,
	requestedAgentId: string | undefined,
	fallbackAgentId: string,
): string | null {
	if (
		claims === null &&
		authMode === "local" &&
		requestedAgentId?.trim() &&
		requestedAgentId.trim() !== fallbackAgentId
	)
		return null;
	const scoped = resolveScopedAgent(
		claims,
		authMode,
		claims === null && authMode === "local" ? undefined : requestedAgentId,
		fallbackAgentId,
	);
	return scoped.error ? null : scoped.agentId;
}

function agent(c: Context): string | null {
	if (c.get("organization")) {
		const principal = c.get("principal");
		if (c.req.method === "GET" && c.get("requestedOrganizationAgent") === "all")
			return principal?.role === "admin" && principal.permissions.has("admin") && !principal.boundAgentId
				? "all"
				: null;
		const resolved = resolveScopedAgentId(c, undefined);
		return resolved.error ? null : resolved.agentId;
	}
	const requested = [
		...(c.req.queries("agentId") ?? []),
		...(c.req.queries("agent_id") ?? []),
		c.req.header("x-signet-agent-id"),
	].filter((value): value is string => value !== undefined && value.trim().length > 0);
	const distinct = [...new Set(requested.map((value) => value.trim()))];
	if (distinct.length > 1) return null;
	return resolveTranscriptImportAgent(
		c.get("auth")?.claims ?? null,
		authConfig.mode,
		distinct[0],
		resolveDaemonAgentId(),
	);
}
function bodyStream(request: Request): AsyncIterable<Uint8Array> {
	const body = request.body;
	if (body === null) return (async function* (): AsyncGenerator<Uint8Array> {})();
	return (async function* (): AsyncGenerator<Uint8Array> {
		const reader = body.getReader();
		if (reader === undefined) throw new Error("request body is required");
		let total = 0;
		try {
			while (true) {
				const item = await reader.read();
				if (item.done) return;
				total += item.value.byteLength;
				if (total > TRANSCRIPT_FILE_BYTES) throw new Error("file exceeds limit");
				yield item.value;
			}
		} finally {
			reader.releaseLock();
		}
	})();
}
async function boundedBody(request: Request, limit: number): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	let length = 0;
	for await (const part of bodyStream(request)) {
		length += part.length;
		if (length > limit) throw new RangeError("import request exceeds its byte limit");
		parts.push(part);
	}
	return Buffer.concat(parts);
}

function permission(name: "modify" | "recall" | "admin") {
	return requirePermission(name, authConfig);
}

export function registerTranscriptImportRoutes(parent: Hono): void {
	const agentsDir = resolveWorkspacePath().path;
	const app = new Hono();
	app.use("*", readPointerMiddleware);
	app.onError((error, c) => {
		const denied = classifyCoreIsolationError(error);
		if (denied) return failure(c, denied);
		if (error instanceof IdentityError) return c.json({ error: error.message, reason: error.reason }, error.status);
		if (error instanceof InvalidUploadError) return respondInvalid(c, error.field, error.message);
		const code = error instanceof DbOwnerError ? String(error.code) : "transcript_import_conflict";
		const status =
			code === "SQLITE_FULL" ? 507 : isDbOwnerUnavailable(error) ? 503 : error instanceof RangeError ? 413 : 409;
		if (status === 503) c.header("Retry-After", "1");
		return c.json({ error: error.message, code, ...(status === 503 ? { retryable: true } : {}) }, status);
	});
	let transfers = 0;
	app.use("/api/sources/imports/:jobId/files/*", async (c, next) => {
		if (transfers >= 4)
			return c.json({ error: "transcript transfer capacity reached", code: "transcript_import_busy" }, 429);
		transfers++;
		try {
			await next();
		} finally {
			transfers--;
		}
	});
	const store = createOwnerTranscriptImportStore();
	app.use("/api/sources/imports/*", async (c, next) => {
		if (agent(c) === null) return c.json({ error: "agent scope denied" }, 403);
		await next();
	});
	app.use("/api/sources/imports", permission("modify"));
	app.use("/api/sources/imports/*", permission("modify"));
	const bindRead = async (c: Context, next: () => Promise<void>) => {
		if (c.req.method === "GET") {
			const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
			if (resolved instanceof Response) return resolved;
			importReadScopes.set(c, resolved.scope);
		}
		await next();
	};
	app.use("/api/sources/imports", bindRead);
	app.use("/api/sources/imports/*", bindRead);
	app.use("/api/sources/imports/:jobId/*", async (c, next) => {
		if (c.req.method !== "GET" && c.get("principal")) {
			const jobId = c.req.param("jobId");
			const agentId = agent(c);
			if (!jobId || !agentId) return c.json({ error: "import not found" }, 404);
			const resolved = await resolveRouteReadScope(c, { allowAllAgents: true });
			if (resolved instanceof Response) return resolved;
			importReadScopes.set(c, resolved.scope);
			const { result: visible } = await readImport(c, { op: "sources.import.status", jobId, agentId });
			if (!visible) return c.json({ error: "import not found" }, 404);
		}
		await next();
	});
	app.post("/api/sources/imports", async (c) => {
		const agentId = agent(c);
		if (agentId === null) return c.json({ error: "agent scope denied" }, 403);
		let body: unknown;
		try {
			body = await jsonBody(c)();
		} catch {
			return c.json({ error: "Invalid JSON body" }, 400);
		}
		if (!isRecord(body)) return c.json({ error: "JSON body must be an object" }, 400);
		const schemaId = body.schemaId === undefined ? "signet-export" : body.schemaId;
		if (schemaId !== "signet-export") return c.json({ error: "unsupported schema" }, 400);
		if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > MAX_FILES_PER_IMPORT)
			return c.json({ error: `files must contain between 1 and ${MAX_FILES_PER_IMPORT} entries` }, 400);
		const duplicateMode = body.duplicateMode === undefined ? "skip" : body.duplicateMode;
		if (!isDuplicateMode(duplicateMode)) return c.json({ error: "invalid duplicateMode" }, 400);
		const requestedFiles: Array<{ readonly id: string; readonly name: string }> = [];
		for (const file of body.files) {
			if (!isRecord(file) || typeof file.name !== "string" || file.name.trim().length === 0 || file.name.length > 1024)
				return c.json({ error: "each file must have a nonempty name" }, 400);
			requestedFiles.push({ id: randomUUID(), name: file.name.trim() });
		}
		const jobId = randomUUID();
		if (
			body.classificationId !== undefined &&
			(typeof body.classificationId !== "string" || !body.classificationId || body.classificationId.length > 200)
		)
			return c.json({ error: "invalid classificationId" }, 400);
		await createJob({
			jobId,
			agentId,
			schemaId,
			duplicateMode,
			files: requestedFiles,
			classificationId: body.classificationId,
			principal: importPrincipal(c.get("principal")),
		});
		return c.json({ id: jobId, jobId, agentId, state: "staging", duplicateMode, files: requestedFiles }, 201);
	});
	app.get("/api/sources/imports", async (c) => {
		const agentId = agent(c);
		if (agentId === null) return c.json({ error: "agent scope denied" }, 403);
		const { result: rows } = await readImport(c, { op: "sources.import.list", agentId });
		return c.json({ imports: rows.map(importJobRecord) });
	});

	app.get("/api/sources/imports/export/transcripts", async (c) => {
		const agentId = agent(c);
		if (!agentId || c.req.queries("agentId")?.some((id) => id !== agentId))
			return c.json({ error: "agent scope denied" }, 403);
		const limit = Number(c.req.query("limit") ?? Number.MAX_SAFE_INTEGER),
			skip = Number(c.req.query("offset") ?? 0);
		const harnesses = c.req.queries("harness") ?? [];
		if (
			!Number.isSafeInteger(limit) ||
			limit < 0 ||
			!Number.isSafeInteger(skip) ||
			skip < 0 ||
			skip > 10000 ||
			harnesses.length > 25
		)
			return c.json({ error: "invalid export bounds" }, 400);
		const since = c.req.query("since");
		const until = c.req.query("until");
		const untilBound = until && /^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59.999Z` : (until ?? null);
		const json = c.req.query("json") === "true",
			messagesOnly = c.req.query("messagesOnly") === "true";
		let cursor: { createdAt: string; sessionKey: string; agentId: string } | null = null,
			emitted = 0,
			skipped = 0,
			opened = false;
		const encoder = new TextEncoder();
		c.set("readPointersRedacted", true);
		return new Response(
			new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						c.req.raw.signal.throwIfAborted();
						if (json && !opened) {
							opened = true;
							controller.enqueue(encoder.encode("["));
							return;
						}
						const finish = (): void => {
							if (skipped)
								logger.info("transcripts", "Export left out conversations with no message text", { skipped });
							if (json) controller.enqueue(encoder.encode("]\n"));
							controller.close();
						};
						let line: string | null = null;
						while (line === null) {
							if (emitted >= limit) return finish();
							const { result: exported } = await readImport(c, {
								op: "sources.import.export",
								agentId,
								harnesses,
								since: since ?? null,
								until: untilBound,
								cursor,
								offset: cursor ? 0 : skip,
							});
							if (!exported) return finish();
							cursor = { createdAt: exported.createdAt, sessionKey: exported.sessionKey, agentId: exported.agentId };
							const row = {
								speaker_user_id: exported.speakerUserId,
								session_key: exported.sessionKey,
								bytes: exported.bytes,
								harness: exported.harness,
								project: exported.project,
								agent_id: exported.agentId,
								created_at: exported.createdAt,
							};
							const parts: Buffer[] = [];
							const turns: TranscriptExportTurn[] = [];
							for (let offset = 0; offset < row.bytes; offset += 1024 * 1024) {
								c.req.raw.signal.throwIfAborted();
								const { result: part } = await readImport(c, {
									op: "sources.import.export.content",
									agentId: row.agent_id,
									sessionKey: row.session_key,
									createdAt: row.created_at,
									revision: exported.revision,
									offset,
								});
								if (part === null) throw new Error("Transcript changed during export; retry the export");
								parts.push(Buffer.from(part.contentHex, "hex"));
								turns.push(...part.turns);
							}
							line = (await encodeTranscriptExport(row, parts, turns, messagesOnly, c.req.raw.signal)).line;
							if (line === null) skipped++;
						}
						controller.enqueue(encoder.encode(`${json && emitted ? "," : ""}${line}${json ? "" : "\n"}`));
						emitted++;
					} catch {
						controller.enqueue(
							encoder.encode(
								`${json && emitted ? "," : ""}${JSON.stringify({ kind: "error", error: "Transcript export failed" })}${json ? "]\n" : "\n"}`,
							),
						);
						controller.close();
					}
				},
			}),
			{ headers: { "content-type": json ? "application/json" : "application/x-ndjson" } },
		);
	});
	app.get("/api/sources/imports/:jobId", async (c) => {
		const agentId = agent(c);
		if (agentId === null) return c.json({ error: "agent scope denied" }, 403);
		const jobId = c.req.param("jobId");
		const { result: job } = await readImport(c, { op: "sources.import.status", jobId, agentId });
		if (job == null) return c.json({ error: "import not found" }, 404);
		const { result: files } = await readImport(c, { op: "sources.import.files", jobId, agentId });
		return c.json({ job: importJobRecord(job), files: files.map(importFileRecord) });
	});
	const scope = (c: Context): TranscriptUploadScope => {
		const agentId = agent(c);
		if (agentId === null) throw new Error("agent scope denied");
		const generation = Number(c.req.header("upload-generation") ?? "0");
		if (!Number.isSafeInteger(generation) || generation < 0) throw new Error("invalid upload generation");
		const jobId = c.req.param("jobId"),
			fileId = c.req.param("fileId");
		if (!jobId || !fileId) throw new Error("upload scope required");
		return { agentId, jobId, fileId, generation, signal: c.req.raw.signal };
	};
	const finalize = async (c: Context): Promise<Response> => {
		const upload = scope(c);
		await sealTranscriptUpload(upload);
		return withTranscriptImportOperationLock(TRANSCRIPT_IMPORT_OPERATION_KEY, async () => {
			const file = await dbOwnerQuery<{
				name: string;
				content_hash: string;
				size_bytes: number;
				state: string;
				source_id: string;
				duplicate_mode: ImportDuplicateMode;
				author_user_id: string | null;
				author_credential: string;
			}>(
				{
					sql: "SELECT f.name,f.content_hash,f.size_bytes,f.state,f.source_id,j.duplicate_mode,j.author_user_id,j.author_credential FROM source_import_files f JOIN source_import_jobs j ON j.id = f.job_id AND j.agent_id = f.agent_id WHERE f.id = ? AND f.job_id = ? AND f.agent_id = ? AND f.upload_generation = ? AND f.storage_state = 'sealed' AND j.state = 'staging'",
					params: [upload.fileId, upload.jobId, upload.agentId, upload.generation],
					result: "get",
					readonly: true,
				},
				{ operation: "sources.import.finalize.file", lane: "read" },
			);
			if (!file) return c.json({ error: "import is no longer staging" }, 409);
			const importKey = `${upload.jobId}:${upload.fileId}:${upload.generation}`;
			const sources = loadSourcesConfig(agentsDir).sources;
			const replay = sources.find(
				(source) =>
					source.kind === "import" &&
					source.providerSettings?.agentId === upload.agentId &&
					source.providerSettings?.importKey === importKey,
			);
			const identity = await resolveImportSourceIdentity({
				agentId: upload.agentId,
				jobId: upload.jobId,
				author: { userId: file.author_user_id, credential: file.author_credential },
				principal: importPrincipal(c.get("principal")),
				contentHash: file.content_hash,
				newGeneration: file.state !== "ready" && file.duplicate_mode === "reimport",
				workspaceRoot: agentsDir,
			});
			const duplicate = identity.duplicate;
			const sourceId = file.state === "ready" ? file.source_id : (replay?.id ?? identity.sourceId);
			const releaseSourceMutation = leaseSourceMutation(sourceId, agentsDir);
			if (typeof releaseSourceMutation !== "function") return c.json(releaseSourceMutation, 409);
			try {
				await bindTranscriptSource(upload, sourceId, duplicate?.id);
				const added = addImportedSource(
					{
						fileName: file.name,
						writeIdentity: c.get("author")
							? {
									agentId: upload.agentId,
									authorUserId: c.get("author").userId,
									authorCredential: c.get("author").credential,
								}
							: undefined,
						classificationKey: identity.classificationKey,
						contentRegistry: true,
						duplicateSourceId: duplicate?.id ?? null,
						contentHash: file.content_hash,
						format: "jsonl",
						agentId: upload.agentId,
						duplicateMode: file.duplicate_mode,
						importKey,
						sourceId,
					},
					agentsDir,
				);
				if (!added.ok) return c.json({ error: added.error }, 400);
				if (added.source.id !== sourceId) throw new Error("Imported Source identity changed during finalization");
				return c.json(
					{
						fileId: upload.fileId,
						sourceId: added.source.id,
						sizeBytes: file.size_bytes,
						contentHash: file.content_hash,
					},
					201,
				);
			} finally {
				releaseSourceMutation();
			}
		});
	};

	app.put("/api/sources/imports/:jobId/files/:fileId", async (c) => {
		const declared = c.req.header("upload-length") ?? c.req.header("content-length");
		if (declared === undefined) return c.json({ error: "upload-length is required" }, 411);
		await uploadTranscriptStream(scope(c), Number(declared), bodyStream(c.req.raw));
		return finalize(c);
	});
	app.patch("/api/sources/imports/:jobId/files/:fileId", async (c) => {
		const upload = scope(c);
		const length = c.req.header("upload-length"),
			offset = c.req.header("upload-offset"),
			checksum = c.req.header("upload-checksum");
		if (length === undefined || offset === undefined || !checksum)
			return c.json({ error: "upload-length, upload-offset and upload-checksum are required" }, 400);
		await beginTranscriptUpload(upload, Number(length));
		const bytes = await boundedBody(c.req.raw, TRANSCRIPT_UPLOAD_BYTES);
		const nextOffset = await appendTranscriptChunk(upload, Number(offset), bytes, checksum);
		return c.json({ offset: nextOffset, generation: upload.generation });
	});
	app.post("/api/sources/imports/:jobId/files/:fileId/finalize", finalize);
	app.post("/api/sources/imports/:jobId/files/:fileId/reset", async (c) =>
		withTranscriptImportOperationLock(TRANSCRIPT_IMPORT_OPERATION_KEY, async () => {
			const upload = scope(c);
			const file = await transcriptUpload(upload);
			if (
				!(
					(file.storage_state === "uploading" && file.upload_generation === upload.generation) ||
					(["purging", "purged"].includes(file.storage_state) && file.upload_generation === upload.generation + 1)
				)
			)
				return c.json({ error: "only an incomplete upload can be reset" }, 409);
			await purgeTranscriptBytes(upload);
			await dbOwnerTransaction(
				[
					{
						sql: "UPDATE source_import_files SET storage_state = 'uploading', upload_offset = 0, upload_size = NULL, upload_digest = '', content_hash = NULL, size_bytes = 0 WHERE id = ? AND job_id = ? AND agent_id = ? AND storage_state = 'purged' AND EXISTS (SELECT 1 FROM source_import_jobs WHERE id = ? AND agent_id = ? AND state = 'staging')",
						params: [upload.fileId, upload.jobId, upload.agentId, upload.jobId, upload.agentId],
						result: "run",
						requireChanges: true,
					},
				],
				{ operation: "sources.import.upload.reset", lane: "write" },
			);
			return c.json(await transcriptUpload(upload));
		}),
	);
	app.get("/api/sources/imports/:jobId/files/:fileId/content", async (c) => {
		if (c.get("organization")) {
			const readScope = importReadScopes.get(c);
			if (!readScope || !c.get("principal")) return c.json({ error: "import not found" }, 404);
			const jobId = c.req.param("jobId"),
				fileId = c.req.param("fileId");
			const { result: file } = await readImport(c, { op: "import_file", jobId, fileId, cursor: null });
			if (file.kind !== "file") return c.json({ error: "import not found" }, 404);
			if (file.storageState !== "sealed") return c.json({ error: "source is not sealed" }, 409);
			let cursor = -1;
			let record: { id: string; ordinal: number; byteOffset: number; byteLength: number } | null = null;
			let position = 0;
			return new Response(
				new ReadableStream<Uint8Array>({
					async pull(controller) {
						try {
							c.req.raw.signal.throwIfAborted();
							if (!record) {
								const { result: next } = await readImport(c, { op: "import_file", jobId, fileId, cursor });
								position = 0;
								if (next.kind !== "record") {
									controller.close();
									return;
								}
								record = next;
							}
							const length = Math.min(65536, record.byteLength - position);
							const { result: hex } = await readImport(c, {
								op: "import_bytes",
								jobId,
								fileId,
								recordId: record.id,
								offset: record.byteOffset + position,
								length,
							});
							controller.enqueue(Buffer.from(hex, "hex"));
							position += length;
							if (position >= record.byteLength) {
								cursor = record.ordinal;
								record = null;
							}
						} catch (error) {
							controller.error(error);
						}
					},
				}),
				{ headers: { "content-type": "application/x-ndjson", "x-signet-import-view": "readable-records" } },
			);
		}
		const upload = scope(c);
		const file = await transcriptUpload(upload);
		if (file.storage_state !== "sealed") return c.json({ error: "source is not sealed" }, 409);
		const readScope = { ...upload, generation: file.upload_generation };
		let offset = 0;
		const stream = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					if (offset === file.upload_size) {
						controller.close();
						return;
					}
					const bytes = await readTranscriptBytes(readScope, offset);
					offset += bytes.length;
					controller.enqueue(bytes);
				} catch (error) {
					controller.error(error);
				}
			},
		});
		return new Response(stream, {
			headers: { "content-type": "application/x-ndjson", "content-length": String(file.upload_size) },
		});
	});
	for (const control of ["start", "pause", "resume", "retry", "cancel"] as const) {
		app.post(`/api/sources/imports/:jobId/${control}`, async (c) => {
			const agentId = agent(c);
			if (agentId === null) return c.json({ error: "agent scope denied" }, 403);
			const jobId = c.req.param("jobId");
			const run = async (): Promise<Response> => {
				const changed = await controlImport(store, { jobId, agentId, control });
				if (control === "cancel")
					await cleanupCancelledTranscriptImport(agentId, jobId, () => !c.req.raw.signal.aborted);
				return c.json({ jobId, control, changed });
			};
			return control === "cancel"
				? await withTranscriptImportOperationLock(TRANSCRIPT_IMPORT_OPERATION_KEY, run)
				: await run();
		});
	}
	for (const suffix of ["rejections", "reconciliation"] as const) {
		app.get(`/api/sources/imports/:jobId/${suffix}`, async (c) => {
			const agentId = agent(c);
			if (agentId === null) return c.json({ error: "agent scope denied" }, 403);
			const jobId = c.req.param("jobId");
			if (suffix === "reconciliation") {
				const { result: counts } = await readImport(c, { op: "sources.import.reconciliation", jobId, agentId });
				return c.json({
					jobId,
					reconciliation: Object.entries(counts ?? {})
						.filter(([status]) => status !== "total")
						.map(([status, count]) => ({ status, count })),
					nextCursor: null,
				});
			}
			const { result: rows } = await readImport(c, {
				op: "sources.import.rejections",
				jobId,
				agentId,
				afterId: c.req.query("cursor") ?? "",
			});
			return c.json({
				jobId,
				rejections: rows.map(importRecordRecord),
				nextCursor: rows.length === 100 ? rows[99]?.id : null,
			});
		});
	}
	parent.route("/", app);
}
