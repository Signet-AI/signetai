import { sessionKeyForms } from "../../sessions/end-state";
import { attempt } from "@signet/core";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, type FileHandle } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { parse } from "yaml";
import {
	openContainedTranscriptFile,
	removeContainedTranscriptPath,
	replaceContainedTranscriptFile,
	type RemoveBatchedTranscript,
} from "../import/safe-fs";
import { withSessionArtifactLease } from "./artifact-lease";
import { withTranscriptFileLock, chainTranscriptRecord, TRANSCRIPT_PREFIX_SEED } from "./jsonl";

export interface TranscriptFileCheckpoint {
	readonly inode: number;
	readonly device: number;
	readonly outputInode: number;
	readonly offset: number;
	readonly bytes: number;
	readonly records: number;
	readonly ready: boolean;
	readonly line: string | null;
	readonly prefixCount: number;
	readonly prefixHash: string;
}

export interface TranscriptFileBatch {
	readonly done: boolean;
	readonly checkpoint: TranscriptFileCheckpoint | null;
}

const BATCH_BYTES = 4 * 1024 * 1024;
const MAX_TOKEN = 8192;
const FRONTMATTER_BYTES = 32 * 1024 * 1024;
const SCALAR = String.raw`null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?|"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"`;
const FIELD = new RegExp(`^([a-z][a-z0-9_]{0,63}):(?: (${SCALAR}))?$`);
const ITEM = new RegExp(`^  - (?:${SCALAR})$`);
const OWNER_KEYS = ["agent_id", "session_key", "session_id"];
const NAMES = ["agent_id", "session_key", "session_id", "source_sha256", "role"];
const HASH = /^[0-9a-f]{64}$/;
const ABSENT = 0;
const NULLISH = 1;
const TEXT = 2;
const OTHER = 3;

interface Scan {
	root: number;
	depth: number;
	inString: boolean;
	escaped: boolean;
	mode: number;
	expectKey: boolean;
	field: number;
	pending: boolean;
	token: string;
	overflow: boolean;
	kinds: number[];
	texts: string[];
}

interface LineState {
	readonly outStart: number;
	readonly scan: Scan;
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function freshScan(): Scan {
	return {
		root: 0,
		depth: 0,
		inString: false,
		escaped: false,
		mode: 0,
		expectKey: false,
		field: -1,
		pending: false,
		token: "",
		overflow: false,
		kinds: NAMES.map(() => ABSENT),
		texts: NAMES.map(() => ""),
	};
}

function settle(scan: Scan): void {
	const parsed: unknown = scan.overflow
		? null
		: attempt(() => JSON.parse(Buffer.from(scan.token, "latin1").toString("utf8")));
	if (scan.mode === 1) scan.field = typeof parsed === "string" ? NAMES.indexOf(parsed) : -1;
	if (scan.mode === 2 && scan.field >= 0) {
		scan.kinds[scan.field] = typeof parsed === "string" ? TEXT : OTHER;
		scan.texts[scan.field] = typeof parsed === "string" ? parsed : "";
	}
	scan.mode = 0;
	scan.token = "";
	scan.overflow = false;
}

function capture(scan: Scan, byte: number): void {
	if (scan.token.length >= MAX_TOKEN) scan.overflow = true;
	else scan.token += String.fromCharCode(byte);
}

function feed(scan: Scan, bytes: Uint8Array, start: number, end: number): void {
	for (let i = start; i < end; i++) {
		const byte = bytes[i];
		if (byte === undefined || scan.root === 2) return;
		if (scan.inString) {
			if (scan.mode !== 0) capture(scan, byte);
			if (scan.escaped) scan.escaped = false;
			else if (byte === 0x5c) scan.escaped = true;
			else if (byte === 0x22) {
				scan.inString = false;
				if (scan.mode !== 0) settle(scan);
			}
			continue;
		}
		if (byte === 0x20 || byte === 0x09 || byte === 0x0d) continue;
		if (scan.root === 0) {
			scan.root = byte === 0x7b ? 1 : 2;
			if (scan.root === 1) {
				scan.depth = 1;
				scan.expectKey = true;
			}
			continue;
		}
		if (byte === 0x22) {
			scan.inString = true;
			if (scan.depth === 1 && scan.expectKey) scan.mode = 1;
			else if (scan.depth === 1 && scan.pending) {
				scan.mode = 2;
				scan.pending = false;
			}
			if (scan.mode !== 0) scan.token = '"';
			continue;
		}
		if (byte === 0x7b || byte === 0x5b) {
			if (scan.depth === 1 && scan.pending) {
				scan.kinds[scan.field] = OTHER;
				scan.pending = false;
			}
			scan.depth++;
			continue;
		}
		if (byte === 0x7d || byte === 0x5d) {
			scan.depth--;
			continue;
		}
		if (scan.depth !== 1) continue;
		if (byte === 0x3a) {
			scan.expectKey = false;
			scan.pending = scan.field >= 0;
			continue;
		}
		if (byte === 0x2c) {
			scan.expectKey = true;
			scan.field = -1;
			scan.pending = false;
			continue;
		}
		if (scan.pending) {
			scan.kinds[scan.field] = byte === 0x6e ? NULLISH : OTHER;
			scan.pending = false;
		}
	}
}

function owns(scan: Scan, agentId: string, sessionKeys: readonly string[] | null): boolean {
	if (scan.root !== 1 || scan.kinds[0] !== TEXT || scan.texts[0] !== agentId) return false;
	if (sessionKeys === null) return true;
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return scan.kinds[index] === TEXT && sessionKeys.some((key) => key === scan.texts[index]);
}

function decodeLine(value: string): LineState | null {
	const parsed: unknown = attempt(() => JSON.parse(value));
	if (typeof parsed !== "object" || parsed === null || !("outStart" in parsed) || !("scan" in parsed)) return null;
	const scan = parsed.scan;
	if (
		typeof parsed.outStart !== "number" ||
		typeof scan !== "object" ||
		scan === null ||
		!("root" in scan) ||
		typeof scan.root !== "number" ||
		!("depth" in scan) ||
		typeof scan.depth !== "number" ||
		!("inString" in scan) ||
		typeof scan.inString !== "boolean" ||
		!("escaped" in scan) ||
		typeof scan.escaped !== "boolean" ||
		!("mode" in scan) ||
		typeof scan.mode !== "number" ||
		!("expectKey" in scan) ||
		typeof scan.expectKey !== "boolean" ||
		!("field" in scan) ||
		typeof scan.field !== "number" ||
		!("pending" in scan) ||
		typeof scan.pending !== "boolean" ||
		!("token" in scan) ||
		typeof scan.token !== "string" ||
		!("overflow" in scan) ||
		typeof scan.overflow !== "boolean" ||
		!("kinds" in scan) ||
		!Array.isArray(scan.kinds) ||
		scan.kinds.length !== NAMES.length ||
		!("texts" in scan) ||
		!Array.isArray(scan.texts) ||
		scan.texts.length !== NAMES.length
	)
		return null;
	const kinds = scan.kinds.filter((kind: unknown): kind is number => typeof kind === "number");
	const texts = scan.texts.filter((text: unknown): text is string => typeof text === "string");
	if (kinds.length !== NAMES.length || texts.length !== NAMES.length) return null;
	return {
		outStart: parsed.outStart,
		scan: {
			root: scan.root,
			depth: scan.depth,
			inString: scan.inString,
			escaped: scan.escaped,
			mode: scan.mode,
			expectKey: scan.expectKey,
			field: scan.field,
			pending: scan.pending,
			token: scan.token,
			overflow: scan.overflow,
			kinds,
			texts,
		},
	};
}

function deletionTemp(input: {
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string | null;
	readonly generation: number;
}): string {
	const token = createHash("sha256")
		.update(JSON.stringify([input.agentId, input.sessionKey, input.generation]))
		.digest("hex")
		.slice(0, 32);
	return `${input.path}.delete-${token}`;
}

export async function removeTranscriptDeletionTemp(input: {
	readonly basePath: string;
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string;
	readonly generation: number;
}): Promise<void> {
	await removeContainedTranscriptPath(
		input.basePath,
		deletionTemp({ ...input, path: resolve(input.basePath, input.path.split("#")[0] ?? input.path) }),
		{ force: true },
	);
}

async function readFrontmatter(
	source: Awaited<ReturnType<typeof openContainedTranscriptFile>>,
	size: number,
): Promise<string> {
	for (let bytes = 8192; ; bytes *= 4) {
		const head = Buffer.alloc(Math.min(bytes, size));
		const { bytesRead } = await source.read(head, 0, head.length, 0);
		const text = head.subarray(0, bytesRead).toString("utf8").replaceAll("\r\n", "\n");
		const open = text.startsWith("---\n");
		const end = open ? text.indexOf("\n---\n", 4) : -1;
		if (end >= 0) return text.slice(4, end);
		if (!open || bytes >= Math.min(size, FRONTMATTER_BYTES))
			throw new Error("Transcript artifact has no bounded frontmatter");
	}
}

function parsePlainOwner(text: string): Record<string, unknown> | null {
	const seen = new Set<string>();
	const owner: Record<string, unknown> = {};
	let list = false;
	for (const line of text.split("\n")) {
		if (list && ITEM.test(line)) continue;
		const [, key, value] = FIELD.exec(line) ?? [];
		if (key === undefined || seen.has(key)) return null;
		seen.add(key);
		list = value === undefined;
		if (!OWNER_KEYS.includes(key)) continue;
		if (value === undefined) return null;
		owner[key] = JSON.parse(value);
	}
	return owner;
}

async function assertMarkdownOwner(
	source: Awaited<ReturnType<typeof openContainedTranscriptFile>>,
	size: number,
	agentId: string,
	sessionKeys: readonly string[] | null,
): Promise<void> {
	const text = await readFrontmatter(source, size);
	const metadata: unknown = parsePlainOwner(text) ?? parse(text);
	if (typeof metadata !== "object" || metadata === null || !("agent_id" in metadata) || metadata.agent_id !== agentId)
		throw new Error("Transcript artifact ownership changed");
	const claimed =
		"session_key" in metadata && metadata.session_key !== null
			? metadata.session_key
			: "session_id" in metadata
				? metadata.session_id
				: null;
	if (typeof claimed !== "string" || !sessionKeys?.includes(claimed))
		throw new Error("Transcript artifact ownership changed");
}

export function retireFencedMarkdown(
	path: string,
	agentId: string,
	sessionKey: string,
	remove: RemoveBatchedTranscript,
): Promise<void> {
	return withSessionArtifactLease({ agentId, sessionKey }, true, () =>
		remove(path, async (file) => {
			const stat = await file.stat();
			if (!stat.isFile()) throw new Error("Transcript cleanup target is not a regular file");
			await assertMarkdownOwner(file, stat.size, agentId, [sessionKey]);
		}),
	);
}

export async function redactTranscriptFileBatch(input: {
	readonly basePath: string;
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string | null;
	readonly exactSessionKey?: true;
	readonly generation: number;
	readonly checkpoint: TranscriptFileCheckpoint | null;
	readonly maintenance?: true;
	readonly signal?: AbortSignal;
	readonly onReplace?: () => Promise<void>;
	readonly onPrefix?: (
		positions: readonly { readonly position: number; readonly hash: string }[],
		reset: boolean,
	) => Promise<void>;
}): Promise<TranscriptFileBatch> {
	const path = resolve(input.basePath, input.path.split("#")[0] ?? input.path);
	const rel = relative(resolve(input.basePath), path);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Transcript cleanup target escapes workspace");
	const sessionKeys =
		input.sessionKey === null ? null : input.exactSessionKey ? [input.sessionKey] : sessionKeyForms(input.sessionKey);
	const tmp = deletionTemp({ ...input, path });
	await mkdir(dirname(path), { recursive: true });
	const unsynced = new Set<FileHandle>();
	const batch = withTranscriptFileLock(
		path,
		async (): Promise<TranscriptFileBatch> => {
			const source = await openContainedTranscriptFile(
				input.basePath,
				path,
				constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
			).catch((error: unknown) => {
				if (missing(error)) return null;
				throw error;
			});
			if (!source) return { done: true, checkpoint: input.checkpoint };
			try {
				const stat = await source.stat();
				if (!stat.isFile()) throw new Error("Transcript cleanup target is not a regular file");
				if (path.endsWith(".md")) {
					await assertMarkdownOwner(source, stat.size, input.agentId, sessionKeys);
					await removeContainedTranscriptPath(input.basePath, path, { force: true, sync: true });
					return {
						done: true,
						checkpoint: {
							inode: stat.ino,
							device: stat.dev,
							outputInode: 0,
							offset: stat.size,
							bytes: 0,
							records: 1,
							ready: true,
							line: null,
							prefixCount: 0,
							prefixHash: TRANSCRIPT_PREFIX_SEED,
						},
					};
				}
				const previous = input.checkpoint;
				if (previous?.ready && previous.outputInode === stat.ino && previous.device === stat.dev)
					return { done: true, checkpoint: previous };
				const resumable =
					previous && previous.inode === stat.ino && previous.device === stat.dev && previous.offset <= stat.size
						? previous
						: null;
				const target = await openContainedTranscriptFile(
					input.basePath,
					tmp,
					constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW,
					0o600,
				);
				let unchanged = false;
				try {
					const output = await target.stat();
					if (!output.isFile()) throw new Error("Transcript cleanup output is not a regular file");
					const carried = resumable?.line ? decodeLine(resumable.line) : null;
					const intact =
						resumable !== null &&
						resumable.outputInode === output.ino &&
						output.size >= resumable.bytes &&
						(resumable.line === null || carried !== null);
					if (intact && resumable.ready && resumable.offset === stat.size) {
						if (output.size > resumable.bytes) {
							await target.truncate(resumable.bytes);
							await target.sync();
						}
						await input.onReplace?.();
						await replaceContainedTranscriptFile(input.basePath, tmp, path);
						return { done: true, checkpoint: resumable };
					}
					const base: TranscriptFileCheckpoint = intact
						? resumable
						: {
								inode: stat.ino,
								device: stat.dev,
								outputInode: output.ino,
								offset: 0,
								bytes: 0,
								records: 0,
								ready: false,
								line: null,
								prefixCount: 0,
								prefixHash: TRANSCRIPT_PREFIX_SEED,
							};
					const open = intact ? carried : null;
					const bytes = input.maintenance ? 256 * 1024 : BATCH_BYTES;
					const buffer = Buffer.alloc(Math.min(bytes, stat.size - base.offset));
					let length = 0;
					while (length < buffer.length) {
						const { bytesRead } = await source.read(buffer, length, buffer.length - length, base.offset + length);
						if (bytesRead === 0) break;
						length += bytesRead;
					}
					const positions: { position: number; hash: string }[] = [];
					let prefixCount = base.prefixCount;
					let prefixHash = base.prefixHash;
					const kept = Buffer.alloc(length);
					let keptLength = 0;
					let writeAt = base.bytes;
					let records = base.records;
					let scan = open?.scan ?? freshScan();
					let lineOut = open?.outStart ?? base.bytes;
					let continued = open !== null;
					let segment = 0;
					let cursor = 0;
					const finish = (end: number): void => {
						if (owns(scan, input.agentId, sessionKeys)) {
							records++;
							const hash = scan.kinds[3] === TEXT ? scan.texts[3] : undefined;
							if (hash !== undefined && HASH.test(hash) && scan.kinds[4] === TEXT) {
								prefixHash = chainTranscriptRecord(prefixHash, scan.texts[4] ?? "unknown", hash);
								prefixCount++;
								positions.push({ position: prefixCount, hash: prefixHash });
							}
							if (continued) writeAt = lineOut;
						} else {
							buffer.copy(kept, keptLength, segment, end);
							keptLength += end - segment;
						}
						scan = freshScan();
						continued = false;
						segment = end;
						lineOut = writeAt + keptLength;
					};
					const consumed = length;
					while (cursor < length) {
						const newline = buffer.indexOf(0x0a, cursor);
						feed(scan, buffer, cursor, newline < 0 ? length : newline);
						if (newline < 0) break;
						finish(newline + 1);
						cursor = newline + 1;
					}
					const eof = base.offset + consumed === stat.size;
					let line: string | null = null;
					if (segment < consumed || continued) {
						if (eof) finish(length);
						if (!eof) {
							buffer.copy(kept, keptLength, segment, consumed);
							keptLength += consumed - segment;
							line = JSON.stringify({ outStart: lineOut, scan });
						}
					}
					if (eof && records === 0) {
						await input.onPrefix?.([], !intact);
						unchanged = true;
						return { done: true, checkpoint: null };
					}
					if (output.size > writeAt) await target.truncate(writeAt);
					let written = 0;
					while (written < keptLength) {
						const result = await target.write(kept, written, keptLength - written, writeAt + written);
						if (result.bytesWritten === 0) throw new Error("Transcript cleanup write made no progress");
						written += result.bytesWritten;
					}
					unsynced.add(target);
					if (input.onPrefix) {
						await input.onPrefix([], !intact);
						for (let i = 0; i < positions.length; i += 512) {
							await input.onPrefix(positions.slice(i, i + 512), false);
							await new Promise<void>((resolve) => setImmediate(resolve));
						}
					}
					return {
						done: false,
						checkpoint: {
							inode: stat.ino,
							device: stat.dev,
							outputInode: output.ino,
							offset: base.offset + consumed,
							bytes: writeAt + keptLength,
							records,
							ready: eof,
							line,
							prefixCount,
							prefixHash,
						},
					};
				} finally {
					if (!unsynced.has(target)) await target.close();
					if (unchanged) await removeContainedTranscriptPath(input.basePath, tmp, { force: true });
				}
			} finally {
				await source.close();
			}
		},
		{ timeoutMs: 250, signal: input.signal },
	);
	try {
		const result = await batch;
		for (const file of unsynced) await file.sync();
		return result;
	} finally {
		for (const file of unsynced) await file.close();
	}
}
