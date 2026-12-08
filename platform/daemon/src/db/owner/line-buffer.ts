export const DB_OWNER_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const DB_OWNER_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;
export const DB_OWNER_FRAME_PART_CHARS = 4 * 1024 * 1024;
const PART_MARK = "\u001e";
const END_MARK = "\u001d";
const REJECTED_HEAD_CHARS = 4096;

export type DbOwnerFrameRejection = "DB_OWNER_FRAME_TOO_LARGE" | "DB_OWNER_FRAME_INVALID";

export class DbOwnerFrameTooLargeError extends Error {
	readonly code = "DB_OWNER_FRAME_TOO_LARGE";

	constructor(message = "DB owner protocol frame exceeds its byte limit") {
		super(message);
		this.name = "DbOwnerFrameTooLargeError";
	}
}

export function encodeDbOwnerMessage(
	serialized: string,
	maxMessageBytes = DB_OWNER_MAX_MESSAGE_BYTES,
): Iterable<string> {
	if (serialized.length * 3 > maxMessageBytes && Buffer.byteLength(serialized) > maxMessageBytes)
		throw new DbOwnerFrameTooLargeError(`DB owner protocol message exceeds its ${maxMessageBytes}-byte limit`);
	if (serialized.length <= DB_OWNER_FRAME_PART_CHARS) return [`${serialized}\n`];
	return partFrames(serialized);
}

export function encodeDbOwnerBytes(
	serialized: Uint8Array,
	maxMessageBytes = DB_OWNER_MAX_MESSAGE_BYTES,
): Iterable<Uint8Array> {
	if (serialized.byteLength > maxMessageBytes)
		throw new DbOwnerFrameTooLargeError(`DB owner protocol message exceeds its ${maxMessageBytes}-byte limit`);
	if (serialized.byteLength <= DB_OWNER_FRAME_PART_CHARS) return [frameBytes(null, serialized)];
	return partByteFrames(serialized);
}

function frameBytes(mark: number | null, content: Uint8Array): Uint8Array {
	const offset = mark === null ? 0 : 1;
	const frame = new Uint8Array(content.byteLength + offset + 1);
	if (mark !== null) frame[0] = mark;
	frame.set(content, offset);
	frame[frame.length - 1] = 0x0a;
	return frame;
}

function* partByteFrames(serialized: Uint8Array): Generator<Uint8Array> {
	for (let start = 0; start < serialized.byteLength; ) {
		let end = Math.min(serialized.byteLength, start + DB_OWNER_FRAME_PART_CHARS);
		while (end < serialized.byteLength && ((serialized[end] ?? 0) & 0xc0) === 0x80) end--;
		yield frameBytes(PART_MARK.charCodeAt(0), serialized.subarray(start, end));
		start = end;
	}
	yield frameBytes(END_MARK.charCodeAt(0), new Uint8Array());
}

function* partFrames(serialized: string): Generator<string> {
	for (let start = 0; start < serialized.length; ) {
		let end = Math.min(serialized.length, start + DB_OWNER_FRAME_PART_CHARS);
		const last = serialized.charCodeAt(end - 1);
		if (end < serialized.length && last >= 0xd800 && last <= 0xdbff) end--;
		yield `${PART_MARK}${serialized.slice(start, end)}\n`;
		start = end;
	}
	yield `${END_MARK}\n`;
}

export class DbOwnerLineBuffer {
	private readonly fragments: string[] = [];
	private bytes = 0;
	private discardingHead: string | null = null;
	private readonly parts: string[] = [];
	private partBytes = 0;
	private partsHead: string | null = null;
	private partsRejected = false;

	constructor(
		private readonly maxBytes = DB_OWNER_MAX_FRAME_BYTES,
		private readonly onRejected?: (head: string, reason: DbOwnerFrameRejection) => void,
		private readonly maxMessageBytes = DB_OWNER_MAX_MESSAGE_BYTES,
	) {}

	read(chunk: string): readonly string[] {
		const lines: string[] = [];
		let start = 0;
		while (start < chunk.length) {
			const end = chunk.indexOf("\n", start);
			const tail = chunk.slice(start, end === -1 ? chunk.length : end);
			if (this.discardingHead === null) {
				this.bytes += Buffer.byteLength(tail);
				if (this.bytes > this.maxBytes) {
					const head = (this.fragments[0] ?? tail).slice(0, REJECTED_HEAD_CHARS);
					this.fragments.length = 0;
					this.bytes = 0;
					if (this.onRejected === undefined) {
						this.reset();
						throw new DbOwnerFrameTooLargeError();
					}
					this.discardingHead = head;
				}
			}
			if (end === -1) {
				if (this.discardingHead === null) this.fragments.push(tail);
				break;
			}
			if (this.discardingHead !== null) this.discarded(this.discardingHead);
			else {
				let line = tail;
				if (this.fragments.length > 0) {
					this.fragments.push(tail);
					line = this.fragments.join("");
				}
				this.fragments.length = 0;
				this.bytes = 0;
				const message = this.message(line);
				if (message !== null) lines.push(message);
			}
			start = end + 1;
		}
		return lines;
	}

	private discarded(head: string): void {
		this.discardingHead = null;
		if (head.startsWith(PART_MARK) || this.partsHead !== null) {
			this.partsHead ??= head.slice(1);
			this.parts.length = 0;
			this.partsRejected = true;
			return;
		}
		this.onRejected?.(head, "DB_OWNER_FRAME_TOO_LARGE");
	}

	private message(line: string): string | null {
		if (line.startsWith(PART_MARK)) {
			const part = line.slice(1);
			this.partsHead ??= part.slice(0, REJECTED_HEAD_CHARS);
			if (this.partsRejected) return null;
			this.partBytes += Buffer.byteLength(part);
			if (this.partBytes > this.maxMessageBytes) {
				this.parts.length = 0;
				this.partsRejected = true;
				if (this.onRejected === undefined) {
					this.reset();
					throw new DbOwnerFrameTooLargeError(
						`DB owner protocol message exceeds its ${this.maxMessageBytes}-byte limit`,
					);
				}
				return null;
			}
			this.parts.push(part);
			return null;
		}
		if (line === END_MARK) {
			const head = this.partsHead;
			const rejected = this.partsRejected;
			const message = rejected ? "" : this.parts.join("");
			this.resetParts();
			if (head === null) return this.invalid("", "DB owner protocol message ended without parts");
			if (!rejected) return message;
			this.onRejected?.(head, "DB_OWNER_FRAME_TOO_LARGE");
			return null;
		}
		if (this.partsHead !== null) {
			const head = this.partsHead;
			this.resetParts();
			this.invalid(head, "DB owner protocol message was interrupted");
		}
		return line;
	}

	private invalid(head: string, message: string): null {
		if (this.onRejected === undefined) {
			this.reset();
			throw new Error(message);
		}
		this.onRejected(head, "DB_OWNER_FRAME_INVALID");
		return null;
	}

	private resetParts(): void {
		this.parts.length = 0;
		this.partBytes = 0;
		this.partsHead = null;
		this.partsRejected = false;
	}

	reset(): void {
		this.fragments.length = 0;
		this.bytes = 0;
		this.discardingHead = null;
		this.resetParts();
	}
}
