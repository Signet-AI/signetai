import { createHash } from "node:crypto";
import type { TranscriptTurn } from "./jsonl";

export const PART_BYTES = 64 * 1024;
export const BATCH_BYTES = 16 * PART_BYTES;
export const LIVE_BYTES = 7 * PART_BYTES;
export const LABEL = { user: "User: ", assistant: "Assistant: ", unknown: "" } as const;

export function turnDigest({ role, content }: TranscriptTurn): string {
	return createHash("sha256").update(role).update("\0").update(content).digest("hex");
}

export function fragmentTurn(text: Buffer): string[] {
	const parts: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + PART_BYTES, text.length);
		if (end < text.length) {
			while (((text[end] ?? 0) & 0xc0) === 0x80) end--;
			for (let word = end - 1; word >= start + PART_BYTES / 2; word--) {
				if (text[word] === 10 || text[word] === 32) {
					end = word + 1;
					break;
				}
			}
		}
		parts.push(text.toString("utf8", start, end));
		start = end;
	}
	return parts;
}

export function encodeTurn(turn: TranscriptTurn) {
	const text = Buffer.from(`\n${LABEL[turn.role]}${turn.content}`);
	return { digest: turnDigest(turn), bytes: text.length, role: turn.role, parts: fragmentTurn(text) };
}

export type EncodedTurn = ReturnType<typeof encodeTurn>;
