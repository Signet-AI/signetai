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
const JSON_LINE = /^(?:[[{"\-\d]|(?:true|false|null)$)/;

export function sanitizeTranscriptForDreaming(content: string, preserveAuthors = false): string {
	const lines = content.split(/\r?\n/);
	const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
	const jsonLines: string[] = [];
	let parsedLines = 0;
	let recognizedJsonLines = 0;
	for (const line of nonEmptyLines) {
		if (!JSON_LINE.test(line.trimStart())) continue;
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
		if (!JSON_LINE.test(trimmed)) return [line];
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
