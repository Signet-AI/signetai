import { describe, expect, it } from "bun:test";
import { transcriptTextToTurns } from "./jsonl";
import { mergeTranscriptContent } from "./turn-merge";

const session = (turns: number): string =>
	Array.from({ length: turns }, (_, i) => `User: question ${i}\nAssistant: answer ${i}`).join("\n");
const lines = (text: string): readonly string[] => text.split("\n");

describe("transcript turn merge", () => {
	it.each([
		{ name: "edited", from: "answer 3", to: "another answer 3" },
		{ name: "redacted", from: "answer 3", to: "[redacted]" },
		{ name: "spaced differently", from: "answer 3", to: "answer  3" },
	])("adds only the turn that differs when one reply is $name", ({ from, to }) => {
		const stored = session(6);
		const merged = mergeTranscriptContent(stored, stored.replace(from, to));
		expect(lines(merged)).toEqual(
			lines(stored).flatMap((line) => (line === `Assistant: ${from}` ? [line, `Assistant: ${to}`] : [line])),
		);
	});

	it("keeps a stored turn that the snapshot lacks and adds the new ones in place", () => {
		const stored = session(4);
		const snapshot = `${stored.replace("\nAssistant: answer 1", "")}\nUser: later`;
		expect(mergeTranscriptContent(stored, snapshot)).toBe(`${stored}\nUser: later`);
	});

	it("matches turns across stored text that the snapshot no longer holds", () => {
		const steps = Array.from({ length: 30 }, (_, i) => i);
		const stored = steps.map((i) => `Assistant: step ${i}\nUser: tool output ${i}`).join("\n");
		const snapshot = `${steps.map((i) => `Assistant: step ${i}`).join("\n")}\nUser: later`;
		expect(mergeTranscriptContent(stored, snapshot)).toBe(`${stored}\nUser: later`);
	});

	it("does not grow when the same snapshots arrive again and again", () => {
		const first = session(20);
		const second = `${first.replace("answer 7", "answer seven")}\nUser: later`;
		const once = mergeTranscriptContent(first, second);
		let merged = once;
		for (let i = 0; i < 20; i++) merged = mergeTranscriptContent(merged, i % 2 ? first : second);
		expect(merged).toBe(once);
	});

	it("does not repeat unique turns when short prompts occur many times", () => {
		const stored = Array.from({ length: 200 }, (_, i) => `User: yes\nAssistant: answer ${i}`).join("\n");
		const snapshot = `User: yes\n${stored.replace("User: yes\nAssistant: answer 50\n", "")}\nUser: yes`;
		const merged = lines(mergeTranscriptContent(stored, snapshot));
		const replies = merged.filter((line) => line.startsWith("Assistant: "));
		expect(replies).toHaveLength(200);
		expect(new Set(replies).size).toBe(200);
		expect(merged.length).toBeLessThanOrEqual(402);
	});

	it("keeps both replies when a later part of the session repeats a short reply", () => {
		expect(mergeTranscriptContent("User: first\nAssistant: done", "User: later\nAssistant: done")).toBe(
			"User: first\nAssistant: done\nUser: later\nAssistant: done",
		);
	});

	it("keeps text before the first role label at the top and does not repeat it", () => {
		const stored = "Assistant: old\nUser: common\nAssistant: end\nUser: stored tail";
		const snapshot = "preface\nUser: common\nAssistant: end\nUser: new";
		const merged = mergeTranscriptContent(stored, snapshot);
		expect(merged).toBe("preface\nAssistant: old\nUser: common\nAssistant: end\nUser: stored tail\nUser: new");
		expect(mergeTranscriptContent(merged, snapshot)).toBe(merged);
	});

	it("takes the line breaks of a reply that was stored without them", () => {
		expect(
			mergeTranscriptContent(
				"User: q\nAssistant: alpha beta\nUser: old\nAssistant: end",
				"User: q\nAssistant: alpha\nbeta\nUser: new\nAssistant: end",
			),
		).toBe("User: q\nAssistant: alpha\nbeta\nUser: old\nAssistant: end\nUser: new\nAssistant: end");
		const stored = "User: q\nAssistant: alpha beta\nUser: old\nAssistant: end";
		expect(mergeTranscriptContent(stored, "User: q\nAssistant: alpha\nbeta\nAssistant: end")).toContain("alpha\nbeta");
	});

	it.each([
		["User: cat", "User: caterpillar", "User: cat\nUser: caterpillar"],
		["User: caterpillar", "User: cat", "User: caterpillar\nUser: cat"],
		["User: a\nAssistant: ok", "User: a\nAssistant: okay", "User: a\nAssistant: ok\nAssistant: okay"],
	])("keeps %j next to %j, which only starts with the same letters", (stored, snapshot, merged) => {
		expect(mergeTranscriptContent(stored, snapshot)).toBe(merged);
		expect(mergeTranscriptContent(merged, snapshot)).toBe(merged);
		expect(mergeTranscriptContent(merged, stored)).toBe(merged);
	});

	it.each(["", "\n", "\n\n"])("does not change the stored text for the empty snapshot %j", (snapshot) => {
		for (const stored of ["User: a\n", "User: a\r\nAssistant: b\r\n", "Assistant: a\n\n\nUser: b"])
			expect(mergeTranscriptContent(stored, snapshot)).toBe(stored);
	});

	it("keeps line breaks at the end of the stored text when an earlier copy is merged again", () => {
		const stored = "User: b c\nUser: a b";
		const snapshot = "User: a\n\nb\n\n";
		const merged = mergeTranscriptContent(stored, snapshot);
		expect(mergeTranscriptContent(merged, stored)).toBe(merged);
		expect(mergeTranscriptContent(merged, snapshot)).toBe(merged);
	});

	it.each([
		["User: xUser: b\nUser: b\nc", "User: b"],
		["User: ab\nUser: a\nc", "User: a"],
		["User: q\nAssistant: alpha\nAssistant: beta", "User: q\nAssistant: alpha\nbeta"],
		["User: q\nAssistant: alpha\nbeta", "User: q\nAssistant: alpha\nAssistant: beta"],
	])("keeps the stored text %j, which already holds %j", (stored, snapshot) => {
		expect(mergeTranscriptContent(stored, snapshot)).toBe(stored);
	});

	it("does not change the stored text for line breaks at the end of a snapshot", () => {
		const snapshot = "Assistant: b\nUser: ab\nAssistant: a\nb\n";
		const merged = mergeTranscriptContent("Assistant: b\n\n\nUser: ab", snapshot);
		expect(mergeTranscriptContent(merged, snapshot)).toBe(merged);
	});

	it("never drops a stored or an incoming turn, whatever the two copies hold", () => {
		let seed = 7;
		const next = (limit: number): number => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
			return Math.floor((seed / 2_147_483_648) * limit);
		};
		const text = (): string =>
			["a", "b", "c", "a b", "a\nb", "a\n\nb", "b\nc", "b c", "", "ab", "aUser: b", "b\nUser"][next(12)] ?? "";
		const copy = (): string =>
			[
				...Array.from({ length: next(3) }, () => ["x", "y", "x\n\ny"][next(3)]),
				...Array.from({ length: 1 + next(10) }, () => `${next(2) ? "Assistant" : "User"}: ${text()}`),
			].join("\n") + "\n".repeat(next(3) ? 0 : next(3));
		const turnsOf = (transcript: string): readonly (readonly [string, string])[] =>
			transcriptTextToTurns(transcript).flatMap(({ role, content }) =>
				role === "unknown"
					? lines(content)
							.filter(Boolean)
							.map((line) => [role, line] as const)
					: [[role, content.trim()] as const],
			);
		const holds = (outer: string, inner: string): boolean => {
			const wanted = turnsOf(inner);
			let found = 0;
			for (const [role, held] of turnsOf(outer)) {
				const [wantedRole, wantedText = ""] = wanted[found] ?? [];
				const flat = held.includes("\n") && held.replace(/\n+/g, " ") === wantedText.replace(/\n+/g, " ");
				if (role === wantedRole && (held === wantedText || flat)) found++;
			}
			return found === wanted.length;
		};
		for (let i = 0; i < 20_000; i++) {
			const [stored, snapshot] = [copy(), copy()];
			const merged = mergeTranscriptContent(stored, snapshot);
			const seen = JSON.stringify({ stored, snapshot, merged });
			expect(`\n${merged}\n`.includes(`\n${stored}\n`) || holds(merged, stored), seen).toBe(true);
			expect(`\n${merged}\n`.includes(`\n${snapshot}\n`) || holds(merged, snapshot), seen).toBe(true);
			expect(turnsOf(merged).length, seen).toBeLessThanOrEqual(turnsOf(stored).length + turnsOf(snapshot).length);
			expect(mergeTranscriptContent(merged, snapshot), seen).toBe(merged);
			expect(mergeTranscriptContent(merged, stored), seen).toBe(merged);
		}
	});

	it("keeps every turn of two unrelated snapshots", () => {
		expect(mergeTranscriptContent("User: a\nAssistant: b", "User: c\nAssistant: d")).toBe(
			"User: a\nAssistant: b\nUser: c\nAssistant: d",
		);
	});

	it("merges a long session with many repeated turns in time close to linear", () => {
		const stored = Array.from(
			{ length: 60_000 },
			(_, i) => `User: yes\nAssistant: ${i % 2 ? "ok" : `answer ${i}`}`,
		).join("\n");
		const started = performance.now();
		const merged = mergeTranscriptContent(stored, stored.replace("answer 30000\n", "answer changed\n"));
		expect(performance.now() - started).toBeLessThan(10_000);
		expect(lines(merged)).toHaveLength(120_001);
	});
});
