import { sanitizeTranscriptForDreaming } from "../../dreaming/evidence/transcript-text";
import { normalizeMarkdownBody } from "../../sources/lifecycle/artifact-body";

export type TranscriptCopyKind = "artifact" | "summary";
export type TranscriptCopyRelation = "equal" | "prefix" | "longer" | "different";

export function copyText(kind: TranscriptCopyKind, text: string): string {
	return kind === "artifact" ? normalizeMarkdownBody(text) : sanitizeTranscriptForDreaming(text);
}

export function transcriptCopyRelation(
	kind: TranscriptCopyKind,
	copy: string,
	session: string,
): TranscriptCopyRelation {
	const text = copyText(kind, session);
	if (copy === text) return "equal";
	if (text[copy.length] === "\n" && text.startsWith(copy)) return "prefix";
	return copy[text.length] === "\n" && copy.startsWith(text) ? "longer" : "different";
}
