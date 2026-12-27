import { createHash } from "node:crypto";
import { IdentityError } from "../../auth/organization-store";
import { importPrincipal } from "../../memory/classifications/classifications";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { Context, Hono } from "hono";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { requirePermission } from "../../auth";
import { getPeerAddress } from "../../auth/middleware";
import { type DocumentImportStatus, importDocument } from "../../sources/imports/document-import-service";
import {
	documentOutcome,
	type DurableImportAdmission,
	ImportAdmissionConflictError,
} from "../../sources/imports/inbox";
import { IMPORT_MAX_BATCH_BYTES, IMPORT_MAX_FILE_BYTES, IMPORT_MAX_FILES } from "../../sources/imports/normalizer";
import { requireLocalHost } from "../server/host-route-guard";
import { isWorkspacePrivatePath, resolvedPath } from "../../workspace/private-paths";
import { authConfig, workspaceRoots } from "./state.js";
import { resolveScopedAgentId } from "./utils";

const MAX_MULTIPART_OVERHEAD = 1 * 1024 * 1024;
const MAX_MULTIPART_BYTES = IMPORT_MAX_BATCH_BYTES + MAX_MULTIPART_OVERHEAD;

const IMPORT_CONFLICT = "Import admission key conflicts with different content";

class ImportPayloadTooLargeError extends Error {}

export interface ImportRouteDeps {
	readonly durableImportAdmission: DurableImportAdmission;
}

export function registerImportRoutes(app: Hono, deps: ImportRouteDeps): void {
	app.use("/api/sources/import", async (c, next) => requirePermission("documents", authConfig)(c, next));
	app.post("/api/sources/import", async (c) => {
		const resolved = resolveScopedAgentId(c, undefined, resolveDaemonAgentId());
		if (resolved.error) return c.json({ error: resolved.error }, 403);
		const author = c.get("author");
		if (!author) return c.json({ error: "author_required" }, 403);
		const contentLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
		if (Number.isFinite(contentLength) && contentLength > IMPORT_MAX_BATCH_BYTES + MAX_MULTIPART_OVERHEAD) {
			return c.json({ error: `Import batch exceeds the ${IMPORT_MAX_BATCH_BYTES} byte limit` }, 413);
		}

		let form: FormData;
		try {
			form = await boundedFormData(c.req.raw);
		} catch (error) {
			if (error instanceof ImportPayloadTooLargeError)
				return c.json({ error: `Import batch exceeds the ${IMPORT_MAX_BATCH_BYTES} byte limit` }, 413);
			return c.json({ error: "Expected a multipart form with files" }, 400);
		}
		const uploadedEntries = form.getAll("files").filter((entry): entry is File => entry instanceof File);
		const pathEntries = form
			.getAll("paths")
			.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
		const unresolvedPaths = new Map<string, string>();
		if (pathEntries.length > 0) {
			const hostDenied = requireLocalHost(c);
			if (hostDenied) return hostDenied;
			const denied = await requirePermission("admin", authConfig)(c, () => Promise.resolve());
			if (denied) return denied;
			if (!isLoopbackRequest(c))
				return c.json({ error: "Filesystem path imports are only available on a local daemon" }, 400);
			for (const path of pathEntries) {
				try {
					const target = await resolvedPath(path);
					for (const dir of workspaceRoots()) {
						if (await isWorkspacePrivatePath(target, dir))
							return c.json({ error: "Path is inside Signet's private workspace data" }, 400);
					}
				} catch (error) {
					unresolvedPaths.set(path, error instanceof Error ? error.message : "Could not resolve path");
				}
			}
		}
		if (uploadedEntries.length + pathEntries.length === 0)
			return c.json({ error: "At least one file is required" }, 400);
		const requestIdempotencyKey = c.req.header("Idempotency-Key")?.trim();
		if (
			requestIdempotencyKey !== undefined &&
			(!requestIdempotencyKey ||
				requestIdempotencyKey.length > 256 ||
				!/^[A-Za-z0-9._:-]+$/.test(requestIdempotencyKey))
		)
			return c.json({ error: "Invalid Idempotency-Key" }, 400);
		if ([...uploadedEntries.map((file) => file.name), ...pathEntries].some((name) => /\.jsonl$/i.test(name)))
			return c.json({ error: "Transcript JSONL must be uploaded through /api/sources/imports" }, 400);
		if (uploadedEntries.length + pathEntries.length > IMPORT_MAX_FILES)
			return c.json({ error: `Import accepts at most ${IMPORT_MAX_FILES} files` }, 413);

		const classificationValue = form.get("classificationId");
		if (
			classificationValue !== null &&
			(typeof classificationValue !== "string" || !classificationValue || classificationValue.length > 200)
		)
			return c.json({ error: "invalid classificationId" }, 400);
		const classificationId = classificationValue ?? undefined;
		const caller = c.get("principal");
		const principal = importPrincipal(caller);
		const duplicateModeValue = form.get("duplicateMode");
		const duplicateMode =
			duplicateModeValue === "replace" || duplicateModeValue === "reimport" ? duplicateModeValue : "skip";
		const single = uploadedEntries.length + pathEntries.length === 1;
		const statuses: DocumentImportStatus[] = [];
		const pathResults: (File | DocumentImportStatus)[] = [];
		const uploadedBytes = uploadedEntries.reduce((total, file) => total + file.size, 0);
		let pathBytes = 0;
		for (const path of pathEntries) {
			const unresolved = unresolvedPaths.get(path);
			if (unresolved !== undefined) {
				pathResults.push({ fileName: basename(path), status: "failed", error: unresolved });
				continue;
			}
			try {
				const fileStat = await stat(path);
				if (!fileStat.isFile()) throw new Error("path is not a file");
				if (fileStat.size > IMPORT_MAX_FILE_BYTES) {
					pathResults.push({
						fileName: basename(path),
						status: "failed",
						error: `File exceeds the ${IMPORT_MAX_FILE_BYTES} byte limit`,
					});
					continue;
				}
				pathBytes += fileStat.size;
				if (uploadedBytes + pathBytes > IMPORT_MAX_BATCH_BYTES)
					return c.json({ error: `Import batch exceeds the ${IMPORT_MAX_BATCH_BYTES} byte limit` }, 413);
				pathResults.push(new File([new Uint8Array(await readFile(path))], basename(path)));
			} catch (error) {
				pathResults.push({
					fileName: basename(path),
					status: "failed",
					error: error instanceof Error ? error.message : "Could not read file",
				});
			}
		}
		const entries = [...uploadedEntries, ...pathResults];
		const totalBytes = entries.reduce((total, entry) => total + (entry instanceof File ? entry.size : 0), 0);
		if (totalBytes > IMPORT_MAX_BATCH_BYTES)
			return c.json({ error: `Import batch exceeds the ${IMPORT_MAX_BATCH_BYTES} byte limit` }, 413);

		let imported = 0;
		let normalizedBatchBytes = 0;
		for (const file of entries) {
			if (!(file instanceof File)) {
				statuses.push(file);
				continue;
			}
			if (file.size > IMPORT_MAX_FILE_BYTES) {
				statuses.push({
					fileName: file.name,
					status: "failed",
					error: `File exceeds the ${IMPORT_MAX_FILE_BYTES} byte limit`,
				});
				continue;
			}
			const fileBytes = new Uint8Array(await file.arrayBuffer());
			let admission: Awaited<ReturnType<DurableImportAdmission["admit"]>> | undefined;
			try {
				const result = await importDocument({
					classificationId,
					principal,
					admitOriginal: async () => {
						const scopedKey =
							caller && !(caller.kind === "local" && !caller.osIdentity)
								? createHash("sha256")
										.update(
											JSON.stringify([
												resolved.agentId,
												author.userId,
												classificationId ?? null,
												duplicateMode,
												requestIdempotencyKey ?? null,
												file.name,
											]),
										)
										.update(requestIdempotencyKey ? "" : fileBytes)
										.digest("hex")
								: requestIdempotencyKey
									? `${requestIdempotencyKey}:${file.name}`
									: undefined;
						admission = await deps.durableImportAdmission.admit({
							fileName: file.name,
							bytes: fileBytes,
							contentType: file.type,
							idempotencyKey: scopedKey,
						});
						if (admission.status !== "imported" && admission.status !== "duplicate")
							await deps.durableImportAdmission.begin(admission.key);
					},
					agentId: resolved.agentId,
					author,
					fileName: file.name,
					bytes: fileBytes,
					contentType: file.type,
					duplicateMode,
					maxPersistedBytes: IMPORT_MAX_BATCH_BYTES - normalizedBatchBytes,
				});
				normalizedBatchBytes += result.persistedBytes;
				if (admission && admission.status !== "imported" && admission.status !== "duplicate")
					await deps.durableImportAdmission.complete({
						key: admission.key,
						status: result.status.status,
						...(result.status.status === "failed"
							? { error: result.status.error }
							: { sourceId: result.status.sourceId }),
					});
				statuses.push(result.status);
				if (result.status.status === "imported") imported++;
			} catch (error) {
				if (single && error instanceof IdentityError)
					return c.json({ error: error.message, reason: error.reason }, error.status);
				const conflict = error instanceof ImportAdmissionConflictError;
				if (single && conflict) return c.json({ error: IMPORT_CONFLICT }, 409);
				const message = conflict ? IMPORT_CONFLICT : error instanceof Error ? error.message : "durable import failed";
				const retryable = conflict || error instanceof IdentityError ? undefined : true;
				if (admission)
					await deps.durableImportAdmission
						.complete({ key: admission.key, status: "failed", error: message })
						.catch(() => {});
				statuses.push({ fileName: file.name, status: "failed", error: message, retryable });
			}
		}

		const failed = statuses.filter((status) => status.status === "failed").length;
		const duplicates = statuses.filter((status) => status.status === "duplicate").length;
		return c.json({ imported, duplicates, failed, files: statuses.map(importEntry) }, failed > 0 ? 207 : 201);
	});
}

function importEntry(status: DocumentImportStatus): Record<string, unknown> {
	const { outcome } = documentOutcome(status);
	if (status.status !== "failed") return { ...status, outcome };
	return { fileName: status.fileName, status: status.status, error: status.error, outcome };
}

function isLoopbackRequest(c: Context): boolean {
	const peer = getPeerAddress(c);
	if (peer === null) return false;
	const normalizedPeer = peer
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return (
		normalizedPeer === "localhost" ||
		normalizedPeer === "127.0.0.1" ||
		normalizedPeer === "::1" ||
		normalizedPeer === "::ffff:127.0.0.1"
	);
}

async function boundedFormData(request: Request): Promise<FormData> {
	if (request.body === null) return request.formData();
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			const reader = request.body?.getReader();
			if (reader === undefined) {
				controller.close();
				return;
			}
			let totalBytes = 0;
			try {
				while (true) {
					const next = await reader.read();
					if (next.done) {
						controller.close();
						return;
					}
					totalBytes += next.value.byteLength;
					if (totalBytes > MAX_MULTIPART_BYTES) {
						await reader.cancel();
						controller.error(new ImportPayloadTooLargeError());
						return;
					}
					controller.enqueue(next.value);
				}
			} catch (error) {
				controller.error(error);
			}
		},
	});
	const boundedRequest = new Request(request, {
		body,
		duplex: "half",
	} as RequestInit & { duplex: "half" });
	return boundedRequest.formData();
}
