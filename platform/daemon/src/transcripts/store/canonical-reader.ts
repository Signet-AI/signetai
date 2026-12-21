import { createHash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { attempt } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import type { CanonicalTranscriptRecord, TranscriptRole } from "./jsonl";

export interface ByteLine {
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
	readonly span: { readonly start: number; readonly end: number };
}

interface Rejoined {
	readonly record: CanonicalTranscriptRecord;
	readonly next: number;
}

const RECORD_START = '{"schema":"signet.transcript.v1"';
const RECORD_START_BYTES = Buffer.from(RECORD_START);
const NEWLINE = Buffer.from("\n");
const CRLF = Buffer.from("\r\n");
const NONE = Buffer.alloc(0);
const READ_CHUNK_BYTES = 1 << 20;
const MAX_RUN_LINES = 256;
const MAX_PIECES = 64;
const MAX_CANDIDATES = 4096;
const YIELD_EVERY_LINES = 1024;
const MAX_REPORTED = 4096;
const SINGLE: readonly string[] = ["\u2028", "\u2029"];
const PAIRED: readonly string[] = [...SINGLE, "\u2028\u2028", "\u2028\u2029", "\u2029\u2028", "\u2029\u2029"];
const decoder = new TextDecoder("utf-8");
const reported = new Set<string>();

function isTranscriptRole(value: unknown): value is TranscriptRole {
	return value === "user" || value === "assistant" || value === "unknown";
}

function isCanonicalRecord(value: unknown): value is CanonicalTranscriptRecord {
	if (typeof value !== "object" || value === null) return false;
	const record: Partial<Record<keyof CanonicalTranscriptRecord, unknown>> = value;
	return (
		record.schema === "signet.transcript.v1" &&
		typeof record.content === "string" &&
		isTranscriptRole(record.role) &&
		typeof record.agent_id === "string" &&
		typeof record.harness === "string"
	);
}

function parseCanonicalRecord(line: string): CanonicalTranscriptRecord | null {
	const value = attempt((): unknown => JSON.parse(line.trim()));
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

function unitBytes(unit: CanonicalUnit): Buffer {
	return unit.terminator.length === 0 ? unit.body : Buffer.concat([unit.body, unit.terminator]);
}

function byteLine(number: number, offset: number, raw: Buffer, terminator: Buffer): ByteLine {
	const crlf = terminator.length > 0 && raw.at(-1) === 0x0d;
	const body = crlf ? raw.subarray(0, -1) : raw;
	return { number, offset, raw: body, terminator: crlf ? CRLF : terminator, text: decoder.decode(body) };
}

export function* bufferLines(buffer: Buffer, offset = 0): Generator<ByteLine> {
	let start = 0;
	let number = 0;
	for (let newline = buffer.indexOf(0x0a); newline !== -1; newline = buffer.indexOf(0x0a, start)) {
		yield byteLine(++number, offset + start, buffer.subarray(start, newline), NEWLINE);
		start = newline + 1;
	}
	if (start < buffer.length) yield byteLine(++number, offset + start, buffer.subarray(start), NONE);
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

export class CanonicalUnitParser {
	private run: ByteLine[] = [];

	push(line: ByteLine): CanonicalUnit[] {
		const record = parseCanonicalRecord(line.text);
		if (record || (this.run.length === 0 && line.text.trim().length === 0)) {
			const unit = lineUnit(line, record ? "record" : "blank", record);
			return [...this.flush(), unit];
		}
		this.run.push(line);
		return this.run.length >= MAX_RUN_LINES ? this.flush() : [];
	}

	end(): CanonicalUnit[] {
		return this.flush();
	}

	private flush(): CanonicalUnit[] {
		const run = this.run;
		this.run = [];
		const units: CanonicalUnit[] = [];
		let index = 0;
		while (index < run.length) {
			const resolved = resolveAt(run, index);
			units.push(...resolved.units);
			index = resolved.next;
		}
		return units;
	}
}

function lineEnd(line: ByteLine): number {
	return line.offset + line.raw.length + line.terminator.length;
}

function lineUnit(
	line: ByteLine,
	kind: CanonicalUnit["kind"],
	record: CanonicalTranscriptRecord | null,
): CanonicalUnit {
	return {
		kind,
		record,
		line: line.number,
		offset: line.offset,
		body: line.raw,
		terminator: line.terminator,
		span: { start: line.offset, end: lineEnd(line) },
	};
}

function spanUnit(lines: readonly ByteLine[], record: CanonicalTranscriptRecord): CanonicalUnit {
	const first = lines[0];
	const last = lines.at(-1);
	if (!first || !last) throw new Error("Canonical transcript span is empty");
	const body = Buffer.concat([...lines.slice(0, -1).flatMap((line) => [line.raw, line.terminator]), last.raw]);
	return {
		kind: "record",
		record,
		line: first.number,
		offset: first.offset,
		body,
		terminator: last.terminator,
		span: { start: first.offset, end: lineEnd(last) },
	};
}

function resolveAt(
	run: readonly ByteLine[],
	index: number,
): { readonly units: CanonicalUnit[]; readonly next: number } {
	const line = run[index];
	if (!line) return { units: [], next: index + 1 };
	const joined = rejoin(
		run.map((item) => item.text),
		index,
	);
	if (joined) return { units: [spanUnit(run.slice(index, joined.next), joined.record)], next: joined.next };
	const glued = separate(run, index);
	if (glued) return glued;
	const kind = line.text.trim().length === 0 ? "blank" : isTornHead(line.text) ? "fragment" : "unrecoverable";
	return { units: [lineUnit(line, kind, null)], next: index + 1 };
}

function recordStarts(raw: Buffer): number[] {
	const starts: number[] = [];
	for (let at = raw.indexOf(RECORD_START_BYTES); at !== -1; at = raw.indexOf(RECORD_START_BYTES, at + 1))
		starts.push(at);
	return starts;
}

function isTornHead(text: string): boolean {
	return (
		(text.startsWith(RECORD_START) || RECORD_START.startsWith(text)) &&
		attempt((): unknown => JSON.parse(text)) === undefined
	);
}

function verified(text: string): CanonicalTranscriptRecord | null {
	const record = parseCanonicalRecord(text);
	return record && isVerifiedCanonicalRecord(record) ? record : null;
}

function separate(
	run: readonly ByteLine[],
	index: number,
): { readonly units: CanonicalUnit[]; readonly next: number } | null {
	const line = run[index];
	if (!line) return null;
	const starts = recordStarts(line.raw);
	const first = starts[0];
	if (first === undefined || (first === 0 && starts.length === 1)) return null;
	const bounds = first > 0 ? [0, ...starts] : starts;
	const units: CanonicalUnit[] = [];
	let kept = 0;
	let next = index + 1;
	for (const [position, start] of bounds.entries()) {
		const last = position === bounds.length - 1;
		const body = line.raw.subarray(start, bounds[position + 1] ?? line.raw.length);
		const text = decoder.decode(body);
		const piece = {
			line: line.number,
			offset: line.offset + start,
			body,
			terminator: last ? line.terminator : NONE,
			span: { start: line.offset, end: lineEnd(line) },
		};
		const record = verified(text);
		if (record) {
			kept++;
			units.push({ ...piece, kind: "record", record });
			continue;
		}
		const joined = last ? rejoin([text, ...run.slice(index + 1).map((item) => item.text)], 0) : null;
		if (joined) {
			kept++;
			next = index + joined.next;
			const span = spanUnit([{ ...line, raw: body }, ...run.slice(index + 1, next)], joined.record);
			units.push({ ...span, offset: piece.offset });
			continue;
		}
		if (!isTornHead(text)) return null;
		units.push({ ...piece, kind: "fragment", record: null });
	}
	return kept === 0 ? null : { units, next };
}

function rejoin(lines: readonly string[], from: number): Rejoined | null {
	if (!(lines[from] ?? "").startsWith(RECORD_START)) return null;
	const last = Math.min(lines.length, from + MAX_PIECES);
	for (let end = from + 2; end <= last; end++) {
		if (!(lines[end - 1] ?? "").trimEnd().endsWith("}")) continue;
		const record = restore(lines.slice(from, end));
		if (record) return { record, next: end };
	}
	return null;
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

function report(path: string, unit: CanonicalUnit): void {
	if (unit.kind !== "unrecoverable" && unit.kind !== "fragment") return;
	const key = `${path}\0${unit.offset}\0${unit.body.length}`;
	if (reported.has(key)) return;
	if (reported.size >= MAX_REPORTED) reported.clear();
	reported.add(key);
	logger.warn("transcripts", "Canonical transcript line unreadable; skipped", { path, line: unit.line });
}

export function readCanonicalBuffer(buffer: Buffer): CanonicalUnit[] {
	const parser = new CanonicalUnitParser();
	const units: CanonicalUnit[] = [];
	for (const line of bufferLines(buffer)) units.push(...parser.push(line));
	return [...units, ...parser.end()];
}

export async function* readCanonicalUnits(path: string, handle?: FileHandle): AsyncGenerator<CanonicalUnit> {
	const parser = new CanonicalUnitParser();
	let lines = 0;
	for await (const line of fileLines(handle ?? path)) {
		for (const unit of parser.push(line)) {
			report(path, unit);
			yield unit;
		}
		if (++lines % YIELD_EVERY_LINES === 0) await yieldToEventLoop();
	}
	for (const unit of parser.end()) {
		report(path, unit);
		yield unit;
	}
}

export class CanonicalUnitWriter {
	private midLine = false;

	constructor(private readonly write: (bytes: Buffer) => Promise<void>) {}

	async keep(unit: CanonicalUnit): Promise<void> {
		await this.write(unitBytes(unit));
		this.midLine = unit.terminator.length === 0;
	}

	async drop(unit: CanonicalUnit): Promise<void> {
		if (!this.midLine || unit.terminator.length === 0) return;
		await this.write(unit.terminator);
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
