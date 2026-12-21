import { createHash } from "node:crypto";
import { open, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { attemptAsync } from "@signet/core";
import { transcriptLineOwner } from "./files";
import {
	type CanonicalTranscriptRecord,
	isVerifiedCanonicalRecord,
	parseCanonicalRecord,
	serializeRecord,
} from "./jsonl";
import { BufferedFileWriter, type ByteLine, byteLines, syncDirectory, verbatim } from "./jsonl-bytes";
import { type EvidenceEntry, type EvidenceOwner, RepairEvidenceWriter } from "./repair-evidence";

export interface CanonicalRepairCounts {
	readonly rejoined: number;
	readonly separated: number;
	readonly preservedFragments: number;
	readonly unrecoverable: number;
	readonly firstUnrecoverableLine: number | null;
	readonly evidencePath: string | null;
}

interface Counts {
	rejoined: number;
	separated: number;
	preservedFragments: number;
	unrecoverable: number;
	firstUnrecoverableLine: number | null;
}

interface Resolved {
	readonly out: Buffer[];
	readonly evidence: EvidenceEntry[];
	readonly next: number;
}

interface Rejoined {
	readonly record: CanonicalTranscriptRecord;
	readonly next: number;
}

const RECORD_START = '{"schema":"signet.transcript.v1"';
const RECORD_START_BYTES = Buffer.from(RECORD_START);
const NEWLINE = Buffer.from("\n");
const WRITE_CHUNK_BYTES = 1 << 20;
const MAX_RUN_LINES = 256;
const MAX_PIECES = 64;
const MAX_CANDIDATES = 4096;
const YIELD_EVERY = 64;
const SINGLE: readonly string[] = ["\u2028", "\u2029"];
const PAIRED: readonly string[] = [...SINGLE, "\u2028\u2028", "\u2028\u2029", "\u2029\u2028", "\u2029\u2029"];
const decoder = new TextDecoder("utf-8");

export function needsCanonicalRepair(counts: CanonicalRepairCounts): boolean {
	return counts.rejoined + counts.separated + counts.preservedFragments > 0;
}

function emptyCounts(): Counts {
	return { rejoined: 0, separated: 0, preservedFragments: 0, unrecoverable: 0, firstUnrecoverableLine: null };
}

export async function scanCanonicalTranscript(path: string): Promise<CanonicalRepairCounts> {
	if ((await attemptAsync(() => stat(path))) === undefined) return { ...emptyCounts(), evidencePath: null };
	const counts = emptyCounts();
	await repairLines(
		path,
		counts,
		async () => {},
		async () => {},
	);
	return { ...counts, evidencePath: null };
}

export async function rewriteCanonicalTranscript(path: string): Promise<CanonicalRepairCounts> {
	const original = await stat(path);
	const tmpPath = `${path}.repair-tmp`;
	await rm(tmpPath, { force: true });
	const output = new BufferedFileWriter(await open(tmpPath, "wx", 0o600), WRITE_CHUNK_BYTES);
	const evidence = await RepairEvidenceWriter.open(path);
	const hash = createHash("sha256");
	const counts = emptyCounts();
	let renamed = false;
	try {
		await repairLines(
			path,
			counts,
			(bytes) => output.write(bytes),
			(entry) => evidence.add(entry),
			hash,
		);
		if (!needsCanonicalRepair({ ...counts, evidencePath: null })) return { ...counts, evidencePath: null };
		await output.flush();
		await output.handle.chmod(original.mode & 0o7777);
		const created = await output.handle.stat();
		if (created.uid !== original.uid || created.gid !== original.gid)
			await output.handle.chown(original.uid, original.gid);
		await output.handle.sync();
		await output.handle.close();
		const evidencePath = await evidence.publish(hash.digest("hex"));
		await rename(tmpPath, path);
		renamed = true;
		await syncDirectory(dirname(path));
		return { ...counts, evidencePath };
	} finally {
		await evidence.discard();
		await attemptAsync(() => output.handle.close());
		if (!renamed) await rm(tmpPath, { force: true });
	}
}

async function repairLines(
	path: string,
	counts: Counts,
	emit: (bytes: Buffer) => Promise<void>,
	preserve: (entry: EvidenceEntry) => Promise<void>,
	hash?: ReturnType<typeof createHash>,
): Promise<void> {
	let run: ByteLine[] = [];
	const flush = async (): Promise<void> => {
		let index = 0;
		while (index < run.length) {
			const resolved = await resolveAt(run, index, counts);
			for (const bytes of resolved.out) await emit(bytes);
			for (const entry of resolved.evidence) await preserve(entry);
			index = resolved.next;
		}
		run = [];
	};
	for await (const line of byteLines(path, hash)) {
		if ((run.length === 0 && line.text.trim().length === 0) || parseCanonicalRecord(line.text)) {
			await flush();
			await emit(verbatim(line));
			continue;
		}
		run.push(line);
		if (run.length >= MAX_RUN_LINES) await flush();
	}
	await flush();
}

function span(lines: readonly ByteLine[]): Buffer {
	return Buffer.concat(lines.flatMap((line) => [line.raw, line.terminator]));
}

function recordOwner(record: CanonicalTranscriptRecord): EvidenceOwner {
	return { agentId: record.agent_id, sessionKey: record.session_key, sessionId: record.session_id };
}

function encoded(record: CanonicalTranscriptRecord): Buffer {
	return Buffer.from(`${serializeRecord(record)}\n`, "utf8");
}

async function resolveAt(run: readonly ByteLine[], index: number, counts: Counts): Promise<Resolved> {
	const line = run[index];
	if (!line) return { out: [], evidence: [], next: index + 1 };
	const joined = await rejoin(
		run.map((item) => item.text),
		index,
	);
	if (joined) {
		counts.rejoined++;
		return {
			out: [encoded(joined.record)],
			evidence: [
				{
					offset: line.offset,
					bytes: span(run.slice(index, joined.next)),
					reason: "rejoined",
					owner: recordOwner(joined.record),
				},
			],
			next: joined.next,
		};
	}
	const glued = await separate(run, index, counts);
	if (glued) return glued;
	if (line.text.trim().length > 0) {
		counts.unrecoverable++;
		counts.firstUnrecoverableLine ??= line.number;
	}
	return { out: [verbatim(line)], evidence: [], next: index + 1 };
}

function recordStarts(raw: Buffer): number[] {
	const starts: number[] = [];
	for (let at = raw.indexOf(RECORD_START_BYTES); at !== -1; at = raw.indexOf(RECORD_START_BYTES, at + 1))
		starts.push(at);
	return starts;
}

function verified(text: string): CanonicalTranscriptRecord | null {
	const record = parseCanonicalRecord(text);
	return record && isVerifiedCanonicalRecord(record) ? record : null;
}

async function separate(run: readonly ByteLine[], index: number, counts: Counts): Promise<Resolved | null> {
	const line = run[index];
	if (!line) return null;
	const starts = recordStarts(line.raw);
	const first = starts[0];
	if (first === undefined || (first === 0 && starts.length === 1)) return null;
	const bounds = first > 0 ? [0, ...starts] : starts;
	const out: Buffer[] = [];
	const evidence: EvidenceEntry[] = [];
	let separated = 0;
	let rejoined = 0;
	let fragments = 0;
	let next = index + 1;
	for (const [position, start] of bounds.entries()) {
		const last = position === bounds.length - 1;
		const bytes = line.raw.subarray(start, bounds[position + 1] ?? line.raw.length);
		const kept = last ? Buffer.concat([bytes, line.terminator]) : bytes;
		const decoded = decoder.decode(bytes);
		const text = last && decoded.endsWith("\r") ? decoded.slice(0, -1) : decoded;
		const offset = line.offset + start;
		const record = verified(text);
		if (record) {
			separated++;
			out.push(last ? kept : Buffer.concat([bytes, NEWLINE]));
			evidence.push({ offset, bytes: kept, reason: "separated", owner: recordOwner(record) });
			continue;
		}
		const joined = last ? await rejoin([text, ...run.slice(index + 1).map((item) => item.text)], 0) : null;
		if (joined) {
			rejoined++;
			next = index + joined.next;
			out.push(encoded(joined.record));
			evidence.push({
				offset,
				bytes: Buffer.concat([kept, span(run.slice(index + 1, next))]),
				reason: "rejoined",
				owner: recordOwner(joined.record),
			});
			continue;
		}
		if (!(text.startsWith(RECORD_START) || RECORD_START.startsWith(text))) return null;
		fragments++;
		evidence.push({ offset, bytes: kept, reason: "fragment", owner: transcriptLineOwner(bytes) });
	}
	if (separated + rejoined === 0) return null;
	counts.separated += separated;
	counts.rejoined += rejoined;
	counts.preservedFragments += fragments;
	return { out, evidence, next };
}

async function rejoin(lines: readonly string[], from: number): Promise<Rejoined | null> {
	if (!(lines[from] ?? "").startsWith(RECORD_START)) return null;
	const last = Math.min(lines.length, from + MAX_PIECES);
	for (let end = from + 2; end <= last; end++) {
		if (!(lines[end - 1] ?? "").trimEnd().endsWith("}")) continue;
		const record = await restore(lines.slice(from, end));
		if (record) return { record, next: end };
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
