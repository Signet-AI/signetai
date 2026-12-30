import { describe, expect, it } from "bun:test";
import { stripInternalMemoryContext } from "@signet/core";
import {
	CanonicalTranscriptFingerprinter,
	FenceStripper,
	SnapshotCanonicalComparison,
	type TextStage,
} from "./canonical-stream";
import { canonicalTranscriptExtends } from "./jsonl";
import { normalizeSessionTranscript } from "./normalization";

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 4294967296;
	};
}

const TEXT = [
	"User:",
	"user :",
	"Human:",
	"ASSISTANT\t:",
	"Assistant: ",
	"Users: ",
	"\n",
	"\n",
	"\r\n",
	"\r",
	" ",
	"\t",
	"\u00a0",
	'<signet-memory source="x">',
	"</signet-memory>",
	"<signet-memory",
	"</signet-memory",
	"<\\/signet-memory>",
	"<memory-context>",
	"</ memory-context >",
	"<signet-memory-context a='>'>",
	"<SIGNET-MEMORY>",
	"<signet-memory-con",
	"<signet-memoryx>",
	"</signet-memory-x>",
	"<sig",
	"net-memory>",
	"<sig<signet-memory></signet-memory>net-memory>",
	"<sig<sig<signet-memory></signet-memory>net-memory></sig<signet-memory></signet-memory>net-memory>net-memory>X",
	"<",
	">",
	"/",
	"\\",
	"'",
	'"',
	"hello",
	"wörld",
	"\u2028",
	"\u2029",
	"\u0001",
	"\u0002",
	"\u0003",
	"\ue000",
	"\ue001",
	"\ue002",
	"😀",
	"\ufeff",
	"x",
	"{",
	"}",
];

function pick<T>(next: () => number, values: readonly T[]): T {
	const value = values[Math.floor(next() * values.length)];
	if (value === undefined) throw new Error("empty choice");
	return value;
}

function fragment(next: () => number, size: number): string {
	let text = "";
	for (let index = Math.floor(next() * size); index >= 0; index--) text += pick(next, TEXT);
	return text;
}

function jsonLine(next: () => number): string {
	const content = fragment(next, 6);
	const shapes = [
		() => ({ type: "user", message: { role: "user", content } }),
		() => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: content }] } }),
		() => ({ role: pick(next, ["user", "assistant", "tool", "system", "human", "other"]), content }),
		() => ({ type: "event_msg", payload: { type: "user_message", message: content } }),
		() => ({ type: "item.completed", item: { type: "agent_message", text: content } }),
		() => ({ type: "session_meta", payload: { id: content } }),
		() => [content],
		() => content,
	];
	return JSON.stringify(pick(next, shapes)());
}

function transcript(next: () => number): string {
	const lines: string[] = [];
	const json = next();
	for (let index = Math.floor(next() * 12); index >= 0; index--) {
		const mixed = next();
		lines.push(
			mixed < json
				? `${pick(next, ["", " ", "\t"])}${jsonLine(next)}${pick(next, ["", " ", "\r"])}`
				: fragment(next, 8),
		);
	}
	return lines.join(pick(next, ["\n", "\r\n", "\n\n"])) + pick(next, ["", "\n", "\r\n", "\r"]);
}

function chunks(next: () => number, bytes: Buffer): Buffer[] {
	if (next() < 0.2) return [bytes];
	const parts: Buffer[] = [];
	for (let offset = 0; offset < bytes.length; ) {
		const size = 1 + Math.floor(next() * (next() < 0.5 ? 4 : 64));
		parts.push(bytes.subarray(offset, offset + size));
		offset += size;
	}
	return parts;
}

function streamed(next: () => number, harness: string, existing: Buffer, incoming: Buffer): boolean {
	const stored = new CanonicalTranscriptFingerprinter();
	for (const part of chunks(next, existing)) stored.write(part);
	const comparison = new SnapshotCanonicalComparison(harness, stored.end());
	for (const part of chunks(next, incoming)) comparison.write(part);
	return comparison.end();
}

function batch(harness: string, existing: Buffer, incoming: Buffer): boolean {
	return canonicalTranscriptExtends(
		existing.toString("utf8"),
		stripInternalMemoryContext(normalizeSessionTranscript(harness, incoming.toString("utf8"))),
	);
}

describe("streaming snapshot canonical comparison", () => {
	it("matches whole-transcript canonical extension for every chunking", () => {
		const next = random(2061);
		const outcomes = { true: 0, false: 0 };
		for (let trial = 0; trial < 20000; trial++) {
			const harness = pick(next, ["codex", "claude-code", " Codex "]);
			let incoming = Buffer.from(transcript(next));
			if (next() < 0.1) incoming = Buffer.concat([incoming, Buffer.from([0xe2, 0x82]), Buffer.from(transcript(next))]);
			const canonical = stripInternalMemoryContext(normalizeSessionTranscript(harness, incoming.toString("utf8")));
			const alternate = stripInternalMemoryContext(
				normalizeSessionTranscript(harness === "claude-code" ? "codex" : "claude-code", incoming.toString("utf8")),
			);
			const choice = next();
			const existing = Buffer.from(
				choice < 0.45
					? canonical.slice(0, Math.floor(next() * (canonical.length + 1)))
					: choice < 0.6
						? alternate.slice(0, Math.floor(next() * (alternate.length + 1)))
						: choice < 0.8
							? canonical
							: transcript(next),
			);
			const expected = batch(harness, existing, incoming);
			outcomes[expected ? "true" : "false"] += 1;
			const actual = streamed(next, harness, existing, incoming);
			if (actual !== expected)
				throw new Error(
					`trial ${trial} ${harness}: expected ${expected}\n${JSON.stringify(existing.toString("utf8"))}\n${JSON.stringify(incoming.toString("utf8"))}`,
				);
		}
		expect(outcomes.true).toBeGreaterThan(4000);
		expect(outcomes.false).toBeGreaterThan(4000);
	});

	it("accepts a snapshot of a session stored with or without its tool output", () => {
		const raw = [
			{ message: { role: "user", content: "question" } },
			{ message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "output" }] } },
			{ message: { role: "assistant", content: "answer" } },
		]
			.map((record) => JSON.stringify(record))
			.join("\n");
		const accepts = (stored: string): boolean => {
			const fingerprint = new CanonicalTranscriptFingerprinter();
			fingerprint.write(Buffer.from(stored));
			const comparison = new SnapshotCanonicalComparison("claude-code", fingerprint.end());
			comparison.write(Buffer.from(raw));
			return comparison.end();
		};
		expect(accepts("User: question\nUser: output")).toBe(true);
		expect(accepts("User: question\nAssistant: answer")).toBe(true);
		expect(accepts("User: question\nUser: other")).toBe(false);
	});

	it("passes ordinary markup on in one piece", () => {
		const writes: string[] = [];
		const sink: TextStage = {
			write: (text) => void writes.push(text),
			end: () => {},
			clone: () => sink,
			emitted: () => false,
			extendsPrefix: () => false,
		};
		const line = `${"<div><string>a < b</string></ main><<span><Map<string, number>>".repeat(200)}\n`;
		const stripper = FenceStripper.create(sink);
		stripper.write(line);
		stripper.write("a <memory-context>hidden <b></memory-context> b\n");
		stripper.end();
		expect(writes[0]).toBe(line);
		expect(writes.join("")).toBe(`${line}a  b\n`);
		expect(writes.length).toBeLessThan(5);
	});

	it("matches across long fence candidates that exceed the speculation buffer", () => {
		const next = random(7);
		const gap = " \t\n".repeat(3000);
		for (const body of [
			`User: a <${gap}x\nAssistant: b`,
			`User: a <${gap}signet-memory>hidden</signet-memory> tail\nAssistant: b`,
			`User: a </${gap}signet-memory${gap}>\nAssistant: b`,
			`User: a </${gap}signet-memory${gap}`,
			`User: a <${gap}`,
			`<signet-memory ${gap}`,
		]) {
			for (const harness of ["codex", "claude-code"]) {
				const incoming = Buffer.from(body);
				const canonical = stripInternalMemoryContext(normalizeSessionTranscript(harness, body));
				for (const existing of [canonical, canonical.slice(0, 9), "User: a <", "User: other"].map((text) =>
					Buffer.from(text),
				)) {
					expect(streamed(next, harness, existing, incoming)).toBe(batch(harness, existing, incoming));
				}
			}
		}
	});

	it("refuses a JSON record longer than the comparison cap and accepts large real records", () => {
		const stored = new CanonicalTranscriptFingerprinter();
		stored.write(Buffer.from("User: hi"));
		const fingerprint = stored.end();
		const record = (chars: number) => Buffer.from(`${JSON.stringify({ role: "user", content: "x".repeat(chars) })}\n`);
		const accepted = new SnapshotCanonicalComparison("claude-code", fingerprint);
		const large = record(4 * 1024 * 1024);
		for (let offset = 0; offset < large.length; offset += 65536) accepted.write(large.subarray(offset, offset + 65536));
		expect(typeof accepted.end()).toBe("boolean");
		const refused = new SnapshotCanonicalComparison("claude-code", fingerprint);
		const oversized = record(32 * 1024 * 1024);
		expect(() => {
			for (let offset = 0; offset < oversized.length; offset += 65536)
				refused.write(oversized.subarray(offset, offset + 65536));
		}).toThrow(expect.objectContaining({ code: "transcript_record_too_large" }));
	});
});
