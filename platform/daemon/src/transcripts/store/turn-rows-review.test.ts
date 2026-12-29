import { expect, test } from "bun:test";
import { fixture, now, scope } from "./fixtures/turn-rows";
import { planLargeLiveTurn, planTurnSnapshot } from "./turn-row-merge";
import { BATCH_BYTES, BATCH_ROWS, LIVE_BYTES, PART_BYTES, liveTurnAction } from "./turn-parts";
import type { TranscriptTurn } from "./jsonl";
import { mergeTranscriptContent } from "./turn-merge";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	StaleTranscriptWrite,
	publishTurnStage,
	readTranscriptPage,
	readTurnHead,
	readTurnKeys,
	readTurnTail,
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
			const tail = readTurnTail(f.owner, scope, rev);
			if (!tail || tail.afterPart !== null) throw new Error("Missing complete user tail");
			expect(tail.key).toMatchObject({ role: "user", capturedAt: now, digest: keys.at(-1)?.digest });
			expect(tail.body).toBe(first ?? "");
			const plan = planLargeLiveTurn(
				keys,
				f.head().content_bytes,
				{ role: "assistant", content: reply },
				{ ...tail.key, content: tail.body, parts: tail.parts },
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

test("live replacement fits the shared part budget even near preferred split points", () => {
	const f = fixture();
	try {
		const append = (content: string) =>
			appendTranscriptTurn(f.owner, scope, f.head().turn_revision, { role: "assistant", content }, now);
		const shape = `${"x".repeat(PART_BYTES / 2 + 6)} `.repeat(BATCH_ROWS);
		const old = shape.slice(0, LIVE_BYTES - "\nAssistant: \nmore".length);
		expect(append(old)).toBe(true);
		expect(append(`${old}\nmore`)).toBe(true);
		expect(f.head().turn_count).toBe(1);
		expect(
			Number(f.db.prepare("SELECT count(*) AS n FROM session_transcript_turns WHERE agent_id='alice'").get()?.n),
		).toBeLessThanOrEqual(BATCH_ROWS);
		expect(() => append(`${old}\nmore\n${shape.slice(0, PART_BYTES * 4)}`)).toThrow("require staging");
		expect(f.render()).toBe(`Assistant: ${old}\nmore`);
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
		expect(cleanTurnRows(f.owner, scope)).toBe(false);
		expect(cleanTurnRows(f.owner, scope, stage)).toBe(false);
		expect(f.render()).toBe("User: before");
		publishTurnStage(f.owner, scope, stage, plan, now);
		expect(f.render()).toBe("User: before\nAssistant: after");
	} finally {
		f.handle.close();
	}
});

for (const name of ["cleanup", "purge"] as const) {
	test(`${name} refuses a stale compartment instead of reporting completion`, () => {
		const f = fixture();
		try {
			f.merge("User: retain");
			f.db.exec(
				"INSERT INTO compartments(id,key) VALUES(42,'review'); UPDATE session_transcripts SET compartment_id=42 WHERE agent_id='alice'",
			);
			const run = name === "cleanup" ? cleanTurnRows : deleteTurnRows;
			expect(() => run(f.owner, scope)).toThrow(StaleTranscriptWrite);
			const head = readTurnHead(f.owner, classified);
			if (!head) throw new Error("Missing relabeled head");
			expect(readTranscriptPage(f.owner, classified, head.turn_revision, "forward", 1024, null).bytes.toString()).toBe(
				"User: retain",
			);
			expect(deleteTurnRows(f.owner, classified)).toBe(true);
			expect(readTurnHead(f.owner, classified)?.turn_revision).toBe(head.turn_revision + 1);
			while (deleteTurnRows(f.owner, classified)) {}
			expect(deleteTurnRows(f.owner, classified)).toBe(false);
		} finally {
			f.handle.close();
		}
	});
}

const reply = { role: "assistant", capturedAt: now, digest: "old", content: "one" } as const;
const actions: readonly [
	string,
	TranscriptTurn,
	Parameters<typeof liveTurnAction>[2],
	string | undefined,
	ReturnType<typeof liveTurnAction>,
][] = [
	["empty turn", { role: "assistant", content: "" }, undefined, undefined, "nothing"],
	["role mismatch", { role: "user", content: "one" }, { ...reply, digest: "new" }, undefined, "append"],
	["exact never replaces", { role: "assistant", content: "one\ntwo" }, reply, now, "append"],
	["user never replaces", { role: "user", content: "one\ntwo" }, { ...reply, role: "user" }, undefined, "append"],
	[
		"missing tail content",
		{ role: "assistant", content: "\ntwo" },
		{ role: "assistant", capturedAt: now, digest: "old" },
		undefined,
		"append",
	],
	["growth on a partial line", { role: "assistant", content: "onerous" }, reply, undefined, "append"],
];
for (const [name, turn, tail, at, action] of actions)
	test(`live action: ${name} → ${action}`, () => expect(liveTurnAction(turn, "new", tail, at)).toBe(action));

test("staging rejects batches above the part and aggregate byte budgets without advancing", () => {
	const f = fixture();
	try {
		const stage = beginTurnStage(f.owner, scope, 0);
		expect(cleanTurnRows(f.owner, scope, stage)).toBe(false);
		const part = { position: Uint8Array.of(128), part: 0, role: "user", digest: "ab".repeat(32) } as const;
		for (const [count, size] of [
			[1, PART_BYTES + 1],
			[BATCH_BYTES / PART_BYTES + 1, PART_BYTES],
		] as const) {
			const insert = Array.from({ length: count }, (_, i) => ({ ...part, part: i, content: "x".repeat(size) }));
			expect(() => stageTurnBatch(f.owner, scope, stage, { insert, retire: [] }, 0, now)).toThrow("byte budget");
		}
		expect(f.head().turn_staging).toBe(`${stage.token}:0`);
	} finally {
		f.handle.close();
	}
});

test("empty suffix turn disallows a strict fast extension", () => {
	const f = fixture();
	try {
		f.merge("User: existing");
		const head = f.head();
		expect(planTurnSnapshot(f.keys(head.turn_revision), head.content_bytes, "User: existing\nAssistant: ")).toBe(
			"read-text",
		);
	} finally {
		f.handle.close();
	}
});

test("tail pages reassemble one published turn and reject stale pins", () => {
	const f = fixture();
	try {
		const body = `User: literal ${"界".repeat(BATCH_BYTES / 2)}`;
		f.merge(`User: older\nAssistant: ${body}`);
		const rev = f.head().turn_revision;
		const first = readTurnTail(f.owner, scope, rev);
		if (!first || first.afterPart === null) throw new Error("Expected multipart continuation");
		expect(first.key.role).toBe("assistant");
		expect(first.key.capturedAt).toBe(now);
		expect(first.parts.reduce((n, part) => n + part.bytes, 0)).toBeLessThanOrEqual(BATCH_BYTES);
		const last = readTurnTail(f.owner, scope, rev, first.afterPart);
		if (!last) throw new Error("Missing tail continuation");
		expect(last.key).toEqual(first.key);
		expect(last.afterPart).toBeNull();
		expect(first.body + last.body).toBe(body);
		expect(() => readTurnTail(f.owner, classified, rev)).toThrow(StaleTranscriptWrite);
		appendTranscriptTurn(f.owner, scope, rev, { role: "user", content: "new" }, now);
		expect(() => readTurnTail(f.owner, scope, rev, first.afterPart ?? -1)).toThrow(StaleTranscriptWrite);
	} finally {
		f.handle.close();
	}
});

test("large live plan rejects stale tail metadata", () => {
	const keys = [{ position: Uint8Array.of(128), digest: "old" }];
	expect(() =>
		planLargeLiveTurn(keys, 10, { role: "user", content: "next" }, { ...reply, digest: "stale", parts: [] }),
	).toThrow("tail metadata");
});

test("snapshot and large live plans reject output above the conversation limit", () => {
	const f = fixture();
	try {
		f.merge("User: existing");
		const keys = f.keys(f.head().turn_revision);
		const bytes = 256 * BATCH_BYTES;
		expect(() => planTurnSnapshot(keys, bytes, "User: existing\nAssistant: next")).toThrow(
			"Merged transcript exceeds conversation limit",
		);
		const tail = keys[0];
		if (!tail) throw new Error("Missing fixture tail");
		expect(() =>
			planLargeLiveTurn(
				keys,
				bytes,
				{ role: "assistant", content: "next" },
				{ ...reply, role: "user", digest: tail.digest, parts: [] },
			),
		).toThrow("Live transcript exceeds conversation limit");
	} finally {
		f.handle.close();
	}
});
