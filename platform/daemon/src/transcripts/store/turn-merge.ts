import { transcriptTextToTurns } from "./jsonl";
import { withoutLineBreaks } from "./normalization";

const TURN_LABELS = { user: "User: ", assistant: "Assistant: ", unknown: "" } as const;
const LINE_WITH_TEXT = /\n(?=[^\n]*\S)/;

interface ComparableTurn {
	readonly role: string;
	readonly text: string;
	readonly flat: string;
	readonly source: string;
}

function comparableTurns(transcript: string, joinReplies: boolean): readonly ComparableTurn[] {
	const turns: { role: string; text: string; source: string }[] = [];
	for (const { role, content } of transcriptTextToTurns(transcript)) {
		if (role === "unknown") {
			for (const line of content.split(LINE_WITH_TEXT)) turns.push({ role, text: line.trim(), source: line });
			continue;
		}
		const text = content.trim();
		const source = `${TURN_LABELS[role]}${content}`;
		const last = turns.at(-1);
		if (joinReplies && role === "assistant" && last?.role === role) {
			last.text += `\n${text}`;
			last.source += `\n${source}`;
		} else turns.push({ role, text, source });
	}
	return turns.map((turn) => ({ ...turn, flat: withoutLineBreaks(turn.text) }));
}

function covers(stored: ComparableTurn, incoming: ComparableTurn): boolean {
	if (stored.role !== incoming.role) return false;
	if (stored.text === incoming.text) return true;
	return stored.text.includes("\n") && stored.flat === incoming.flat;
}

function coversEveryTurn(existing: string, incoming: string, joinReplies: boolean): boolean {
	const added = comparableTurns(incoming, joinReplies);
	let found = 0;
	for (const turn of comparableTurns(existing, joinReplies)) {
		const wanted = added[found];
		if (wanted && covers(turn, wanted)) found++;
	}
	return added.length > 0 && found === added.length;
}

function withRetainedTurns(incoming: string, existing: string, joinReplies: boolean): string | undefined {
	const retained = comparableTurns(existing, joinReplies);
	let found = 0;
	const turns = comparableTurns(incoming, joinReplies).map((turn) => {
		const kept = retained[found];
		if (kept?.role !== turn.role || kept.flat !== turn.flat) return turn.source;
		found++;
		return kept.text !== turn.text && covers(kept, turn) ? kept.source : turn.source;
	});
	return retained.length > 0 && found === retained.length ? turns.join("\n") : undefined;
}

function positionsByKey(keys: readonly string[]): ReadonlyMap<string, readonly number[]> {
	const positions = new Map<string, number[]>();
	for (const [index, key] of keys.entries()) {
		const known = positions.get(key);
		if (known) known.push(index);
		else positions.set(key, [index]);
	}
	return positions;
}

function longestIncreasing(pairs: readonly (readonly [number, number])[]): readonly (readonly [number, number])[] {
	const tails: number[] = [];
	const previous: number[] = [];
	for (const [index, [, value]] of pairs.entries()) {
		let low = 0;
		let high = tails.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if ((pairs[tails[middle] ?? 0]?.[1] ?? 0) < value) low = middle + 1;
			else high = middle;
		}
		previous[index] = low > 0 ? (tails[low - 1] ?? -1) : -1;
		tails[low] = index;
	}
	const chain: (readonly [number, number])[] = [];
	for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index] ?? -1) {
		const pair = pairs[index];
		if (pair) chain.push(pair);
	}
	return chain.reverse();
}

function matchingTurns(retained: readonly string[], added: readonly string[]): ReadonlyMap<number, number> {
	const retainedAt = positionsByKey(retained);
	const addedAt = positionsByKey(added);
	const kept = retained.flatMap((key, index) => (addedAt.has(key) ? [index] : []));
	const found = added.flatMap((key, index) => (retainedAt.has(key) ? [index] : []));
	const foundAt = new Map(found.map((position, index) => [position, index]));
	const keptKey = (index: number): string | undefined => retained[kept[index] ?? -1];
	const foundKey = (match: number): string | undefined => added[found[match] ?? -1];
	const adjoins = (index: number, match: number, step: 1 | -1): boolean => {
		if (step === -1 && index === 0 && match === 0) return kept[0] === 0 || found[0] === 0;
		const key = keptKey(index + step);
		if (key === undefined || key !== foundKey(match + step)) return false;
		const gap = Math.abs((kept[index + step] ?? 0) - (kept[index] ?? 0));
		return gap === 1 || Math.abs((found[match + step] ?? 0) - (found[match] ?? 0)) === 1;
	};
	const unique = kept.flatMap((position, index) => {
		const key = retained[position] ?? "";
		const positions = addedAt.get(key);
		const match = foundAt.get(positions?.[0] ?? -1);
		if (match === undefined || positions?.length !== 1 || retainedAt.get(key)?.length !== 1) return [];
		return adjoins(index, match, -1) || adjoins(index, match, 1) ? [[index, match] as const] : [];
	});
	const matched = new Map(longestIncreasing(unique));
	const taken = new Set(matched.values());
	const extend = (index: number, step: 1 | -1): void => {
		const neighbor = matched.get(index - step);
		if (neighbor === undefined || matched.has(index)) return;
		const match = neighbor + step;
		if (taken.has(match) || !adjoins(index - step, neighbor, step)) return;
		matched.set(index, match);
		taken.add(match);
	};
	for (let index = 1; index < kept.length; index++) extend(index, 1);
	for (let index = kept.length - 2; index >= 0; index--) extend(index, -1);
	return new Map([...matched].map(([index, match]) => [kept[index] ?? -1, found[match] ?? -1]));
}

function interleavedTurns(retained: readonly ComparableTurn[], added: readonly ComparableTurn[]): readonly string[] {
	const keyOf = ({ role, flat }: ComparableTurn): string => `${role}:${flat}`;
	const matched = matchingTurns(retained.map(keyOf), added.map(keyOf));
	const merged: string[] = [];
	let cursor = 0;
	for (const [index, turn] of retained.entries()) {
		const match = matched.get(index);
		const same = match === undefined ? undefined : added[match];
		if (match !== undefined) {
			for (const { source } of added.slice(cursor, match)) merged.push(source);
			cursor = match + 1;
		}
		merged.push(same && !covers(turn, same) ? same.source : turn.source);
	}
	for (const { source } of added.slice(cursor)) merged.push(source);
	return merged;
}

function combinedTurns(existing: string, incoming: string): string {
	const retained = comparableTurns(existing, false);
	const added = comparableTurns(incoming, false);
	const unlabeled = ({ role }: ComparableTurn): boolean => role === "unknown";
	const labeled = ({ role }: ComparableTurn): boolean => role !== "unknown";
	return [
		...interleavedTurns(retained.filter(unlabeled), added.filter(unlabeled)),
		...interleavedTurns(retained.filter(labeled), added.filter(labeled)),
	].join("\n");
}

function withoutTrailingBreaks(text: string): string {
	let end = text.length;
	while (text[end - 1] === "\n") end--;
	return text.slice(0, end);
}

function containsLines(text: string, lines: string): boolean {
	const endsLine = (end: number): boolean => end === text.length || text[end] === "\n";
	if (text.startsWith(lines) && endsLine(lines.length)) return true;
	const wanted = `\n${lines}`;
	for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1))
		if (endsLine(at + wanted.length)) return true;
	return false;
}

export function mergeTranscriptContent(existing: string, incoming: string): string {
	if (existing.length === 0) return incoming;
	const lines = withoutTrailingBreaks(incoming);
	if (lines.length === 0 || containsLines(existing, lines)) return existing;
	if (containsLines(incoming, existing)) return incoming;
	if (coversEveryTurn(existing, incoming, false) || coversEveryTurn(existing, incoming, true)) return existing;
	const extended = withRetainedTurns(incoming, existing, false) ?? withRetainedTurns(incoming, existing, true);
	if (extended !== undefined) return extended;
	return combinedTurns(existing, incoming);
}
