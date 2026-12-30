import { createHash } from "node:crypto";
import { redactCredentials } from "@signet/core";
import { sanitizeTranscriptForDreaming } from "./transcript-text";
import type { DreamingSpeaker, EpisodicSourceRecord } from "./episodic-sources";
export interface DreamingAgentEvidence {
	readonly speaker?: DreamingSpeaker;
	readonly sourceRef: string;
	readonly content: string;
	readonly sourceKind: string;
	readonly sourceId: string;
	readonly sourcePath: string | null;
	readonly sourceEntryId: string | null;
}
export interface DreamingEvidenceFragment {
	readonly source: EpisodicSourceRecord;
	readonly content: string;
	readonly start: number;
	readonly end: number;
	readonly sourceLength: number;
}
function boundaryEndAt(content: string, index: number): number | null {
	const character = content[index];
	const previous = content[index - 1];
	if (character === undefined || previous === undefined) return null;
	if (!((character === "\n" && previous === "\n") || (/\s/.test(character) && /[.!?]/.test(previous)))) return null;
	let boundaryEnd = index + 1;
	while (boundaryEnd < content.length) {
		const next = content[boundaryEnd];
		if (next === undefined || !/\s/.test(next)) break;
		boundaryEnd += 1;
	}
	return boundaryEnd;
}

export function nextDreamingEvidenceFragment(
	source: EpisodicSourceRecord,
	start: number,
	maxChars: number,
): DreamingEvidenceFragment | null {
	const content = renderDreamingEvidence(source);
	if (!Number.isSafeInteger(start) || start < 0 || start >= content.length || maxChars <= 0) return null;
	const cappedEnd = Math.min(content.length, start + Math.floor(maxChars));
	let end = cappedEnd;
	if (cappedEnd < content.length) {
		for (let index = cappedEnd - 1; index > start; index -= 1) {
			const boundaryEnd = boundaryEndAt(content, index);
			if (boundaryEnd !== null && boundaryEnd <= cappedEnd && content.slice(start, boundaryEnd).trim().length > 0) {
				end = boundaryEnd;
				break;
			}
		}
	}
	return { source, content: content.slice(start, end), start, end, sourceLength: content.length };
}

export function dreamingEvidenceResumeStart(
	source: EpisodicSourceRecord,
	reviewedEnd: number,
	overlapChars: number,
): number {
	const content = renderDreamingEvidence(source);
	const start = Math.max(0, Math.min(reviewedEnd, content.length) - Math.max(0, Math.floor(overlapChars)));
	for (let index = start - 1; index > Math.max(0, start - overlapChars); index -= 1) {
		const boundaryEnd = boundaryEndAt(content, index);
		if (boundaryEnd !== null && boundaryEnd <= start) return boundaryEnd;
	}
	return start;
}

export function completeDreamingEvidenceFragment(source: EpisodicSourceRecord): DreamingEvidenceFragment {
	const content = renderDreamingEvidence(source);
	return { source, content, start: 0, end: content.length, sourceLength: content.length };
}
export function renderDreamingEvidenceMeta(evidenceMeta: string | null): string {
	if (!evidenceMeta) return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(evidenceMeta);
	} catch {
		return "";
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "";
	const data = parsed as { entities?: unknown[]; aspects?: unknown[] };
	const lines: string[] = [];
	if (Array.isArray(data.entities) && data.entities.length > 0) {
		lines.push("structured_entities:");
		for (const entity of data.entities) {
			if (typeof entity !== "object" || entity === null) continue;
			const value = entity as Record<string, unknown>;
			const source = typeof value.source === "string" ? value.source : "";
			const target = typeof value.target === "string" ? value.target : "";
			const relationship = typeof value.relationship === "string" ? value.relationship : "";
			if (source || target || relationship) {
				lines.push(`- ${source} ${relationship ? `[${relationship}] ` : ""}${target}`.trim());
			}
		}
	}
	if (Array.isArray(data.aspects) && data.aspects.length > 0) {
		lines.push("structured_aspects:");
		for (const aspect of data.aspects) {
			if (typeof aspect !== "object" || aspect === null) continue;
			const value = aspect as Record<string, unknown>;
			const entityName = typeof value.entityName === "string" ? value.entityName : "";
			const aspectName = typeof value.aspect === "string" ? value.aspect : "";
			if (entityName || aspectName) lines.push(`- ${entityName}/${aspectName}`.trim());
		}
	}
	return lines.length > 0 ? `structured_evidence:\n${lines.join("\n")}` : "";
}

const renderCache = new Map<string, { readonly content: string; readonly bytes: number }>();
let renderCacheBytes = 0;
export function renderDreamingEvidence(source: EpisodicSourceRecord): string {
	const key = createHash("sha256").update(JSON.stringify(source)).digest("hex");
	const cached = renderCache.get(key);
	if (cached) {
		renderCache.delete(key);
		renderCache.set(key, cached);
		return cached.content;
	}
	const content =
		source.kind === "transcript" || source.sourceKind === "transcript"
			? sanitizeTranscriptForDreaming(
					source.content,
					source.speaker?.kind === "external" || source.sourceEntryId !== null,
				)
			: source.content;
	const metadata = renderDreamingEvidenceMeta(source.evidenceMeta);
	const rendered = redactCredentials(metadata ? `${content}\n${metadata}` : content);
	const bytes = Buffer.byteLength(rendered);
	if (bytes <= 2 * 1024 * 1024) {
		while (renderCache.size >= 128 || renderCacheBytes + bytes > 16 * 1024 * 1024) {
			const oldest = renderCache.entries().next().value;
			if (!oldest) break;
			renderCache.delete(oldest[0]);
			renderCacheBytes -= oldest[1].bytes;
		}
		renderCache.set(key, { content: rendered, bytes });
		renderCacheBytes += bytes;
	}
	return rendered;
}
export function createDreamingAgentEvidence(
	evidence: readonly (EpisodicSourceRecord | DreamingEvidenceFragment)[],
): readonly DreamingAgentEvidence[] {
	return evidence.map((item) => {
		const fragment = "source" in item ? item : completeDreamingEvidenceFragment(item);
		const { source } = fragment;
		return {
			sourceRef: `${source.kind}:${source.id}`,
			...(source.speaker ? { speaker: source.speaker } : {}),
			content: fragment.content,
			sourceKind: source.sourceKind,
			sourceId: source.sourceId,
			sourcePath: source.sourcePath,
			sourceEntryId: source.sourceEntryId,
		};
	});
}
