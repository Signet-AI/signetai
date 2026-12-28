import { attempt, stripInternalMemoryContext } from "@signet/core";
import { transcriptTextToTurns, turnContentDigest } from "./jsonl";
import { codexTranscriptLine, normalizeJsonConversationRecord } from "./normalization";

export interface EvidenceTurn {
	readonly role: string;
	readonly content: string;
	readonly timestamp?: number;
	readonly digestWithToolOutput?: string;
}

export function isTranscriptRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function recordEvidenceTurns(
	record: Record<string, unknown>,
	codex: string | null,
	generic: string,
): readonly EvidenceTurn[] {
	const stamp = "timestamp" in record ? record.timestamp : record.captured_at;
	const timestamp = typeof stamp === "string" ? Date.parse(stamp) : typeof stamp === "number" ? stamp : Number.NaN;
	const withToolOutput = codex ? generic : normalizeJsonConversationRecord(record, true);
	const normalized = (codex && stripInternalMemoryContext(codex)) || stripInternalMemoryContext(generic);
	const turns = transcriptTextToTurns(stripInternalMemoryContext(normalized));
	const stamped = Number.isFinite(timestamp) ? { timestamp } : {};
	const [recorded] =
		withToolOutput === generic
			? []
			: transcriptTextToTurns(stripInternalMemoryContext(stripInternalMemoryContext(withToolOutput)));
	if (!recorded) return turns.map((turn) => ({ ...turn, ...stamped }));
	return [
		{
			role: recorded.role,
			content: turns[0]?.content ?? "",
			...stamped,
			digestWithToolOutput: turnContentDigest(recorded.content),
		},
	];
}

export function evidenceTurns(
	harness: string,
	transcript: string,
	raw?: string,
	toolOutput = false,
): readonly EvidenceTurn[] {
	const records: EvidenceTurn[] = [];
	const codex = harness.trim().toLowerCase() === "codex";
	if (raw) {
		for (const line of raw.split(/\r?\n/)) {
			const value = attempt((): unknown => JSON.parse(line));
			const candidates: readonly unknown[] = Array.isArray(value) ? value : [value];
			for (const record of candidates) {
				if (!isTranscriptRecord(record)) continue;
				for (const turn of recordEvidenceTurns(
					record,
					codex ? codexTranscriptLine(record) : null,
					normalizeJsonConversationRecord(record, toolOutput),
				))
					records.push(turn);
			}
		}
	}
	const turns: readonly EvidenceTurn[] = records.length > 0 ? records : transcriptTextToTurns(transcript);
	return turns.filter((turn) => turn.content.length > 0 || turn.digestWithToolOutput !== undefined);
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
				(digest === undefined || typeof digest === "string")
			) {
				if (content || digest)
					turns.push({
						role,
						content,
						...(timestamp === null ? {} : { timestamp }),
						...(digest ? { digestWithToolOutput: digest } : {}),
					});
				continue;
			}
		}
		throw new Error("Invalid transcript source evidence turn");
	}
	return turns;
}
