import { open } from "@signet/core-binding";
import { BATCH_ROWS } from "../turn-parts";
import { planTurnSnapshot, snapshotTurns } from "../turn-row-merge";
import {
	beginTurnStage,
	cleanTurnRows,
	publishTurnStage,
	readTranscriptPage,
	readTurnHead,
	readTurnKeys,
	readTurnParts,
	stageTurnBatch,
	type StoredPart,
	type TurnDb,
	type TurnKey,
	type TurnScope,
} from "../turn-rows";

export const now = "2026-12-28T00:00:00.000Z";
export const scope: TurnScope = { agentId: "alice", sessionKey: "same", compartmentId: null };
export const P = snapshotTurns;

export function fixture(path = ":memory:", seed = true, target = scope) {
	const handle = open(path, { networkFilesystem: false, now });
	const db = handle.connection();
	const sql: { query: string; args: unknown[] }[] = [];
	const trace = (query: string, args: unknown[]) => {
		if (!sql.some((entry) => entry.query === query)) sql.push({ query, args });
	};
	const statements = new Map<string, ReturnType<typeof db.prepare>>();
	const owner: TurnDb = {
		transaction: (fn) => db.transaction(fn),
		prepare(query: string) {
			let statement = statements.get(query);
			if (!statement) {
				statement = db.prepare(query);
				statements.set(query, statement);
			}
			const prepared = statement;
			return {
				run: (...args: unknown[]) => {
					trace(query, args);
					return prepared.run(...args);
				},
				get: (...args: unknown[]) => {
					trace(query, args);
					return prepared.get(...args);
				},
				all: (...args: unknown[]) => {
					trace(query, args);
					return prepared.all(...args);
				},
			};
		},
	};
	if (seed)
		db.exec(
			"INSERT OR IGNORE INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage) VALUES('alice','same','','2026-12-28',1),('bob','same','','2026-12-28',0)",
		);
	function head() {
		const head = readTurnHead(owner, target);
		if (!head) throw new Error("Head missing");
		return head;
	}
	function render(revision = head().turn_revision) {
		const buffers: Uint8Array[] = [];
		let cursor: ReturnType<typeof readTranscriptPage>["cursor"] = null;
		do {
			const page = readTranscriptPage(owner, target, revision, "forward", 1048576, cursor);
			buffers.push(page.bytes);
			cursor = page.cursor;
		} while (cursor);
		return Buffer.concat(buffers).toString("utf8");
	}
	function keys(revision: number) {
		const rows: TurnKey[] = [];
		let after = null;
		for (;;) {
			const page = readTurnKeys(owner, target, revision, after);
			rows.push(...page);
			const last = page.at(-1);
			if (!last || page.length < BATCH_ROWS) return rows;
			after = last.position;
		}
	}
	function parts(revision: number) {
		const rows: StoredPart[] = [];
		let after = null;
		for (;;) {
			const page = readTurnParts(owner, target, revision, after);
			rows.push(...page);
			const last = page.at(-1);
			if (!last || page.length < BATCH_ROWS) return rows;
			after = last;
		}
	}
	function prepare(snapshot: string) {
		const current = head();
		const revision = current.turn_revision;
		const stage = beginTurnStage(owner, target, revision);
		while (cleanTurnRows(owner, target, stage)) {}
		const prior = keys(revision);
		const fast = planTurnSnapshot(prior, current.content_bytes, snapshot);
		const plan =
			fast === "read-text"
				? planTurnSnapshot(prior, current.content_bytes, snapshot, { text: render(revision), parts: parts(revision) })
				: fast;
		if (plan === "read-text") throw new Error("Planning did not consume supplied text");
		return { stage, plan };
	}
	function merge(snapshot: string) {
		const { stage, plan } = prepare(snapshot);
		for (const [i, batch] of plan.batches.entries()) stageTurnBatch(owner, target, stage, batch, i, now);
		publishTurnStage(owner, target, stage, plan, now);
		while (cleanTurnRows(owner, target)) {}
		return plan;
	}
	return { handle, db, owner, head, render, keys, parts, prepare, merge, sql };
}
