import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { extname, isAbsolute, posix, win32 } from "node:path";
import { setImmediate } from "node:timers/promises";
import { attemptAsync } from "@signet/core";
import { isWorkspacePath } from "../../workspace/private-paths";
import { JsonObjectScan } from "./json-object-scan";

export type ClientTranscriptRefusal =
	| "not_absolute"
	| "network_path"
	| "unsupported_format"
	| "workspace_path"
	| "symlink"
	| "not_regular_file"
	| "too_large"
	| "not_transcript"
	| "missing";

export class ClientTranscriptRefusedError extends Error {
	readonly code: ClientTranscriptRefusal;

	constructor(code: ClientTranscriptRefusal) {
		super(`transcript file refused: ${code}`);
		this.name = "ClientTranscriptRefusedError";
		this.code = code;
	}
}

export const CLIENT_TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;

export function isPermanentTranscriptRefusal(error: unknown): boolean {
	return error instanceof ClientTranscriptRefusedError && error.code !== "missing";
}

export interface ClientTranscriptStamp {
	readonly sizeBytes: number;
	readonly mtimeMs: number;
}

export interface ClientTranscriptFileInfo extends ClientTranscriptStamp {
	readonly realPath: string;
	readonly links: number;
}

export interface ClientTranscriptFile extends ClientTranscriptFileInfo {
	readonly bytes: Buffer;
	readonly content: string;
	readonly afterRead: ClientTranscriptStamp;
	readonly changed: boolean;
}

export interface ClientTranscriptReadOptions {
	readonly agentsDir: readonly string[];
	readonly maxBytes?: number;
}

const UNRESOLVABLE_ROOT_CODES: ReadonlySet<unknown> = new Set([
	"ELOOP",
	"ENOTDIR",
	"ENAMETOOLONG",
	"ERR_INVALID_ARG_VALUE",
]);

async function isInsideWorkspace(path: string, agentsDir: readonly string[]): Promise<boolean> {
	for (const dir of agentsDir) {
		try {
			if (await isWorkspacePath(path, dir)) return true;
		} catch (error) {
			if (!UNRESOLVABLE_ROOT_CODES.has(errorCode(error))) throw error;
			return true;
		}
	}
	return false;
}

interface CheckedFile {
	readonly realPath: string;
	readonly handle: FileHandle;
	readonly sizeBytes: number;
	readonly mtimeMs: number;
	readonly links: number;
}

const TRANSCRIPT_EXTENSION = ".jsonl";
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const FIRST_LINE_CHUNK_BYTES = 256 * 1024;
const NOT_REGULAR_FILE_CODES: ReadonlySet<unknown> = new Set([
	"ENOTDIR",
	"EISDIR",
	"ENAMETOOLONG",
	"ENXIO",
	"EOPNOTSUPP",
	"EACCES",
	"EPERM",
	"EINVAL",
	"ERR_INVALID_ARG_VALUE",
]);

export function isNetworkTranscriptPath(path: string, platform: NodeJS.Platform): boolean {
	if (platform === "win32") return /^[\\/]{2}/.test(path);
	if (platform !== "darwin") return false;
	const normalized = posix.normalize(path).toLowerCase();
	return normalized === "/net" || normalized.startsWith("/net/");
}

export function transcriptFileErrorRefusal(error: unknown): ClientTranscriptRefusal | undefined {
	const code = errorCode(error);
	if (code === "ENOENT") return "missing";
	if (code === "ELOOP") return "symlink";
	if (NOT_REGULAR_FILE_CODES.has(code)) return "not_regular_file";
	return undefined;
}

async function mapFileErrors<T>(operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		const refusal = transcriptFileErrorRefusal(error);
		if (refusal) throw new ClientTranscriptRefusedError(refusal);
		throw error;
	}
}

function errorCode(error: unknown): unknown {
	return error instanceof Error ? Reflect.get(error, "code") : undefined;
}

function noFollowAnyFlag(): number {
	const value: unknown = Reflect.get(constants, "O_NOFOLLOW_ANY");
	return typeof value === "number" ? value : DARWIN_O_NOFOLLOW_ANY;
}

function openFlags(platform: NodeJS.Platform): number {
	return READ_FLAGS | (platform === "darwin" ? noFollowAnyFlag() : (constants.O_NOFOLLOW ?? 0));
}

interface PathEntryStats {
	readonly dev: number;
	readonly ino: number;
	isSymbolicLink(): boolean;
}

async function walkPath(
	realPath: string,
	platform: NodeJS.Platform,
	lstatOf: (path: string) => Promise<PathEntryStats>,
): Promise<PathEntryStats | "symlink" | undefined> {
	const paths = platform === "win32" ? win32 : posix;
	const normalized = paths.normalize(realPath);
	const { root } = paths.parse(normalized);
	let current = root;
	let entry: PathEntryStats | undefined;
	for (const part of normalized.slice(root.length).split(paths.sep)) {
		if (part === "") continue;
		current = paths.join(current, part);
		entry = await lstatOf(current);
		if (entry.isSymbolicLink()) return "symlink";
	}
	return entry;
}

export async function walkedPathRefusal(
	realPath: string,
	opened: { readonly dev: number; readonly ino: number },
	platform: NodeJS.Platform,
	lstatOf: (path: string) => Promise<PathEntryStats>,
): Promise<ClientTranscriptRefusal | undefined> {
	const entry = await walkPath(realPath, platform, lstatOf);
	if (entry === "symlink") return "symlink";
	if (!entry || entry.dev !== opened.dev || entry.ino !== opened.ino) return "missing";
	return (await walkPath(realPath, platform, lstatOf)) === "symlink" ? "symlink" : undefined;
}

async function openedLocationRefusal(
	handle: FileHandle,
	realPath: string,
	opened: { readonly dev: number; readonly ino: number },
	agentsDir: readonly string[],
): Promise<ClientTranscriptRefusal | undefined> {
	if (process.platform === "darwin") return undefined;
	if (process.platform === "linux") {
		const path = await attemptAsync(() => readlink(`/proc/self/fd/${handle.fd}`));
		if (path === undefined || (await isInsideWorkspace(path, agentsDir))) return "workspace_path";
		return path === realPath ? undefined : "missing";
	}
	return mapFileErrors(() => walkedPathRefusal(realPath, opened, process.platform, lstat));
}

function checkSize(sizeBytes: number, maxBytes: number | undefined): void {
	if (maxBytes !== undefined && sizeBytes > maxBytes) throw new ClientTranscriptRefusedError("too_large");
}

async function withCheckedFile<T>(
	path: string,
	options: ClientTranscriptReadOptions,
	read: (file: CheckedFile) => Promise<T>,
): Promise<T> {
	if (!isAbsolute(path)) throw new ClientTranscriptRefusedError("not_absolute");
	if (isNetworkTranscriptPath(path, process.platform)) throw new ClientTranscriptRefusedError("network_path");
	if (extname(path) !== TRANSCRIPT_EXTENSION) throw new ClientTranscriptRefusedError("unsupported_format");
	const realPath = await mapFileErrors(() => realpath(path));
	if (isNetworkTranscriptPath(realPath, process.platform)) throw new ClientTranscriptRefusedError("network_path");
	if (extname(realPath) !== TRANSCRIPT_EXTENSION) throw new ClientTranscriptRefusedError("unsupported_format");
	if (await isInsideWorkspace(realPath, options.agentsDir)) {
		throw new ClientTranscriptRefusedError("workspace_path");
	}
	const handle = await mapFileErrors(() => open(realPath, openFlags(process.platform)));
	try {
		const stats = await handle.stat();
		if (!stats.isFile()) throw new ClientTranscriptRefusedError("not_regular_file");
		const moved = await openedLocationRefusal(handle, realPath, stats, options.agentsDir);
		if (moved) throw new ClientTranscriptRefusedError(moved);
		checkSize(stats.size, options.maxBytes);
		return await read({ realPath, handle, sizeBytes: stats.size, mtimeMs: stats.mtimeMs, links: stats.nlink });
	} finally {
		await handle.close();
	}
}

async function readBounded(handle: FileHandle, sizeBytes: number, maxBytes: number): Promise<Buffer> {
	let buffer = Buffer.allocUnsafe(Math.min(sizeBytes, maxBytes) + 1);
	let total = 0;
	for (;;) {
		if (total === buffer.length) {
			if (total > maxBytes) throw new ClientTranscriptRefusedError("too_large");
			const grown = Buffer.allocUnsafe(Math.min(buffer.length * 2, maxBytes + 1));
			buffer.copy(grown, 0, 0, total);
			buffer = grown;
		}
		const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
		if (bytesRead === 0) return buffer.subarray(0, total);
		total += bytesRead;
	}
}

const NEWLINE = 0x0a;

function isAsciiBlank(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function firstContentOffset(chunk: Buffer): number {
	let index = 0;
	while (index < chunk.length && isAsciiBlank(chunk[index] ?? 0)) index++;
	return index;
}

class ClientTranscriptChangedError extends Error {
	constructor() {
		super("transcript file changed while it was being checked");
		this.name = "ClientTranscriptChangedError";
	}
}

async function scanFirstLine(source: FileHandle | Buffer, sizeBytes: number): Promise<void> {
	const limit = Math.min(sizeBytes, CLIENT_TRANSCRIPT_MAX_BYTES);
	const scan = new JsonObjectScan();
	const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(FIRST_LINE_CHUNK_BYTES, limit)));
	let total = 0;
	let started = false;
	while (total < limit) {
		const length = Math.min(buffer.length, limit - total);
		if (Buffer.isBuffer(source)) await setImmediate();
		const bytesRead = Buffer.isBuffer(source)
			? source.copy(buffer, 0, total, total + length)
			: (await source.read(buffer, 0, length, total)).bytesRead;
		if (bytesRead === 0) break;
		total += bytesRead;
		let chunk = buffer.subarray(0, bytesRead);
		if (!started) {
			chunk = chunk.subarray(firstContentOffset(chunk));
			started = chunk.length > 0;
			if (!started) continue;
		}
		const end = chunk.indexOf(NEWLINE);
		if (!scan.push(end === -1 ? chunk : chunk.subarray(0, end)))
			throw new ClientTranscriptRefusedError("not_transcript");
		if (end === -1) continue;
		if (!scan.complete) throw new ClientTranscriptRefusedError("not_transcript");
		return;
	}
	if (total < sizeBytes && total < limit) throw new ClientTranscriptChangedError();
	if (total < sizeBytes) throw new ClientTranscriptRefusedError("not_transcript");
	if (started && !scan.complete) throw new ClientTranscriptRefusedError("not_transcript");
}

async function checkFirstLine(
	handle: FileHandle,
	stamp: ClientTranscriptStamp,
	maxBytes: number | undefined,
): Promise<void> {
	let failure: unknown = null;
	try {
		await scanFirstLine(handle, stamp.sizeBytes);
	} catch (error) {
		failure = error;
	}
	const after = await handle.stat();
	checkSize(after.size, maxBytes);
	if (after.size !== stamp.sizeBytes || after.mtimeMs !== stamp.mtimeMs) throw new ClientTranscriptChangedError();
	if (failure !== null) throw failure;
}

export async function readClientTranscriptFile(
	path: string,
	options: ClientTranscriptReadOptions,
): Promise<ClientTranscriptFile> {
	return withCheckedFile(path, options, async ({ realPath, handle, sizeBytes, mtimeMs, links }) => {
		await checkFirstLine(handle, { sizeBytes, mtimeMs }, options.maxBytes);
		const bytes =
			options.maxBytes === undefined ? await handle.readFile() : await readBounded(handle, sizeBytes, options.maxBytes);
		const after = await handle.stat();
		checkSize(after.size, options.maxBytes);
		await scanFirstLine(bytes, bytes.length);
		return {
			realPath,
			bytes,
			content: bytes.toString("utf8"),
			sizeBytes,
			mtimeMs,
			links,
			afterRead: { sizeBytes: after.size, mtimeMs: after.mtimeMs },
			changed: bytes.length !== after.size || sizeBytes !== after.size || mtimeMs !== after.mtimeMs,
		};
	});
}

export async function statClientTranscriptFile(
	path: string,
	options: ClientTranscriptReadOptions,
): Promise<ClientTranscriptFileInfo> {
	return withCheckedFile(path, options, async ({ realPath, handle, sizeBytes, mtimeMs, links }) => {
		await checkFirstLine(handle, { sizeBytes, mtimeMs }, options.maxBytes);
		return { realPath, sizeBytes, mtimeMs, links };
	});
}
