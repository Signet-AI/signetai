import type { TranscriptTurn } from "./jsonl";

export type WaitingTurns = { readonly id: string; readonly turns: readonly TranscriptTurn[] };
export type LaterTurn = TranscriptTurn & { readonly capturedAt: string };

function longestCommonOrder(pairs: Iterable<readonly [left: number, right: number]>): Map<number, number> {
	const tails: { left: number; right: number; previous?: (typeof tails)[number] }[] = [];
	for (const [left, right] of pairs) {
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const mid = (low + high) >> 1;
			if ((tails[mid]?.right ?? -1) < right) low = mid + 1;
			else high = mid;
		}
		tails[low] = { left, right, previous: tails[low - 1] };
	}
	const matches = new Map<number, number>();
	for (let item = tails.at(-1); item; item = item.previous) matches.set(item.right, item.left);
	return matches;
}

function positionsOf(ids: readonly string[], start: number, end: number): Map<string, number[]> {
	const positions = new Map<string, number[]>();
	for (let i = start; i < end; i++) {
		const id = ids[i] ?? "";
		const known = positions.get(id);
		if (known) known.push(i);
		else positions.set(id, [i]);
	}
	return positions;
}

export function matchTurnsInOrder(
	left: readonly string[],
	right: readonly string[],
	start: number,
	suffix: number,
): Map<number, number> {
	if (start >= Math.min(left.length, right.length) - suffix) return new Map();
	const positions = positionsOf(right, start, right.length - suffix);
	const used = new Map<string, number>();
	function* pairs() {
		for (let i = start; i < left.length - suffix; i++) {
			const id = left[i] ?? "";
			const occurrence = used.get(id) ?? 0;
			const j = positions.get(id)?.[occurrence];
			if (j === undefined) continue;
			used.set(id, occurrence + 1);
			yield [i, j] as const;
		}
	}
	return longestCommonOrder(pairs());
}

function spokenText({ role, content }: TranscriptTurn): string {
	return `${role}\0${content.replace(/\s+/g, " ").trim()}`;
}

export function laterTurnsInSnapshot(
	before: readonly string[],
	snapshot: readonly { readonly id: string; readonly turn: TranscriptTurn }[],
	later: readonly TranscriptTurn[],
): { readonly contained: ReadonlyMap<number, number>; readonly explained: ReadonlyMap<number, number> } {
	const ids = snapshot.map(({ id }) => id);
	const shortest = Math.min(before.length, ids.length);
	let prefix = 0;
	while (prefix < shortest && before[prefix] === ids[prefix]) prefix++;
	let suffix = 0;
	while (suffix < shortest - prefix && before.at(-1 - suffix) === ids.at(-1 - suffix)) suffix++;
	const explained = matchTurnsInOrder(before, ids, prefix, suffix);
	for (let i = 0; i < prefix; i++) explained.set(i, i);
	for (let i = 1; i <= suffix; i++) explained.set(ids.length - i, before.length - i);
	const wanted = later.map(spokenText);
	const positions = new Map(wanted.map((text) => [text, [] as number[]]));
	for (let i = ids.length - suffix - 1; i >= prefix; i--) {
		const turn = snapshot[i]?.turn;
		if (turn && !explained.has(i)) positions.get(spokenText(turn))?.push(i);
	}
	function* pairs() {
		for (const [i, text] of wanted.entries()) for (const j of positions.get(text) ?? []) yield [i, j] as const;
	}
	const contained = new Map(
		[...longestCommonOrder(pairs())].map(([inSnapshot, inLater]) => [inLater, inSnapshot] as const),
	);
	return { contained, explained };
}
