import { createHash } from "node:crypto";
import type { TranscriptTurn, TurnRebuild } from "./jsonl";
import { type LaterTurn, laterTurnsInSnapshot, matchTurnsInOrder } from "./later-turns";
import { mergeTranscriptContent } from "./turn-merge";
import {
	encodeTurn,
	LABEL,
	liveTurnAction,
	type LiveTurnTail,
	normalizeTurn,
	partBatches,
	turnDigest,
	turnParts,
} from "./turn-parts";
import { positionsBetween } from "./turn-positions";
import { splitTranscriptText } from "./turn-split";
import type { Batch, Plan, ReadPart, StoredPart, TurnKey } from "./turn-rows";

const LIMIT = 256 * 1024 * 1024;

export function snapshotTurns(text: string): TranscriptTurn[] {
	if (Buffer.byteLength(text) > LIMIT) throw new RangeError("Transcript exceeds conversation limit");
	return splitTranscriptText(text);
}

type TurnIdentities = {
	readonly keyIds: readonly string[];
	readonly turnIds: readonly string[];
	readonly times: ReadonlyMap<number, string>;
};

function isCanonicalPrefix(keys: readonly TurnKey[], turns: readonly TranscriptTurn[], snapshot: string) {
	if (keys.length > turns.length) return false;
	const identical = keys.length === turns.length;
	let offset = 0;
	for (const [i, key] of keys.entries()) {
		const turn = turns[i];
		if (!turn || key.digest !== turnDigest(turn)) return false;
		if (i > 0 && snapshot[offset++] !== "\n") return false;
		if (!snapshot.startsWith(LABEL[turn.role], offset)) return false;
		offset += LABEL[turn.role].length;
		if (!snapshot.startsWith(turn.content, offset)) return false;
		offset += turn.content.length;
	}
	if (identical) return offset === snapshot.length;
	return !keys.length || (snapshot[offset] === "\n" && turns.every(({ content }) => content.length > 0));
}

function batchParts<T>(parts: Iterable<T>, sizeOf: (part: T) => number): T[][] {
	return [...partBatches(parts, sizeOf)];
}

function* retiredParts(
	parts: readonly StoredPart[],
	keys: readonly TurnKey[],
	matches: ReadonlyMap<number, number>,
	prefix: number,
	suffix: number,
) {
	const kept = new Set(matches.values());
	let i = prefix;
	for (const part of parts) {
		let key = keys[i];
		while (key && Buffer.compare(key.position, part.position) < 0) key = keys[++i];
		if (i >= keys.length - suffix) break;
		if (key && !kept.has(i) && Buffer.compare(key.position, part.position) === 0) yield part;
	}
}

export function planTurnSnapshot(
	keys: readonly TurnKey[],
	storedBytes: number,
	snapshot: string,
	stored?: { text: string | null; parts: readonly StoredPart[] },
	exactTurns?: readonly TranscriptTurn[],
): Plan | "read-text" {
	const incoming = exactTurns ?? snapshotTurns(snapshot);
	if (isCanonicalPrefix(keys, incoming, snapshot)) return planTurns(keys, storedBytes, incoming, true);
	if (!stored) return "read-text";
	const merged = exactTurns || stored.text === null ? snapshot : mergeTranscriptContent(stored.text, snapshot);
	if (!exactTurns && merged === stored.text) return { count: keys.length, bytes: storedBytes, batches: [], change: "" };
	return planTurns(keys, storedBytes, merged === snapshot ? incoming : snapshotTurns(merged), false, stored.parts);
}

export function planTurnReplacement(
	keys: readonly TurnKey[],
	storedBytes: number,
	snapshot: string,
	parts: readonly ReadPart[],
	later: readonly LaterTurn[],
	capturedAt: string,
): Plan {
	const incoming = snapshotTurns(snapshot);
	const heads = parts.filter(({ part }) => part === 0);
	if (heads.length !== keys.length) throw new Error("Transcript keys do not match their parts");
	const turnIds = incoming.map(turnDigest);
	const before: string[] = [];
	const laterDigests: string[] = [];
	const keyIds = keys.map(({ digest }, i) => {
		const time = heads[i]?.capturedAt ?? null;
		if (time !== null && time > capturedAt) return `later:${laterDigests.push(digest) - 1}`;
		if (time !== capturedAt) before.push(digest);
		return digest;
	});
	if (laterDigests.length !== later.length) throw new Error("Later turns do not match their keys");
	const { contained } = laterTurnsInSnapshot(
		before,
		incoming.map((turn, i) => ({ id: turnIds[i] ?? "", turn })),
		later,
	);
	const times = new Map<number, string>();
	const turns: TranscriptTurn[] = [...incoming];
	for (const [i, { role, content, capturedAt: time }] of later.entries()) {
		const inSnapshot = contained.get(i);
		if (inSnapshot === undefined) {
			times.set(turns.push({ role, content }) - 1, time);
			turnIds.push(`later:${i}`);
		} else if (turnIds[inSnapshot] === laterDigests[i]) {
			times.set(inSnapshot, time);
			turnIds[inSnapshot] = `later:${i}`;
		}
	}
	return planTurns(keys, storedBytes, turns, false, parts, { keyIds, turnIds, times });
}

function planTurns(
	keys: readonly TurnKey[],
	storedBytes: number,
	turns: readonly TranscriptTurn[],
	append: boolean,
	parts: readonly StoredPart[] = [],
	{ keyIds, turnIds, times }: TurnIdentities = {
		keyIds: append ? [] : keys.map(({ digest }) => digest),
		turnIds: append ? [] : turns.map(turnDigest),
		times: new Map(),
	},
): Plan {
	const same = (left: string | undefined, right: string | undefined) => left !== undefined && left === right;
	let prefix = append ? keys.length : 0;
	if (!append) while (same(keyIds[prefix], turnIds[prefix])) prefix++;
	let suffix = 0;
	while (suffix < Math.min(keys.length, turns.length) - prefix && same(keyIds.at(-1 - suffix), turnIds.at(-1 - suffix)))
		suffix++;
	const matches = matchTurnsInOrder(keyIds, turnIds, prefix, suffix);
	const retire = batchParts(retiredParts(parts, keys, matches, prefix, suffix), (part) => part.bytes);
	const change = createHash("sha256");
	let bytes = append ? storedBytes : 0;
	if (!append) for (const turn of turns) bytes += 1 + LABEL[turn.role].length + Buffer.byteLength(turn.content);
	function* inserts() {
		let previous = keys[prefix - 1]?.position ?? null;
		let oldIndex = prefix;
		for (let i = prefix; i < turns.length - suffix; ) {
			const match = matches.get(i);
			if (match !== undefined) {
				previous = keys[match]?.position ?? null;
				oldIndex = match + 1;
				i++;
				continue;
			}
			let end = i + 1;
			while (end < turns.length - suffix && !matches.has(end)) end++;
			const positions = positionsBetween(previous, keys[oldIndex]?.position ?? null, end - i);
			for (const position of positions) {
				const time = times.get(i);
				const turn = turns[i++];
				if (!turn) throw new Error("Missing planned turn");
				const encoded = encodeTurn(turn);
				if (append) bytes += encoded.bytes;
				change.update(encoded.digest);
				for (const part of turnParts(encoded, position))
					yield time === undefined ? part : { ...part, capturedAt: time };
			}
			previous = positions.at(-1) ?? previous;
		}
	}
	const batches: Batch[] = retire.map((parts) => ({ retire: parts, insert: [] }));
	for (const insert of batchParts(inserts(), (row) => Buffer.byteLength(row.content)))
		batches.push({ retire: [], insert });
	if (turns.length && (!append || !keys.length)) bytes--;
	if (bytes > LIMIT) throw new RangeError("Merged transcript exceeds conversation limit");
	return {
		count: turns.length,
		bytes,
		batches,
		change: change.update(String(retire.reduce((n, rows) => n + rows.length, 0))).digest("hex"),
	};
}

export type StagedLiveTail = LiveTurnTail & { position: Uint8Array; parts: readonly StoredPart[] };

export function planLiveTurnBatch(
	storedCount: number,
	storedBytes: number,
	raw: readonly TranscriptTurn[],
	tail?: StagedLiveTail,
	exactCapture?: string,
): Plan {
	let previous: LiveTurnTail | undefined = tail;
	let retired: readonly StoredPart[] = [];
	const kept: ReturnType<typeof encodeTurn>[] = [];
	for (const rawTurn of raw) {
		const turn = normalizeTurn(rawTurn);
		const next = encodeTurn(turn);
		const action = liveTurnAction(turn, next.digest, previous, exactCapture);
		if (action === "nothing") continue;
		if (action === "replace") {
			if (kept.length) kept.pop();
			else retired = tail?.parts ?? [];
		}
		kept.push(next);
		previous = { ...turn, digest: next.digest, capturedAt: null };
	}
	const bytes =
		storedBytes +
		kept.reduce((n, next) => n + next.bytes, 0) -
		retired.reduce((n, part) => n + part.bytes, Number(!tail && kept.length > 0));
	if (bytes > LIMIT) throw new RangeError("Live transcript exceeds conversation limit");
	const positions = positionsBetween(tail?.position ?? null, null, kept.length);
	function* inserts() {
		for (const [i, position] of positions.entries()) {
			const turn = kept[i];
			if (!turn) throw new Error("Missing planned live turn");
			yield* turnParts(turn, position);
		}
	}
	const batches: Batch[] = batchParts(retired, ({ bytes }) => bytes).map((retire) => ({ retire, insert: [] }));
	for (const insert of batchParts(inserts(), (row) => Buffer.byteLength(row.content)))
		batches.push({ retire: [], insert });
	return {
		count: storedCount + kept.length - Number(retired.length > 0),
		bytes,
		batches,
		change: kept.map(({ digest }) => digest).join(""),
	};
}

export function planTurnRebuild(
	keys: readonly TurnKey[],
	storedBytes: number,
	{ from, to }: TurnRebuild,
): Plan | undefined {
	const filled = (turns: readonly TranscriptTurn[]) => turns.map(normalizeTurn).filter(({ content }) => content);
	const before = filled(from).map(turnDigest);
	if (keys.length !== before.length || keys.some(({ digest }, i) => digest !== before[i])) return undefined;
	const turns = filled(to);
	const after = turns.map(turnDigest);
	const gap = after.findIndex((digest, i) => digest !== before[i]);
	const added = after.length - before.length;
	if (added > 0 && before.some((digest, i) => digest !== after[i < gap ? i : i + added])) return undefined;
	return { ...planTurns(keys, storedBytes, turns, false), rebuilt: true };
}
