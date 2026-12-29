import { expect, test } from "bun:test";
import { fixture, now, scope } from "./fixtures/turn-rows";
import { planLargeLiveTurn } from "./turn-row-merge";
import { mergeTranscriptContent } from "./turn-merge";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	publishTurnStage,
	readTranscriptPage,
	readTurnHead,
	readTurnKeys,
	stageTurnBatch,
} from "./turn-rows";

const classified = { ...scope, compartmentId: 42 };

for (const mode of ["cleanup", "append"] as const) {
	test(`head relabel preserves visibility during ${mode}`, () => {
		const f = fixture();
		try {
			f.merge("User: one\nAssistant: two\nUser: three");
			const revision = f.head().turn_revision;
			const stage = beginTurnStage(f.owner, scope, revision);
			while (cleanTurnRows(f.owner, scope, stage)) {}
			stageTurnBatch(f.owner, scope, stage, { retire: f.parts(revision).slice(-1), insert: [] }, 0, now);
			appendTranscriptTurn(f.owner, scope, revision, { role: "user", content: "live" }, now);
			f.db.exec(
				"INSERT INTO compartments(id,key) VALUES(42,'review'); UPDATE session_transcripts SET compartment_id=42 WHERE agent_id='alice'",
			);
			const head = readTurnHead(f.owner, classified);
			if (!head) throw new Error("Head missing");
			const text = (rev: number) =>
				readTranscriptPage(f.owner, classified, rev, "forward", 1024, null).bytes.toString();
			const expected = "User: one\nAssistant: two\nUser: three\nUser: live";
			if (mode === "cleanup") {
				expect(text(head.turn_revision)).toBe(expected);
				while (cleanTurnRows(f.owner, classified)) expect(text(head.turn_revision)).toBe(expected);
			} else appendTranscriptTurn(f.owner, classified, head.turn_revision, { role: "assistant", content: "new" }, now);
			const current = readTurnHead(f.owner, classified);
			if (!current) throw new Error("Head missing");
			expect(text(current.turn_revision)).toBe(`${expected}${mode === "append" ? "\nAssistant: new" : ""}`);
			expect(() => readTurnKeys(f.owner, scope, current.turn_revision, null)).toThrow();
		} finally {
			f.handle.close();
		}
	});
}

for (const [first, reply] of [
	["hello", `\n${"x".repeat(500_000)}`],
	["see the report\nDone.", "he report"],
]) {
	test(`staged assistant never compares as user (${first})`, () => {
		const f = fixture();
		try {
			f.merge(`User: ${first}`);
			const rev = f.head().turn_revision;
			const stage = beginTurnStage(f.owner, scope, rev);
			while (cleanTurnRows(f.owner, scope, stage)) {}
			const keys = f.keys(rev);
			const last = keys.at(-1);
			if (!last) throw new Error("Missing user turn");
			const plan = planLargeLiveTurn(
				keys,
				f.head().content_bytes,
				{ role: "assistant", content: reply },
				{ role: "user", digest: last.digest, content: first, capturedAt: now, parts: f.parts(rev) },
			);
			for (const [i, batch] of plan.batches.entries()) stageTurnBatch(f.owner, scope, stage, batch, i, now);
			publishTurnStage(f.owner, scope, stage, plan, now);
			expect(f.render()).toBe(`User: ${first}\nAssistant: ${reply}`);
		} finally {
			f.handle.close();
		}
	});
}

test("exact repeated capture preserves both user turns but suppresses retries", () => {
	const f = fixture();
	try {
		const append = (at: string) => {
			const args = [f.owner, scope, f.head().turn_revision, { role: "user", content: "yes" }, at, true] as const;
			return Reflect.apply(appendTranscriptTurn, undefined, args);
		};
		expect(append(now)).toBe(true);
		expect(append("2026-12-28T00:01:00.000Z")).toBe(true);
		expect(append("2026-12-28T00:01:00.000Z")).toBe(false);
		expect(f.render()).toBe("User: yes\nUser: yes");
	} finally {
		f.handle.close();
	}
});

test("empty-turn prefix obeys the string merge", () => {
	const f = fixture();
	try {
		const old = "Assistant: \nAssistant: ";
		const snapshot = "Assistant: \nAssistant: \r\nAssistant: ";
		f.merge(old);
		f.merge(snapshot);
		expect(f.render()).toBe(mergeTranscriptContent(old, snapshot));
	} finally {
		f.handle.close();
	}
});

test("growth compares normalized trailing newlines", () => {
	const f = fixture();
	try {
		appendTranscriptTurn(f.owner, scope, 0, { role: "assistant", content: "Let\n" }, now);
		appendTranscriptTurn(f.owner, scope, 1, { role: "assistant", content: "Let\nmore" }, now);
		expect(f.render()).toBe("Assistant: Let\nmore");
	} finally {
		f.handle.close();
	}
});

test("cleanup using an active stage token cannot erase its staged batch", () => {
	const f = fixture();
	try {
		f.merge("User: before");
		const { stage, plan } = f.prepare("User: before\nAssistant: after");
		for (const [i, batch] of plan.batches.entries()) stageTurnBatch(f.owner, scope, stage, batch, i, now);
		expect(cleanTurnRows(f.owner, scope, stage)).toBe(false);
		expect(f.render()).toBe("User: before");
		publishTurnStage(f.owner, scope, stage, plan, now);
		expect(f.render()).toBe("User: before\nAssistant: after");
	} finally {
		f.handle.close();
	}
});
