import { open, rename, rm, stat } from "node:fs/promises";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { attemptAsync } from "@signet/core";
import {
	type CanonicalTranscriptRecord,
	isVerifiedCanonicalRecord,
	parseCanonicalRecord,
	serializeRecord,
} from "./jsonl";
import { jsonlLines } from "./jsonl-lines";

export interface CanonicalRepairCounts {
	readonly rejoined: number;
	readonly tornFragments: number;
	readonly unrecoverable: number;
	readonly firstUnrecoverableLine: number | null;
}

interface Counts {
	rejoined: number;
	tornFragments: number;
	unrecoverable: number;
	firstUnrecoverableLine: number | null;
}

interface Rejoined {
	readonly line: string;
	readonly next: number;
}

const RECORD_START = '{"schema":"signet.transcript.v1"';
const MAX_RUN_LINES = 256;
const MAX_PIECES = 64;
const MAX_CANDIDATES = 4096;
const YIELD_EVERY = 64;
const SINGLE: readonly string[] = ["\u2028", "\u2029"];
const PAIRED: readonly string[] = [...SINGLE, "\u2028\u2028", "\u2028\u2029", "\u2029\u2028", "\u2029\u2029"];
const WRITE_CHUNK_CHARS = 1 << 20;

export function needsCanonicalRepair(counts: CanonicalRepairCounts): boolean {
	return counts.rejoined + counts.tornFragments > 0;
}

export async function scanCanonicalTranscript(path: string): Promise<CanonicalRepairCounts> {
	if ((await attemptAsync(() => stat(path))) === undefined)
		return { rejoined: 0, tornFragments: 0, unrecoverable: 0, firstUnrecoverableLine: null };
	return repairLines(path, null);
}

export async function rewriteCanonicalTranscript(path: string): Promise<CanonicalRepairCounts> {
	const tmpPath = `${path}.repair-tmp`;
	const handle = await open(tmpPath, "w");
	let renamed = false;
	let pending = "";
	try {
		const counts = await repairLines(path, async (line) => {
			pending += `${line}\n`;
			if (pending.length < WRITE_CHUNK_CHARS) return;
			await handle.write(pending);
			pending = "";
		});
		if (!needsCanonicalRepair(counts)) return counts;
		await handle.write(pending);
		await handle.sync();
		await handle.close();
		await rename(tmpPath, path);
		renamed = true;
		return counts;
	} finally {
		await attemptAsync(() => handle.close());
		if (!renamed) await rm(tmpPath, { force: true });
	}
}

async function repairLines(path: string, emit: ((line: string) => Promise<void>) | null): Promise<Counts> {
	const counts: Counts = { rejoined: 0, tornFragments: 0, unrecoverable: 0, firstUnrecoverableLine: null };
	const out = emit ?? (async () => {});
	let run: string[] = [];
	let runStart = 0;
	let lineNumber = 0;
	const flush = async (): Promise<void> => {
		for (const line of await resolveRun(run, runStart, counts)) await out(line);
		run = [];
	};
	for await (const line of jsonlLines(path)) {
		lineNumber++;
		if (run.length === 0 && line.trim().length === 0) {
			await out(line);
			continue;
		}
		if (parseCanonicalRecord(line)) {
			await flush();
			await out(line);
			continue;
		}
		if (run.length === 0) runStart = lineNumber;
		run.push(line);
		if (run.length >= MAX_RUN_LINES) await flush();
	}
	await flush();
	return counts;
}

async function resolveRun(run: readonly string[], runStart: number, counts: Counts): Promise<string[]> {
	const out: string[] = [];
	let index = 0;
	while (index < run.length) {
		const line = run[index] ?? "";
		const joined = await rejoin(run, index);
		if (joined) {
			counts.rejoined++;
			out.push(joined.line);
			index = joined.next;
			continue;
		}
		const glued = await salvageGlued(run, index);
		if (glued) {
			counts.tornFragments++;
			if (glued.next > index + 1) counts.rejoined++;
			out.push(glued.line);
			index = glued.next;
			continue;
		}
		if (line.trim().length > 0) {
			counts.unrecoverable++;
			counts.firstUnrecoverableLine ??= runStart + index;
		}
		out.push(line);
		index++;
	}
	return out;
}

async function salvageGlued(run: readonly string[], index: number): Promise<Rejoined | null> {
	const line = run[index] ?? "";
	const start = line.lastIndexOf(RECORD_START);
	if (start <= 0) return null;
	const fragment = line.slice(0, start);
	if (!(fragment.startsWith(RECORD_START) || RECORD_START.startsWith(fragment))) return null;
	const tail = line.slice(start);
	const record = parseCanonicalRecord(tail);
	if (record && isVerifiedCanonicalRecord(record)) return { line: tail, next: index + 1 };
	const joined = await rejoin([tail, ...run.slice(index + 1, index + MAX_PIECES)], 0);
	return joined ? { line: joined.line, next: index + joined.next } : null;
}

async function rejoin(lines: readonly string[], from: number): Promise<Rejoined | null> {
	if (!(lines[from] ?? "").startsWith(RECORD_START)) return null;
	const last = Math.min(lines.length, from + MAX_PIECES);
	for (let end = from + 2; end <= last; end++) {
		if (!(lines[end - 1] ?? "").trimEnd().endsWith("}")) continue;
		const record = await restore(lines.slice(from, end));
		if (record) return { line: serializeRecord(record), next: end };
	}
	return null;
}

async function restore(pieces: readonly string[]): Promise<CanonicalTranscriptRecord | null> {
	const value = parseCanonicalRecord(pieces.join("\u2028"));
	if (!value) return null;
	const parts = value.content.split("\u2028");
	if (parts.length !== pieces.length) return null;
	let tried = 0;
	for (const options of [SINGLE, PAIRED]) {
		if (options.length ** (parts.length - 1) > MAX_CANDIDATES) continue;
		for (const content of joins(parts, options)) {
			if (++tried % YIELD_EVERY === 0) await yieldToEventLoop();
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
