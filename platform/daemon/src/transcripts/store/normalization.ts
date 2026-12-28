import { stripInternalMemoryContext } from "@signet/core";

export interface EmptyJsonConversationWarning {
	readonly harness: string;
	readonly rawChars: number;
}

export type EmptyJsonConversationReporter = (warning: EmptyJsonConversationWarning) => void;

export function withoutLineBreaks(text: string): string {
	return text.replace(/[\r\n]+/g, " ");
}

export function normalizeSessionTranscript(
	harness: string,
	raw: string,
	onEmptyJsonConversation?: EmptyJsonConversationReporter,
	toolOutput = false,
): string {
	if (harness.trim().toLowerCase() === "codex") {
		const codex = normalizeCodexTranscript(raw);
		if (codex) return stripInternalMemoryContext(codex);
		const generic = normalizeJsonConversationTranscript(raw, toolOutput);
		if (generic !== null) return stripInternalMemoryContext(generic);
		return stripInternalMemoryContext(raw);
	}

	const result = normalizeJsonConversationTranscript(raw, toolOutput);
	if (result === null) return stripInternalMemoryContext(raw);
	if (result === "" && raw.length > 500) {
		onEmptyJsonConversation?.({ harness, rawChars: raw.length });
	}
	return stripInternalMemoryContext(result);
}
export function normalizeJsonConversationTranscript(raw: string, toolOutput = false): string | null {
	const rawLines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (rawLines.length === 0) return "";

	const parsedLines: Array<Record<string, unknown> | null> = [];
	let parsedCount = 0;
	for (const line of rawLines) {
		if (!mayBeJsonObject(line)) {
			parsedLines.push(null);
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(line);
			if (isRecord(parsed)) {
				parsedLines.push(parsed);
				parsedCount++;
				continue;
			}
		} catch {}
		parsedLines.push(null);
	}
	if (parsedCount < Math.ceil(rawLines.length * 0.6)) {
		return null;
	}

	const conversationLines: string[] = [];
	for (const record of parsedLines) {
		if (!record) continue;
		const normalized = normalizeJsonConversationRecord(record, toolOutput);
		if (normalized) {
			conversationLines.push(normalized);
		}
	}

	return stripInternalMemoryContext(conversationLines.join("\n"));
}

export function normalizeJsonConversationRecord(record: Record<string, unknown>, toolOutput = false): string {
	if (record.type === "item.completed") {
		if (isRecord(record.item) && record.item.type === "agent_message") {
			const itemRecord = record.item;
			const text = extractString(itemRecord, ["text", "message", "content"]);
			if (text) return `Assistant: ${text}`;
		}
	}

	if (record.type === "event_msg") {
		if (isRecord(record.payload) && record.payload.type === "user_message") {
			const payloadRecord = record.payload;
			const text = extractString(payloadRecord, ["message", "text", "content"]);
			if (text) return `User: ${text}`;
		}
	}

	if (isRecord(record.message)) {
		const msg = record.message;
		const role = extractString(msg, ["role", "speaker", "author"]);
		const text = extractMessageText(msg, toolOutput);
		const label = normalizeRoleLabel(role);
		if (label && text) return `${label}: ${text}`;
	}

	const role = extractString(record, ["role", "speaker", "author"]);
	if (role) {
		const text = extractMessageText(record, toolOutput);
		const label = normalizeRoleLabel(role);
		if (label && text) return `${label}: ${text}`;
	}

	return "";
}

function normalizeRoleLabel(role: string): "User" | "Assistant" | "System" | "Tool" | null {
	const lower = role.trim().toLowerCase();
	if (["user", "human", "client"].includes(lower)) return "User";
	if (["assistant", "agent", "model", "ai"].includes(lower)) return "Assistant";
	if (["system", "developer"].includes(lower)) return "System";
	if (["tool", "toolresult", "tool_result", "bashexecution", "pythonexecution", "custom"].includes(lower))
		return "Tool";
	return null;
}

export function mayBeJsonObject(trimmed: string): boolean {
	return trimmed.charCodeAt(0) === 0x7b && trimmed.charCodeAt(trimmed.length - 1) === 0x7d;
}

const JSON_VALUE_BOUNDS: Readonly<Record<string, string>> = {
	"{": "}",
	"[": "]",
	'"': '"',
	t: "e",
	f: "e",
	n: "l",
};

export function mayBeJsonValue(trimmed: string): boolean {
	const first = trimmed.charAt(0);
	const last = trimmed.charAt(trimmed.length - 1);
	const close = JSON_VALUE_BOUNDS[first];
	if (close !== undefined) return last === close;
	return (first === "-" || (first >= "0" && first <= "9")) && last >= "0" && last <= "9";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractString(record: Record<string, unknown>, keys: readonly string[]): string {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const trimmed = withoutLineBreaks(value.trim());
			if (trimmed.length > 0) return trimmed;
		}
	}
	return "";
}

function extractMessageText(record: Record<string, unknown>, toolOutput: boolean): string {
	const direct = extractString(record, ["content", "text", "message", "output"]);
	if (direct) return direct;

	const content = Array.isArray(record.content) ? record.content : Array.isArray(record.parts) ? record.parts : null;
	if (!content) return "";

	const parts = content.flatMap((item) => {
		if (typeof item === "string") return [withoutLineBreaks(item.trim())].filter(Boolean);
		if (!isRecord(item) || (item.type === "tool_result" && !toolOutput)) return [];
		const text = extractString(item, ["text", "input_text", "content", "message"]);
		return text ? [text] : [];
	});

	return parts.join(" ");
}

export function normalizeCodexTranscript(raw: string): string {
	const lines: string[] = [];

	for (const row of raw.split(/\r?\n/)) {
		const trimmed = row.trim();
		if (!mayBeJsonObject(trimmed)) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}

		const line = codexTranscriptLine(parsed);
		if (line !== null) lines.push(line);
	}

	return stripInternalMemoryContext(lines.join("\n"));
}

export function codexTranscriptLine(parsed: unknown): string | null {
	if (!isRecord(parsed)) return null;
	const event = parsed;

	if (event.type === "event_msg") {
		const msg = event.payload;
		if (isRecord(msg)) {
			if (msg.type === "user_message" && typeof msg.message === "string") {
				return `User: ${withoutLineBreaks(msg.message.trim())}`;
			}
		}
		return null;
	}

	if (event.type === "item.completed") {
		const record = event.item;
		if (isRecord(record)) {
			if (record.type === "agent_message" && typeof record.text === "string") {
				return `Assistant: ${withoutLineBreaks(record.text.trim())}`;
			}
		}
	}
	return null;
}
