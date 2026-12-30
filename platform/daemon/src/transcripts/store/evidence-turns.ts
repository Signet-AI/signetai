import { attempt, stripInternalMemoryContext } from "@signet/core";
import { transcriptTextToTurns, turnContentDigest, type TranscriptTurn } from "./jsonl";
import { codexTranscriptLine, normalizeJsonConversationRecord } from "./normalization";

export interface EvidenceTurn {
	readonly role: string;
	readonly content: string;
	readonly timestamp?: number;
	readonly otherDigest?: string | null;
}

export function isTranscriptRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordEvidenceTurns(
	record: Record<string, unknown>,
	harness: string,
	toolOutput = false,
): readonly EvidenceTurn[] {
	const stamp = "timestamp" in record ? record.timestamp : record.captured_at;
	const timestamp = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN;
	const stamped = Number.isFinite(timestamp) ? { timestamp } : {};
	const codex = harness.trim().toLowerCase() === "codex" ? codexTranscriptLine(record) : null;
	const turnsOf = (line: string): readonly TranscriptTurn[] =>
		transcriptTextToTurns(
			stripInternalMemoryContext((codex && stripInternalMemoryContext(codex)) || stripInternalMemoryContext(line)),
		);
	const line = normalizeJsonConversationRecord(record, toolOutput);
	const otherLine = normalizeJsonConversationRecord(record, !toolOutput);
	const turns = turnsOf(line);
	if (codex || line === otherLine) return turns.map((turn) => ({ ...turn, ...stamped }));
	const [other] = turnsOf(otherLine);
	const [turn] = turns;
	const role = turn?.role ?? other?.role;
	if (!role) return [];
	const otherDigest = other?.content ? turnContentDigest(other.content) : null;
	return [{ role, content: turn?.content ?? "", ...stamped, otherDigest }];
}

export function evidenceTurns(
	harness: string,
	transcript: string,
	raw?: string,
	toolOutput = false,
): readonly EvidenceTurn[] {
	const records: EvidenceTurn[] = [];
	if (raw) {
		for (const line of raw.split(/\r?\n/)) {
			const value = attempt((): unknown => JSON.parse(line));
			const candidates: readonly unknown[] = Array.isArray(value) ? value : [value];
			for (const record of candidates) {
				if (!isTranscriptRecord(record)) continue;
				for (const turn of recordEvidenceTurns(record, harness, toolOutput)) records.push(turn);
			}
		}
	}
	const turns: readonly EvidenceTurn[] = records.length > 0 ? records : transcriptTextToTurns(transcript);
	return turns.filter((turn) => turn.content.length > 0 || turn.otherDigest !== undefined);
}

export function decodeEvidenceTurns(encoded: string): readonly EvidenceTurn[] {
	const turns: EvidenceTurn[] = [];
	for (let offset = 0; offset < encoded.length; ) {
		const end = encoded.indexOf("\n", offset);
		if (end < 0) throw new Error("Incomplete transcript source evidence turn");
		const value: unknown = JSON.parse(encoded.slice(offset, end));
		offset = end + 1;
		if (Array.isArray(value)) {
			const [role, timestamp, content, digest]: readonly unknown[] = value;
			if (
				typeof role === "string" &&
				(timestamp === null || typeof timestamp === "number") &&
				typeof content === "string" &&
				(digest === undefined || digest === null || typeof digest === "string")
			) {
				if (content || digest !== undefined)
					turns.push({
						role,
						content,
						...(timestamp === null ? {} : { timestamp }),
						...(digest === undefined ? {} : { otherDigest: digest }),
					});
				continue;
			}
		}
		throw new Error("Invalid transcript source evidence turn");
	}
	return turns;
}
