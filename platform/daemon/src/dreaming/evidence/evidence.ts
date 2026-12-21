import { createHash } from "node:crypto";
import { redactCredentials } from "@signet/core";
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

function objectValue(value: Record<string, unknown>, key: string): unknown {
	return value[key];
}

function stringValue(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toolName(value: Record<string, unknown>): string {
	const functionValue = value.function;
	if (typeof functionValue === "object" && functionValue !== null && !Array.isArray(functionValue)) {
		const name = stringValue((functionValue as Record<string, unknown>).name);
		if (name) return name;
	}
	for (const key of ["name", "tool", "tool_name", "toolName", "recipient_name"]) {
		const name = stringValue(objectValue(value, key));
		if (name) return name;
	}
	const item = value.item;
	if (typeof item === "object" && item !== null && !Array.isArray(item))
		return toolName(item as Record<string, unknown>);
	const payload = value.payload;
	if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
		const name = toolName(payload as Record<string, unknown>);
		if (name !== "tool") return name;
	}
	return "tool";
}

function toolMarker(value: Record<string, unknown>): string {
	return `[tool call: ${toolName(value)}]`;
}

const REASONING_TYPES = ["analysis", "thought", "thinking", "reasoning", "redacted_thinking"];
const TOOL_CALL_TYPES = ["tool_use", "tool_call", "function_call", "function_calling"];
const TOOL_RESULT_TYPES = [
	"tool_result",
	"tool_response",
	"function_call_output",
	"function_result",
	"tool_output",
	"tool_return",
];

function recordType(value: Record<string, unknown>): string {
	return (stringValue(value.type) ?? "").toLowerCase();
}

export function isReasoningRecord(value: Record<string, unknown>): boolean {
	const type = recordType(value);
	const role = (stringValue(value.role) ?? "").toLowerCase();
	const content = value.content;
	const hasNoContent = content == null || (typeof content === "string" && content.trim().length === 0);
	return (
		REASONING_TYPES.some((candidate) => type === candidate || type.includes(candidate)) ||
		role === "reasoning" ||
		role === "thinking" ||
		(role === "assistant" &&
			hasNoContent &&
			(value.reasoning !== undefined || value.reasoning_content !== undefined || value.thinking !== undefined)) ||
		value.thought === true
	);
}

export function isToolCallRecord(value: Record<string, unknown>): boolean {
	return TOOL_CALL_TYPES.some((candidate) => recordType(value).includes(candidate));
}

export function isToolResultRecord(value: Record<string, unknown>): boolean {
	const type = recordType(value);
	const role = (stringValue(value.role) ?? "").toLowerCase();
	if (TOOL_RESULT_TYPES.some((candidate) => type.includes(candidate)) || role === "tool" || role === "function")
		return true;
	const payload = value.payload;
	if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
		return isToolResultRecord(payload as Record<string, unknown>);
	}
	return false;
}

function toolCallMarkers(value: Record<string, unknown>): string[] {
	const calls = value.tool_calls ?? value.toolCalls ?? value.calls;
	const records = Array.isArray(calls) ? calls : calls === undefined ? [] : [calls];
	const markers = records.flatMap((call) => {
		if (typeof call !== "object" || call === null || Array.isArray(call)) return [];
		return [toolMarker(call as Record<string, unknown>)];
	});
	const functionCall = value.function_call;
	if (typeof functionCall === "object" && functionCall !== null && !Array.isArray(functionCall)) {
		markers.push(toolMarker(functionCall as Record<string, unknown>));
	}
	return markers;
}

function contentText(value: unknown): string[] {
	if (typeof value === "string") return value.trim().length > 0 ? [value.trim()] : [];
	if (typeof value === "object" && value !== null && !Array.isArray(value)) return contentText([value]);
	if (!Array.isArray(value)) return [];
	const text: string[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			if (item.trim().length > 0) text.push(item.trim());
			continue;
		}
		if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
		const block = item as Record<string, unknown>;
		if (isReasoningRecord(block) || isToolResultRecord(block)) continue;
		if (isToolCallRecord(block)) {
			text.push(toolMarker(block));
			continue;
		}
		const blockText = stringValue(block.text) ?? stringValue(block.input_text) ?? stringValue(block.content);
		if (blockText) text.push(blockText);
	}
	return text;
}

function externalAuthor(value: unknown): string | null {
	if (typeof value === "string") return stringValue(value);
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	for (const key of ["displayName", "display_name", "name", "username"]) {
		const name = stringValue(Reflect.get(value, key));
		if (name) return name;
	}
	return null;
}

function jsonTranscriptLine(value: unknown, preserveAuthors: boolean): string[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
	const record = value as Record<string, unknown>;
	const nestedItem = record.item ?? record.message ?? record.payload;
	const item =
		typeof nestedItem === "object" && nestedItem !== null && !Array.isArray(nestedItem)
			? (nestedItem as Record<string, unknown>)
			: record;
	if (isReasoningRecord(item) || isReasoningRecord(record) || isToolResultRecord(item) || isToolResultRecord(record))
		return [];
	if (isToolCallRecord(item) || isToolCallRecord(record)) {
		return [toolMarker(item)];
	}
	const role = (stringValue(item.role) ?? stringValue(record.role) ?? "").toLowerCase();
	const text = contentText(item.content ?? item.text ?? item.message);
	const markers = toolCallMarkers(item);
	if (text.length === 0 && markers.length === 0) return [];
	const author = preserveAuthors
		? externalAuthor(item.author ?? record.author ?? item.speaker ?? record.speaker)
		: null;
	const label =
		author ??
		(role === "user"
			? "User"
			: role === "assistant"
				? "Assistant"
				: role === "reasoning"
					? "Assistant reasoning"
					: null);
	return [...(label ? text.map((part) => `${label}: ${part}`) : text), ...markers];
}

function sanitizePlainTranscript(content: string): string {
	const withoutToolBlocks = content
		.replace(
			/<(?:antml:)?(?:think|thinking|reasoning|analysis|redacted_thinking)\b[^>]*>[\s\S]*?<\/(?:antml:)?(?:think|thinking|reasoning|analysis|redacted_thinking)>/gi,
			"",
		)
		.replace(
			/<(?:antml:)?(?:tool_result|tool_output|function_result|function_output|tool_response)>[\s\S]*?<\/(?:antml:)?(?:tool_result|tool_output|function_result|function_output|tool_response)>/gi,
			"",
		)
		.replace(
			/<(?:antml:invoke|(?:antml:)?(?:tool_call|tool_use|function_call))(?:\s+([^>]*))?>[\s\S]*?<\/(?:antml:invoke|(?:antml:)?(?:tool_call|tool_use|function_call))>/gi,
			(_match, attributes: string) => {
				const name = /(?:name|tool)=["']([^"']+)["']/i.exec(attributes ?? "")?.[1] ?? "tool";
				return `[tool call: ${name}]`;
			},
		);
	const lines = withoutToolBlocks.split(/\r?\n/);
	const kept: string[] = [];
	let omittingReasoning = false;
	let omittingToolOutput = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (/^(?:tool|function)\s*:/i.test(trimmed)) {
			omittingToolOutput = true;
			continue;
		}
		if (/^(?:user|human|assistant|system|developer)\s*:/i.test(trimmed)) {
			omittingReasoning = false;
			omittingToolOutput = false;
		}
		if (/^(?:assistant\s+)?(?:reasoning|thinking|thought|analysis)\s*:/i.test(trimmed)) {
			omittingReasoning = true;
			continue;
		}
		if (
			/^(?:tool[_ -]?(?:output|result)|function[_ -]?(?:output|result)|<tool_result|<tool_response)\b/i.test(trimmed)
		) {
			omittingToolOutput = true;
			continue;
		}
		if (omittingReasoning || omittingToolOutput) continue;
		if (/^(?:tool[_ -]?(?:call|use)|function[_ -]?call)\b/i.test(trimmed)) {
			const name = trimmed.split(/\s*[:=]\s*/, 2)[1]?.trim() || "tool";
			kept.push(`[tool call: ${name.replace(/[\s[({].*$/, "")}]`);
			continue;
		}
		kept.push(line);
	}
	return kept
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
function isJsonTranscriptExcluded(value: unknown): boolean {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const record = value as Record<string, unknown>;
	const nestedItem = record.item ?? record.message ?? record.payload;
	const item =
		typeof nestedItem === "object" && nestedItem !== null && !Array.isArray(nestedItem)
			? (nestedItem as Record<string, unknown>)
			: record;
	if (isReasoningRecord(record) || isReasoningRecord(item) || isToolResultRecord(record) || isToolResultRecord(item))
		return true;
	const content = item.content;
	return (
		Array.isArray(content) &&
		content.length > 0 &&
		content.every(
			(block) =>
				typeof block === "object" &&
				block !== null &&
				!Array.isArray(block) &&
				(isReasoningRecord(block as Record<string, unknown>) || isToolResultRecord(block as Record<string, unknown>)),
		)
	);
}
export function sanitizeTranscriptForDreaming(content: string, preserveAuthors = false): string {
	const lines = content.split(/\r?\n/);
	const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
	const jsonLines: string[] = [];
	let parsedLines = 0;
	let recognizedJsonLines = 0;
	for (const line of nonEmptyLines) {
		try {
			const parsed: unknown = JSON.parse(line.trim());
			parsedLines += 1;
			const rendered = jsonTranscriptLine(parsed, preserveAuthors);
			if (rendered.length > 0) {
				recognizedJsonLines += 1;
				jsonLines.push(...rendered);
			}
		} catch {}
	}
	if (parsedLines === nonEmptyLines.length && recognizedJsonLines > 0) return jsonLines.join("\n").trim();
	const mixedLines = lines.flatMap((line) => {
		const trimmed = line.trim();
		if (trimmed.length === 0) return [line];
		try {
			const parsed: unknown = JSON.parse(trimmed);
			const rendered = jsonTranscriptLine(parsed, preserveAuthors);
			if (rendered.length > 0) return rendered;
			if (isJsonTranscriptExcluded(parsed)) return [];
		} catch {}
		return [line];
	});
	return sanitizePlainTranscript(mixedLines.join("\n"));
}
const RENDER_CACHE_ENTRY_BYTES = 24 * 1024 * 1024;
const RENDER_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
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
	if (bytes <= RENDER_CACHE_ENTRY_BYTES) {
		while (renderCache.size >= 128 || renderCacheBytes + bytes > RENDER_CACHE_TOTAL_BYTES) {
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
