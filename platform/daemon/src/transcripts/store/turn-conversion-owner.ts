import { hasPendingFtsAdmissionRepair } from "@signet/core";
import { prepareTypedStatement } from "../../db/owner/accessor";
import { sessionKeyForms } from "../../sessions/end-state";
import { UNFINISHED_LIVE_TURN_SQL } from "../capture/owner";
import {
	decodeCursor,
	encodeCursor,
	copyStampSql,
	readTranscriptMetadata,
	requireCopy,
	requirePin,
	type TranscriptCopyPin,
	TranscriptReadChanged,
	type TranscriptReadPin,
	type TranscriptReadRequest,
	type TranscriptReadResult,
	type WirePosition,
} from "./transcript-reader";
import { BATCH_BYTES, STAGE_ROWS, type TurnPart } from "./turn-parts";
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

export type ConversionCopy = { readonly copy: TranscriptCopyPin; readonly pin: TranscriptReadPin };

export type ConversionRequest =
	| { readonly op: "next-copy"; readonly later: readonly string[] }
	| { readonly op: "empty-copy"; readonly copy: TranscriptCopyPin; readonly pin: TranscriptReadPin }
	| { readonly op: "keep-copy"; readonly copy: TranscriptCopyPin }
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
	| { readonly kind: "copy"; readonly candidate: ConversionCopy }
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
const WAITING_SESSION = `EXISTS(SELECT 1 FROM ${TEXT_SESSIONS} AND t.agent_id=c.agent_id AND t.session_key=c.session AND NOT EXISTS(SELECT 1 FROM ${REFUSED}))`;
const STORED_SESSION =
	"EXISTS(SELECT 1 FROM session_transcripts t WHERE t.agent_id=c.agent_id AND t.session_key=c.session AND t.turn_storage IN (0,1)";
const COPY_ROWS = {
	artifact:
		"SELECT rowid,agent_id,COALESCE(NULLIF(session_key,''),session_id) AS session,compartment_id,project,copy_kept,source_id IS NOT NULL OR source_node_id IS NOT NULL AS sourced FROM memory_artifacts INDEXED BY idx_memory_artifacts_transcript_text WHERE source_kind='transcript' AND content<>'' AND is_deleted=0",
	summary:
		"SELECT rowid,agent_id,session_key AS session,compartment_id,project,copy_kept,0 AS sourced FROM session_summaries INDEXED BY idx_session_summaries_transcript_text WHERE source_type='transcript' AND content<>''",
} as const;
const KEPT_COPY = `CASE WHEN c.copy_kept<>0 THEN 'text differs from the session' WHEN c.sourced THEN 'belongs to a source' WHEN ${WAITING_SESSION} THEN NULL WHEN NOT ${STORED_SESSION}) THEN 'no stored session' WHEN NOT ${STORED_SESSION} AND t.compartment_id IS c.compartment_id AND (c.project IS NULL OR c.project=t.project)) THEN 'scope differs from the session' END`;
const COPY_KINDS = ["artifact", "summary"] as const;
const COPY_TABLES = { artifact: "memory_artifacts", summary: "session_summaries" } as const;
const OPEN_UPLOADS = `SELECT agent_id,session_key FROM hook_transcript_uploads WHERE storage_state IN ('uploading','sealed')
	UNION ALL SELECT agent_id,session_key FROM transcript_capture_jobs WHERE transcript_path GLOB 'signet-upload:*' AND ${UNFINISHED_LIVE_TURN_SQL}`;
const READY = `NOT EXISTS(SELECT 1 FROM ${REFUSED}) AND NOT EXISTS(SELECT 1 FROM (${OPEN_UPLOADS}) u WHERE u.agent_id=t.agent_id AND u.session_key IN ${KEY_FORMS})`;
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
	const upload = db
		.prepare(`SELECT 1 FROM (${OPEN_UPLOADS}) WHERE agent_id=? AND session_key IN (?,?) LIMIT 1`)
		.get(pin.scope.agentId, ...sessionKeyForms(pin.scope.sessionKey));
	if (upload) throw new StaleTranscriptWrite("Transcript has an unfinished upload");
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

function pendingIndex(db: ConversionDb): boolean {
	return (
		hasPendingFtsAdmissionRepair(db, "session_transcript_turns_fts") ||
		hasPendingFtsAdmissionRepair(db, "session_transcripts_fts")
	);
}

function nextCopy(db: ConversionDb, later: readonly string[]): ConversionReply {
	for (const kind of COPY_KINDS) {
		const row = prepareTypedStatement<{ rowid: number; agent_id: string; session: string }>(
			db,
			`SELECT c.rowid,c.agent_id,c.session FROM (${COPY_ROWS[kind]} AND copy_kept=0) c WHERE '${kind}:'||c.rowid NOT IN (SELECT value FROM json_each(?)) AND ${KEPT_COPY} IS NULL AND NOT ${WAITING_SESSION} AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=c.agent_id AND d.session_key=c.session AND d.blocked<>0) LIMIT 1`,
		).get(JSON.stringify(later));
		if (!row) continue;
		if (pendingIndex(db)) return { kind: "indexing" };
		const copy = prepareTypedStatement<{ bytes: number; stamp: string }>(
			db,
			`SELECT octet_length(c.content) AS bytes,${copyStampSql(kind)} AS stamp FROM ${COPY_TABLES[kind]} c WHERE c.rowid=?`,
		).get(row.rowid);
		const session = readTranscriptMetadata(db, row.agent_id, row.session);
		if (!copy || !session) return { kind: "changed" };
		return { kind: "copy", candidate: { copy: { kind, rowid: row.rowid, ...copy }, pin: session.pin } };
	}
	return { kind: "idle" };
}

function nextCandidate(db: ConversionDb, later: readonly number[]): ConversionReply {
	const row = prepareTypedStatement<{ rowid: number; agent_id: string; session_key: string; waits: number }>(
		db,
		`SELECT t.rowid,t.agent_id,t.session_key,(t.rowid IN (SELECT value FROM json_each(?)) OR EXISTS(
			SELECT 1 FROM transcript_capture_jobs WHERE agent_id=t.agent_id AND session_key IN ${KEY_FORMS} AND ${UNFINISHED_LIVE_TURN_SQL}
		)) AS waits FROM ${TEXT_SESSIONS}
		AND ${READY}
		AND NOT EXISTS(SELECT 1 FROM session_transcript_deletions d WHERE d.agent_id=t.agent_id AND d.session_key IN ${KEY_FORMS} AND d.blocked<>0)
		ORDER BY waits,${NEWEST} LIMIT 1`,
	).get(JSON.stringify(later));
	if (!row) return { kind: "idle" };
	if (pendingIndex(db)) return { kind: "indexing" };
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
	if (wire.length > STAGE_ROWS || bytes > BATCH_BYTES) throw new RangeError("Transcript batch exceeds its budget");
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
			if (request.op === "next-copy") return nextCopy(db, request.later);
			if (request.op === "empty-copy" || request.op === "keep-copy") {
				const { copy } = request;
				requireCopy(db, copy);
				if (request.op === "empty-copy") requirePin(db, request.pin);
				db.prepare(
					`UPDATE ${COPY_TABLES[copy.kind]} SET ${request.op === "empty-copy" ? "content=''" : "copy_kept=1"} WHERE rowid=?`,
				).run(copy.rowid);
				return { kind: "done" };
			}
			const { source } = request;
			const scope = requireSource(db, source);
			const revision = source.pin.revision + 1;
			const key = [scope.agentId, scope.sessionKey];
			switch (request.op) {
				case "clear":
					removeRefusal(db, scope);
					return {
						kind: cleanParts(db, scope, "position", "1", [], false, { rows: STAGE_ROWS, bytes: BATCH_BYTES })
							? "more"
							: "done",
					};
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
		if (error instanceof StaleTranscriptWrite || error instanceof TranscriptReadChanged) return { kind: "changed" };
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
	readonly copies: { readonly remaining: number; readonly kept: Readonly<Record<string, number>> };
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
		`SELECT octet_length(content) AS bytes FROM session_transcripts WHERE rowid=(SELECT t.rowid FROM ${TEXT_SESSIONS}${agent} AND ${READY} ORDER BY ${NEWEST} LIMIT 1)`,
	).get(...args);
	const count = (counted: readonly { reason: string | null; sessions: number }[]) => ({
		remaining: counted.find(({ reason }) => reason === null)?.sessions ?? 0,
		stopped: Object.fromEntries(
			counted.flatMap(({ reason, sessions }) => (reason === null ? [] : [[reason, sessions]])),
		),
	});
	const sessions = count(rows);
	const copies = count(
		prepareTypedStatement<{ reason: string | null; sessions: number }>(
			db,
			`SELECT ${KEPT_COPY} AS reason,COUNT(*) AS sessions FROM (${COPY_KINDS.map((kind) => COPY_ROWS[kind]).join(" UNION ALL ")}) c WHERE ? IS NULL OR c.agent_id=? GROUP BY reason`,
		).all(agentId, agentId),
	);
	return {
		remaining: sessions.remaining,
		refused: sessions.stopped,
		copies: { remaining: copies.remaining, kept: copies.stopped },
		next: next ? { bytes: next.bytes, databasePath: databasePath(db) } : null,
	};
}
