import { describe, expect, it } from "bun:test";
import { stripInternalMemoryContext } from "@signet/core";
import { inferTranscriptSourceFormat } from "./transcript-jsonl";
import {
	codexTranscriptLine,
	normalizeCodexTranscript,
	normalizeJsonConversationRecord,
	normalizeJsonConversationTranscript,
	normalizeSessionTranscript,
} from "./transcript-normalization";

function parsedOrUndefined(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function referenceJsonConversation(raw: string): string | null {
	const rawLines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (rawLines.length === 0) return "";
	const parsed = rawLines.map(parsedOrUndefined).map((value) => (isObjectRecord(value) ? value : null));
	if (parsed.filter(Boolean).length < Math.ceil(rawLines.length * 0.6)) return null;
	return stripInternalMemoryContext(
		parsed
			.flatMap((record) => (record ? [normalizeJsonConversationRecord(record)] : []))
			.filter(Boolean)
			.join("\n"),
	);
}

function referenceCodex(raw: string): string {
	const lines: string[] = [];
	for (const row of raw.split(/\r?\n/)) {
		const trimmed = row.trim();
		if (!trimmed) continue;
		const parsed = parsedOrUndefined(trimmed);
		if (parsed === undefined) continue;
		const line = codexTranscriptLine(parsed);
		if (line !== null) lines.push(line);
	}
	return stripInternalMemoryContext(lines.join("\n"));
}

function referenceFormat(raw: string): string {
	const lines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return "normalized";
	let parsed = 0;
	for (const line of lines) {
		try {
			JSON.parse(line);
			parsed++;
		} catch {}
	}
	return parsed >= Math.ceil(lines.length * 0.6) ? "jsonl" : "markdown";
}

describe("transcript normalization", () => {
	it("skips JSON parsing only for lines JSON.parse would reject or not read as records", () => {
		const pieces = [
			"{}",
			'{"role":"user","content":"hi"}',
			'{"type":"event_msg","payload":{"type":"user_message","message":"q"}}',
			'{"type":"item.completed","item":{"type":"agent_message","text":"a"}}',
			"{x}",
			"{",
			"}",
			"[1]",
			"[",
			"]",
			"1",
			"-2.5e3",
			"-",
			"1.",
			'"s"',
			'"',
			"true",
			"false",
			"null",
			"nul",
			"truex",
			"<p>hello</p>",
			"User: hi",
			"\u00a0{}\u00a0",
			"\ufeff[]",
			" ",
			"",
			'\t{"role":"assistant","content":"ok"}\t',
		];
		let seed = 7;
		const next = (limit: number) => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed % limit;
		};
		for (let trial = 0; trial < 3000; trial++) {
			const raw = Array.from({ length: 1 + next(12) }, () => pieces[next(pieces.length)]).join(next(2) ? "\n" : "\r\n");
			expect(normalizeJsonConversationTranscript(raw)).toBe(referenceJsonConversation(raw));
			expect(normalizeCodexTranscript(raw)).toBe(referenceCodex(raw));
			expect(inferTranscriptSourceFormat(raw)).toBe(referenceFormat(raw));
		}
	});

	it("normalizes Codex user and assistant events without metadata", () => {
		const raw = [
			JSON.stringify({ type: "session_meta", cwd: "/private/project" }),
			JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "hello\nthere" } }),
			JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "hi\nback" } }),
		].join("\n");

		expect(normalizeCodexTranscript(raw)).toBe("User: hello there\nAssistant: hi back");
	});

	it("falls back to raw text for non-json transcripts", () => {
		expect(normalizeSessionTranscript("test", "User: plain text")).toBe("User: plain text");
	});

	it("falls back to raw text for rendered Codex transcripts", () => {
		const raw = "User: plain Codex transcript\nAssistant: queued";
		expect(normalizeSessionTranscript("codex", raw)).toBe(raw);
	});

	it("uses generic JSONL turns when Codex-specific events are absent", () => {
		const raw = [
			JSON.stringify({ role: "user", content: "generic question" }),
			JSON.stringify({ role: "assistant", content: "generic answer" }),
		].join("\n");

		expect(normalizeSessionTranscript("codex", raw)).toBe("User: generic question\nAssistant: generic answer");
	});

	it("normalizes generic JSON-line conversations", () => {
		const raw = [
			JSON.stringify({ role: "user", content: "question" }),
			JSON.stringify({ role: "assistant", content: [{ type: "text", text: "answer" }] }),
		].join("\n");

		expect(normalizeJsonConversationTranscript(raw)).toBe("User: question\nAssistant: answer");
	});

	it("removes provider-only memory context from canonical transcript output", () => {
		const raw = [
			JSON.stringify({ role: "user", content: 'deploy <signet-memory source="api">hidden</signet-memory> now' }),
			JSON.stringify({ role: "assistant", content: "done <memory-context>hidden</memory-context>" }),
		].join("\n");

		const transcript = normalizeSessionTranscript("test", raw);
		expect(transcript).toBe("User: deploy  now\nAssistant: done ");
		expect(transcript).not.toContain("signet-memory");
		expect(transcript).not.toContain("memory-context");
	});

	it("normalizes Pi-style role aliases without turning unknown roles into users", () => {
		const raw = [
			JSON.stringify({ type: "message", message: { role: "human", parts: [{ text: "hello" }] } }),
			JSON.stringify({ type: "message", message: { role: "agent", content: [{ input_text: "hi" }] } }),
			JSON.stringify({ type: "message", message: { role: "mystery", content: "do not label as user" } }),
			JSON.stringify({ type: "message", message: { role: "toolResult", content: "tool output" } }),
		].join("\n");

		expect(normalizeJsonConversationTranscript(raw)).toBe("User: hello\nAssistant: hi\nTool: tool output");
	});

	it("reports long JSON-line transcripts with no conversation turns", () => {
		let warning: { harness: string; rawChars: number } | undefined;
		const raw = Array.from({ length: 80 }, () => JSON.stringify({ type: "tool_call", payload: "x" })).join("\n");

		expect(normalizeSessionTranscript("custom", raw, (next) => (warning = next))).toBe("");
		expect(warning).toEqual({ harness: "custom", rawChars: raw.length });
	});
});
