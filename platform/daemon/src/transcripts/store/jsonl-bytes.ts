import type { Hash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";

export interface ByteLine {
	readonly number: number;
	readonly offset: number;
	readonly raw: Buffer;
	readonly terminator: Buffer;
	readonly text: string;
}

const READ_CHUNK_BYTES = 1 << 20;
const NEWLINE = Buffer.from("\n");
const NONE = Buffer.alloc(0);
const decoder = new TextDecoder("utf-8");

export async function* byteLines(path: string, hash?: Hash): AsyncGenerator<ByteLine> {
	const handle = await open(path, "r");
	const chunk = Buffer.alloc(READ_CHUNK_BYTES);
	let parts: Buffer[] = [];
	let lineStart = 0;
	let position = 0;
	let number = 0;
	const line = (raw: Buffer, terminator: Buffer): ByteLine => {
		const text = decoder.decode(raw);
		return {
			number: ++number,
			offset: lineStart,
			raw,
			terminator,
			text: text.endsWith("\r") ? text.slice(0, -1) : text,
		};
	};
	try {
		for (;;) {
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
			if (bytesRead === 0) break;
			const read = chunk.subarray(0, bytesRead);
			hash?.update(read);
			let start = 0;
			let newline = read.indexOf(0x0a);
			while (newline !== -1) {
				const raw = Buffer.concat([...parts, read.subarray(start, newline)]);
				parts = [];
				yield line(raw, NEWLINE);
				lineStart = position + newline + 1;
				start = newline + 1;
				newline = read.indexOf(0x0a, start);
			}
			if (start < bytesRead) parts.push(Buffer.from(read.subarray(start)));
			position += bytesRead;
		}
		if (parts.length > 0) yield line(Buffer.concat(parts), NONE);
	} finally {
		await handle.close();
	}
}

export function verbatim(line: ByteLine): Buffer {
	return Buffer.concat([line.raw, line.terminator]);
}

export async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
	let written = 0;
	while (written < bytes.length) {
		const result = await handle.write(bytes, written, bytes.length - written);
		if (result.bytesWritten === 0) throw new Error("Transcript file write made no progress");
		written += result.bytesWritten;
	}
}

export class BufferedFileWriter {
	private pending: Buffer[] = [];
	private bytes = 0;

	constructor(
		readonly handle: FileHandle,
		private readonly limit: number,
	) {}

	async write(bytes: Buffer): Promise<void> {
		this.pending.push(bytes);
		this.bytes += bytes.length;
		if (this.bytes >= this.limit) await this.flush();
	}

	async flush(): Promise<void> {
		if (this.bytes === 0) return;
		const pending = this.pending;
		this.pending = [];
		this.bytes = 0;
		await writeAll(this.handle, Buffer.concat(pending));
	}
}

export async function syncDirectory(path: string): Promise<void> {
	if (process.platform === "win32") return;
	const handle = await open(path, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}
