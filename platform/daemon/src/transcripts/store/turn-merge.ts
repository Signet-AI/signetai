import { transcriptTextToTurns } from "./jsonl";
import { withoutLineBreaks } from "./normalization";

const TURN_LABELS = { user: "User: ", assistant: "Assistant: ", unknown: "" } as const;

interface ComparableTurn {
	readonly role: string;
	readonly text: string;
	readonly source: string;
}

function comparableTurns(transcript: string, joinReplies: boolean): readonly ComparableTurn[] {
	const turns: { role: string; text: string; source: string }[] = [];
	for (const { role, content } of transcriptTextToTurns(transcript)) {
		const text = content.trim();
		const source = `${TURN_LABELS[role]}${content}`;
		const last = turns.at(-1);
		if (joinReplies && role === "assistant" && last?.role === role) {
			last.text += `\n${text}`;
			last.source += `\n${source}`;
		} else turns.push({ role, text, source });
	}
	return turns;
}

function withRetainedTurns(incoming: string, existing: string, joinReplies: boolean): string | undefined {
	const retained = comparableTurns(existing, joinReplies);
	const retainedTexts = retained.map(({ text }) => withoutLineBreaks(text));
	let found = 0;
	const turns = comparableTurns(incoming, joinReplies).map((turn) => {
		const kept = retained[found];
		if (kept?.role !== turn.role || retainedTexts[found] !== withoutLineBreaks(turn.text)) return turn.source;
		found++;
		return kept.text !== turn.text && kept.text.includes("\n") ? kept.source : turn.source;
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
	const unique = retained.flatMap((key, index) => {
		const matches = addedAt.get(key);
		const match = matches?.[0];
		if (match === undefined || matches?.length !== 1 || retainedAt.get(key)?.length !== 1) return [];
		const follows = index > 0 && match > 0 && retained[index - 1] === added[match - 1];
		const leads = index + 1 < retained.length && match + 1 < added.length && retained[index + 1] === added[match + 1];
		return follows || leads ? [[index, match] as const] : [];
	});
	const matched = new Map(longestIncreasing(unique));
	const taken = new Set(matched.values());
	const extend = (index: number, step: 1 | -1): void => {
		const neighbor = matched.get(index - step);
		if (neighbor === undefined || matched.has(index)) return;
		const match = neighbor + step;
		if (taken.has(match) || match < 0 || match >= added.length || retained[index] !== added[match]) return;
		matched.set(index, match);
		taken.add(match);
	};
	for (let index = 1; index < retained.length; index++) extend(index, 1);
	for (let index = retained.length - 2; index >= 0; index--) extend(index, -1);
	return matched;
}

function combinedTurns(existing: string, incoming: string): string {
	const retained = comparableTurns(existing, false);
	const added = comparableTurns(incoming, false);
	const keyOf = ({ role, text }: ComparableTurn): string => `${role}:${withoutLineBreaks(text)}`;
	const matched = matchingTurns(retained.map(keyOf), added.map(keyOf));
	const merged: string[] = [];
	let cursor = 0;
	for (const [index, turn] of retained.entries()) {
		const match = matched.get(index);
		if (match !== undefined) {
			for (const { source } of added.slice(cursor, match)) merged.push(source);
			cursor = match + 1;
		}
		merged.push(turn.source);
	}
	for (const { source } of added.slice(cursor)) merged.push(source);
	return merged.join("\n");
}

export function mergeTranscriptContent(existing: string, incoming: string): string {
	if (existing.length === 0) return incoming;
	if (incoming.length === 0 || existing === incoming || existing.includes(incoming)) return existing;
	if (incoming.includes(existing)) return incoming;
	const extended = withRetainedTurns(incoming, existing, false) ?? withRetainedTurns(incoming, existing, true);
	if (extended !== undefined) return extended;
	return withRetainedTurns(existing, incoming, false) === undefined ? combinedTurns(existing, incoming) : existing;
}
