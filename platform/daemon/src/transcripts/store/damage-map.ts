import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import {
	type ByteLine,
	byteLine,
	type CanonicalUnit,
	CanonicalUnitParser,
	RECORD_START_BYTES,
} from "./canonical-reader";
import { feed, freshScan, type Scan, scanByte, scanOwner, TEXT, unattributed } from "./owner-scan";

export interface DamagedUnit {
	readonly offset: number;
	readonly body: number;
	readonly terminator: number;
	readonly record: boolean;
	readonly agentId: string | null;
	readonly sessionKey: string | null;
	readonly role: string;
	readonly hash: string;
}

export interface DamagedRange {
	readonly start: number;
	readonly end: number;
	readonly units: readonly DamagedUnit[];
}

const EMPTY = 0;
const OPEN = 1;
const CLOSED = 2;
const BAD = 3;
const CHUNK_BYTES = 1024 * 1024;
const MAX_PIECE_BYTES = 4 * 1024 * 1024;
const MAX_RUN_LINES = 256;
const MAX_RUN_BYTES = 16 * 1024 * 1024;
const CACHE_BYTES = 8 * 1024 * 1024;
const NEWLINE = Buffer.from("\n");
const NONE = Buffer.alloc(0);
const START = RECORD_START_BYTES;
const cache = new Map<
	string,
	{ readonly key: string; readonly ranges: readonly DamagedRange[]; readonly bytes: number }
>();
let cacheBytes = 0;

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

function blank(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d;
}

function shapeByte(shape: Shape, byte: number): void {
	if (shape.state === BAD) return;
	if (shape.inString) {
		if (shape.escaped) shape.escaped = false;
		else if (byte === 0x5c) shape.escaped = true;
		else if (byte === 0x22) shape.inString = false;
		return;
	}
	if (blank(byte)) return;
	if (shape.state === EMPTY) {
		if (shape.bom === 0 && byte === 0xef) shape.bom = 1;
		else if (shape.bom === 1 && byte === 0xbb) shape.bom = 2;
		else if (shape.bom === 2 && byte === 0xbf) shape.bom = 0;
		else if (shape.bom === 0 && byte === 0x7b) {
			shape.state = OPEN;
			shape.depth = 1;
		} else shape.state = BAD;
		return;
	}
	if (shape.state === CLOSED) {
		shape.state = BAD;
		return;
	}
	if (byte === 0x22) shape.inString = true;
	else if (byte === 0x7b || byte === 0x5b) shape.depth++;
	else if ((byte === 0x7d || byte === 0x5d) && --shape.depth === 0) shape.state = CLOSED;
}

function parsedUnit(item: CanonicalUnit): DamagedUnit | null {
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

function scannedUnit(offset: number, size: number, terminator: number, scan: Scan, trailing: boolean): DamagedUnit {
	const owner = trailing ? { agentId: null, sessionKey: null } : scanOwner(scan);
	const known = owner.agentId !== null && owner.sessionKey !== null;
	const chained = known && scan.kinds[3] === TEXT && scan.kinds[4] === TEXT;
	return {
		offset,
		body: size,
		terminator,
		record: known,
		...owner,
		role: chained ? (scan.texts[4] ?? "") : "",
		hash: chained ? (scan.texts[3] ?? "") : "",
	};
}

class DamageMap {
	readonly ranges: DamagedRange[] = [];
	private units: DamagedUnit[] = [];
	private run: ByteLine[] = [];
	private runBytes = 0;
	private start = -1;
	private end = 0;

	line(line: ByteLine): void {
		this.place(line.offset, line.raw.length + line.terminator.length);
		this.run.push(line);
		this.runBytes += line.raw.length;
		if (this.run.length >= MAX_RUN_LINES || this.runBytes >= MAX_RUN_BYTES) this.parse();
	}

	scanned(unit: DamagedUnit): void {
		this.parse();
		this.place(unit.offset, unit.body + unit.terminator);
		this.units.push(unit);
	}

	lineEnd(): void {
		if (this.units.length >= MAX_RUN_LINES || this.runBytes >= MAX_RUN_BYTES) this.close();
	}

	close(): void {
		this.parse();
		if (this.units.length > 0) this.ranges.push({ start: this.start, end: this.end, units: this.units });
		this.units = [];
		this.start = -1;
	}

	private place(offset: number, size: number): void {
		if (this.start < 0) this.start = offset;
		this.end = offset + size;
	}

	private parse(): void {
		const parser = new CanonicalUnitParser();
		const items = this.run.flatMap((line) => parser.push(line));
		for (const item of [...items, ...parser.end()]) {
			const unit = parsedUnit(item);
			if (unit) this.units.push(unit);
		}
		this.run = [];
		this.runBytes = 0;
	}
}

class Cutter {
	private matched = 0;
	private offset: number;
	private size = 0;
	private scan = freshScan();
	private shape = freshShape();
	private lead = true;
	private free: boolean;
	private last = 0;
	private cut = false;

	constructor(
		private readonly map: DamageMap,
		private readonly scratch: Buffer,
		private readonly number: number,
		offset: number,
		continuation: boolean,
	) {
		this.offset = offset;
		this.free = !continuation;
	}

	push(bytes: Uint8Array, from: number, to: number, at: number): void {
		let index = from;
		while (index < to) {
			if (this.idle()) {
				let stop = index;
				while (stop < to) {
					const byte = bytes[stop];
					if (byte === 0x22 || byte === 0x5c || byte === 0x7b) break;
					stop++;
				}
				if (stop > index) {
					this.bulk(bytes, index, stop);
					index = stop;
					continue;
				}
			}
			this.step(bytes[index] ?? 0, at + index - from);
			index++;
		}
	}

	intact(at: number): boolean {
		this.release(at);
		return !this.cut && this.shape.state === CLOSED && !unattributed(this.scan);
	}

	finish(at: number, terminator: Buffer): boolean {
		this.release(at);
		this.close(at, terminator);
		return this.shape.state === BAD || this.shape.inString;
	}

	private idle(): boolean {
		const shape = this.shape;
		const scan = this.scan;
		return (
			this.matched === 0 &&
			!this.lead &&
			(shape.state === BAD || (shape.inString && !shape.escaped)) &&
			(scan.root === 2 || (scan.inString && !scan.escaped && scan.mode === 0))
		);
	}

	private bulk(bytes: Uint8Array, from: number, to: number): void {
		const room = Math.min(this.scratch.length - this.size, to - from);
		if (room > 0) this.scratch.set(bytes.subarray(from, from + room), this.size);
		this.size += to - from;
		this.last = bytes[to - 1] ?? 0;
	}

	private step(byte: number, position: number): void {
		if (byte === START[this.matched]) {
			if (++this.matched === START.length) {
				this.matched = 0;
				this.begin(position - START.length + 1);
			}
			return;
		}
		this.release(position);
		if (byte === START[0]) this.matched = 1;
		else this.put(byte, position);
	}

	private release(at: number): void {
		const pending = this.matched;
		this.matched = 0;
		for (let index = 0; index < pending; index++) this.put(START[index] ?? 0, at - pending + index);
	}

	private begin(at: number): void {
		if (!this.lead) this.split(at);
		this.free = true;
		for (let index = 0; index < START.length; index++) this.put(START[index] ?? 0, at + index);
	}

	private put(byte: number, at: number): void {
		if (this.free && this.shape.state === CLOSED && !blank(byte)) this.split(at);
		shapeByte(this.shape, byte);
		scanByte(this.scan, byte);
		if (this.lead && !blank(byte) && byte !== 0xef && byte !== 0xbb && byte !== 0xbf) this.lead = false;
		if (this.size < this.scratch.length) this.scratch[this.size] = byte;
		this.size++;
		this.last = byte;
	}

	private split(at: number): void {
		this.cut = true;
		this.close(at, NONE);
		this.offset = at;
		this.size = 0;
		this.scan = freshScan();
		this.shape = freshShape();
		this.lead = true;
		this.free = true;
	}

	private close(at: number, terminator: Buffer): void {
		if (at <= this.offset && terminator.length === 0) return;
		if (this.size <= this.scratch.length) {
			const raw = Buffer.from(this.scratch.subarray(0, this.size));
			this.map.line(byteLine(this.number, this.offset, raw, terminator));
			return;
		}
		const crlf = terminator.length > 0 && this.last === 0x0d;
		const trailing = this.shape.state === BAD && this.scan.root === 1 && this.scan.depth <= 0;
		this.map.scanned(
			scannedUnit(this.offset, this.size - (crlf ? 1 : 0), terminator.length + (crlf ? 1 : 0), this.scan, trailing),
		);
	}
}

function cached(path: string, key: string, ranges: readonly DamagedRange[]): void {
	const previous = cache.get(path);
	if (previous) {
		cache.delete(path);
		cacheBytes -= previous.bytes;
	}
	let bytes = 64;
	for (const range of ranges)
		for (const item of range.units) bytes += 96 + (item.agentId?.length ?? 0) + (item.sessionKey?.length ?? 0);
	if (bytes > CACHE_BYTES) return;
	for (const [entry, value] of cache) {
		if (cacheBytes + bytes <= CACHE_BYTES) break;
		cache.delete(entry);
		cacheBytes -= value.bytes;
	}
	cache.set(path, { key, ranges, bytes });
	cacheBytes += bytes;
}

export async function damagedRanges(path: string, source: FileHandle, stat: Stats): Promise<readonly DamagedRange[]> {
	const key = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
	const hit = cache.get(path);
	if (hit?.key === key) return hit.ranges;
	const map = new DamageMap();
	let scratch: Buffer | null = null;
	let scan = freshScan();
	let shape = freshShape();
	let parts: Buffer[] = [];
	let partsBytes = 0;
	let cutter: Cutter | null = null;
	let open = false;
	let lineStart = 0;
	let number = 0;
	const overflow = (): Cutter => {
		scratch ??= Buffer.allocUnsafe(MAX_PIECE_BYTES);
		const next = new Cutter(map, scratch, number + 1, lineStart, open);
		let at = lineStart;
		for (const part of parts) {
			next.push(part, 0, part.length, at);
			at += part.length;
		}
		parts = [];
		partsBytes = 0;
		return next;
	};
	const endLine = (at: number, terminator: Buffer): void => {
		number++;
		const intact = cutter ? cutter.intact(at) : shape.state === CLOSED && !unattributed(scan);
		if (intact) {
			map.close();
			open = false;
		} else if (cutter) {
			open = cutter.finish(at, terminator);
			map.lineEnd();
		} else if (shape.state !== EMPTY || open) {
			map.line(byteLine(number, lineStart, Buffer.concat(parts), terminator));
			map.lineEnd();
			open = shape.state === BAD || shape.inString || (shape.state === EMPTY && open);
		}
		scan = freshScan();
		shape = freshShape();
		parts = [];
		partsBytes = 0;
		cutter = null;
	};
	const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(1, stat.size)));
	let position = 0;
	for (;;) {
		const { bytesRead } = await source.read(chunk, 0, chunk.length, position);
		if (bytesRead === 0) break;
		const read = chunk.subarray(0, bytesRead);
		let start = 0;
		for (;;) {
			const newline = read.indexOf(0x0a, start);
			const end = newline === -1 ? bytesRead : newline;
			if (!cutter && partsBytes + end - start > MAX_PIECE_BYTES) cutter = overflow();
			if (cutter) cutter.push(read, start, end, position + start);
			else if (end > start) {
				feed(scan, read, start, end);
				for (let index = start; index < end && shape.state !== BAD; index++) shapeByte(shape, read[index] ?? 0);
				parts.push(Buffer.from(read.subarray(start, end)));
				partsBytes += end - start;
			}
			if (newline === -1) break;
			endLine(position + newline, NEWLINE);
			lineStart = position + newline + 1;
			start = newline + 1;
		}
		position += bytesRead;
		await yieldToEventLoop();
	}
	if (position > lineStart) endLine(position, NONE);
	map.close();
	cached(path, key, map.ranges);
	return map.ranges;
}
