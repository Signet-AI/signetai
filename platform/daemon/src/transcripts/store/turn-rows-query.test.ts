import { expect, test } from "bun:test";
import { fixture, now, scope } from "./__tests__/turn-rows";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	publishTurnStage,
	readTranscriptPage,
	readTurnTail,
	seekTranscriptByte,
	stageTurnBatch,
} from "./turn-rows";

test("owner queries use indexes before and after ANALYZE", () => {
	const f = fixture();
	try {
		f.merge(Array.from({ length: 1510 }, (_, i) => `User: line-${i}`).join("\n"));
		const first = f.keys(f.head().turn_revision)[0];
		if (!first) throw new Error("Fixture missing a turn");
		const revision = f.head().turn_revision;
		f.parts(revision);
		const offset = Buffer.byteLength(f.render().split("\n").slice(0, 1501).join("\n"));
		let found = seekTranscriptByte(f.owner, scope, revision, offset);
		expect(found.kind).toBe("more");
		while (found.kind === "more") found = seekTranscriptByte(f.owner, scope, revision, found.remaining, found.after);
		if (found.kind !== "found") throw new Error("Seek did not reach requested byte");
		const expected = "\nUser: line-1501";
		expect(
			readTranscriptPage(
				f.owner,
				scope,
				revision,
				"forward",
				Buffer.byteLength(expected),
				found.cursor,
			).bytes.toString(),
		).toBe(expected);
		for (const dir of ["forward", "backward"] as const) {
			const page = readTranscriptPage(f.owner, scope, revision, dir, 3, null);
			readTranscriptPage(f.owner, scope, revision, dir, 3, page.cursor);
			readTranscriptPage(f.owner, scope, revision, dir, 3, null, first.position);
		}
		const { stage, plan } = f.prepare(`User: prepended\n${f.render()}`);
		stageTurnBatch(f.owner, scope, stage, { retire: [{ position: first.position, part: 0 }], insert: [] }, 0, now);
		for (const [i, batch] of plan.batches.entries()) stageTurnBatch(f.owner, scope, stage, batch, i + 1, now);
		readTurnTail(f.owner, scope, revision);
		readTurnTail(f.owner, scope, revision, 0);
		beginTurnStage(f.owner, scope, revision);
		appendTranscriptTurn(f.owner, scope, revision, { role: "assistant", content: "one" }, now);
		appendTranscriptTurn(f.owner, scope, f.head().turn_revision, { role: "assistant", content: "one\ntwo" }, now);
		while (cleanTurnRows(f.owner, scope)) {}
		const idle = beginTurnStage(f.owner, scope, f.head().turn_revision);
		while (cleanTurnRows(f.owner, scope, idle)) {}
		publishTurnStage(f.owner, scope, idle, { count: 0, bytes: 0, batches: [], change: "" }, now);
		while (deleteTurnRows(f.owner, scope)) {}
		for (const analyze of [false, true]) {
			if (analyze) {
				f.db.exec(
					"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage) VALUES('alice','same','','now',1)",
				);
				f.merge(Array.from({ length: 1510 }, (_, i) => `User: stats-${i}`).join("\n"));
				f.db.exec("ANALYZE");
			}
			let retirePlans = 0;
			for (const { query, args } of f.sql)
				for (const row of f.db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).all(...args)) {
					if (/^UPDATE session_transcript_turns .*retired=\? WHERE .*position=\?/.test(query)) {
						retirePlans++;
						expect(row.detail).toMatch(/idx_session_transcript_turns_position .*position=\?/);
					}
					if (
						/\bSCAN\s+(session_transcript_turns|session_transcripts)\b/.test(row.detail) ||
						/USE TEMP B-TREE/.test(row.detail)
					)
						throw new Error(`${row.detail}: ${query}`);
				}
			expect(retirePlans).toBe(2);
		}
		expect(f.sql.length).toBeGreaterThan(20);
	} finally {
		f.handle.close();
	}
});
