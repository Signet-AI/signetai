import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DAILY_LOG = /^signet-(\d{4}-\d{2}-\d{2})(-.+)?\.log$/;
const CHUNK_BYTES = 64 * 1024;
export const LOG_TAIL_MAX_BYTES = 16 * 1024 * 1024;

export interface LogTail {
	readonly found: boolean;
	readonly truncated: boolean;
	readonly changed: boolean;
	readonly lines: readonly string[];
}

interface ReadState {
	bytes: number;
	truncated: boolean;
	changed: boolean;
}

function newestFirst(logDir: string): readonly string[] {
	if (!existsSync(logDir)) return [];
	return readdirSync(logDir)
		.flatMap((name) => {
			const match = DAILY_LOG.exec(name);
			return match ? [{ name, age: `${match[1]}${match[2] ?? "~"}` }] : [];
		})
		.sort((left, right) => (left.age < right.age ? 1 : -1))
		.map(({ name }) => join(logDir, name));
}

function openListed(path: string): number | null {
	try {
		return openSync(path, "r");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
}

function* linesFromEnd(path: string, state: ReadState): Generator<string> {
	const file = openListed(path);
	if (file === null) {
		state.changed = true;
		return;
	}
	try {
		const opened = fstatSync(file).size;
		let position = opened;
		let pending = Buffer.alloc(0);
		while (position > 0 && state.bytes > 0) {
			const size = Math.min(CHUNK_BYTES, position, state.bytes);
			position -= size;
			state.bytes -= size;
			const chunk = Buffer.alloc(size);
			const read = readSync(file, chunk, 0, size, position);
			if (fstatSync(file).size < opened) state.changed = true;
			if (read === size) {
				pending = Buffer.concat([chunk, pending]);
			} else {
				state.changed = true;
				const kept = chunk.subarray(0, read);
				pending = kept.subarray(0, kept.lastIndexOf("\n") + 1);
			}
			for (let end = pending.lastIndexOf("\n"); end !== -1; end = pending.lastIndexOf("\n")) {
				yield pending.toString("utf8", end + 1);
				pending = pending.subarray(0, end);
			}
		}
		if (position > 0) state.truncated = true;
		else yield pending.toString("utf8");
	} finally {
		closeSync(file);
	}
}

export function readLogTail(logDir: string, limit: number, select: (line: string) => string | null): LogTail {
	const files = newestFirst(logDir);
	const lines: string[] = [];
	const state: ReadState = { bytes: LOG_TAIL_MAX_BYTES, truncated: false, changed: false };
	const tail = (truncated: boolean): LogTail => ({
		found: files.length > 0,
		truncated,
		changed: state.changed,
		lines: lines.reverse(),
	});
	for (const file of files) {
		for (const line of linesFromEnd(file, state)) {
			const selected = line ? select(line) : null;
			if (selected !== null) lines.push(selected);
			if (lines.length === limit) return tail(false);
		}
	}
	return tail(state.truncated);
}
