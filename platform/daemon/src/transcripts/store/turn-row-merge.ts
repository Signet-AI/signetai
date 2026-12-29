import { createHash } from "node:crypto";
import { type TranscriptTurn, transcriptTextToTurns } from "./jsonl";
import { mergeTranscriptContent } from "./turn-merge";
import { encodeTurn, LABEL, PART_BYTES, turnDigest } from "./turn-parts";
import { positionsBetween } from "./turn-positions";
import type { Batch, Insert, PartKey, Plan, TurnKey } from "./turn-rows";

const LIMIT = 256 * 1024 * 1024;

export function snapshotTurns(text: string): TranscriptTurn[] {
	if (Buffer.byteLength(text) > LIMIT) throw new RangeError("Transcript exceeds conversation limit");
	return transcriptTextToTurns(text).map(({ role, content }) => ({ role, content: content.replace(/\n+$/, "") }));
}

function patience(a: readonly string[], b: readonly string[]): Map<number, number> {
	const occurrences = (digests: readonly string[]) => {
		const map = new Map<string, number[]>();
		for (const [i, digest] of digests.entries()) {
			const indexes = map.get(digest);
			if (indexes) indexes.push(i);
			else map.set(digest, [i]);
		}
		return map;
	};
	const left = occurrences(a);
	const right = occurrences(b);
	const order = new Map<number, number>();
	for (const [digest, old] of left) {
		const next = right.get(digest);
		if (!next) continue;
		for (const [n, i] of old.entries()) {
			const j = next[n];
			if (j !== undefined) order.set(i, j);
		}
	}
	const tails: { i: number; j: number }[] = [];
	const previous = new Map<number, { i: number; j: number } | undefined>();
	for (let i = 0; i < a.length; i++) {
		const j = order.get(i);
		if (j === undefined) continue;
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if ((tails[mid]?.j ?? -1) < j) low = mid + 1;
			else high = mid;
		}
		previous.set(i, tails[low - 1]);
		tails[low] = { i, j };
	}
	const matches = new Map<number, number>();
	for (let item = tails.at(-1); item; item = previous.get(item.i)) matches.set(item.j, item.i);
	return matches;
}

export function planTurnSnapshot(
	keys: readonly TurnKey[],
	storedBytes: number,
	snapshot: string,
	stored?: { text: string; parts: readonly PartKey[] },
): Plan | "read-text" {
	const incoming = snapshotTurns(snapshot);
	const inKeys = incoming.map(turnDigest);
	const append = keys.length <= incoming.length && keys.every((key, i) => key.digest === inKeys[i]);
	if (!append && !stored) return "read-text";
	const turns = append ? incoming : snapshotTurns(mergeTranscriptContent(stored?.text ?? "", snapshot));
	const digests = append ? inKeys : turns.map(turnDigest);
	const prior = keys.map(({ digest }) => digest);
	let prefix = append ? keys.length : 0;
	if (!append) while (prefix < Math.min(prior.length, digests.length) && prior[prefix] === digests[prefix]) prefix++;
	let suffix = 0;
	while (suffix < Math.min(prior.length, digests.length) - prefix && prior.at(-1 - suffix) === digests.at(-1 - suffix))
		suffix++;
	const matches = patience(prior.slice(prefix, prior.length - suffix), digests.slice(prefix, digests.length - suffix));
	const kept = new Set(Array.from(matches.values(), (i) => i + prefix));
	const retireAt = new Set(
		prior.slice(prefix, prior.length - suffix).flatMap((_, i) => {
			const key = keys[prefix + i];
			return key && !kept.has(prefix + i) ? [Buffer.from(key.position).toString("hex")] : [];
		}),
	);
	const batches: Batch[] = [];
	const limits = 16;
	const retire = stored?.parts.filter(({ position }) => retireAt.has(Buffer.from(position).toString("hex"))) ?? [];
	for (let start = 0; start < retire.length; start += limits)
		batches.push({ retire: retire.slice(start, start + limits), insert: [] });
	let rows: Insert[] = [];
	const change = createHash("sha256");
	let previous = keys[prefix - 1]?.position ?? null;
	let oldIndex = prefix;
	let bytes = append ? storedBytes : 0;
	if (!append) for (const turn of turns) bytes += 1 + LABEL[turn.role].length + Buffer.byteLength(turn.content);
	for (let i = prefix; i < turns.length - suffix; ) {
		const match = matches.get(i - prefix);
		if (match !== undefined) {
			previous = keys[prefix + match]?.position ?? null;
			oldIndex = prefix + match + 1;
			i++;
			continue;
		}
		let end = i + 1;
		while (end < turns.length - suffix && !matches.has(end - prefix)) end++;
		const upper = keys[oldIndex]?.position ?? null;
		const positions = positionsBetween(previous, upper, end - i);
		for (const position of positions) {
			const turn = turns[i++];
			if (!turn) throw new Error("Missing planned turn");
			const encoded = encodeTurn(turn);
			if (append) bytes += encoded.bytes;
			change.update(encoded.digest);
			for (const [part, content] of encoded.parts.entries()) {
				rows.push({ position, part, content, role: encoded.role, digest: encoded.digest });
				if (rows.length === limits) {
					batches.push({ retire: [], insert: rows });
					rows = [];
				}
			}
		}
		previous = positions.at(-1) ?? previous;
	}
	if (rows.length) batches.push({ retire: [], insert: rows });
	if (turns.length && (!append || !keys.length)) bytes--;
	if (bytes > LIMIT) throw new RangeError("Merged transcript exceeds conversation limit");
	return { count: turns.length, bytes, batches, change: change.update(String(retire.length)).digest("hex") };
}

export function planLargeLiveTurn(
	keys: readonly TurnKey[],
	storedBytes: number,
	turn: TranscriptTurn,
	tail?: { text: string; parts: readonly PartKey[] },
): Plan {
	const next = encodeTurn(turn);
	const last = keys.at(-1);
	const old = tail?.text.slice(LABEL[turn.role].length);
	if (last?.digest === next.digest || (turn.role === "assistant" && old?.startsWith(`${turn.content}\n`)))
		return { count: keys.length, bytes: storedBytes, batches: [], change: next.digest };
	const replaces = turn.role === "assistant" && old !== undefined && turn.content.startsWith(`${old}\n`);
	const [position] = positionsBetween(last?.position ?? null, null, 1);
	if (!position) throw new Error("Missing append position");
	const batches: Batch[] = [];
	if (replaces && tail)
		for (let i = 0; i < tail.parts.length; i += 16) batches.push({ retire: tail.parts.slice(i, i + 16), insert: [] });
	const insert = next.parts.map((content, part) => ({ position, part, content, role: next.role, digest: next.digest }));
	for (let i = 0; i < insert.length; i += 16) batches.push({ retire: [], insert: insert.slice(i, i + 16) });
	const bytes = storedBytes + next.bytes - (replaces && tail ? Buffer.byteLength(tail.text) + 1 : Number(!last));
	if (bytes > LIMIT || next.parts.some((part) => Buffer.byteLength(part) > PART_BYTES))
		throw new RangeError("Live transcript exceeds conversation limit");
	return { count: keys.length + Number(!replaces), bytes, batches, change: next.digest };
}
