import { createHash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { attempt } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import type { CanonicalTranscriptRecord, TranscriptRole } from "./jsonl";

interface ByteLine {
	readonly number: number;
	readonly offset: number;
	readonly raw: Buffer;
	readonly terminator: Buffer;
	readonly text: string;
}

export interface CanonicalUnit {
	readonly kind: "record" | "fragment" | "unrecoverable" | "blank";
	readonly record: CanonicalTranscriptRecord | null;
	readonly line: number;
	readonly offset: number;
	readonly body: Buffer;
	readonly terminator: Buffer;
}

interface Segment extends ByteLine {
	readonly start: boolean;
}

const RECORD_START = '{"schema":"signet.transcript.v1"';
export const RECORD_START_BYTES = Buffer.from(RECORD_START);
const NEWLINE = Buffer.from("\n");
const CRLF = Buffer.from("\r\n");
const NONE = Buffer.alloc(0);
const READ_CHUNK_BYTES = 1 << 20;
const MAX_RUN_SEGMENTS = 256;
const MAX_RUN_BYTES = 16 * 1024 * 1024;
const MAX_PIECES = 64;
const MAX_CANDIDATES = 4096;
const YIELD_EVERY_LINES = 1024;
const MAX_REPORTED_FILES = 1024;
const SINGLE: readonly string[] = ["\u2028", "\u2029"];
const PAIRED: readonly string[] = [...SINGLE, "\u2028\u2028", "\u2028\u2029", "\u2029\u2028", "\u2029\u2029"];
const decoder = new TextDecoder("utf-8");
const reported = new Map<string, string>();

function isTranscriptRole(value: unknown): value is TranscriptRole {
	return value === "user" || value === "assistant" || value === "unknown";
}

function optionalText(value: unknown): boolean {
	return value === undefined || value === null || typeof value === "string";
}

function isCanonicalRecord(value: unknown): value is CanonicalTranscriptRecord {
	if (typeof value !== "object" || value === null) return false;
	const record: Partial<Record<keyof CanonicalTranscriptRecord, unknown>> = value;
	return (
		record.schema === "signet.transcript.v1" &&
		typeof record.content === "string" &&
		isTranscriptRole(record.role) &&
		typeof record.agent_id === "string" &&
		typeof record.harness === "string" &&
		optionalText(record.session_key) &&
		optionalText(record.session_id)
	);
}

function parseCanonicalRecord(text: string): CanonicalTranscriptRecord | null {
	const value = attempt((): unknown => JSON.parse(text.trim()));
	return isCanonicalRecord(value) ? value : null;
}

export function contentSha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalRecordId(record: Omit<CanonicalTranscriptRecord, "id">): string {
	return contentSha256(
		[
			record.schema,
			record.agent_id,
			record.harness,
			record.session_key ?? "",
			record.session_id ?? "",
			String(record.seq),
			record.role,
			record.content,
			record.source_sha256,
		].join("\0"),
	).slice(0, 32);
}

function isVerifiedCanonicalRecord(record: CanonicalTranscriptRecord): boolean {
	return (
		Number.isSafeInteger(record.seq) &&
		typeof record.id === "string" &&
		record.source_sha256 === contentSha256(record.content) &&
		canonicalRecordId(record) === record.id
	);
}

function verified(text: string): CanonicalTranscriptRecord | null {
	const record = parseCanonicalRecord(text);
	return record && isVerifiedCanonicalRecord(record) ? record : null;
}

function unitBytes(unit: CanonicalUnit): Buffer {
	return unit.terminator.length === 0 ? unit.body : Buffer.concat([unit.body, unit.terminator]);
}

function byteLine(number: number, offset: number, raw: Buffer, terminator: Buffer): ByteLine {
	const crlf = terminator.length > 0 && raw.at(-1) === 0x0d;
	const body = crlf ? raw.subarray(0, -1) : raw;
	return { number, offset, raw: body, terminator: crlf ? CRLF : terminator, text: decoder.decode(body) };
}

function* bufferLines(buffer: Buffer): Generator<ByteLine> {
	let start = 0;
	let number = 0;
	for (let newline = buffer.indexOf(0x0a); newline !== -1; newline = buffer.indexOf(0x0a, start)) {
		yield byteLine(++number, start, buffer.subarray(start, newline), NEWLINE);
		start = newline + 1;
	}
	if (start < buffer.length) yield byteLine(++number, start, buffer.subarray(start), NONE);
}

async function* fileLines(source: string | FileHandle): AsyncGenerator<ByteLine> {
	const handle = typeof source === "string" ? await open(source, "r") : source;
	const chunk = Buffer.alloc(READ_CHUNK_BYTES);
	let parts: Buffer[] = [];
	let lineStart = 0;
	let position = 0;
	let number = 0;
	try {
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
			if (bytesRead === 0) break;
			const read = chunk.subarray(0, bytesRead);
			let start = 0;
			for (let newline = read.indexOf(0x0a); newline !== -1; newline = read.indexOf(0x0a, start)) {
				yield byteLine(++number, lineStart, Buffer.concat([...parts, read.subarray(start, newline)]), NEWLINE);
				parts = [];
				lineStart = position + newline + 1;
				start = newline + 1;
			}
			if (start < bytesRead) parts.push(Buffer.from(read.subarray(start)));
			position += bytesRead;
		}
		if (parts.length > 0) yield byteLine(++number, lineStart, Buffer.concat(parts), NONE);
	} finally {
		if (handle !== source) await handle.close();
	}
}

function leadingOnly(raw: Buffer, end: number): boolean {
	for (let index = 0; index < end; index++) {
		const byte = raw[index];
		if (byte !== 0x20 && byte !== 0x09 && byte !== 0xef && byte !== 0xbb && byte !== 0xbf) return false;
	}
	return true;
}

function segmentsOf(line: ByteLine): Segment[] {
	const cuts: number[] = [];
	for (let at = line.raw.indexOf(RECORD_START_BYTES, 1); at !== -1; at = line.raw.indexOf(RECORD_START_BYTES, at + 1))
		if (!leadingOnly(line.raw, at)) cuts.push(at);
	const bounds = [0, ...cuts, line.raw.length];
	const segments: Segment[] = [];
	for (let index = 0; index + 1 < bounds.length; index++) {
		const from = bounds[index] ?? 0;
		const raw = line.raw.subarray(from, bounds[index + 1]);
		const text = decoder.decode(raw);
		segments.push({
			number: line.number,
			offset: line.offset + from,
			raw,
			terminator: index + 2 === bounds.length ? line.terminator : NONE,
			text,
			start: text.trimStart().startsWith(RECORD_START),
		});
	}
	return segments;
}

function unit(kind: CanonicalUnit["kind"], segment: ByteLine, record: CanonicalTranscriptRecord | null): CanonicalUnit {
	return {
		kind,
		record,
		line: segment.number,
		offset: segment.offset,
		body: segment.raw,
		terminator: segment.terminator,
	};
}

function spanUnit(segments: readonly ByteLine[], record: CanonicalTranscriptRecord): CanonicalUnit {
	const first = segments[0];
	const last = segments.at(-1);
	if (!first || !last) throw new Error("Canonical transcript span is empty");
	const body = Buffer.concat([...segments.slice(0, -1).flatMap((item) => [item.raw, item.terminator]), last.raw]);
	return { kind: "record", record, line: first.number, offset: first.offset, body, terminator: last.terminator };
}

function isTornHead(text: string): boolean {
	const trimmed = text.trimStart();
	return (
		(trimmed.startsWith(RECORD_START) || RECORD_START.startsWith(trimmed)) &&
		attempt((): unknown => JSON.parse(trimmed)) === undefined
	);
}

function restore(pieces: readonly string[]): CanonicalTranscriptRecord | null {
	const value = parseCanonicalRecord(pieces.join("\u2028"));
	if (!value) return null;
	const parts = value.content.split("\u2028");
	if (parts.length !== pieces.length) return null;
	for (const options of [SINGLE, PAIRED]) {
		if (options.length ** (parts.length - 1) > MAX_CANDIDATES) continue;
		for (const content of joins(parts, options)) {
			const record = { ...value, content };
			if (isVerifiedCanonicalRecord(record)) return record;
		}
	}
	return null;
}

function* joins(parts: readonly string[], options: readonly string[]): Generator<string> {
	const picks = parts.slice(1).map(() => 0);
	while (true) {
		let text = parts[0] ?? "";
		for (const [index, pick] of picks.entries()) text += `${options[pick] ?? ""}${parts[index + 1] ?? ""}`;
		yield text;
		let digit = 0;
		while (digit < picks.length && picks[digit] === options.length - 1) {
			picks[digit] = 0;
			digit++;
		}
		if (digit === picks.length) return;
		picks[digit] = (picks[digit] ?? 0) + 1;
	}
}

function rejoin(
	segments: readonly Segment[],
	from: number,
): { readonly end: number; readonly record: CanonicalTranscriptRecord } | null {
	const last = Math.min(segments.length, from + MAX_PIECES);
	for (let end = from + 2; end <= last; end++) {
		const previous = segments[end - 2];
		const piece = segments[end - 1];
		if (!previous || !piece || previous.terminator.length === 0 || piece.start) return null;
		if (!piece.text.trimEnd().endsWith("}")) continue;
		const record = restore(segments.slice(from, end).map((item) => item.text));
		if (record) return { end, record };
	}
	return null;
}

function resolve(segments: readonly Segment[]): CanonicalUnit[] {
	const units: CanonicalUnit[] = [];
	let index = 0;
	while (index < segments.length) {
		const segment = segments[index];
		if (!segment) break;
		if (segment.text.trim().length === 0) {
			units.push(unit("blank", segment, null));
			index++;
			continue;
		}
		if (!segment.start) {
			units.push(unit("unrecoverable", segment, null));
			index++;
			continue;
		}
		const alone = verified(segment.text);
		if (alone) {
			units.push(unit("record", segment, alone));
			index++;
			continue;
		}
		const joined = rejoin(segments, index);
		if (joined) {
			units.push(spanUnit(segments.slice(index, joined.end), joined.record));
			index = joined.end;
			continue;
		}
		units.push(unit(isTornHead(segment.text) ? "fragment" : "unrecoverable", segment, null));
		index++;
	}
	return units;
}

class CanonicalUnitParser {
	private run: Segment[] = [];
	private runBytes = 0;

	push(line: ByteLine): CanonicalUnit[] {
		const record = parseCanonicalRecord(line.text);
		if (record || (this.run.length === 0 && line.text.trim().length === 0))
			return [...this.flush(), unit(record ? "record" : "blank", line, record)];
		for (const segment of segmentsOf(line)) {
			this.run.push(segment);
			this.runBytes += segment.raw.length;
		}
		return this.run.length >= MAX_RUN_SEGMENTS || this.runBytes >= MAX_RUN_BYTES ? this.flush() : [];
	}

	end(): CanonicalUnit[] {
		return this.flush();
	}

	private flush(): CanonicalUnit[] {
		const run = this.run;
		this.run = [];
		this.runBytes = 0;
		return resolve(run);
	}
}

class UnreadableTally {
	private count = 0;
	private first = 0;

	constructor(private readonly path: string) {}

	note(item: CanonicalUnit): void {
		if (item.kind !== "unrecoverable" && item.kind !== "fragment") return;
		if (this.count === 0) this.first = item.line;
		this.count++;
	}

	report(): void {
		if (this.count === 0) return;
		const summary = `${this.count}:${this.first}`;
		if (reported.get(this.path) === summary) return;
		if (reported.size >= MAX_REPORTED_FILES) reported.clear();
		reported.set(this.path, summary);
		logger.warn("transcripts", "Canonical transcript lines unreadable; skipped", {
			path: this.path,
			lines: this.count,
			firstLine: this.first,
		});
	}
}

export function readCanonicalBuffer(buffer: Buffer): CanonicalUnit[] {
	const parser = new CanonicalUnitParser();
	const units: CanonicalUnit[] = [];
	for (const line of bufferLines(buffer)) units.push(...parser.push(line));
	return [...units, ...parser.end()];
}

export async function* readCanonicalUnits(path: string): AsyncGenerator<CanonicalUnit> {
	const parser = new CanonicalUnitParser();
	const tally = new UnreadableTally(path);
	let lines = 0;
	try {
		for await (const line of fileLines(path)) {
			for (const item of parser.push(line)) {
				tally.note(item);
				yield item;
			}
			if (++lines % YIELD_EVERY_LINES === 0) await yieldToEventLoop();
		}
		for (const item of parser.end()) {
			tally.note(item);
			yield item;
		}
	} finally {
		tally.report();
	}
}

export class CanonicalUnitWriter {
	private midLine = false;

	constructor(private readonly write: (bytes: Buffer) => Promise<void>) {}

	async keep(item: CanonicalUnit): Promise<void> {
		await this.write(unitBytes(item));
		this.midLine = item.terminator.length === 0;
	}

	async drop(item: CanonicalUnit): Promise<void> {
		if (!this.midLine || item.terminator.length === 0) return;
		await this.write(item.terminator);
		this.midLine = false;
	}

	async insert(bytes: Buffer): Promise<void> {
		await this.close();
		await this.write(bytes);
	}

	async close(): Promise<void> {
		if (this.midLine) await this.write(NEWLINE);
		this.midLine = false;
	}
}
