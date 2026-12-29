import { hasPendingFtsAdmissionRepair } from "@signet/core";
import { prepareTypedStatement } from "../../db/owner/accessor";
import { sessionKeyForms } from "../../sessions/end-state";
import { UNFINISHED_LIVE_TURN_SQL } from "../capture/owner";
import {
	decodeCursor,
	encodeCursor,
	readTranscriptMetadata,
	type TranscriptReadPin,
	type TranscriptReadRequest,
	type TranscriptReadResult,
	type WirePosition,
} from "./transcript-reader";
import { BATCH_BYTES, BATCH_ROWS, type TurnPart } from "./turn-parts";
import {
	cleanParts,
	insertTurnParts,
	readPage,
	readTurnHead,
	StaleTranscriptWrite,
	type TurnDb,
	type TurnScope,
} from "./turn-rows";

type ConversionDb = TurnDb & Parameters<typeof hasPendingFtsAdmissionRepair>[0];
type WireCursor = Extract<TranscriptReadRequest, { action: "page" }>["cursor"];

export type ConversionSource = {
	readonly pin: TranscriptReadPin;
	readonly updatedAt: string | null;
	readonly changeMarker: string | null;
	readonly generation: number;
};

export type ConversionStage = { readonly parts: number; readonly lastId: number };

export type ConversionCandidate = {
	readonly source: ConversionSource;
	readonly rowid: number;
	readonly waits: boolean;
	readonly databasePath: string;
};

export type ConversionRequest =
	| { readonly op: "backlog"; readonly agentId: string | null }
	| { readonly op: "next"; readonly later: readonly number[] }
	| { readonly op: "clear"; readonly source: ConversionSource }
	| { readonly op: "stage"; readonly source: ConversionSource; readonly parts: readonly WirePosition<TurnPart>[] }
	| { readonly op: "page"; readonly source: ConversionSource; readonly cursor: WireCursor }
	| {
			readonly op: "publish";
			readonly source: ConversionSource;
			readonly stage: ConversionStage;
			readonly turns: number;
	  }
	| {
			readonly op: "refuse";
			readonly source: ConversionSource;
			readonly stage: ConversionStage | null;
			readonly reason: string;
	  };

export type ConversionReply =
	| { readonly kind: "idle" }
	| { readonly kind: "backlog"; readonly backlog: ConversionBacklog }
	| { readonly kind: "indexing" }
	| { readonly kind: "candidate"; readonly candidate: ConversionCandidate }
	| { readonly kind: "changed" }
	| { readonly kind: "more" }
	| { readonly kind: "done" }
	| { readonly kind: "staged"; readonly lastId: number }
	| { readonly kind: "page"; readonly page: Extract<TranscriptReadResult, { action: "page" }> };

const KEY = "agent_id=? AND session_key=?";
const REFUSAL = Uint8Array.of(1);
const TEXT_VERSION = "COALESCE(t.content_hash,'')||' '||COALESCE(t.updated_at,'')";
const REFUSED = `session_transcript_turns r WHERE r.agent_id=t.agent_id AND r.session_key=t.session_key AND r.position=x'01' AND r.part=0 AND r.role IS NULL AND r.captured_at=${TEXT_VERSION}`;
const KEY_FORMS =
	"(t.session_key,IIF(t.session_key GLOB 'session:*',substr(t.session_key,9),'session:'||t.session_key))";
const TEXT_SESSIONS = "session_transcripts t INDEXED BY idx_session_transcripts_text WHERE t.turn_storage=0";
const NEWEST = "COALESCE(t.updated_at,t.created_at) DESC,t.rowid DESC";

function readSource(db: TurnDb, agentId: string, sessionKey: string): ConversionSource | undefined {
	const metadata = readTranscriptMetadata(db, agentId, sessionKey);
	if (metadata?.pin.mode !== 0) return undefined;
	const deletion = prepareTypedStatement<{ generation: number; blocked: number }>(
		db,
		"SELECT COALESCE(MAX(generation),0) AS generation,COALESCE(MAX(blocked),0) AS blocked FROM session_transcript_deletions WHERE agent_id=? AND session_key IN (?,?)",
	).get(agentId, ...sessionKeyForms(sessionKey));
	if (!deletion || deletion.blocked) return undefined;
	const { pin, updatedAt, changeMarker } = metadata;
	return { pin, updatedAt, changeMarker, generation: deletion.generation };
}

function requireSource(db: TurnDb, { pin, updatedAt, changeMarker, generation }: ConversionSource): TurnScope {
	const current = readSource(db, pin.scope.agentId, pin.scope.sessionKey);
	if (current?.generation !== generation) throw new StaleTranscriptWrite("Transcript deletion generation changed");
	if (
		current.changeMarker !== changeMarker ||
		current.updatedAt !== updatedAt ||
		current.pin.bytes !== pin.bytes ||
		current.pin.revision !== pin.revision
	)
		throw new StaleTranscriptWrite("Transcript text changed");
	return current.pin.scope;
}

function requireStage(db: TurnDb, scope: TurnScope, { parts, lastId }: ConversionStage): void {
	const stored = prepareTypedStatement<ConversionStage>(
		db,
		`SELECT COUNT(*) AS parts,COALESCE(MAX(id),0) AS lastId FROM session_transcript_turns WHERE ${KEY}`,
	).get(scope.agentId, scope.sessionKey);
	if (stored?.parts !== parts || stored.lastId !== lastId)
		throw new StaleTranscriptWrite("Staged transcript parts changed");
}

function removeRefusal(db: TurnDb, scope: TurnScope): void {
	db.prepare(`DELETE FROM session_transcript_turns WHERE ${KEY} AND position=? AND part=0 AND role IS NULL`).run(
		scope.agentId,
		scope.sessionKey,
		REFUSAL,
	);
}

function nextCandidate(db: ConversionDb, later: readonly number[]): ConversionReply {
	const row = prepareTypedStatement<{ rowid: number; agent_id: string; session_key: string; waits: number }>(
		db,
		`SELECT t.rowid,t.agent_id,t.session_key,(t.rowid IN (SELECT value FROM json_each(?)) OR EXISTS(
			SELECT 1 FROM transcript_capture_jobs WHERE agent_id=t.agent_id AND session_key IN ${KEY_FORMS} AND ${UNFINISHED_LIVE_TURN_SQL}
		)) AS waits FROM ${TEXT_SESSIONS}
		AND NOT EXISTS(SELECT 1 FROM ${REFUSED})
		AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=t.agent_id AND d.session_key IN ${KEY_FORMS} AND d.blocked<>0)
		ORDER BY waits,${NEWEST} LIMIT 1`,
	).get(JSON.stringify(later));
	if (!row) return { kind: "idle" };
	if (
		hasPendingFtsAdmissionRepair(db, "session_transcript_turns_fts") ||
		hasPendingFtsAdmissionRepair(db, "session_transcripts_fts")
	)
		return { kind: "indexing" };
	const source = readSource(db, row.agent_id, row.session_key);
	if (!source) return { kind: "changed" };
	return {
		kind: "candidate",
		candidate: { source, rowid: row.rowid, waits: row.waits !== 0, databasePath: databasePath(db) },
	};
}

function databasePath(db: Parameters<typeof prepareTypedStatement>[0]): string {
	const file = prepareTypedStatement<{ file: string }>(
		db,
		"SELECT file FROM pragma_database_list WHERE name='main'",
	).get()?.file;
	if (!file) throw new Error("Transcript conversion requires durable database storage");
	return file;
}

function stageParts(db: TurnDb, scope: TurnScope, revision: number, wire: readonly WirePosition<TurnPart>[]): number {
	const bytes = wire.reduce((n, { content }) => n + Buffer.byteLength(content), 0);
	if (wire.length > BATCH_ROWS || bytes > BATCH_BYTES) throw new RangeError("Transcript batch exceeds its budget");
	const parts = wire.map((part) => ({ ...part, position: Buffer.from(part.position, "hex") }));
	insertTurnParts(db, scope, revision, parts, null);
	return (
		prepareTypedStatement<{ seq: number }>(
			db,
			"SELECT seq FROM sqlite_sequence WHERE name='session_transcript_turns'",
		).get()?.seq ?? 0
	);
}

export function executeTranscriptConversion(db: ConversionDb, request: ConversionRequest): ConversionReply {
	try {
		return db.transaction((): ConversionReply => {
			if (request.op === "backlog") return { kind: "backlog", backlog: readConversionBacklog(db, request.agentId) };
			if (request.op === "next") return nextCandidate(db, request.later);
			const { source } = request;
			const scope = requireSource(db, source);
			const revision = source.pin.revision + 1;
			const key = [scope.agentId, scope.sessionKey];
			switch (request.op) {
				case "clear":
					removeRefusal(db, scope);
					return { kind: cleanParts(db, scope, "position", "1", []) ? "more" : "done" };
				case "stage":
					return { kind: "staged", lastId: stageParts(db, scope, revision, request.parts) };
				case "page": {
					const head = readTurnHead(db, scope);
					if (!head) throw new StaleTranscriptWrite("Transcript head disappeared");
					const staged = { ...head, turn_revision: revision, turn_canceled: 0 };
					const page = readPage(db, scope, staged, false, BATCH_BYTES, decodeRowCursor(request.cursor));
					return {
						kind: "page",
						page: {
							action: "page",
							bytes: Buffer.from(page.bytes).toString("base64"),
							cursor: encodeCursor(page.cursor),
						},
					};
				}
				case "publish":
					requireStage(db, scope, request.stage);
					db.prepare(
						`UPDATE session_transcripts SET turn_storage=1,content='',turn_revision=?,turn_canceled=0,turn_staging=NULL,turn_count=?,content_bytes=? WHERE ${KEY}`,
					).run(revision, request.turns, source.pin.bytes, ...key);
					return { kind: "done" };
				case "refuse":
					if (request.stage) requireStage(db, scope, request.stage);
					removeRefusal(db, scope);
					db.prepare(
						`INSERT INTO session_transcript_turns(agent_id,session_key,position,part,revision,captured_at,content) SELECT agent_id,session_key,?,0,?,${TEXT_VERSION},? FROM session_transcripts t WHERE ${KEY}`,
					).run(REFUSAL, revision, request.reason, ...key);
					return { kind: "done" };
			}
		})();
	} catch (error) {
		if (error instanceof StaleTranscriptWrite) return { kind: "changed" };
		throw error;
	}
}

function decodeRowCursor(wire: WireCursor) {
	const cursor = decodeCursor(wire);
	if (typeof cursor === "number") throw new TypeError("Invalid staged transcript cursor");
	return cursor;
}

export type ConversionBacklog = {
	readonly remaining: number;
	readonly refused: Readonly<Record<string, number>>;
	readonly next: { readonly bytes: number; readonly databasePath: string } | null;
};

function readConversionBacklog(db: TurnDb, agentId: string | null): ConversionBacklog {
	const agent = agentId === null ? "" : " AND t.agent_id=?";
	const args = agentId === null ? [] : [agentId];
	const rows = prepareTypedStatement<{ reason: string | null; sessions: number }>(
		db,
		`SELECT (SELECT r.content FROM ${REFUSED}) AS reason,COUNT(*) AS sessions FROM ${TEXT_SESSIONS}${agent} GROUP BY reason`,
	).all(...args);
	const next = prepareTypedStatement<{ bytes: number }>(
		db,
		`SELECT octet_length(content) AS bytes FROM session_transcripts WHERE rowid=(SELECT t.rowid FROM ${TEXT_SESSIONS}${agent} AND NOT EXISTS(SELECT 1 FROM ${REFUSED}) ORDER BY ${NEWEST} LIMIT 1)`,
	).get(...args);
	return {
		remaining: rows.find(({ reason }) => reason === null)?.sessions ?? 0,
		refused: Object.fromEntries(rows.flatMap(({ reason, sessions }) => (reason === null ? [] : [[reason, sessions]]))),
		next: next ? { bytes: next.bytes, databasePath: databasePath(db) } : null,
	};
}
