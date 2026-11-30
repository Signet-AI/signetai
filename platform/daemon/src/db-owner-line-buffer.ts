export const DB_OWNER_MAX_FRAME_BYTES = 64 * 1024 * 1024;
export const DB_OWNER_MAX_MESSAGE_BYTES = 512 * 1024 * 1024;
export const DB_OWNER_FRAME_PART_CHARS = 4 * 1024 * 1024;
const PART_MARK = "\u001e";
const END_MARK = "\u001d";

export class DbOwnerFrameTooLargeError extends Error {
	readonly code = "DB_OWNER_FRAME_TOO_LARGE";

	constructor(message = "DB owner protocol frame exceeds its byte limit") {
		super(message);
		this.name = "DbOwnerFrameTooLargeError";
	}
}

export function encodeDbOwnerMessage(serialized: string, maxMessageBytes = DB_OWNER_MAX_MESSAGE_BYTES): string[] {
	if (serialized.length * 3 > maxMessageBytes && Buffer.byteLength(serialized) > maxMessageBytes)
		throw new DbOwnerFrameTooLargeError(`DB owner protocol message exceeds its ${maxMessageBytes}-byte limit`);
	if (serialized.length <= DB_OWNER_FRAME_PART_CHARS) return [`${serialized}\n`];
	const frames: string[] = [];
	for (let start = 0; start < serialized.length; ) {
		let end = Math.min(serialized.length, start + DB_OWNER_FRAME_PART_CHARS);
		const last = serialized.charCodeAt(end - 1);
		if (end < serialized.length && last >= 0xd800 && last <= 0xdbff) end--;
		frames.push(`${PART_MARK}${serialized.slice(start, end)}\n`);
		start = end;
	}
	frames.push(`${END_MARK}\n`);
	return frames;
}

export class DbOwnerLineBuffer {
	private readonly fragments: string[] = [];
	private bytes = 0;
	private readonly parts: string[] = [];
	private partBytes = 0;
	private assembling = false;

	constructor(
		private readonly maxBytes = DB_OWNER_MAX_FRAME_BYTES,
		private readonly maxMessageBytes = DB_OWNER_MAX_MESSAGE_BYTES,
	) {}

	read(chunk: string): readonly string[] {
		const lines: string[] = [];
		let start = 0;
		while (start < chunk.length) {
			const end = chunk.indexOf("\n", start);
			const tail = chunk.slice(start, end === -1 ? chunk.length : end);
			this.bytes += Buffer.byteLength(tail);
			if (this.bytes > this.maxBytes) {
				this.reset();
				throw new DbOwnerFrameTooLargeError();
			}
			if (end === -1) {
				this.fragments.push(tail);
				break;
			}
			let line = tail;
			if (this.fragments.length > 0) {
				this.fragments.push(tail);
				line = this.fragments.join("");
			}
			this.fragments.length = 0;
			this.bytes = 0;
			const message = this.message(line);
			if (message !== null) lines.push(message);
			start = end + 1;
		}
		return lines;
	}

	private message(line: string): string | null {
		if (line.startsWith(PART_MARK)) {
			const part = line.slice(1);
			this.assembling = true;
			this.partBytes += Buffer.byteLength(part);
			if (this.partBytes > this.maxMessageBytes) {
				this.reset();
				throw new DbOwnerFrameTooLargeError(`DB owner protocol message exceeds its ${this.maxMessageBytes}-byte limit`);
			}
			this.parts.push(part);
			return null;
		}
		if (line === END_MARK) {
			const assembled = this.assembling;
			const message = this.parts.join("");
			this.resetParts();
			if (!assembled) return this.invalid("DB owner protocol message ended without parts");
			return message;
		}
		if (this.assembling) this.invalid("DB owner protocol message was interrupted");
		return line;
	}

	private invalid(message: string): never {
		this.reset();
		throw new Error(message);
	}

	private resetParts(): void {
		this.parts.length = 0;
		this.partBytes = 0;
		this.assembling = false;
	}

	reset(): void {
		this.fragments.length = 0;
		this.bytes = 0;
		this.resetParts();
	}
}
