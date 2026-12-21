import { RECORD_START_BYTES as START } from "./canonical-reader";
import { freshScan, resetScan, type Scan, scanByte } from "./owner-scan";

export interface UnitState {
	readonly start: number;
	readonly last: number;
	readonly scan: Scan;
}

export type UnitEnd = (start: number, end: number, terminated: boolean, crlf: boolean, scan: Scan) => void;

function blank(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0d;
}

function closed(scan: Scan): boolean {
	return scan.root === 1 && scan.depth <= 0 && !scan.inString;
}

export class UnitCutter {
	private start: number;
	private last: number;
	private scan: Scan;
	private matched = 0;

	constructor(
		state: UnitState | null,
		offset: number,
		private readonly ended: UnitEnd,
	) {
		this.start = state?.start ?? offset;
		this.last = state?.last ?? 0;
		this.scan = state?.scan ?? freshScan();
	}

	state(): UnitState {
		return { start: this.start, last: this.last, scan: this.scan };
	}

	pending(): number {
		return this.matched;
	}

	push(bytes: Uint8Array, from: number, to: number, at: number): void {
		let index = from;
		while (index < to) {
			if (this.matched === 0 && this.idle()) {
				let stop = index;
				while (stop < to) {
					const byte = bytes[stop];
					if (byte === 0x22 || byte === 0x5c || byte === 0x7b || byte === 0x0a) break;
					stop++;
				}
				if (stop > index) {
					this.last = bytes[stop - 1] ?? 0;
					index = stop;
					continue;
				}
			}
			const byte = bytes[index] ?? 0;
			const position = at + index - from;
			index++;
			if (byte === START[this.matched]) {
				if (++this.matched === START.length) {
					this.matched = 0;
					this.begin(position - START.length + 1);
				}
				continue;
			}
			this.release(position);
			if (byte === 0x7b) this.matched = 1;
			else if (byte === 0x0a) this.newline(position);
			else this.put(byte, position);
		}
	}

	finish(end: number): void {
		this.release(end);
		if (end > this.start) this.ended(this.start, end, false, false, this.scan);
		this.start = end;
		resetScan(this.scan);
	}

	private idle(): boolean {
		const scan = this.scan;
		return scan.root === 2 || (scan.root === 1 && scan.inString && !scan.escaped && scan.mode === 0);
	}

	private release(at: number): void {
		const pending = this.matched;
		this.matched = 0;
		for (let index = 0; index < pending; index++) this.put(START[index] ?? 0, at - pending + index);
	}

	private begin(at: number): void {
		if (this.scan.root > 0) this.cut(at);
		for (const byte of START) scanByte(this.scan, byte);
		this.last = 0x22;
	}

	private put(byte: number, at: number): void {
		if (closed(this.scan) && !blank(byte)) this.cut(at);
		scanByte(this.scan, byte);
		this.last = byte;
	}

	private newline(at: number): void {
		if (this.scan.root === 1 && this.scan.inString) {
			scanByte(this.scan, 0x0a);
			this.last = 0x0a;
			return;
		}
		this.ended(this.start, at + 1, true, this.last === 0x0d, this.scan);
		this.start = at + 1;
		resetScan(this.scan);
		this.last = 0x0a;
	}

	private cut(at: number): void {
		this.ended(this.start, at, false, false, this.scan);
		this.start = at;
		resetScan(this.scan);
	}
}
