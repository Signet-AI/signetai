import type { TranscriptTurn } from "./jsonl";
import { LABEL } from "./turn-parts";

const LABELED_LINE = /\n(?=(?:user|human|assistant)[^\S\r\n]*:)/gi;

export function splitTranscriptText(text: string): TranscriptTurn[] {
	const turns: TranscriptTurn[] = [];
	let start = 0;
	const push = (end: number) => {
		const role = text.startsWith(LABEL.user, start)
			? "user"
			: text.startsWith(LABEL.assistant, start)
				? "assistant"
				: "unknown";
		turns.push({ role, content: text.slice(start + LABEL[role].length, end) });
	};
	for (const { index } of text.matchAll(LABELED_LINE)) {
		push(index);
		start = index + 1;
	}
	if (text) push(text.length);
	return turns;
}
