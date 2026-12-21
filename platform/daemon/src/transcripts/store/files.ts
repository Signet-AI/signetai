import { sessionKeyForms } from "../../sessions/end-state";
import { attempt } from "@signet/core";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { parse } from "yaml";
import {
	openContainedTranscriptFile,
	removeContainedTranscriptPath,
	replaceContainedTranscriptFile,
} from "../import/safe-fs";
import { type DamagedRange, type DamagedUnit, damagedRanges } from "./damage-map";
import { withTranscriptFileLock, chainTranscriptRecord, TRANSCRIPT_PREFIX_SEED } from "./jsonl";
import { feed, freshScan, NAMES, owns, type Scan, TEXT } from "./owner-scan";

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
const HASH = /^[0-9a-f]{64}$/;

interface LineState {
	readonly outStart: number;
	readonly scan: Scan;
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

interface RangeRedaction {
	readonly start: number;
	readonly end: number;
	readonly drops: readonly (readonly [number, number])[];
	readonly owned: readonly DamagedUnit[];
}

function claims(unit: DamagedUnit, agentId: string, sessionKey: string): boolean {
	if (unit.agentId === null || unit.sessionKey === null) return !unit.record;
	return unit.agentId === agentId && sessionKeyForms(sessionKey).includes(unit.sessionKey);
}

function redactRanges(ranges: readonly DamagedRange[], agentId: string, sessionKey: string): readonly RangeRedaction[] {
	return ranges.map((range) => {
		const drops: (readonly [number, number])[] = [];
		const owned: DamagedUnit[] = [];
		let midLine = false;
		for (const unit of range.units) {
			if (!claims(unit, agentId, sessionKey)) {
				midLine = unit.terminator === 0;
				continue;
			}
			if (unit.record) owned.push(unit);
			const keepTerminator = midLine && unit.terminator > 0;
			drops.push([unit.offset, unit.offset + unit.body + (keepTerminator ? 0 : unit.terminator)]);
			if (unit.terminator > 0) midLine = false;
		}
		return { start: range.start, end: range.end, drops, owned };
	});
}

function rangeIndex(ranges: readonly RangeRedaction[], position: number): number {
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if ((ranges[middle]?.end ?? 0) <= position) low = middle + 1;
		else high = middle;
	}
	return low;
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
							};
					const open = intact ? carried : null;
					const redactions = redactRanges(await damagedRanges(path, source, stat), input.agentId, input.sessionKey);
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
					const kept = Buffer.alloc(length);
					let keptLength = 0;
					let writeAt = base.bytes;
					let records = base.records;
					let scan = open?.scan ?? freshScan();
					let lineOut = open?.outStart ?? base.bytes;
					let continued = open !== null;
					let segment = 0;
					let cursor = 0;
					const copy = (from: number, to: number): void => {
						let next = from;
						for (
							let index = rangeIndex(redactions, base.offset + from);
							index < redactions.length && (redactions[index]?.start ?? Number.POSITIVE_INFINITY) < base.offset + to;
							index++
						) {
							for (const [dropStart, dropEnd] of redactions[index]?.drops ?? []) {
								const start = Math.max(dropStart - base.offset, next);
								const end = Math.min(dropEnd - base.offset, to);
								if (end <= start) continue;
								buffer.copy(kept, keptLength, next, start);
								keptLength += start - next;
								next = end;
							}
						}
						buffer.copy(kept, keptLength, next, to);
						keptLength += to - next;
					};
					const finish = (end: number): void => {
						const index = rangeIndex(redactions, base.offset + end - 1);
						const range = redactions[index];
						const damaged = range !== undefined && range.start < base.offset + end;
						const owned = !damaged && owns(scan, input.agentId, input.sessionKey);
						if (owned) {
							records++;
							const hash = scan.kinds[3] === TEXT ? scan.texts[3] : undefined;
							if (hash !== undefined && HASH.test(hash) && scan.kinds[4] === TEXT) {
								prefixHash = chainTranscriptRecord(prefixHash, scan.texts[4] ?? "unknown", hash);
								prefixCount++;
								positions.push({ position: prefixCount, hash: prefixHash });
							}
							if (continued) writeAt = lineOut;
						}
						if (damaged && range.end === base.offset + end) {
							for (const record of range.owned) {
								records++;
								if (!HASH.test(record.hash)) continue;
								prefixHash = chainTranscriptRecord(prefixHash, record.role, record.hash);
								prefixCount++;
								positions.push({ position: prefixCount, hash: prefixHash });
							}
						}
						if (!owned) copy(segment, end);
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
							copy(segment, consumed);
							line = JSON.stringify({ outStart: lineOut, scan });
						}
					}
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
