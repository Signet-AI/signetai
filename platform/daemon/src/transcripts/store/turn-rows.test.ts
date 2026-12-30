import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeTranscriptContent } from "./turn-merge";
import { planLiveTurnBatch } from "./turn-row-merge";
import { fixture, now, P, scope } from "./__tests__/turn-rows";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	publishTurnStage,
	readTranscriptPage,
	readTurnHead,
	readTurnTail,
	stageTurnBatch,
	StaleTranscriptWrite,
} from "./turn-rows";

test("250 pairs and 250 histories match the unchanged string merge", async () => {
	const f = fixture();
	let seed = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x12345678;
	const rand = (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
	const bodies = [
		"",
		"a",
		"a b",
		"a\nb",
		"a\r\nb",
		"a\n\nb",
		"é 😀",
		"one User: label",
		"label Assistant: text",
		"html\n\n",
		"a\n b",
	];
	const copy = () =>
		[
			rand(2) ? "leading\ntext" : "",
			...Array.from({ length: 1 + rand(6) }, () => `${rand(2) ? "User" : "Assistant"}: ${bodies[rand(bodies.length)]}`),
		]
			.filter(Boolean)
			.join(rand(3) ? "\n" : "\r\n");
	function check(snapshot: string, previous: string) {
		const expected = P(mergeTranscriptContent(previous, snapshot));
		f.merge(snapshot);
		const text = f.render();
		expect(text).toBe(mergeTranscriptContent(previous, snapshot));
		expect(f.head().turn_count).toBe(expected.length);
		expect(f.head().content_bytes).toBe(Buffer.byteLength(text));
		f.sql.length = 0;
		return text;
	}
	try {
		for (let i = 0; i < 250; i++) {
			if (i % 10 === 0) await Bun.sleep(0);
			f.db.exec("SAVEPOINT sample");
			check(copy(), check(copy(), ""));
			f.db.exec("ROLLBACK TO sample; RELEASE sample");
			f.db.exec("SAVEPOINT history");
			const first = `${copy()}\nUser: q\nAssistant: same`;
			const grown = `${first}\n${bodies[rand(bodies.length)] || "extra"}`;
			const prepended = `User: a\n${grown}`;
			const history = [first, grown, `${prepended}\nUser: a`];
			const further = rand(4);
			for (let n = 0; n < further; n++) history.push(`${history.at(-1)}\n${copy()}`);
			let text = "";
			for (const snapshot of history) text = check(snapshot, text);
			f.db.exec("ROLLBACK TO history; RELEASE history");
		}
	} finally {
		f.handle.close();
	}
}, 600_000);

const oversized = "metric ".repeat(225_000);
const scenarios = [
	{ name: "multipart append", before: "User: start", incoming: `User: start\nAssistant: ${oversized}` },
	{ name: "repeated turns", before: "User: a", incoming: `${"User: a\n".repeat(64)}User: b` },
	{
		name: "multipart replacement",
		before: `User: q\nAssistant: ${oversized}`,
		incoming: `User: q\nAssistant: ${oversized}\ncontinuation`,
	},
];

for (const { name, before, incoming } of scenarios)
	test(`each ${name} interruption preserves an entire revision`, () => {
		const dir = mkdtempSync(join(tmpdir(), "signet-revision-"));
		try {
			const expected = P(mergeTranscriptContent(before, incoming));
			let tested = 0;
			for (let cut = 0; ; cut++) {
				const path = join(dir, `${cut}.db`);
				let f = fixture(path);
				try {
					f.merge(before);
					let stage: ReturnType<typeof beginTurnStage> | undefined;
					let plan: ReturnType<typeof f.prepare>["plan"] | undefined;
					let step = 0;
					if (step++ < cut) stage = beginTurnStage(f.owner, scope, f.head().turn_revision);
					if (stage && step++ < cut) {
						const prepared = f.prepare(incoming);
						stage = prepared.stage;
						plan = prepared.plan;
					}
					if (stage && plan) {
						for (const [i, batch] of plan.batches.entries())
							if (step++ < cut) stageTurnBatch(f.owner, scope, stage, batch, i, now);
						if (step++ < cut) {
							publishTurnStage(f.owner, scope, stage, plan, now);
							while (step++ < cut && cleanTurnRows(f.owner, scope)) {}
						}
					}
					f.handle.close();
					f = fixture(path, false);
					const recovered = P(f.render());
					if (JSON.stringify(recovered) !== JSON.stringify(expected)) expect(recovered).toEqual(P(before));
					f.merge(incoming);
					expect(P(f.render())).toEqual(expected);
					tested++;
					if (cut >= step) break;
				} finally {
					f.handle.close();
				}
			}
			expect(tested).toBeGreaterThan(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 600_000);

for (const writer of ["append", "delete", "merge"])
	test(`a competing ${writer} fences every staging boundary`, () => {
		const f = fixture();
		try {
			const before = "User: q\nAssistant: one";
			const snapshot = `User: q\nAssistant: one\n${oversized}\nUser: end`;
			for (let cut = 0; ; cut++) {
				f.db.exec("SAVEPOINT competing");
				f.merge(before);
				const { stage, plan } = f.prepare(snapshot);
				if (cut > plan.batches.length) {
					f.db.exec("ROLLBACK TO competing; RELEASE competing");
					break;
				}
				for (const [i, batch] of plan.batches.slice(0, cut).entries())
					stageTurnBatch(f.owner, scope, stage, batch, i, now);
				expect(f.render()).toBe(before);
				if (writer === "append") {
					beginTurnStage(f.owner, scope, stage.revision);
					expect(() => publishTurnStage(f.owner, scope, stage, plan, now)).toThrow(StaleTranscriptWrite);
					appendTranscriptTurn(
						f.owner,
						scope,
						stage.revision,
						{ role: "assistant", content: "one\nnew evidence" },
						now,
					);
					expect(() =>
						publishTurnStage(f.owner, scope, { ...stage, revision: f.head().turn_revision }, plan, now),
					).toThrow(StaleTranscriptWrite);
					expect(f.render()).toBe("User: q\nAssistant: one\nnew evidence");
					const pending = beginTurnStage(f.owner, scope, f.head().turn_revision);
					appendTranscriptTurn(f.owner, scope, f.head().turn_revision, { role: "user", content: "live" }, now);
					expect(() => cleanTurnRows(f.owner, scope, pending)).toThrow(StaleTranscriptWrite);
					expect(f.render()).toBe("User: q\nAssistant: one\nnew evidence\nUser: live");
					while (cleanTurnRows(f.owner, scope)) {}
					f.merge("User: q\nAssistant: one\nnew evidence\nUser: live\nAssistant: next");
					expect(f.render()).toBe("User: q\nAssistant: one\nnew evidence\nUser: live\nAssistant: next");
				} else if (writer === "delete") {
					deleteTurnRows(f.owner, scope);
					expect(() => f.render(stage.revision)).toThrow(StaleTranscriptWrite);
					while (deleteTurnRows(f.owner, scope)) {}
					expect(readTurnHead(f.owner, scope)).toBeUndefined();
				} else {
					const next = beginTurnStage(f.owner, scope, stage.revision);
					expect(() => stageTurnBatch(f.owner, scope, next, { retire: [], insert: [] }, 0, now)).toThrow(
						StaleTranscriptWrite,
					);
					expect(() => cleanTurnRows(f.owner, scope, stage)).toThrow(StaleTranscriptWrite);
					f.merge(`${before}\nUser: replacement`);
					expect(f.render()).toBe(`${before}\nUser: replacement`);
				}
				expect(() => publishTurnStage(f.owner, scope, stage, plan, now)).toThrow(StaleTranscriptWrite);
				f.db.exec("ROLLBACK TO competing; RELEASE competing");
			}
		} finally {
			f.handle.close();
		}
	}, 600_000);

test("takeover cleanup removes previously staged parts before reusing their keys", () => {
	const f = fixture();
	try {
		f.merge("User: before");
		const incoming = "User: before\nAssistant: staged";
		const { stage, plan } = f.prepare(incoming);
		const first = plan.batches[0];
		if (!first) throw new Error("Missing stage batch");
		stageTurnBatch(f.owner, scope, stage, first, 0, now);
		f.merge(incoming);
		expect(f.render()).toBe(incoming);
		expect(f.parts(f.head().turn_revision)).toHaveLength(2);
	} finally {
		f.handle.close();
	}
});

test("revision and token are checked independently", () => {
	const f = fixture();
	try {
		const { stage, plan } = f.prepare("User: staged");
		const batch = plan.batches[0];
		if (!batch) throw new Error("Missing stage batch");
		stageTurnBatch(f.owner, scope, stage, batch, 0, now);
		expect(() => publishTurnStage(f.owner, scope, { ...stage, revision: stage.revision + 1 }, plan, now)).toThrow(
			StaleTranscriptWrite,
		);
		expect(() => publishTurnStage(f.owner, scope, { ...stage, token: "different" }, plan, now)).toThrow(
			StaleTranscriptWrite,
		);
		expect(() => publishTurnStage(f.owner, scope, stage, { ...plan, batches: [...plan.batches, batch] }, now)).toThrow(
			StaleTranscriptWrite,
		);
		expect(f.render()).toBe("");
	} finally {
		f.handle.close();
	}
});

test("a live batch replaces interim replies and advances one revision", () => {
	const f = fixture();
	try {
		f.merge("Assistant: a");
		const revision = f.head().turn_revision;
		expect(
			appendTranscriptTurn(
				f.owner,
				scope,
				revision,
				[
					{ role: "assistant", content: "a\nb" },
					{ role: "assistant", content: "a\nb\nc" },
					{ role: "user", content: "ok" },
				],
				now,
			),
		).toBe(true);
		expect(f.head().turn_revision).toBe(revision + 1);
		expect(f.render()).toBe("Assistant: a\nb\nc\nUser: ok");
		expect(f.head().turn_count).toBe(2);
		expect(f.head().content_bytes).toBe(Buffer.byteLength(f.render()));
		expect(() =>
			appendTranscriptTurn(
				f.owner,
				scope,
				revision + 1,
				[
					{ role: "assistant", content: "untouched" },
					{ role: "user", content: oversized },
				],
				now,
			),
		).toThrow(RangeError);
		expect(f.head().turn_revision).toBe(revision + 1);
		expect(f.render()).toBe("Assistant: a\nb\nc\nUser: ok");
	} finally {
		f.handle.close();
	}
});

test("live retries, oversized staging, and scoped pages respect visible turns", () => {
	const f = fixture();
	try {
		const append = (content: string) =>
			appendTranscriptTurn(f.owner, scope, f.head().turn_revision, { role: "assistant", content }, now);
		expect(append("Let me check")).toBe(true);
		expect(append("Let")).toBe(true);
		expect(append("Let")).toBe(false);
		expect(append("Let\nmore")).toBe(true);
		expect(append("Let")).toBe(false);
		const base = f.render();
		const revision = f.head().turn_revision;
		const keys = f.keys(revision);
		const stage = beginTurnStage(f.owner, scope, revision);
		while (cleanTurnRows(f.owner, scope, stage)) {}
		const prior = readTurnTail(f.owner, scope, revision);
		if (!prior || prior.afterPart !== null) throw new Error("Missing complete live tail");
		const plan = planLiveTurnBatch(
			keys.length,
			f.head().content_bytes,
			[{ role: "assistant", content: `Let\nmore\n${oversized}` }],
			{ ...prior.key, content: prior.body, parts: prior.parts },
		);
		for (const [i, batch] of plan.batches.entries()) stageTurnBatch(f.owner, scope, stage, batch, i, now);
		expect(f.render()).toBe(base);
		publishTurnStage(f.owner, scope, stage, plan, now);
		const at = f.head().turn_revision;
		const tail = readTranscriptPage(f.owner, scope, at, "backward", 65536, null);
		expect(tail.bytes).toEqual(Buffer.from(f.render()).subarray(-65536));
		expect(f.keys(at)).toHaveLength(2);
		expect(() => readTranscriptPage(f.owner, { ...scope, agentId: "wrong" }, at, "forward", 65536, null)).toThrow(
			StaleTranscriptWrite,
		);
		expect(() => readTranscriptPage(f.owner, { ...scope, compartmentId: 99 }, at, "forward", 65536, null)).toThrow(
			StaleTranscriptWrite,
		);
		expect(readTurnHead(f.owner, { ...scope, agentId: "bob" })?.turn_count).toBe(0);
	} finally {
		f.handle.close();
	}
});
