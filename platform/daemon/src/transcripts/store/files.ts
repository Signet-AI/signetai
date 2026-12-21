import { sessionKeyForms } from "../../sessions/end-state";
import { logger } from "../../runtime/logging/logger";
import { attempt } from "@signet/core";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, mkdir } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { parse } from "yaml";
import {
	openContainedTranscriptFile,
	removeContainedTranscriptPath,
	replaceContainedTranscriptFile,
} from "../import/safe-fs";
import { withTranscriptFileLock, chainTranscriptRecord, TRANSCRIPT_PREFIX_SEED } from "./jsonl";
import { attribute, NAMES, type Scan, TEXT } from "./owner-scan";
import { UnitCutter, type UnitState } from "./unit-stream";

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
	readonly retained: number;
	readonly retainedBytes: number;
	readonly window: string;
	readonly size: number;
}

export interface TranscriptFileBatch {
	readonly done: boolean;
	readonly checkpoint: TranscriptFileCheckpoint | null;
}

const BATCH_BYTES = 4 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const SLICE_BYTES = 64 * 1024;
const WINDOW_BYTES = 64 * 1024;
const SLICE_BUDGET_MS = 8;
const LF = Buffer.from("\n");
const CRLF = Buffer.from("\r\n");

interface CarriedState {
	readonly out: number;
	readonly midLine: boolean;
	readonly unit: UnitState;
}

function decodeScan(scan: unknown): Scan | null {
	if (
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
	};
}

function decodeState(value: string): CarriedState | null {
	const parsed: unknown = attempt(() => JSON.parse(value));
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		!("out" in parsed) ||
		typeof parsed.out !== "number" ||
		!("midLine" in parsed) ||
		typeof parsed.midLine !== "boolean" ||
		!("start" in parsed) ||
		typeof parsed.start !== "number" ||
		!("last" in parsed) ||
		typeof parsed.last !== "number" ||
		!("scan" in parsed)
	)
		return null;
	const scan = decodeScan(parsed.scan);
	if (!scan) return null;
	return { out: parsed.out, midLine: parsed.midLine, unit: { start: parsed.start, last: parsed.last, scan } };
}

async function windowHash(source: FileHandle, end: number): Promise<string> {
	const window = Buffer.alloc(Math.min(WINDOW_BYTES, end));
	let length = 0;
	while (length < window.length) {
		const { bytesRead } = await source.read(window, length, window.length - length, end - window.length + length);
		if (bytesRead === 0) break;
		length += bytesRead;
	}
	return createHash("sha256").update(window.subarray(0, length)).digest("hex");
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function deletionTemp(input: {
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string;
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

export async function redactTranscriptFileBatch(input: {
	readonly basePath: string;
	readonly path: string;
	readonly agentId: string;
	readonly sessionKey: string;
	readonly generation: number;
	readonly checkpoint: TranscriptFileCheckpoint | null;
	readonly onReplace?: () => Promise<void>;
	readonly onPrefix?: (
		positions: readonly { readonly position: number; readonly hash: string }[],
		reset: boolean,
	) => Promise<void>;
}): Promise<TranscriptFileBatch> {
	const path = resolve(input.basePath, input.path.split("#")[0] ?? input.path);
	const rel = relative(resolve(input.basePath), path);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("Transcript cleanup target escapes workspace");
	const tmp = deletionTemp({ ...input, path });
	await mkdir(dirname(path), { recursive: true });
	return withTranscriptFileLock(
		path,
		async () => {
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
					const head = Buffer.alloc(8192);
					const read = await source.read(head, 0, head.length, 0);
					const text = head.subarray(0, read.bytesRead).toString("utf8").replaceAll("\r\n", "\n");
					const end = text.indexOf("\n---\n", 4);
					if (!text.startsWith("---\n") || end < 0) throw new Error("Transcript artifact has no bounded frontmatter");
					const metadata: unknown = parse(text.slice(4, end));
					const claimed =
						typeof metadata === "object" &&
						metadata !== null &&
						"session_key" in metadata &&
						metadata.session_key !== null
							? metadata.session_key
							: typeof metadata === "object" && metadata !== null && "session_id" in metadata
								? metadata.session_id
								: null;
					if (
						typeof metadata !== "object" ||
						metadata === null ||
						!("agent_id" in metadata) ||
						metadata.agent_id !== input.agentId ||
						typeof claimed !== "string" ||
						!sessionKeyForms(input.sessionKey).includes(claimed)
					)
						throw new Error("Transcript artifact ownership changed");
					await removeContainedTranscriptPath(input.basePath, path, { force: true });
					const directory = await openContainedTranscriptFile(
						input.basePath,
						dirname(path),
						constants.O_RDONLY | constants.O_DIRECTORY,
					);
					try {
						await directory.sync();
					} finally {
						await directory.close();
					}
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
							retained: 0,
							retainedBytes: 0,
							window: "",
							size: stat.size,
						},
					};
				}
				const previous = input.checkpoint;
				if (previous?.ready && previous.outputInode === stat.ino && previous.device === stat.dev)
					return { done: true, checkpoint: previous };
				const resumable =
					previous &&
					previous.inode === stat.ino &&
					previous.device === stat.dev &&
					previous.offset <= stat.size &&
					previous.size <= stat.size &&
					previous.window === (await windowHash(source, previous.offset))
						? previous
						: null;
				const target = await openContainedTranscriptFile(
					input.basePath,
					tmp,
					constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW,
					0o600,
				);
				try {
					const output = await target.stat();
					if (!output.isFile()) throw new Error("Transcript cleanup output is not a regular file");
					const carried = resumable?.line ? decodeState(resumable.line) : null;
					const intact =
						resumable !== null &&
						resumable.outputInode === output.ino &&
						output.size >= resumable.bytes &&
						(resumable.line === null || carried !== null);
					if (intact && resumable.ready && resumable.offset === stat.size) {
						if (output.size > resumable.bytes) await target.truncate(resumable.bytes);
						await target.chmod(stat.mode & 0o7777);
						if (output.uid !== stat.uid || output.gid !== stat.gid) await target.chown(stat.uid, stat.gid);
						await target.sync();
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
								retained: 0,
								retainedBytes: 0,
								window: "",
								size: 0,
							};
					const carriedState = intact ? carried : null;
					const buffer = Buffer.alloc(Math.min(BATCH_BYTES, stat.size - base.offset));
					let length = 0;
					while (length < buffer.length) {
						const { bytesRead } = await source.read(buffer, length, buffer.length - length, base.offset + length);
						if (bytesRead === 0) break;
						length += bytesRead;
					}
					const positions: { position: number; hash: string }[] = [];
					let prefixCount = base.prefixCount;
					let prefixHash = base.prefixHash;
					const kept = Buffer.alloc(length + 2);
					let keptLength = 0;
					let writeAt = base.bytes;
					let records = base.records;
					let retained = base.retained;
					let retainedBytes = base.retainedBytes;
					let unitOut = carriedState?.out ?? base.bytes;
					let midLine = carriedState?.midLine ?? false;
					let segment = 0;
					const sessionKeys = sessionKeyForms(input.sessionKey);
					const ended = (start: number, end: number, terminated: boolean, crlf: boolean, scan: Scan): void => {
						const local = end - base.offset;
						const owner = scan.root > 0 ? attribute(scan, input.agentId, sessionKeys) : "other";
						if (owner === "owned") {
							records++;
							const hash = scan.kinds[3] === TEXT ? scan.texts[3] : undefined;
							if (hash !== undefined && HASH.test(hash) && scan.kinds[4] === TEXT) {
								prefixHash = chainTranscriptRecord(prefixHash, scan.texts[4] ?? "unknown", hash);
								prefixCount++;
								positions.push({ position: prefixCount, hash: prefixHash });
							}
							if (start < base.offset) writeAt = unitOut;
							if (terminated && midLine) {
								const terminator = crlf ? CRLF : LF;
								terminator.copy(kept, keptLength);
								keptLength += terminator.length;
							}
						} else {
							if (owner === "retained") {
								retained++;
								retainedBytes += end - start;
							}
							buffer.copy(kept, keptLength, segment, local);
							keptLength += local - segment;
							midLine = !terminated;
						}
						if (terminated) midLine = false;
						segment = local;
						unitOut = writeAt + keptLength;
					};
					const cutter = new UnitCutter(carriedState?.unit ?? null, base.offset, ended);
					const eof = base.offset + length === stat.size;
					let paused = performance.now();
					for (let from = 0; from < length; from += SLICE_BYTES) {
						const to = Math.min(length, from + SLICE_BYTES);
						cutter.push(buffer, from, to, base.offset + from);
						if (performance.now() - paused < SLICE_BUDGET_MS) continue;
						await yieldToEventLoop();
						paused = performance.now();
					}
					if (eof) cutter.finish(base.offset + length);
					const consumed = eof ? length : length - cutter.pending();
					let line: string | null = null;
					if (!eof) {
						buffer.copy(kept, keptLength, segment, consumed);
						keptLength += consumed - segment;
						line = JSON.stringify({ out: unitOut, midLine, ...cutter.state() });
					}
					if (eof && retained > 0)
						logger.warn("transcripts", "Canonical transcript bytes without an owner kept during session purge", {
							path,
							units: retained,
							bytes: retainedBytes,
						});
					if (output.size > writeAt) await target.truncate(writeAt);
					let written = 0;
					while (written < keptLength) {
						const result = await target.write(kept, written, keptLength - written, writeAt + written);
						if (result.bytesWritten === 0) throw new Error("Transcript cleanup write made no progress");
						written += result.bytesWritten;
					}
					await target.sync();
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
							retained,
							retainedBytes,
							window: await windowHash(source, base.offset + consumed),
							size: stat.size,
						},
					};
				} finally {
					await target.close();
				}
			} finally {
				await source.close();
			}
		},
		{ timeoutMs: 250 },
	);
}
