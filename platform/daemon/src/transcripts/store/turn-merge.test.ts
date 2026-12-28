import { describe, expect, it } from "bun:test";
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

	it("never drops a stored or an incoming turn, whatever the two copies hold", () => {
		let seed = 7;
		const next = (limit: number): number => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
			return seed % limit;
		};
		const copy = (): string =>
			Array.from({ length: 1 + next(12) }, (_, i) => `${i % 2 ? "Assistant" : "User"}: ${"abcdef"[next(6)]}`).join(
				"\n",
			);
		const holds = (outer: string, inner: string): boolean => {
			const wanted = lines(inner);
			let found = 0;
			for (const line of lines(outer)) if (line === wanted[found]) found++;
			return found === wanted.length;
		};
		for (let i = 0; i < 3_000; i++) {
			const [stored, snapshot] = [copy(), copy()];
			const merged = mergeTranscriptContent(stored, snapshot);
			expect(holds(merged, stored) && holds(merged, snapshot)).toBe(true);
			expect(lines(merged).length).toBeLessThanOrEqual(lines(stored).length + lines(snapshot).length);
			expect(mergeTranscriptContent(merged, snapshot)).toBe(merged);
			expect(mergeTranscriptContent(merged, stored)).toBe(merged);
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
