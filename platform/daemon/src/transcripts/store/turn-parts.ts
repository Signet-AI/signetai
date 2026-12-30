import { createHash } from "node:crypto";
import type { TranscriptTurn } from "./jsonl";

export const PART_BYTES = 64 * 1024;
export const PART_MIN_BYTES = PART_BYTES / 2;
export const BATCH_BYTES = 1024 * 1024;
export const BATCH_ROWS = 24;
export const STAGE_ROWS = 1024;
export const TRANSCRIPT_BYTES = 256 * 1024 * 1024;
export const LIVE_BYTES = Math.floor(BATCH_ROWS / 2) * PART_MIN_BYTES;
export const LABEL = { user: "User: ", assistant: "Assistant: ", unknown: "" } as const;
export const IMPORTED_LABEL = { system: "System: ", tool: "Tool: ", unknown: "" } as const;

export function turnDigest({ role, content }: TranscriptTurn): string {
	return createHash("sha256").update(role).update("\0").update(content).digest("hex");
}

function fragmentTurn(text: Buffer): string[] {
	const parts: string[] = [];
	for (let start = 0; start < text.length; ) {
		let end = Math.min(start + PART_BYTES, text.length);
		if (end < text.length) {
			while (((text[end] ?? 0) & 0xc0) === 0x80) end--;
			for (let word = end - 1; word >= start + PART_MIN_BYTES; word--) {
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

export function turnParts({ role, digest, parts }: ReturnType<typeof encodeTurn>, position: Uint8Array) {
	return parts.map((content, part) => ({ position, part, role, digest, content }));
}

export function* partBatches<T>(parts: Iterable<T>, sizeOf: (part: T) => number): Generator<T[]> {
	let batch: T[] = [];
	let bytes = 0;
	for (const part of parts) {
		const size = sizeOf(part);
		if (batch.length === STAGE_ROWS || bytes + size > BATCH_BYTES) {
			yield batch;
			batch = [];
			bytes = 0;
		}
		batch.push(part);
		bytes += size;
	}
	if (batch.length) yield batch;
}

export type TurnPart = ReturnType<typeof turnParts>[number] & { readonly capturedAt?: string };

export function normalizeTurn({ role, content }: TranscriptTurn): TranscriptTurn {
	return { role, content: content.replace(/\r\n?/g, "\n").replace(/\n+$/, "") };
}

export function comparableLines(content: string): string {
	return content.replace(/\r\n?/g, "\n").trimEnd();
}

export type LiveTurnTail = {
	role: TranscriptTurn["role"];
	digest: string;
	capturedAt: string | null;
	content?: string;
};

export function liveTurnAction(
	turn: TranscriptTurn,
	digest: string,
	tail: LiveTurnTail | undefined,
	exactCapture?: string,
): "nothing" | "replace" | "append" {
	if (!turn.content) return "nothing";
	if (tail?.role !== turn.role) return "append";
	if (tail.digest === digest)
		return exactCapture === undefined || exactCapture === tail.capturedAt ? "nothing" : "append";
	if (exactCapture !== undefined || turn.role !== "assistant" || tail.content === undefined) return "append";
	const stored = comparableLines(tail.content);
	const next = comparableLines(turn.content);
	if (stored === next || stored.startsWith(`${next}\n`)) return "nothing";
	return next.startsWith(`${stored}\n`) ? "replace" : "append";
}
