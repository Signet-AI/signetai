import { createHash } from "node:crypto";
import { prepareTypedStatement } from "../../db/owner/accessor";
import type { DbOwnerClient } from "../../db/owner/client";
import { dbOwnerReadTranscript } from "../../db/owner/runtime";
import type { TranscriptCopyKind } from "./transcript-copy";
import { BATCH_BYTES, PART_MIN_BYTES } from "./turn-parts";
import {
	type PartKey,
	readTranscriptPage,
	readTurnKeys,
	readTurnParts,
	readTurnTail,
	seekTranscriptByte,
	StaleTranscriptWrite,
	type ReadPart,
	type StoredPart,
	type TurnKey,
	type TurnDb,
	type TurnScope,
	visibleTurnSql,
} from "./turn-rows";

type Head = {
	rowid: number;
	agent_id: string;
	session_key: string;
	compartment_id: number | null;
	project: string | null;
	source_id: string | null;
	harness: string | null;
	created_at: string;
	updated_at: string | null;
	completed_at: string | null;
	content_hash: string | null;
	turn_storage: 0 | 1 | 2;
	turn_revision: number;
	turn_count: number;
	bytes: number;
	generation: number;
	blocked: number;
};

export type TranscriptReadPin = {
	readonly scope: TurnScope;
	readonly revision: number;
	readonly generation: number;
	readonly mode: 0 | 1;
	readonly bytes: number;
	readonly stamp: string;
};

export type TranscriptMetadata = {
	readonly pin: TranscriptReadPin;
	readonly harness: string | null;
	readonly project: string | null;
	readonly sourceId: string | null;
	readonly createdAt: string;
	readonly updatedAt: string | null;
	readonly completedAt: string | null;
	readonly changeMarker: string | null;
	readonly turnCount: number;
};

type RowCursor = NonNullable<ReturnType<typeof readTranscriptPage>["cursor"]>;
type PageCursor = number | RowCursor;
type Direction = "forward" | "backward";
type Page = { readonly bytes: Uint8Array; readonly cursor: PageCursor | null };

export class TranscriptReadChanged extends Error {}

const BLANK =
	"char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

function visibleParts(head: string, part: string): string {
	return `session_transcript_turns ${part} WHERE ${part}.agent_id=${head}.agent_id AND ${part}.session_key=${head}.session_key AND ${visibleTurnSql(`${part}.`, `${head}.turn_revision`, `${head}.turn_canceled`)}`;
}

export function transcriptReadableSql(head: string): string {
	return `${head}.turn_storage IN (0,1)`;
}

export function transcriptBytesSql(head: string): string {
	return `CASE ${head}.turn_storage WHEN 0 THEN octet_length(${head}.content) WHEN 1 THEN ${head}.content_bytes END`;
}

export function transcriptFilledSql(head: string): string {
	return `CASE ${head}.turn_storage WHEN 0 THEN trim(${head}.content,${BLANK})<>'' WHEN 1 THEN EXISTS(SELECT 1 FROM ${visibleParts(head, "turn_part")} AND trim(turn_part.content,${BLANK})<>'') ELSE 0 END`;
}

export function transcriptTextSql(head: string): string {
	return `CASE ${head}.turn_storage WHEN 0 THEN ${head}.content WHEN 1 THEN COALESCE((SELECT CAST(substr(CAST(group_concat(turn_part.content,'' ORDER BY turn_part.position,turn_part.part) AS BLOB),2) AS TEXT) FROM ${visibleParts(head, "turn_part")}),'') END`;
}

export function transcriptRangeSql(head: string, offset: string, length: string): string {
	return `CASE ${head}.turn_storage WHEN 0 THEN COALESCE(substr(CAST(${head}.content AS BLOB),(${offset})+1,${length}),x'') WHEN 1 THEN COALESCE((SELECT substr(CAST(group_concat(turn_body.content,'' ORDER BY turn_size.first) AS BLOB),(${offset})+2-MIN(turn_size.first),${length}) FROM (SELECT turn_part.id,octet_length(turn_part.content) AS bytes,SUM(octet_length(turn_part.content)) OVER (ORDER BY turn_part.position,turn_part.part)-octet_length(turn_part.content) AS first FROM ${visibleParts(head, "turn_part")}) turn_size JOIN session_transcript_turns turn_body ON turn_body.id=turn_size.id WHERE turn_size.first<(${offset})+1+(${length}) AND turn_size.first+turn_size.bytes>(${offset})+1),x'') END`;
}

export function transcriptTailSql(head: string, length: string): string {
	return transcriptRangeSql(head, `MAX(0,(${transcriptBytesSql(head)})-(${length}))`, length);
}

export function transcriptMatchSql(head: string): string {
	const rest = `CASE WHEN octet_length(turn_part.content)>=${PART_MIN_BYTES} THEN COALESCE((SELECT turn_rest.content FROM ${visibleParts(head, "turn_rest")} AND turn_rest.position=turn_part.position AND turn_rest.part=turn_part.part+1),'') ELSE '' END`;
	return `EXISTS(SELECT 1 FROM (SELECT ? AS pattern) term WHERE CASE ${head}.turn_storage WHEN 0 THEN ${head}.content LIKE term.pattern ESCAPE '\\' WHEN 1 THEN EXISTS(SELECT 1 FROM ${visibleParts(head, "turn_part")} AND turn_part.content||${rest} LIKE term.pattern ESCAPE '\\') ELSE 0 END)`;
}

function copiedSessionSql(kind: TranscriptCopyKind, copy: string): string {
	const key =
		kind === "artifact" ? `COALESCE(NULLIF(${copy}.session_key,''),${copy}.session_id)` : `${copy}.session_key`;
	return `session_transcripts copied WHERE copied.agent_id=${copy}.agent_id AND copied.session_key=${key} AND ${transcriptReadableSql("copied")}`;
}

export function emptyCopySql(kind: TranscriptCopyKind, copy: string): string {
	return `(${copy}.${kind === "artifact" ? "source_kind" : "source_type"} IS 'transcript' AND ${copy}.content='')`;
}

export function copyTextSql(kind: TranscriptCopyKind, copy: string, access = ""): string {
	return `CASE WHEN ${emptyCopySql(kind, copy)} THEN COALESCE((SELECT ${transcriptTextSql("copied")} FROM ${copiedSessionSql(kind, copy)}${access}),'') ELSE ${copy}.content END`;
}

export function copyFilledSql(kind: TranscriptCopyKind, copy: string): string {
	return `(length(${copy}.content)>0 OR (${emptyCopySql(kind, copy)} AND EXISTS(SELECT 1 FROM ${copiedSessionSql(kind, copy)} AND ${transcriptBytesSql("copied")}>0)))`;
}

export function copyMatchSql(kind: TranscriptCopyKind, copy: string): string {
	return `(${copy}.content LIKE ? ESCAPE '\\' OR (${emptyCopySql(kind, copy)} AND EXISTS(SELECT 1 FROM ${copiedSessionSql(kind, copy)} AND ${transcriptMatchSql("copied")})))`;
}

export function readTranscriptPrefix(
	db: Pick<TurnDb, "prepare">,
	agentId: string,
	sessionKey: string,
	bytes: number,
): Uint8Array | undefined {
	return prepareTypedStatement<{ body: Uint8Array }>(
		db,
		`SELECT ${transcriptRangeSql("t", "0", "wanted.bytes")} AS body FROM session_transcripts t CROSS JOIN (SELECT ? AS bytes) wanted WHERE t.agent_id=? AND t.session_key=? AND ${transcriptReadableSql("t")}`,
	).get(bytes, agentId, sessionKey)?.body;
}

export function isTranscriptReadDb(db: Pick<TurnDb, "prepare">): db is TurnDb {
	return "transaction" in db && typeof db.transaction === "function";
}

export function readTranscriptMetadata(
	db: Pick<TurnDb, "prepare">,
	agentId: string,
	sessionKey: string,
	alias = sessionKey,
): TranscriptMetadata | undefined {
	if (!agentId.trim() || !sessionKey.trim() || !alias.trim()) throw new TypeError("Transcript identity is required");
	const row = prepareTypedStatement<Head>(
		db,
		`SELECT t.rowid,t.agent_id,t.session_key,t.compartment_id,t.project,t.source_id,t.harness,t.created_at,
		 t.updated_at,t.completed_at,t.content_hash,t.turn_storage,t.turn_revision,t.turn_count,
		 ${transcriptBytesSql("t")} AS bytes,
		 COALESCE(d.generation,0) AS generation,COALESCE(d.blocked,0) AS blocked
		 FROM session_transcripts t LEFT JOIN session_transcript_deletions d USING (agent_id,session_key)
		 WHERE t.agent_id=? AND t.session_key IN (?,?) ORDER BY t.session_key=? DESC LIMIT 1`,
	).get(agentId, sessionKey, alias, sessionKey);
	if (!row || row.blocked !== 0 || (row.turn_storage !== 0 && row.turn_storage !== 1)) return undefined;
	return {
		pin: {
			scope: { agentId, sessionKey: row.session_key, compartmentId: row.compartment_id },
			revision: row.turn_revision,
			generation: row.generation,
			mode: row.turn_storage,
			bytes: row.bytes,
			stamp: JSON.stringify([
				row.agent_id,
				row.session_key,
				row.turn_storage,
				row.turn_revision,
				row.bytes,
				row.rowid,
				row.compartment_id,
				row.project,
				row.source_id,
				row.created_at,
				row.updated_at,
				row.content_hash,
				row.generation,
			]),
		},
		harness: row.harness,
		project: row.project,
		sourceId: row.source_id,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		completedAt: row.completed_at,
		changeMarker: row.content_hash,
		turnCount: row.turn_count,
	};
}

const COPIES = {
	artifact: {
		table: "memory_artifacts",
		stamp:
			"json_array(c.source_path,c.source_sha256,c.updated_at,c.session_id,c.session_key,c.project,c.compartment_id,octet_length(c.content))",
	},
	summary: {
		table: "session_summaries",
		stamp:
			"json_array(c.id,c.meta_json,c.created_at,c.latest_at,c.session_key,c.project,c.compartment_id,octet_length(c.content))",
	},
} as const;

export type TranscriptCopyPin = {
	readonly kind: TranscriptCopyKind;
	readonly rowid: number;
	readonly bytes: number;
	readonly stamp: string;
};

export function copyStampSql(kind: TranscriptCopyKind): string {
	return COPIES[kind].stamp;
}

export function requireCopy(db: TurnDb, { kind, rowid, stamp }: TranscriptCopyPin): void {
	const current = prepareTypedStatement<{ stamp: string }>(
		db,
		`SELECT ${COPIES[kind].stamp} AS stamp FROM ${COPIES[kind].table} c WHERE c.rowid=?`,
	).get(rowid);
	if (current?.stamp !== stamp) throw new TranscriptReadChanged("Transcript copy changed while reading");
}

function readCopyPage(
	db: TurnDb,
	copy: TranscriptCopyPin,
	offset: number,
): { bytes: Uint8Array; cursor: number | null } {
	requireCopy(db, copy);
	const bytes = prepareTypedStatement<{ body: Uint8Array }>(
		db,
		`SELECT substr(CAST(content AS BLOB),?,?) AS body FROM ${COPIES[copy.kind].table} WHERE rowid=?`,
	).get(offset + 1, BATCH_BYTES, copy.rowid)?.body;
	if (!bytes?.byteLength) throw new TranscriptReadChanged("Transcript copy ended early");
	const end = offset + bytes.byteLength;
	return { bytes, cursor: end < copy.bytes ? end : null };
}

export function requirePin(db: TurnDb, pin: TranscriptReadPin): void {
	const current = readTranscriptMetadata(db, pin.scope.agentId, pin.scope.sessionKey)?.pin;
	if (
		!current ||
		current.mode !== pin.mode ||
		current.bytes !== pin.bytes ||
		current.revision !== pin.revision ||
		current.generation !== pin.generation ||
		current.scope.compartmentId !== pin.scope.compartmentId ||
		current.stamp !== pin.stamp
	)
		throw new TranscriptReadChanged("Transcript changed while reading");
}

export function readPinnedTranscriptPage(
	db: TurnDb,
	pin: TranscriptReadPin,
	direction: Direction,
	limit: number,
	cursor: PageCursor | null,
): Page {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > BATCH_BYTES)
		throw new RangeError("Invalid transcript page size");
	return db.transaction(() => {
		requirePin(db, pin);
		if (pin.mode === 1) {
			if (typeof cursor === "number") throw new TypeError("Invalid turn cursor");
			return readTranscriptPage(db, pin.scope, pin.revision, direction, limit, cursor);
		}
		const backwards = direction === "backward";
		const offset = cursor ?? (backwards ? pin.bytes : 0);
		if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > pin.bytes)
			throw new RangeError("Invalid legacy transcript offset");
		const start = backwards ? Math.max(0, offset - limit) : offset;
		const end = backwards ? offset : Math.min(pin.bytes, offset + limit);
		const bytes = prepareTypedStatement<{ body: Uint8Array }>(
			db,
			"SELECT substr(CAST(content AS BLOB),?,?) AS body FROM session_transcripts WHERE agent_id=? AND session_key=?",
		).get(start + 1, end - start, pin.scope.agentId, pin.scope.sessionKey)?.body;
		if (!bytes || bytes.byteLength !== end - start) throw new TranscriptReadChanged("Transcript page length changed");
		return { bytes, cursor: backwards ? start || null : end === pin.bytes ? null : end };
	})();
}

export function readLegacyTranscriptRow(db: Pick<TurnDb, "prepare">, agentId: string, sessionKey: string) {
	return prepareTypedStatement<{ content: string; completed_at: string | null }>(
		db,
		"SELECT content, completed_at FROM session_transcripts WHERE agent_id=? AND session_key=? AND turn_storage=0",
	).get(agentId, sessionKey);
}

export function readHashlessLegacyText(db: Pick<TurnDb, "prepare">, pin: TranscriptReadPin): string | undefined {
	if (pin.mode !== 0) throw new TypeError("Expected legacy transcript");
	return prepareTypedStatement<{ content: string }>(
		db,
		"SELECT content FROM session_transcripts WHERE agent_id=? AND session_key=? AND turn_storage=0 AND content_hash IS NULL",
	).get(pin.scope.agentId, pin.scope.sessionKey)?.content;
}

export function seekPinnedTranscriptByte(db: TurnDb, pin: TranscriptReadPin, skip: number, after?: PartKey) {
	if (!Number.isSafeInteger(skip) || skip < 0) throw new RangeError("Invalid transcript byte offset");
	return db.transaction(() => {
		requirePin(db, pin);
		if (pin.mode === 1) return seekTranscriptByte(db, pin.scope, pin.revision, skip, after);
		return skip < pin.bytes ? { kind: "found" as const, cursor: skip } : { kind: "end" as const };
	})();
}

type WireCursor = number | (Omit<RowCursor, "position"> & { position: string });
export type WirePosition<T extends { position: Uint8Array }> = Omit<T, "position"> & { position: string };

export type TranscriptReadRequest =
	| { action: "metadata"; agentId: string; sessionKey: string; alias?: string }
	| { action: "keys"; pin: TranscriptReadPin; after: string | null }
	| { action: "parts"; pin: TranscriptReadPin; after: WirePosition<PartKey> | null }
	| { action: "tail"; pin: TranscriptReadPin; after: number; materialize: boolean }
	| { action: "page"; pin: TranscriptReadPin; direction: Direction; limit: number; cursor: WireCursor | null }
	| { action: "copy"; copy: TranscriptCopyPin; offset: number };

export function encodeCursor(cursor: PageCursor | null): WireCursor | null {
	return typeof cursor === "object" && cursor !== null
		? { ...cursor, position: Buffer.from(cursor.position).toString("hex") }
		: cursor;
}

export function decodeCursor(cursor: WireCursor | null): PageCursor | null {
	return typeof cursor === "object" && cursor !== null
		? { ...cursor, position: Buffer.from(cursor.position, "hex") }
		: cursor;
}

type Tail = NonNullable<ReturnType<typeof readTurnTail>>;
type WireTail = Omit<Tail, "key" | "parts"> & { key: WirePosition<Tail["key"]>; parts: WirePosition<StoredPart>[] };

export type TranscriptReadResult =
	| { action: "tail"; tail: WireTail | undefined }
	| { action: "metadata"; metadata: TranscriptMetadata | undefined }
	| { action: "keys"; keys: WirePosition<TurnKey>[] }
	| { action: "parts"; parts: WirePosition<ReadPart>[] }
	| { action: "page"; bytes: string; cursor: WireCursor | null }
	| { action: "changed" };

function encodePosition<T extends { position: Uint8Array }>(value: T): WirePosition<T> {
	return { ...value, position: Buffer.from(value.position).toString("hex") };
}

export function executeTranscriptRead(db: TurnDb, request: TranscriptReadRequest): TranscriptReadResult {
	if (request.action === "metadata")
		return {
			action: "metadata",
			metadata: readTranscriptMetadata(db, request.agentId, request.sessionKey, request.alias),
		};
	try {
		if (request.action === "copy") {
			const page = db.transaction(() => readCopyPage(db, request.copy, request.offset))();
			return { action: "page", bytes: Buffer.from(page.bytes).toString("base64"), cursor: page.cursor };
		}
		if (request.action !== "page") {
			return db.transaction(() => {
				const { pin } = request;
				requirePin(db, pin);
				if (pin.mode !== 1) throw new TypeError("Expected row-backed transcript");
				if (request.action === "tail") {
					const tail = readTurnTail(db, pin.scope, pin.revision, request.after, request.materialize);
					return {
						action: "tail" as const,
						tail: tail && { ...tail, key: encodePosition(tail.key), parts: tail.parts.map(encodePosition) },
					};
				}
				if (request.action === "keys") {
					const cursor = request.after === null ? null : Buffer.from(request.after, "hex");
					return {
						action: "keys" as const,
						keys: readTurnKeys(db, pin.scope, pin.revision, cursor).map(encodePosition),
					};
				}
				const after = request.after;
				const cursor = after === null ? null : { ...after, position: Buffer.from(after.position, "hex") };
				return {
					action: "parts" as const,
					parts: readTurnParts(db, pin.scope, pin.revision, cursor).map(encodePosition),
				};
			})();
		}
		const page = readPinnedTranscriptPage(
			db,
			request.pin,
			request.direction,
			request.limit,
			decodeCursor(request.cursor),
		);
		return { action: "page", bytes: Buffer.from(page.bytes).toString("base64"), cursor: encodeCursor(page.cursor) };
	} catch (error) {
		if (error instanceof TranscriptReadChanged || error instanceof StaleTranscriptWrite) return { action: "changed" };
		throw error;
	}
}

export function transcriptPageReader(
	read: (request: TranscriptReadRequest) => Promise<TranscriptReadResult>,
	pin: TranscriptReadPin,
) {
	return async (direction: Direction, limit: number, cursor: PageCursor | null): Promise<Page> => {
		const result = await read({ action: "page", pin, direction, limit, cursor: encodeCursor(cursor) });
		if (result.action === "changed") throw new TranscriptReadChanged("Transcript changed while reading");
		if (result.action !== "page") throw new TypeError("Expected a transcript page");
		return { bytes: Buffer.from(result.bytes, "base64"), cursor: decodeCursor(result.cursor) };
	};
}

export async function openStoredTranscriptReader(
	owner: DbOwnerClient,
	agentId: string,
	sessionKey: string,
	signal?: AbortSignal,
	alias?: string,
) {
	const read = (request: TranscriptReadRequest) =>
		dbOwnerReadTranscript(owner, request, { operation: "transcripts.lookup", signal });
	const result = await read({ action: "metadata", agentId, sessionKey, alias });
	if (result.action !== "metadata") throw new Error("Expected transcript metadata");
	if (!result.metadata) return undefined;
	return { metadata: result.metadata, page: transcriptPageReader(read, result.metadata.pin) };
}

const READ_ATTEMPTS = 3;

export async function retryTranscriptRead<T>(read: () => Promise<T>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		try {
			return await read();
		} catch (error) {
			if (!(error instanceof TranscriptReadChanged) || attempt === READ_ATTEMPTS) throw error;
		}
	}
}

export async function* readTranscriptPages(
	read: (direction: Direction, limit: number, cursor: PageCursor | null) => Promise<Page>,
	direction: Direction,
	bytes: number,
	cursor: PageCursor | null = null,
): AsyncGenerator<Uint8Array> {
	if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Invalid transcript byte count");
	while (bytes > 0) {
		const page = await read(direction, Math.min(bytes, BATCH_BYTES), cursor);
		bytes -= page.bytes.byteLength;
		if (page.bytes.byteLength) yield page.bytes;
		if (page.cursor === null) {
			if (bytes) throw new TranscriptReadChanged("Transcript ended before the expected byte count");
			return;
		}
		cursor = page.cursor;
	}
}

export async function transcriptEndsWith(
	reader: NonNullable<Awaited<ReturnType<typeof openStoredTranscriptReader>>>,
	suffix: string,
): Promise<boolean> {
	const desired = Buffer.from(suffix);
	let offset = desired.length;
	if (offset > reader.metadata.pin.bytes) return false;
	for await (const bytes of readTranscriptPages(reader.page, "backward", offset)) {
		offset -= bytes.byteLength;
		if (Buffer.compare(bytes, desired.subarray(offset, offset + bytes.byteLength)) !== 0) return false;
	}
	return true;
}

export async function transcriptPagesText(pages: AsyncIterable<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	const parts: string[] = [];
	for await (const page of pages) parts.push(decoder.decode(page, { stream: true }));
	parts.push(decoder.decode());
	return parts.join("");
}

export async function transcriptPagesHash(pages: AsyncIterable<Uint8Array>): Promise<string> {
	const hash = createHash("sha256");
	for await (const page of pages) hash.update(page);
	return hash.digest("hex");
}
