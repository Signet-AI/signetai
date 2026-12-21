import { sessionKeyForms } from "../../sessions/end-state";
import { logger } from "../../runtime/logging/logger";
import { attempt } from "@signet/core";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, mkdir } from "node:fs/promises";
import { dirname, resolve, relative, isAbsolute } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { parse } from "yaml";
import {
	openContainedTranscriptFile,
	removeContainedTranscriptPath,
	replaceContainedTranscriptFile,
} from "../import/safe-fs";
import { type ByteLine, byteLine, type CanonicalUnit, CanonicalUnitParser } from "./canonical-reader";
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
const NAMES = ["agent_id", "session_key", "session_id", "source_sha256", "role"];
const HASH = /^[0-9a-f]{64}$/;
const NEWLINE_BYTES = Buffer.from("\n");
const NO_BYTES = Buffer.alloc(0);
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
		if (scan.root === 0 && byte === 0xef) {
			scan.root = -1;
			continue;
		}
		if (scan.root === -1 && byte === 0xbb) {
			scan.root = -2;
			continue;
		}
		if (scan.root === -2 && byte === 0xbf) {
			scan.root = 0;
			continue;
		}
		if (scan.root <= 0) {
			scan.root = scan.root === 0 && byte === 0x7b ? 1 : 2;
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

function owns(scan: Scan, agentId: string, sessionKey: string): boolean {
	if (scan.root !== 1 || scan.kinds[0] !== TEXT || scan.texts[0] !== agentId) return false;
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return scan.kinds[index] === TEXT && sessionKeyForms(sessionKey).some((key) => key === scan.texts[index]);
}

function unattributed(scan: Scan): boolean {
	if (scan.root !== 1 || scan.kinds[0] !== TEXT) return true;
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return scan.kinds[index] === ABSENT || scan.kinds[index] === NULLISH;
}

const EMPTY = 0;
const OPEN = 1;
const CLOSED = 2;
const BAD = 3;

interface Shape {
	state: number;
	depth: number;
	inString: boolean;
	escaped: boolean;
	bom: number;
}

function freshShape(): Shape {
	return { state: EMPTY, depth: 0, inString: false, escaped: false, bom: 0 };
}

function shapeFeed(shape: Shape, bytes: Uint8Array, start: number, end: number): void {
	for (let i = start; i < end && shape.state !== BAD; i++) {
		const byte = bytes[i];
		if (shape.inString) {
			if (shape.escaped) shape.escaped = false;
			else if (byte === 0x5c) shape.escaped = true;
			else if (byte === 0x22) shape.inString = false;
			continue;
		}
		if (byte === 0x20 || byte === 0x09 || byte === 0x0d) continue;
		if (shape.state === EMPTY) {
			if (shape.bom === 0 && byte === 0xef) shape.bom = 1;
			else if (shape.bom === 1 && byte === 0xbb) shape.bom = 2;
			else if (shape.bom === 2 && byte === 0xbf) shape.bom = 0;
			else if (shape.bom === 0 && byte === 0x7b) {
				shape.state = OPEN;
				shape.depth = 1;
			} else shape.state = BAD;
			continue;
		}
		if (shape.state === CLOSED) {
			shape.state = BAD;
			continue;
		}
		if (byte === 0x22) shape.inString = true;
		else if (byte === 0x7b || byte === 0x5b) shape.depth++;
		else if ((byte === 0x7d || byte === 0x5d) && --shape.depth === 0) shape.state = CLOSED;
	}
}

interface DamagedUnit {
	readonly offset: number;
	readonly body: number;
	readonly terminator: number;
	readonly record: boolean;
	readonly agentId: string | null;
	readonly sessionKey: string | null;
	readonly role: string;
	readonly hash: string;
}

interface DamagedRange {
	readonly start: number;
	readonly end: number;
	readonly units: readonly DamagedUnit[];
}

interface RangeRedaction {
	readonly start: number;
	readonly end: number;
	readonly drops: readonly (readonly [number, number])[];
	readonly owned: readonly DamagedUnit[];
}

const PRESCAN_CHUNK_BYTES = 1024 * 1024;
const MAX_CANDIDATE_BYTES = 4 * 1024 * 1024;
const MAX_DAMAGE_RUN_LINES = 256;
const MAX_DAMAGE_RUN_BYTES = 16 * 1024 * 1024;
const DAMAGE_CACHE_BYTES = 8 * 1024 * 1024;
const damageCache = new Map<
	string,
	{ readonly key: string; readonly ranges: readonly DamagedRange[]; readonly bytes: number }
>();
let damageCacheBytes = 0;

function damagedUnit(item: CanonicalUnit): DamagedUnit | null {
	if (item.kind === "blank") return null;
	const placed = { offset: item.offset, body: item.body.length, terminator: item.terminator.length };
	const record = item.record;
	if (record)
		return {
			...placed,
			record: true,
			agentId: record.agent_id,
			sessionKey: record.session_key ?? record.session_id,
			role: record.role,
			hash: record.source_sha256,
		};
	const owner = freshScan();
	feed(owner, item.body, 0, item.body.length);
	const text = (index: number): string | null => (owner.kinds[index] === TEXT ? (owner.texts[index] ?? null) : null);
	return { ...placed, record: false, agentId: text(0), sessionKey: text(1) ?? text(2), role: "", hash: "" };
}

function cacheDamage(path: string, key: string, ranges: readonly DamagedRange[]): void {
	const previous = damageCache.get(path);
	if (previous) {
		damageCache.delete(path);
		damageCacheBytes -= previous.bytes;
	}
	let bytes = 64;
	for (const range of ranges)
		for (const item of range.units) bytes += 96 + (item.agentId?.length ?? 0) + (item.sessionKey?.length ?? 0);
	if (bytes > DAMAGE_CACHE_BYTES) return;
	for (const [entry, value] of damageCache) {
		if (damageCacheBytes + bytes <= DAMAGE_CACHE_BYTES) break;
		damageCache.delete(entry);
		damageCacheBytes -= value.bytes;
	}
	damageCache.set(path, { key, ranges, bytes });
	damageCacheBytes += bytes;
}

async function damagedRanges(path: string, source: FileHandle, stat: Stats): Promise<readonly DamagedRange[]> {
	const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	const cached = damageCache.get(path);
	if (cached?.key === key) return cached.ranges;
	const ranges: DamagedRange[] = [];
	let run: ByteLine[] = [];
	let runBytes = 0;
	const flushRun = (): void => {
		const first = run[0];
		const last = run.at(-1);
		if (first && last) {
			const parser = new CanonicalUnitParser();
			const units = [...run.flatMap((line) => parser.push(line)), ...parser.end()].flatMap((item) => {
				const damaged = damagedUnit(item);
				return damaged ? [damaged] : [];
			});
			if (units.length > 0)
				ranges.push({ start: first.offset, end: last.offset + last.raw.length + last.terminator.length, units });
		}
		run = [];
		runBytes = 0;
	};
	let scan = freshScan();
	let shape = freshShape();
	let parts: Buffer[] | null = [];
	let partsBytes = 0;
	let lineStart = 0;
	let number = 0;
	let oversize = 0;
	let firstOversize = 0;
	const endLine = (terminator: Buffer): void => {
		number++;
		if (shape.state === CLOSED && !unattributed(scan)) flushRun();
		else if (parts === null) {
			flushRun();
			if (oversize++ === 0) firstOversize = number;
		} else if (shape.state !== EMPTY || run.length > 0) {
			const line = byteLine(number, lineStart, Buffer.concat(parts), terminator);
			run.push(line);
			runBytes += line.raw.length;
			if (run.length >= MAX_DAMAGE_RUN_LINES || runBytes >= MAX_DAMAGE_RUN_BYTES) flushRun();
		}
		scan = freshScan();
		shape = freshShape();
		parts = [];
		partsBytes = 0;
	};
	const chunk = Buffer.alloc(Math.min(PRESCAN_CHUNK_BYTES, Math.max(1, stat.size)));
	let position = 0;
	for (;;) {
		const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
		if (bytesRead === 0) break;
		const read = chunk.subarray(0, bytesRead);
		let start = 0;
		for (;;) {
			const newline = read.indexOf(0x0a, start);
			const end = newline === -1 ? bytesRead : newline;
			feed(scan, read, start, end);
			shapeFeed(shape, read, start, end);
			if (parts !== null && partsBytes + end - start > MAX_CANDIDATE_BYTES) parts = null;
			if (parts !== null && end > start) {
				parts.push(Buffer.from(read.subarray(start, end)));
				partsBytes += end - start;
			}
			if (newline === -1) break;
			endLine(NEWLINE_BYTES);
			lineStart = position + newline + 1;
			start = newline + 1;
		}
		position += bytesRead;
		await yieldToEventLoop();
	}
	if (position > lineStart) endLine(NO_BYTES);
	flushRun();
	if (oversize > 0)
		logger.warn("transcripts", "Canonical transcript line too large to verify; left unchanged", {
			path,
			lines: oversize,
			firstLine: firstOversize,
			limitBytes: MAX_CANDIDATE_BYTES,
		});
	cacheDamage(path, key, ranges);
	return ranges;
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
