import { constants } from "node:fs";
import { createHash } from "node:crypto";
import type { RequestOptions } from "../transport.js";
import { open, type FileHandle } from "node:fs/promises";
import { SignetError } from "../errors.js";
import { finalSessionReason, type HookBoundary } from "../hook-lifecycle.js";
import { snapshotState } from "./snapshot-state.js";

const UPLOADS = "/api/hooks/session-end/uploads";

async function fileFingerprint(handle: FileHandle): Promise<string> {
	const info = await handle.stat({ bigint: true });
	return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}
interface CaptureSource {
	readonly size: number;
	fingerprint(): Promise<string>;
	read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
	close(): Promise<void>;
}
function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
async function captureSource(path: string | undefined, transcript: string): Promise<CaptureSource | null> {
	if (!path) {
		const bytes = Buffer.from(transcript, "utf8");
		const identity = `inline:${createHash("sha256").update(bytes).digest("hex")}`;
		return {
			size: bytes.length,
			fingerprint: async () => identity,
			read: async (buffer, offset, length, position) => ({
				bytesRead: bytes.copy(buffer, offset, position, position + length),
			}),
			close: async () => {},
		};
	}
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: unknown) => {
		if (isMissing(error)) return null;
		throw error;
	});
	if (!handle) return transcript ? captureSource(undefined, transcript) : null;
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("Transcript capture requires a regular file");
		return {
			size: info.size,
			fingerprint: () => fileFingerprint(handle),
			read: (buffer, offset, length, position) => handle.read(buffer, offset, length, position),
			close: () => handle.close(),
		};
	} catch (error) {
		await handle.close();
		throw error;
	}
}

export interface UploadState {
	readonly uploadId: string | null;
	readonly receivedBytes: number;
	readonly totalBytes: number;
	readonly sha256: string;
	readonly fingerprint: string;
	readonly baseOffset?: number;
	readonly baseSha256?: string;
	readonly sourceSha256?: string;
	readonly boundary?: HookBoundary;
}
function snapshotCheckpoint(
	value: object,
): Pick<UploadState, "baseOffset" | "baseSha256" | "sourceSha256" | "boundary"> {
	if (!("baseOffset" in value)) return {};
	if (
		typeof value.baseOffset !== "number" ||
		!Number.isSafeInteger(value.baseOffset) ||
		value.baseOffset < 0 ||
		value.baseOffset > 256 * 1024 * 1024 ||
		!("baseSha256" in value) ||
		typeof value.baseSha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.baseSha256) ||
		!("sourceSha256" in value) ||
		typeof value.sourceSha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.sourceSha256) ||
		!("boundary" in value) ||
		(value.boundary !== "turn" && value.boundary !== "final")
	)
		throw new Error("Invalid snapshot checkpoint");
	return {
		baseOffset: value.baseOffset,
		baseSha256: value.baseSha256,
		sourceSha256: value.sourceSha256,
		boundary: value.boundary,
	};
}
export function parseUploadState(value: unknown): UploadState {
	if (
		typeof value !== "object" ||
		value === null ||
		!("uploadId" in value) ||
		!(value.uploadId === null || (typeof value.uploadId === "string" && /^[a-f0-9-]{36}$/.test(value.uploadId))) ||
		!("receivedBytes" in value) ||
		typeof value.receivedBytes !== "number" ||
		!Number.isSafeInteger(value.receivedBytes) ||
		value.receivedBytes < 0 ||
		!("totalBytes" in value) ||
		typeof value.totalBytes !== "number" ||
		!Number.isSafeInteger(value.totalBytes) ||
		value.totalBytes < 0 ||
		value.totalBytes > 64 * 1024 ** 3 ||
		value.receivedBytes > value.totalBytes ||
		!("sha256" in value) ||
		typeof value.sha256 !== "string" ||
		!/^[a-f0-9]{64}$/.test(value.sha256) ||
		!("fingerprint" in value) ||
		typeof value.fingerprint !== "string" ||
		value.fingerprint.length > 200
	)
		throw new Error("Invalid upload checkpoint");
	return {
		uploadId: value.uploadId,
		receivedBytes: value.receivedBytes,
		totalBytes: value.totalBytes,
		sha256: value.sha256,
		fingerprint: value.fingerprint,
		...snapshotCheckpoint(value),
	};
}
interface RemoteCapture {
	readonly state?: UploadState;
	readonly boundary?: HookBoundary;
	readonly origin?: string;
	readonly snapshotDirectory?: string;
	readonly onPrepared?: (accept: (value: unknown) => Promise<void>) => void;
	readonly checkpoint: (state: UploadState) => Promise<void>;
	readonly request: (method: string, path: string, options: RequestOptions) => Promise<unknown>;
}
function progress(value: unknown, total: number): { uploadId: string; receivedBytes: number; chunkBytes: number } {
	if (
		typeof value !== "object" ||
		value === null ||
		!("uploadId" in value) ||
		typeof value.uploadId !== "string" ||
		!/^[a-f0-9-]{36}$/.test(value.uploadId) ||
		!("receivedBytes" in value) ||
		typeof value.receivedBytes !== "number" ||
		!Number.isSafeInteger(value.receivedBytes) ||
		value.receivedBytes < 0 ||
		value.receivedBytes > total ||
		!("chunkBytes" in value) ||
		typeof value.chunkBytes !== "number" ||
		!Number.isSafeInteger(value.chunkBytes) ||
		value.chunkBytes < 65536 ||
		value.chunkBytes > 1024 * 1024 ||
		value.chunkBytes % 65536 !== 0
	)
		throw new Error("Invalid upload progress");
	return { uploadId: value.uploadId, receivedBytes: value.receivedBytes, chunkBytes: value.chunkBytes };
}
function withoutTranscript(body: object): Record<string, unknown> {
	return Object.fromEntries(Object.entries(body).filter(([key]) => key !== "transcriptPath" && key !== "transcript"));
}
export function captureBoundary(body: object, declared?: HookBoundary): HookBoundary {
	const boundary =
		declared ??
		("boundary" in body ? body.boundary : "reason" in body && body.reason === "turn_snapshot" ? "turn" : "final");
	if (boundary !== "turn" && boundary !== "final") throw new TypeError("Invalid transcript boundary");
	return boundary;
}
function isExpiredUpload(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "status" in error && (error.status === 404 || error.status === 410)
	);
}
async function receivedUpload(remote: RemoteCapture | undefined, signal?: AbortSignal): Promise<string | null> {
	const state = remote?.state;
	if (!state?.uploadId || state.receivedBytes < state.totalBytes) return null;
	try {
		await remote?.request("GET", `${UPLOADS}/${state.uploadId}`, { signal });
		return state.uploadId;
	} catch (error) {
		if (isExpiredUpload(error)) return null;
		throw error;
	}
}
async function withoutSource(body: object, remote: RemoteCapture | undefined, signal?: AbortSignal): Promise<object> {
	const payload = withoutTranscript(body);
	const uploadId = await receivedUpload(remote, signal);
	if (uploadId) return { ...payload, transcriptUpload: { uploadId } };
	return captureBoundary(body, remote?.boundary) === "final"
		? { ...payload, reason: finalSessionReason(payload.reason) }
		: payload;
}
export async function captureRemoteSessionEnd(
	body: unknown,
	signal?: AbortSignal,
	remote?: RemoteCapture,
	oversizeOnly = false,
): Promise<unknown> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	const session = "sessionKey" in body ? body.sessionKey : "sessionId" in body ? body.sessionId : undefined;
	if (remote && (typeof session !== "string" || !("harness" in body) || typeof body.harness !== "string")) {
		if ("boundary" in body) throw new TypeError("Snapshot capture requires harness and session identity");
		remote = undefined;
	}
	const path =
		"transcriptPath" in body && typeof body.transcriptPath === "string" && body.transcriptPath
			? body.transcriptPath
			: undefined;
	const inline = "transcript" in body && typeof body.transcript === "string" ? body.transcript : "";
	if (!path && inline.length === 0) return body;
	signal?.throwIfAborted();
	const source = await captureSource(path, inline);
	if (!source || (source.size === 0 && !remote?.state)) {
		await source?.close();
		return oversizeOnly ? withoutTranscript(body) : withoutSource(body, remote, signal);
	}
	try {
		const uploader = oversizeOnly && source.size <= 4 * 1024 * 1024 && !remote?.state ? undefined : remote;
		const beforeFingerprint = await source.fingerprint();
		if (
			uploader?.state &&
			(uploader.state.totalBytes + (uploader.state.baseOffset ?? 0) !== source.size ||
				uploader.state.fingerprint !== (await source.fingerprint()))
		)
			throw new SignetError("Transcript changed since upload admission", "transcript_source_changed");
		if (source.size > 4 * 1024 * 1024 && !uploader) {
			throw new SignetError(
				"Transcript exceeds 4 MiB inline capture limit and this request has no chunked upload",
				"transcript_capture_deferred",
			);
		}
		if (uploader) {
			if (source.size > 256 * 1024 ** 2) throw new RangeError("Transcript exceeds upload byte limit");
			const fingerprint = await source.fingerprint();
			if (fingerprint !== beforeFingerprint)
				throw new SignetError("Transcript changed before hashing", "transcript_source_changed");
			let state = uploader.state;
			if (state && (state.fingerprint !== fingerprint || state.totalBytes + (state.baseOffset ?? 0) !== source.size))
				throw new SignetError("Transcript changed since upload admission", "transcript_source_changed");
			const snapshot = await snapshotState(uploader.snapshotDirectory, uploader.origin, body);
			const boundary = captureBoundary(body, uploader.boundary);
			const rehash = async (previous?: UploadState): Promise<UploadState> => {
				const baseOffset = previous
					? (previous.baseOffset ?? 0)
					: Math.min(snapshot?.acknowledged?.offset ?? 0, source.size);
				const prefix = createHash("sha256"),
					delta = createHash("sha256"),
					full = createHash("sha256"),
					block = Buffer.alloc(256 * 1024);
				for (let offset = 0; offset < source.size; ) {
					signal?.throwIfAborted();
					const { bytesRead } = await source.read(block, 0, Math.min(block.length, source.size - offset), offset);
					if (!bytesRead) throw new SignetError("Transcript changed during hashing", "transcript_source_changed");
					const bytes = block.subarray(0, bytesRead),
						split = Math.max(0, Math.min(bytesRead, baseOffset - offset));
					full.update(bytes);
					prefix.update(bytes.subarray(0, split));
					delta.update(bytes.subarray(split));
					offset += bytesRead;
				}
				if ((await source.fingerprint()) !== fingerprint)
					throw new SignetError("Transcript changed during hashing", "transcript_source_changed");
				const sha256 = delta.digest("hex"),
					baseSha256 = prefix.digest("hex"),
					sourceSha256 = full.digest("hex");
				if (
					previous &&
					(previous.sha256 !== sha256 || (previous.baseSha256 !== undefined && previous.baseSha256 !== baseSha256))
				)
					throw new SignetError("Transcript changed since upload admission", "transcript_source_changed");
				const next: UploadState = {
					uploadId: null,
					receivedBytes: 0,
					totalBytes: source.size - baseOffset,
					sha256,
					fingerprint,
					baseOffset,
					baseSha256,
					sourceSha256,
					boundary,
				};
				await uploader.checkpoint(next);
				return next;
			};
			if (!state || state.uploadId === null) state = await rehash(state);
			const sessionKey = "sessionKey" in body ? body.sessionKey : "sessionId" in body ? body.sessionId : undefined;
			if (typeof sessionKey !== "string" || !("harness" in body) || typeof body.harness !== "string")
				throw new TypeError("Staged session-end requires harness and session identity");
			const declare = (saved: UploadState) =>
				uploader.request("POST", UPLOADS, {
					body: {
						sessionKey,
						...("agentId" in body ? { agentId: body.agentId } : {}),
						harness: body.harness,
						totalBytes: saved.totalBytes,
						sha256: saved.sha256,
						boundary: saved.boundary ?? "final",
						baseOffset: saved.baseOffset ?? 0,
						baseSha256: saved.baseSha256 ?? createHash("sha256").digest("hex"),
					},
					signal,
				});
			let declaration: unknown;
			try {
				declaration =
					state.uploadId === null
						? await declare(state)
						: await uploader.request("GET", `${UPLOADS}/${state.uploadId}`, { signal });
			} catch (error) {
				if (state.uploadId !== null && isExpiredUpload(error)) {
					await uploader.checkpoint({ ...state, uploadId: null, receivedBytes: 0 });
					state = await rehash(state);
					declaration = await declare(state);
				} else throw error;
			}
			const current = progress(declaration, state.totalBytes);
			if (state.uploadId !== null && current.uploadId !== state.uploadId) throw new Error("Upload identity changed");
			state = { ...state, uploadId: current.uploadId, receivedBytes: current.receivedBytes };
			await uploader.checkpoint(state);
			while (state.receivedBytes < state.totalBytes) {
				signal?.throwIfAborted();
				const block = Buffer.alloc(Math.min(current.chunkBytes, state.totalBytes - state.receivedBytes));
				let filled = 0;
				while (filled < block.length) {
					const { bytesRead } = await source.read(
						block,
						filled,
						block.length - filled,
						(state.baseOffset ?? 0) + state.receivedBytes + filled,
					);
					if (!bytesRead) throw new Error("Transcript changed during upload");
					filled += bytesRead;
				}
				if ((await source.fingerprint()) !== fingerprint)
					throw new SignetError("Transcript changed during upload", "transcript_source_changed");
				const reply = await uploader.request("PATCH", `${UPLOADS}/${state.uploadId}`, {
					rawBody: block,
					headers: {
						"upload-offset": String(state.receivedBytes),
						"upload-checksum": createHash("sha256").update(block).digest("hex"),
					},
					signal,
				});
				if (
					typeof reply !== "object" ||
					reply === null ||
					!("receivedBytes" in reply) ||
					typeof reply.receivedBytes !== "number" ||
					!Number.isSafeInteger(reply.receivedBytes) ||
					reply.receivedBytes < state.receivedBytes + block.length ||
					reply.receivedBytes > state.totalBytes
				)
					throw new Error("Invalid upload acknowledgement");
				state = { ...state, receivedBytes: reply.receivedBytes };
				await uploader.checkpoint(state);
			}
			if (snapshot) {
				const expected = { offset: source.size, sha256: state.sourceSha256 ?? state.sha256 };
				uploader.onPrepared?.((value) => snapshot.accept(value, expected));
			}
			return { ...withoutTranscript(body), transcriptUpload: { uploadId: state.uploadId } };
		}
		const buffer = Buffer.alloc(source.size);
		let offset = 0;
		while (offset < buffer.length) {
			signal?.throwIfAborted();
			const { bytesRead } = await source.read(buffer, offset, buffer.length - offset, offset);
			if (bytesRead === 0) throw new Error("Transcript changed during capture; retry session-end");
			offset += bytesRead;
		}
		if ((await source.fingerprint()) !== beforeFingerprint)
			throw new Error("Transcript changed during capture; retry session-end");
		const payload = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "transcriptPath"));
		return { ...payload, transcript: buffer.toString("utf8") };
	} finally {
		await source.close();
	}
}
