import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { extname, isAbsolute, posix, win32 } from "node:path";
import { attempt, attemptAsync } from "@signet/core";
import { isWorkspacePath } from "../../workspace/private-paths";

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

interface FirstLine {
	readonly line: string;
	readonly terminated: boolean;
}

const TRANSCRIPT_EXTENSION = ".jsonl";
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const FIRST_LINE_CHUNK_BYTES = 1024 * 1024;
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

function isJsonObjectLine(line: string): boolean {
	const value = attempt((): unknown => JSON.parse(line));
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function acceptsFirstLine(first: FirstLine | undefined, complete: boolean): boolean {
	if (!first) return complete;
	if (first.terminated || complete) return isJsonObjectLine(first.line);
	return false;
}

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
		if (options.maxBytes !== undefined && stats.size > options.maxBytes) {
			throw new ClientTranscriptRefusedError("too_large");
		}
		return await read({ realPath, handle, sizeBytes: stats.size, mtimeMs: stats.mtimeMs, links: stats.nlink });
	} finally {
		await handle.close();
	}
}

function firstNonEmptyLine(text: string): FirstLine | undefined {
	let start = 0;
	while (start < text.length) {
		const end = text.indexOf("\n", start);
		const stop = end === -1 ? text.length : end;
		const line = text.slice(start, stop);
		if (line.trim() !== "") return { line, terminated: end !== -1 };
		start = stop + 1;
	}
	return undefined;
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
	return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d);
}

function firstContentOffset(chunk: Buffer): number {
	let index = 0;
	while (index < chunk.length && isAsciiBlank(chunk[index] ?? 0)) index++;
	return index;
}

async function checkFirstLine(handle: FileHandle, sizeBytes: number): Promise<void> {
	const limit = Math.min(sizeBytes, CLIENT_TRANSCRIPT_MAX_BYTES);
	const line: Buffer[] = [];
	let total = 0;
	let terminated = false;
	let started = false;
	while (total < limit && !terminated) {
		const buffer = Buffer.allocUnsafe(Math.min(FIRST_LINE_CHUNK_BYTES, limit - total));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
		if (bytesRead === 0) break;
		total += bytesRead;
		let chunk = buffer.subarray(0, bytesRead);
		while (chunk.length > 0 && !terminated) {
			if (!started) {
				chunk = chunk.subarray(firstContentOffset(chunk));
				started = chunk.length > 0;
				continue;
			}
			const end = chunk.indexOf(NEWLINE);
			line.push(end === -1 ? chunk : chunk.subarray(0, end));
			if (end === -1) break;
			const text = Buffer.concat(line).toString("utf8");
			line.length = 0;
			if (text.trim() === "") {
				chunk = chunk.subarray(end + 1);
				started = false;
				continue;
			}
			terminated = true;
			if (!isJsonObjectLine(text)) throw new ClientTranscriptRefusedError("not_transcript");
		}
	}
	if (terminated) return;
	const complete = total >= sizeBytes || total < limit;
	const text = Buffer.concat(line).toString("utf8");
	const first = text.trim() === "" ? undefined : { line: text, terminated: false };
	if (!acceptsFirstLine(first, complete)) throw new ClientTranscriptRefusedError("not_transcript");
}

export async function readClientTranscriptFile(
	path: string,
	options: ClientTranscriptReadOptions,
): Promise<ClientTranscriptFile> {
	return withCheckedFile(path, options, async ({ realPath, handle, sizeBytes, mtimeMs, links }) => {
		await checkFirstLine(handle, sizeBytes);
		const bytes =
			options.maxBytes === undefined ? await handle.readFile() : await readBounded(handle, sizeBytes, options.maxBytes);
		const after = await handle.stat();
		const content = bytes.toString("utf8");
		if (!acceptsFirstLine(firstNonEmptyLine(content), true)) throw new ClientTranscriptRefusedError("not_transcript");
		return {
			realPath,
			bytes,
			content,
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
		await checkFirstLine(handle, sizeBytes);
		return { realPath, sizeBytes, mtimeMs, links };
	});
}
