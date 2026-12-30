import { createHash, randomUUID, type Hash } from "node:crypto";
import {
	closeSync,
	createReadStream,
	existsSync,
	fsyncSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
	writeFileSync,
} from "node:fs";
import { appendFile, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { resolveWorkspacePath, resolveWorkspaceLayout } from "@signet/core";
import { laterTurnsInSnapshot, type WaitingTurns } from "./later-turns";
import { mayBeJsonValue } from "./normalization";

export type TranscriptRole = "user" | "assistant" | "unknown";
export type TranscriptSourceFormat = "jsonl" | "markdown" | "db" | "live" | "normalized";

function isTranscriptRole(value: unknown): value is TranscriptRole {
	return value === "user" || value === "assistant" || value === "unknown";
}

export interface CanonicalTranscriptRecord {
	readonly schema: "signet.transcript.v1";
	readonly id: string;
	readonly captured_at: string;
	readonly agent_id: string;
	readonly harness: string;
	readonly session_key: string | null;
	readonly session_id: string | null;
	readonly project: string | null;
	readonly seq: number;
	readonly role: TranscriptRole;
	readonly content: string;
	readonly source_format: TranscriptSourceFormat;
	readonly source_path?: string;
	readonly source_sha256: string;
	readonly synthetic?: "capture_gap";
	readonly capture_id?: string;
}

export interface TranscriptSessionKeyClassification {
	readonly canonicalKeys: Set<string>;
	readonly liveOnlyKeys: Set<string>;
	readonly completedDigests: Map<string, string>;
	readonly legacyLayoutKeys: Set<string>;
}

export interface TranscriptTurn {
	readonly role: TranscriptRole;
	readonly content: string;
}

function updateTranscriptDigest(hash: Hash, turn: TranscriptTurn): void {
	const role = Buffer.from(turn.role, "utf8");
	const content = Buffer.from(turn.content, "utf8");
	hash.update(`${role.length}:`).update(role).update(`${content.length}:`).update(content);
}

export const TRANSCRIPT_PREFIX_SEED = "0".repeat(64);

export function chainTranscriptRecord(previous: string, role: string, contentHash: string): string {
	const record = createHash("sha256")
		.update(JSON.stringify([role, contentHash]))
		.digest();
	return createHash("sha256").update(Buffer.from(previous, "hex")).update(record).digest("hex");
}

export function turnContentDigest(content: string): string {
	return sha256(cleanTurnContent(content));
}

export function transcriptPrefix(
	turns: readonly { readonly role: string; readonly content: string }[],
	previous = TRANSCRIPT_PREFIX_SEED,
): string {
	let hash = previous;
	for (const turn of turns) hash = chainTranscriptRecord(hash, turn.role, turnContentDigest(turn.content));
	return hash;
}

export function digestTranscriptTurns(turns: ReadonlyArray<TranscriptTurn>): string {
	const hash = createHash("sha256");
	for (const turn of turns) updateTranscriptDigest(hash, turn);
	return hash.digest("hex");
}

export interface TranscriptIdentity {
	readonly basePath?: string;
	readonly agentId: string;
	readonly harness: string;
	readonly sessionKey: string | null;
	readonly sessionId?: string | null;
	readonly project?: string | null;
	readonly capturedAt?: string;
	readonly sourceFormat: TranscriptSourceFormat;
	readonly sourcePath?: string;
	readonly preserveExistingSession?: boolean;
	readonly replaceSourceSnapshot?: boolean;
	readonly waitingTurns?: readonly WaitingTurns[];
}

const LOCK_DEAD_OWNER_STALE_MS = 30_000;
const LOCK_POLL_MS = 10;
const TAIL_SCAN_BYTES = 256 * 1024;
const TAIL_RECORD_SLACK_BYTES = 4 * 1024;

type SessionIdentityFields = Pick<CanonicalTranscriptRecord, "agent_id" | "harness" | "session_key" | "session_id">;

interface SessionSeqEntry extends SessionIdentityFields {
	readonly lastSeq: number;
	readonly lastCapturedAt: string;
}

interface SessionSeqIndex {
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly entries: Map<string, SessionSeqEntry>;
}

const sessionSeqIndexes = new Map<string, SessionSeqIndex>();

function resolveBasePath(basePath?: string): string {
	return basePath ?? resolveWorkspacePath().path;
}

export function sanitizeHarnessPath(harness: string): string {
	const trimmed = harness.trim().toLowerCase();
	const safe = trimmed.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return safe.length > 0 ? safe : "unknown";
}

export function canonicalTranscriptRelativePath(harness: string): string {
	const root = resolveBasePath();
	const layout = resolveWorkspaceLayout(root);
	const path = canonicalTranscriptPath(root, harness);
	return path.slice(layout.root.length + 1);
}

export function canonicalTranscriptPath(basePath: string | undefined, harness: string): string {
	const root = resolveBasePath(basePath);
	const layout = resolveWorkspaceLayout(root);
	return join(
		layout.transcripts,
		sanitizeHarnessPath(harness),
		...(layout.version === 1 ? ["transcripts"] : []),
		"transcript.jsonl",
	);
}

function normalizeLf(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

export function legacyTranscriptTurns(transcript: string): TranscriptTurn[] {
	const turns: TranscriptTurn[] = [];
	for (const line of normalizeLf(transcript).split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		const match = trimmed.match(/^(User|Human|Assistant)\s*:\s*(.*)$/i);
		const role = !match ? "unknown" : match[1]?.toLowerCase() === "assistant" ? "assistant" : "user";
		const content = collapseTurnWhitespace(match ? (match[2] ?? "") : trimmed);
		if (content.length > 0) turns.push({ role, content });
	}
	return turns;
}

type LegacyLayout = { readonly roleSeen: boolean; readonly splitLine: boolean } | null;

function nextLegacyLayout(layout: LegacyLayout | undefined, turn: TranscriptTurn): LegacyLayout {
	if (layout === null) return null;
	const previous = layout ?? { roleSeen: false, splitLine: false };
	const content = cleanTurnContent(turn.content);
	if (content.length === 0) return previous;
	if (content !== collapseTurnWhitespace(content)) return null;
	if (turn.role !== "unknown") return { roleSeen: true, splitLine: previous.splitLine };
	return { roleSeen: previous.roleSeen, splitLine: previous.splitLine || previous.roleSeen };
}

export function isLegacyLayoutSession(turns: ReadonlyArray<TranscriptTurn>): boolean {
	let layout: LegacyLayout | undefined;
	for (const turn of turns) layout = nextLegacyLayout(layout, turn);
	return layout?.splitLine === true;
}

function legacySessionPrefixesTranscript(existing: ReadonlyArray<TranscriptTurn>, transcript: string): boolean {
	if (!isLegacyLayoutSession(existing)) return false;
	const legacy = legacyTranscriptTurns(transcript);
	return (
		existing.length <= legacy.length &&
		existing.every((turn, index) => turn.role === legacy[index]?.role && turn.content === legacy[index]?.content)
	);
}

function cleanTurnContent(text: string): string {
	return normalizeLf(text);
}

function collapseTurnWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function sameTurn(
	a: Pick<CanonicalTranscriptRecord, "role" | "content">,
	b: Pick<CanonicalTranscriptRecord, "role" | "content"> | undefined,
): boolean {
	return b !== undefined && a.role === b.role && a.content === b.content;
}

function continuesTurn(
	stored: Pick<CanonicalTranscriptRecord, "role" | "content">,
	incoming: Pick<CanonicalTranscriptRecord, "role" | "content"> | undefined,
): boolean {
	return (
		sameTurn(stored, incoming) || (incoming?.role === stored.role && incoming.content.startsWith(`${stored.content}\n`))
	);
}

type ExistingSessionTurn = Pick<CanonicalTranscriptRecord, "role" | "content"> & {
	readonly live: boolean;
	readonly capturedAt: string | null;
	readonly project: string | null;
};

type MergedSessionTurn =
	| { readonly kind: "source"; readonly turn: CanonicalTranscriptRecord }
	| { readonly kind: "live"; readonly turn: ExistingSessionTurn };

interface LiveTurnIndex {
	readonly children: Map<string, LiveTurnIndex>;
	readonly positions: number[];
	offset: number;
}

async function mergeSourceWithLiveTurns(
	existing: readonly ExistingSessionTurn[],
	incoming: readonly CanonicalTranscriptRecord[],
): Promise<readonly MergedSessionTurn[] | null> {
	const root: LiveTurnIndex = { children: new Map(), positions: [], offset: 0 };
	const matches = new Map<ExistingSessionTurn, LiveTurnIndex>();
	let work = 0;
	const checkpoint = async (): Promise<void> => {
		if (++work % 256 === 0) await yieldToEventLoop();
	};
	for (const turn of existing) {
		await checkpoint();
		if (!turn.live) continue;
		let node = root;
		for (const word of [turn.role, ...collapseTurnWhitespace(turn.content).split(" ")]) {
			const child = node.children.get(word) ?? { children: new Map(), positions: [], offset: 0 };
			node.children.set(word, child);
			node = child;
			await checkpoint();
		}
		matches.set(turn, node);
	}
	for (const [index, turn] of incoming.entries()) {
		await checkpoint();
		let node = root.children.get(turn.role);
		if (!node) continue;
		for (const word of collapseTurnWhitespace(turn.content).split(" ")) {
			node = node.children.get(word);
			if (!node) break;
			node.positions.push(index);
			await checkpoint();
		}
	}
	const merged: MergedSessionTurn[] = [];
	let pending: ExistingSessionTurn[] = [];
	let cursor = 0;
	const takeSourceUntil = async (end: number): Promise<void> => {
		for (; cursor < end; cursor++) {
			await checkpoint();
			const turn = incoming[cursor];
			if (turn) merged.push({ kind: "source", turn });
		}
	};
	const flushPending = async (): Promise<void> => {
		for (const turn of pending) {
			await checkpoint();
			merged.push({ kind: "live", turn });
		}
		pending = [];
	};
	let end: number | undefined;
	const searchEndAfter = async (position: number): Promise<number> => {
		let next = position + 1;
		while (existing[next]?.live) {
			await checkpoint();
			next++;
		}
		const anchor = existing[next];
		if (!anchor) return incoming.length;
		let index = cursor;
		while (index < incoming.length && !continuesTurn(anchor, incoming[index])) {
			await checkpoint();
			index++;
		}
		return index;
	};
	for (const [position, turn] of existing.entries()) {
		await checkpoint();
		if (!turn.live) {
			end = undefined;
			if (!continuesTurn(turn, incoming[cursor])) return null;
			await flushPending();
			await takeSourceUntil(cursor + 1);
			continue;
		}
		end ??= await searchEndAfter(position);
		const index = matches.get(turn);
		while (index && (index.positions[index.offset] ?? incoming.length) < cursor) {
			await checkpoint();
			index.offset++;
		}
		const match = index?.positions[index.offset];
		if (match === undefined || match >= end) {
			pending.push(turn);
			continue;
		}
		await takeSourceUntil(match);
		await flushPending();
		await takeSourceUntil(match + 1);
	}
	await takeSourceUntil(incoming.length);
	await flushPending();
	return merged;
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function recordId(record: Omit<CanonicalTranscriptRecord, "id">): string {
	return sha256(
		[
			record.schema,
			record.agent_id,
			record.harness,
			record.session_key ?? "",
			record.session_id ?? "",
			String(record.seq),
			record.role,
			record.content,
			record.source_sha256,
		].join("\0"),
	).slice(0, 32);
}

function makeRecord(
	input: TranscriptIdentity,
	turn: TranscriptTurn,
	seq: number,
	gapCaptureId?: string,
): CanonicalTranscriptRecord | null {
	const content = cleanTurnContent(turn.content);
	if (content.length === 0) return null;
	const withoutId = {
		schema: "signet.transcript.v1" as const,
		captured_at: input.capturedAt ?? new Date().toISOString(),
		agent_id: input.agentId.trim() || "default",
		harness: sanitizeHarnessPath(input.harness),
		session_key: input.sessionKey?.trim() || null,
		session_id: input.sessionId?.trim() || input.sessionKey?.trim() || null,
		project: input.project?.trim() || null,
		seq,
		role: turn.role,
		content,
		source_format: input.sourceFormat,
		...(input.sourcePath ? { source_path: input.sourcePath } : {}),
		source_sha256: sha256(content),
		...(gapCaptureId ? { synthetic: "capture_gap" as const, capture_id: gapCaptureId } : {}),
	};
	return { ...withoutId, id: recordId(withoutId) };
}

export function transcriptTextToTurns(transcript: string): TranscriptTurn[] {
	const turns: TranscriptTurn[] = [];
	const lines = normalizeLf(transcript).split("\n");
	for (const [index, line] of lines.entries()) {
		if (index === lines.length - 1 && line.length === 0) continue;
		const match = line.match(/^(User|Human|Assistant)\s*:(.*)$/i);
		if (match) {
			const role = match[1]?.toLowerCase() === "assistant" ? "assistant" : "user";
			const content = match[2] ?? "";
			turns.push({ role, content: content.startsWith(" ") ? content.slice(1) : content });
			continue;
		}
		const previous = turns.at(-1);
		if (previous) {
			turns[turns.length - 1] = { ...previous, content: `${previous.content}\n${line}` };
		} else if (line.length > 0) {
			turns.push({ role: "unknown", content: line });
		}
	}
	return turns;
}

function canonicalTurns(transcript: string): TranscriptTurn[] {
	return transcriptTextToTurns(transcript)
		.map((turn) => ({ ...turn, content: cleanTurnContent(turn.content) }))
		.filter((turn) => turn.content.length > 0);
}

export function canonicalTranscriptExtends(existing: string, incoming: string): boolean {
	const prior = canonicalTurns(existing),
		next = canonicalTurns(incoming);
	return prior.length <= next.length && prior.every((turn, index) => sameTurn(turn, next[index]));
}

function parseRecords(text: string): CanonicalTranscriptRecord[] {
	const records: CanonicalTranscriptRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		try {
			const parsed = JSON.parse(trimmed) as Partial<CanonicalTranscriptRecord>;
			if (parsed.schema === "signet.transcript.v1" && typeof parsed.content === "string") {
				records.push(parsed as CanonicalTranscriptRecord);
			}
		} catch {}
	}
	return records;
}

function tailScanBytes(turns: readonly TranscriptTurn[]): number {
	let bytes = 0;
	for (const turn of turns) {
		bytes += Buffer.byteLength(JSON.stringify(cleanTurnContent(turn.content))) + TAIL_RECORD_SLACK_BYTES;
	}
	return Math.max(TAIL_SCAN_BYTES, bytes);
}

function readTailRecords(path: string, scanBytes: number): CanonicalTranscriptRecord[] {
	if (!existsSync(path)) return [];
	const size = statSync(path).size;
	const start = Math.max(0, size - scanBytes);
	const from = Math.max(0, start - 1);
	const fd = openSync(path, "r");
	try {
		const buffer = Buffer.alloc(size - from);
		readSync(fd, buffer, 0, buffer.length, from);
		if (start === 0) return parseRecords(buffer.toString("utf8"));
		const newline = buffer.indexOf(0x0a);
		return newline === -1 ? [] : parseRecords(buffer.subarray(newline + 1).toString("utf8"));
	} finally {
		closeSync(fd);
	}
}

function isCompleteJsonLine(line: Buffer): boolean {
	try {
		JSON.parse(line.toString("utf8"));
		return true;
	} catch {
		return false;
	}
}

function dropTornTail(path: string): void {
	if (!existsSync(path)) return;
	const size = statSync(path).size;
	if (size === 0) return;
	const fd = openSync(path, "r+");
	try {
		const last = Buffer.alloc(1);
		readSync(fd, last, 0, 1, size - 1);
		if (last[0] === 0x0a) return;
		const start = Math.max(0, size - TAIL_SCAN_BYTES);
		const tail = Buffer.alloc(size - start);
		readSync(fd, tail, 0, tail.length, start);
		const newline = tail.lastIndexOf(0x0a);
		if ((newline === -1 && start > 0) || isCompleteJsonLine(tail.subarray(newline + 1))) {
			writeSync(fd, "\n", size);
			return;
		}
		ftruncateSync(fd, newline === -1 ? 0 : start + newline + 1);
	} finally {
		closeSync(fd);
	}
}

function serializeRecord(record: CanonicalTranscriptRecord): string {
	return JSON.stringify(record).replace(/[\u2028\u2029]/g, (char) => (char === "\u2028" ? "\\u2028" : "\\u2029"));
}

async function appendRecords(path: string, records: readonly CanonicalTranscriptRecord[]): Promise<void> {
	if (records.length === 0) return;
	mkdirSync(dirname(path), { recursive: true });
	dropTornTail(path);
	await appendFile(path, records.map(serializeRecord).join("\n").concat("\n"), "utf8");
}

async function syncPath(path: string): Promise<void> {
	const handle = await open(path, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

const localTranscriptLocks = new Map<string, EventTarget>();

function waitForTranscriptLock(ms: number, signal?: AbortSignal, release?: EventTarget): Promise<void> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer);
			release?.removeEventListener("release", wake);
			signal?.removeEventListener("abort", abort);
		};
		const abort = () => {
			cleanup();
			reject(signal?.reason);
		};
		const wake = () => {
			cleanup();
			resolve();
		};
		const timer = setTimeout(wake, ms);
		release?.addEventListener("release", wake, { once: true });
		signal?.addEventListener("abort", abort, { once: true });
		if (signal?.aborted) abort();
	});
}

function lockOwnerPid(path: string): number | null {
	try {
		const parsed = JSON.parse(readFileSync(join(path, "owner.json"), "utf8")) as { readonly pid?: unknown };
		return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
	} catch {
		return null;
	}
}

function lockOwnerToken(path: string): string | null {
	try {
		const parsed = JSON.parse(readFileSync(join(path, "owner.json"), "utf8")) as { readonly token?: unknown };
		return typeof parsed.token === "string" ? parsed.token : null;
	} catch {
		return null;
	}
}

function processIsRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

function lockCanBeReaped(path: string, now: number): boolean {
	try {
		const pid = lockOwnerPid(path);
		if (pid !== null) return !processIsRunning(pid);
		return now - statSync(path).mtimeMs > LOCK_DEAD_OWNER_STALE_MS;
	} catch {
		return false;
	}
}

export class TranscriptLockTimeoutError extends Error {
	constructor() {
		super("Timed out waiting for transcript lock");
		this.name = "TranscriptLockTimeoutError";
	}
}

async function acquireTranscriptFileLock(
	path: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ readonly lockPath: string; readonly token: string }> {
	const lockPath = `${path}.lock`;
	const deadline = performance.now() + timeoutMs;
	while (true) {
		signal?.throwIfAborted();
		const remaining = deadline - performance.now();
		if (remaining <= 0) throw new TranscriptLockTimeoutError();
		const local = localTranscriptLocks.get(lockPath);
		if (local) {
			await waitForTranscriptLock(remaining, signal, local);
			continue;
		}
		const token = randomUUID();
		try {
			mkdirSync(lockPath);
			writeFileSync(
				join(lockPath, "owner.json"),
				JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() }),
				"utf8",
			);
			if (lockOwnerToken(lockPath) !== token) continue;
			localTranscriptLocks.set(lockPath, new EventTarget());
			return { lockPath, token };
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : null;
			if (code !== "EEXIST") throw error;

			const now = Date.now();
			if (lockCanBeReaped(lockPath, now)) {
				rmSync(lockPath, { recursive: true, force: true });
				continue;
			}
			await waitForTranscriptLock(Math.min(remaining, LOCK_POLL_MS), signal);
		}
	}
}

function releaseTranscriptFileLock(lockPath: string, token: string): void {
	try {
		const parsed = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8")) as { readonly token?: unknown };
		if (parsed.token !== token) return;
	} catch {
		return;
	}
	rmSync(lockPath, { recursive: true, force: true });
}

export async function withTranscriptFileLock<T>(
	path: string,
	write: () => T | Promise<T>,
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean; readonly signal?: AbortSignal },
): Promise<T> {
	if (options?.lockHeld) return await write();
	mkdirSync(dirname(path), { recursive: true });
	const lock = await acquireTranscriptFileLock(path, options?.timeoutMs ?? 30_000, options?.signal);

	try {
		return await write();
	} finally {
		const local = localTranscriptLocks.get(lock.lockPath);
		localTranscriptLocks.delete(lock.lockPath);
		try {
			releaseTranscriptFileLock(lock.lockPath, lock.token);
		} finally {
			local?.dispatchEvent(new Event("release"));
		}
	}
}

function sameSession(record: SessionIdentityFields, input: TranscriptIdentity): boolean {
	const sessionKey = input.sessionKey?.trim() || null;
	const sessionId = input.sessionId?.trim() || null;
	if (sessionId !== null) {
		return (
			record.agent_id === (input.agentId.trim() || "default") &&
			record.harness === sanitizeHarnessPath(input.harness) &&
			(record.session_id === sessionId ||
				(sessionKey !== null && record.session_key === sessionKey && record.session_id === sessionKey))
		);
	}
	return (
		record.agent_id === (input.agentId.trim() || "default") &&
		record.harness === sanitizeHarnessPath(input.harness) &&
		sessionKey !== null &&
		record.session_key === sessionKey
	);
}

export function sessionSeqCacheKey(input: TranscriptIdentity): string {
	return [
		input.agentId.trim() || "default",
		sanitizeHarnessPath(input.harness),
		input.sessionId?.trim() || input.sessionKey?.trim() || "",
		input.sessionKey?.trim() || "",
	].join("\0");
}

function recordSeqCacheKey(record: SessionIdentityFields): string {
	return [
		record.agent_id.trim() || "default",
		sanitizeHarnessPath(record.harness),
		record.session_id?.trim() || record.session_key?.trim() || "",
		record.session_key?.trim() || "",
	].join("\0");
}

function fileSignature(path: string): { readonly ino: number; readonly size: number; readonly mtimeMs: number } | null {
	if (!existsSync(path)) return null;
	const stat = statSync(path);
	return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
}

function recordSessionSeq(entries: Map<string, SessionSeqEntry>, record: CanonicalTranscriptRecord): void {
	const key = recordSeqCacheKey(record);
	const previous = entries.get(key);
	const capturedAt = typeof record.captured_at === "string" ? record.captured_at : "";
	entries.set(key, {
		agent_id: record.agent_id,
		harness: record.harness,
		session_key: record.session_key,
		session_id: record.session_id,
		lastSeq: Math.max(previous?.lastSeq ?? 0, record.seq),
		lastCapturedAt: previous && previous.lastCapturedAt > capturedAt ? previous.lastCapturedAt : capturedAt,
	});
}

async function loadSessionSeqIndex(path: string): Promise<Map<string, SessionSeqEntry>> {
	const signature = fileSignature(path);
	if (signature === null) return new Map();
	const cached = sessionSeqIndexes.get(path);
	if (
		cached &&
		cached.ino === signature.ino &&
		cached.size === signature.size &&
		cached.mtimeMs === signature.mtimeMs
	) {
		return cached.entries;
	}
	const entries = new Map<string, SessionSeqEntry>();
	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			try {
				const parsed = JSON.parse(trimmed) as Partial<CanonicalTranscriptRecord>;
				if (
					parsed.schema === "signet.transcript.v1" &&
					typeof parsed.agent_id === "string" &&
					typeof parsed.harness === "string" &&
					Number.isSafeInteger(parsed.seq)
				) {
					recordSessionSeq(entries, parsed as CanonicalTranscriptRecord);
				}
			} catch {}
		}
	} finally {
		lines.close();
		stream.destroy();
	}
	sessionSeqIndexes.set(path, { ...signature, entries });
	return entries;
}

async function appendIndexedRecords(
	path: string,
	entries: Map<string, SessionSeqEntry>,
	records: readonly CanonicalTranscriptRecord[],
): Promise<void> {
	await appendRecords(path, records);
	for (const record of records) recordSessionSeq(entries, record);
	const signature = fileSignature(path);
	if (signature) sessionSeqIndexes.set(path, { ...signature, entries });
}

function sameSessionKey(record: SessionIdentityFields, input: TranscriptIdentity): boolean {
	const sessionKey = input.sessionKey?.trim() || null;
	return (
		sessionKey !== null &&
		record.session_key === sessionKey &&
		record.agent_id === (input.agentId.trim() || "default") &&
		record.harness === sanitizeHarnessPath(input.harness)
	);
}

function lastSessionSeq(entries: ReadonlyMap<string, SessionSeqEntry>, input: TranscriptIdentity): number {
	let last = entries.get(sessionSeqCacheKey(input))?.lastSeq ?? 0;
	for (const entry of entries.values()) {
		if (sameSession(entry, input) || sameSessionKey(entry, input)) last = Math.max(last, entry.lastSeq);
	}
	return last;
}

function latestSessionCapture(entries: ReadonlyMap<string, SessionSeqEntry>, input: TranscriptIdentity): string {
	let latest = "";
	for (const entry of entries.values()) {
		if ((sameSession(entry, input) || sameSessionKey(entry, input)) && entry.lastCapturedAt > latest)
			latest = entry.lastCapturedAt;
	}
	return latest;
}

function hasTrailingTurns(
	records: readonly CanonicalTranscriptRecord[],
	input: TranscriptIdentity,
	turns: readonly TranscriptTurn[],
	exact: boolean,
): boolean {
	const relevant = records.filter((record) => sameSession(record, input));
	if (relevant.length < turns.length) return false;
	const tail = relevant.slice(-turns.length);
	return turns.every(
		(turn, index) =>
			tail[index]?.role === turn.role &&
			tail[index]?.content === cleanTurnContent(turn.content) &&
			(!exact || tail[index]?.captured_at === input.capturedAt),
	);
}

export async function readCanonicalTranscriptSessionKeys(input: {
	readonly basePath?: string;
	readonly harness: string;
	readonly agentId?: string;
}): Promise<TranscriptSessionKeyClassification> {
	const path = canonicalTranscriptPath(input.basePath, input.harness);
	const canonicalKeys = new Set<string>();
	const liveOnlyKeys = new Set<string>();
	const completedHashes = new Map<string, Hash>();
	const legacyLayouts = new Map<string, LegacyLayout>();
	const lastSeqByKey = new Map<string, number>();
	if (!existsSync(path)) {
		return { canonicalKeys, liveOnlyKeys, completedDigests: new Map(), legacyLayoutKeys: new Set() };
	}
	const agentId = input.agentId?.trim() || null;
	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({
		input: stream,
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	try {
		for await (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			let parsed: Partial<CanonicalTranscriptRecord>;
			try {
				parsed = JSON.parse(trimmed) as Partial<CanonicalTranscriptRecord>;
			} catch {
				throw new Error("Invalid canonical transcript JSONL record");
			}
			if (
				parsed?.schema !== "signet.transcript.v1" ||
				typeof parsed.content !== "string" ||
				!isTranscriptRole(parsed.role) ||
				typeof parsed.agent_id !== "string" ||
				typeof parsed.harness !== "string"
			) {
				throw new Error("Invalid canonical transcript JSONL record");
			}
			const record = parsed as CanonicalTranscriptRecord;
			const key = recordSeqCacheKey(record);
			if (!Number.isSafeInteger(record.seq) || record.seq <= (lastSeqByKey.get(key) ?? 0)) {
				throw new Error("Invalid canonical transcript JSONL sequence");
			}
			lastSeqByKey.set(key, record.seq);
			if (agentId !== null && record.agent_id !== agentId) continue;
			if (record.source_format !== "live") {
				canonicalKeys.add(key);
				liveOnlyKeys.delete(key);
				const hash = completedHashes.get(key) ?? createHash("sha256");
				updateTranscriptDigest(hash, record);
				completedHashes.set(key, hash);
				legacyLayouts.set(key, nextLegacyLayout(legacyLayouts.get(key), record));
				continue;
			}
			if (!canonicalKeys.has(key)) liveOnlyKeys.add(key);
		}
	} finally {
		lines.close();
		stream.destroy();
	}
	return {
		canonicalKeys,
		liveOnlyKeys,
		completedDigests: new Map([...completedHashes].map(([key, hash]) => [key, hash.digest("hex")])),
		legacyLayoutKeys: new Set([...legacyLayouts].filter(([, layout]) => layout?.splitLine).map(([key]) => key)),
	};
}

export function canonicalSessionText(
	records: ReadonlyArray<Pick<CanonicalTranscriptRecord, "role" | "content" | "synthetic">>,
): string {
	return records
		.filter((record) => record.synthetic === undefined)
		.map((record) => `${ROLE_PREFIX[record.role]}${record.content}`)
		.join("\n");
}

const ROLE_PREFIX: Readonly<Record<TranscriptRole, string>> = {
	user: "User: ",
	assistant: "Assistant: ",
	unknown: "",
};

async function partitionSessionLines(
	path: string,
	input: TranscriptIdentity,
	emit: (line: string) => Promise<void>,
): Promise<ExistingSessionTurn[]> {
	const existingSessionTurns: ExistingSessionTurn[] = [];
	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
	try {
		for await (const line of lines) {
			const trimmedLine = line.trim();
			if (trimmedLine.length === 0) continue;
			let parsed: Partial<CanonicalTranscriptRecord> | null;
			try {
				parsed = JSON.parse(trimmedLine) as Partial<CanonicalTranscriptRecord>;
			} catch {
				parsed = null;
			}
			if (
				parsed !== null &&
				parsed.schema === "signet.transcript.v1" &&
				typeof parsed.content === "string" &&
				isTranscriptRole(parsed.role) &&
				sameSession(parsed as CanonicalTranscriptRecord, input)
			) {
				if (parsed.synthetic !== undefined) continue;
				existingSessionTurns.push({
					role: parsed.role,
					content: cleanTurnContent(parsed.content),
					live: parsed.source_format === "live",
					capturedAt: typeof parsed.captured_at === "string" ? parsed.captured_at : null,
					project: typeof parsed.project === "string" ? parsed.project : null,
				});
				continue;
			}
			await emit(line);
		}
	} finally {
		lines.close();
		stream.destroy();
	}
	return existingSessionTurns;
}

const SNAPSHOT_WRITE_CHUNK_CHARS = 1 << 20;

export function isLaterLiveTurn(
	input: Pick<TranscriptIdentity, "capturedAt" | "replaceSourceSnapshot">,
	record: Pick<CanonicalTranscriptRecord, "captured_at" | "source_format">,
): boolean {
	return (
		input.replaceSourceSnapshot === true &&
		input.capturedAt !== undefined &&
		record.source_format === "live" &&
		record.captured_at > input.capturedAt
	);
}

function placeUploadedSnapshot(
	input: TranscriptIdentity,
	existing: readonly ExistingSessionTurn[],
	next: readonly CanonicalTranscriptRecord[],
): { readonly merged: readonly MergedSessionTurn[]; readonly held: readonly string[] } {
	const retried =
		input.preserveExistingSession && existing.some((turn) => !turn.live && turn.capturedAt === input.capturedAt);
	const waiting = retried ? [] : (input.waitingTurns ?? []);
	const later: ExistingSessionTurn[] = [];
	const before: ExistingSessionTurn[] = [];
	const idOf = ({ role, content }: TranscriptTurn) => `${role}\0${content}`;
	for (const turn of existing) {
		const record = { captured_at: turn.capturedAt ?? "", source_format: turn.live ? "live" : input.sourceFormat };
		if (isLaterLiveTurn(input, record)) later.push(turn);
		else if (turn.capturedAt !== input.capturedAt) before.push(turn);
	}
	const { contained, explained } = laterTurnsInSnapshot(
		before.map(idOf),
		next.map((turn) => ({ id: idOf(turn), turn })),
		[...later, ...waiting.flatMap(({ turns }) => turns)],
	);
	let offset = later.length;
	const held = waiting.flatMap(({ id, turns }) => {
		const start = offset;
		offset += turns.length;
		return turns.every((_, i) => contained.has(start + i)) ? [id] : [];
	});
	const kept = later.filter((_, i) => !contained.has(i));
	const merged = [
		...next.map((turn, i) => {
			const capturedAt = before[explained.get(i) ?? -1]?.capturedAt;
			const dated = capturedAt ? makeRecord({ ...input, capturedAt }, turn, turn.seq) : null;
			return { kind: "source", turn: dated ?? turn } as const;
		}),
		...kept.map((turn) => ({ kind: "live", turn }) as const),
	];
	return { merged, held };
}

export function writeCanonicalTranscriptSnapshot(
	input: TranscriptIdentity & {
		readonly transcript: string;
		readonly onLegacySessionReplaced?: (legacyTurns: number, sourceTurns: number) => void;
		readonly onWaitingTurnsHeld?: (ids: readonly string[]) => void;
	},
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean },
): Promise<readonly CanonicalTranscriptRecord[] | null> {
	const turns = transcriptTextToTurns(input.transcript);
	if (turns.length === 0) return Promise.resolve(null);
	const path = canonicalTranscriptPath(input.basePath, input.harness);
	const write = async (): Promise<readonly CanonicalTranscriptRecord[] | null> => {
		const next = turns
			.map((turn, index) => makeRecord(input, turn, index + 1))
			.filter((record): record is CanonicalTranscriptRecord => record !== null);
		if (next.length === 0) return null;

		const tmpPath = `${path}.snapshot-tmp`;
		const entries = await loadSessionSeqIndex(path);
		const place = (existing: readonly ExistingSessionTurn[]) => {
			const placed = placeUploadedSnapshot(input, existing, next);
			if (placed.held.length) input.onWaitingTurnsHeld?.(placed.held);
			return placed.merged;
		};
		if (lastSessionSeq(entries, input) === 0) {
			if (input.replaceSourceSnapshot) place([]);
			await rm(tmpPath, { force: true });
			await appendIndexedRecords(path, entries, next);
			await syncPath(path);
			await syncPath(dirname(path));
			return next;
		}

		const handle = await open(tmpPath, "w");
		let renamed = false;
		let pending = "";
		const emit = async (text: string): Promise<void> => {
			pending += `${text}\n`;
			if (pending.length < SNAPSHOT_WRITE_CHUNK_CHARS) return;
			await handle.writeFile(pending);
			pending = "";
		};
		try {
			const existingSessionTurns = await partitionSessionLines(path, input, emit);
			const incomingExtendsExisting = existingSessionTurns.every((turn, index) => continuesTurn(turn, next[index]));
			const unchangedSession =
				existingSessionTurns.length === next.length &&
				existingSessionTurns.every((turn, index) => sameTurn(turn, next[index])) &&
				!(input.sourcePath && existingSessionTurns.some((turn) => turn.live));
			const appendOnly = input.preserveExistingSession || input.sourcePath;
			const incomingReplacesLegacy =
				appendOnly &&
				!incomingExtendsExisting &&
				legacySessionPrefixesTranscript(existingSessionTurns, input.transcript);
			const replaceSource = input.replaceSourceSnapshot === true && !input.preserveExistingSession;
			const placed = input.replaceSourceSnapshot ? place(existingSessionTurns) : null;
			const merged =
				unchangedSession || incomingReplacesLegacy || !input.sourcePath
					? null
					: replaceSource
						? placed
						: incomingExtendsExisting
							? null
							: await mergeSourceWithLiveTurns(existingSessionTurns, next);
			const refused =
				!replaceSource &&
				!incomingExtendsExisting &&
				!incomingReplacesLegacy &&
				(input.sourcePath ? merged === null : input.preserveExistingSession);
			const records = merged
				? merged.flatMap((entry, index) => {
						const seq = index + 1;
						if (entry.kind === "source" && entry.turn.seq === seq) return [entry.turn];
						const identity =
							entry.kind === "source"
								? input
								: {
										...input,
										sourceFormat: "live" as const,
										sourcePath: undefined,
										capturedAt: entry.turn.capturedAt ?? input.capturedAt,
										project: entry.turn.project ?? input.project,
									};
						const record = makeRecord(identity, entry.turn, seq);
						return record ? [record] : [];
					})
				: next;
			const mergeChangedNothing =
				merged !== null &&
				merged.length === existingSessionTurns.length &&
				merged.every((entry, index) => {
					const existing = existingSessionTurns[index];
					return entry.kind === "live"
						? entry.turn === existing
						: existing?.live === false && sameTurn(existing, entry.turn);
				});
			if (refused || unchangedSession || mergeChangedNothing) {
				if (!refused) {
					await syncPath(path);
					await syncPath(dirname(path));
				}
				return refused ? null : records;
			}
			for (const record of records) await emit(serializeRecord(record));
			await handle.writeFile(pending);
			await handle.sync();
			await handle.close();
			await rename(tmpPath, path);
			renamed = true;
			sessionSeqIndexes.delete(path);
			await syncPath(dirname(path));
			if (incomingReplacesLegacy) input.onLegacySessionReplaced?.(existingSessionTurns.length, next.length);
			return records;
		} finally {
			try {
				await handle.close();
			} finally {
				if (!renamed) await rm(tmpPath, { force: true });
			}
		}
	};
	return withTranscriptFileLock(path, write, options);
}

export interface CanonicalTurnGap {
	readonly id: string;
	readonly marker: string;
	readonly capturedAt: string;
	readonly turns: readonly TranscriptTurn[];
}

type GapResolution = "filled" | "superseded" | "missing";

export interface TurnRebuild {
	readonly from: readonly TranscriptTurn[];
	readonly to: readonly TranscriptTurn[];
}

async function scanGapPosition(
	path: string,
	input: TranscriptIdentity,
	marker: string,
	turns: readonly TranscriptTurn[],
	after: string | undefined,
): Promise<{ readonly marker: boolean; readonly presentLater: boolean; readonly rebuild: TurnRebuild }> {
	let found = false;
	const later: CanonicalTranscriptRecord[] = [];
	const sequence: (TranscriptTurn | null)[] = [];
	const lines = createInterface({
		input: createReadStream(path, { encoding: "utf8" }),
		crlfDelay: Number.POSITIVE_INFINITY,
	});
	try {
		for await (const line of lines) {
			if (line.trim().length === 0) continue;
			const record = parseRecords(line)[0];
			if (!record || !(sameSession(record, input) || sameSessionKey(record, input))) continue;
			if (record.content === marker) {
				found = true;
				sequence.push(null);
				continue;
			}
			if (record.synthetic !== undefined) continue;
			sequence.push({ role: record.role, content: record.content });
			if (after !== undefined && record.captured_at > after) later.push(record);
		}
	} finally {
		lines.close();
	}
	const presentLater =
		turns.length > 0 &&
		later.some((_, start) =>
			turns.every(
				(turn, index) =>
					later[start + index]?.role === turn.role && later[start + index]?.content === cleanTurnContent(turn.content),
			),
		);
	let filled = 0;
	const rebuilt = sequence.flatMap((record) => {
		if (record) return [record];
		if (presentLater) return [];
		const turn = turns[filled++];
		return turn ? [{ role: turn.role, content: cleanTurnContent(turn.content) }] : [];
	});
	return {
		marker: found,
		presentLater,
		rebuild: {
			from: sequence.filter((record) => record !== null),
			to: rebuilt,
		},
	};
}

async function resolveGapRecords(
	path: string,
	input: TranscriptIdentity & { readonly replay?: boolean },
	marker: string,
	turns: readonly TranscriptTurn[],
): Promise<{ readonly outcome: GapResolution; readonly rebuild?: TurnRebuild }> {
	if (!existsSync(path)) return { outcome: "missing" };
	const position = await scanGapPosition(path, input, marker, turns, input.replay ? input.capturedAt : undefined);
	if (position.presentLater && !position.marker) return { outcome: "superseded" };
	if (!position.marker) return { outcome: "missing" };
	const drop = position.presentLater;
	const tmpPath = `${path}.fill-tmp`;
	const handle = await open(tmpPath, "w");
	let closed = false;
	let renamed = false;
	let filled = 0;
	let pending = "";
	const emit = async (line: string): Promise<void> => {
		pending += `${line}\n`;
		if (pending.length < SNAPSHOT_WRITE_CHUNK_CHARS) return;
		await handle.write(pending);
		pending = "";
	};
	try {
		const lines = createInterface({
			input: createReadStream(path, { encoding: "utf8" }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		try {
			for await (const line of lines) {
				if (line.trim().length === 0) continue;
				const record = parseRecords(line)[0];
				const gap =
					record !== undefined &&
					record.content === marker &&
					(sameSession(record, input) || sameSessionKey(record, input));
				if (gap && drop) {
					filled++;
					continue;
				}
				const turn = gap && filled < turns.length ? turns[filled] : undefined;
				const next = record && turn ? makeRecord({ ...input, capturedAt: record.captured_at }, turn, record.seq) : null;
				if (record && turn && !next) throw new Error("Live turn gap cannot be filled with an empty turn");
				if (next) filled++;
				await emit(next ? serializeRecord(next) : line);
			}
		} finally {
			lines.close();
		}
		if (filled === 0) return { outcome: "missing" };
		if (!drop && filled !== turns.length) throw new Error("Live turn gap does not match the turns that fill it");
		await handle.write(pending);
		await handle.sync();
		await handle.close();
		closed = true;
		await rename(tmpPath, path);
		renamed = true;
		sessionSeqIndexes.delete(path);
		return drop ? { outcome: "superseded" } : { outcome: "filled", rebuild: position.rebuild };
	} finally {
		if (!closed) await handle.close();
		if (!renamed) await rm(tmpPath, { force: true });
	}
}

export type CanonicalLiveTurnAppend = "appended" | "filled" | "superseded" | "unchanged";

export async function appendCanonicalTranscriptTurns(
	input: Parameters<typeof appendCanonicalLiveTurns>[0],
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean },
): Promise<boolean> {
	const { outcome } = await appendCanonicalLiveTurns(input, options);
	return outcome === "appended" || outcome === "filled";
}

export function appendCanonicalLiveTurns(
	input: TranscriptIdentity & {
		readonly turns: readonly TranscriptTurn[];
		readonly exact?: boolean;
		readonly replay?: boolean;
		readonly gaps?: readonly CanonicalTurnGap[];
		readonly gapMarker?: string;
	},
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean },
): Promise<{ readonly outcome: CanonicalLiveTurnAppend; readonly rebuild?: TurnRebuild }> {
	const turns = input.turns.filter((turn) => cleanTurnContent(turn.content).length > 0);
	if (turns.length === 0 && !input.gaps?.length) return Promise.resolve({ outcome: "unchanged" });
	if (input.exact && !input.capturedAt) throw new Error("Exact live turn replay requires a capture time");
	const path = canonicalTranscriptPath(input.basePath, input.harness);
	const write = async (): Promise<{
		readonly outcome: CanonicalLiveTurnAppend;
		readonly rebuild?: TurnRebuild;
	}> => {
		const tail = readTailRecords(
			path,
			tailScanBytes([
				...turns,
				...(input.gaps ?? []).flatMap((gap) => gap.turns.map(() => ({ role: "user" as const, content: gap.marker }))),
			]),
		);
		const session = tail.filter((record) => sameSession(record, input));
		const entries = await loadSessionSeqIndex(path);
		const outOfOrder =
			input.replay === true &&
			input.capturedAt !== undefined &&
			latestSessionCapture(entries, input) > input.capturedAt &&
			!hasTrailingTurns(tail, input, turns, input.exact === true);
		const marker = input.gapMarker;
		if (marker && (outOfOrder || session.some((record) => record.content === marker))) {
			const resolved = await resolveGapRecords(path, input, marker, turns);
			if (resolved.outcome !== "missing") {
				await syncPath(dirname(path));
				return { outcome: resolved.outcome, rebuild: resolved.rebuild };
			}
			if (!outOfOrder) return { outcome: "unchanged" };
		}
		const gaps = (input.gaps ?? []).filter(
			(gap) =>
				!session.some(
					(record) =>
						record.capture_id === gap.id ||
						(record.captured_at === gap.capturedAt &&
							gap.turns.some((turn) => cleanTurnContent(turn.content) === record.content)),
				),
		);
		const appended = turns.length > 0 && !hasTrailingTurns(tail, input, turns, input.exact === true);
		if (gaps.length > 0 || appended) {
			const current = await loadSessionSeqIndex(path);
			let seq = lastSessionSeq(current, input);
			const next = [
				...gaps.flatMap((gap) =>
					gap.turns.map((turn) =>
						makeRecord({ ...input, capturedAt: gap.capturedAt }, { ...turn, content: gap.marker }, ++seq, gap.id),
					),
				),
				...(appended ? turns.map((turn) => makeRecord(input, turn, ++seq)) : []),
			].filter((record): record is CanonicalTranscriptRecord => record !== null);
			await appendIndexedRecords(path, current, next);
		}
		await syncPath(path);
		await syncPath(dirname(path));
		return { outcome: appended ? "appended" : "unchanged" };
	};
	return withTranscriptFileLock(path, write, options);
}

export function appendCanonicalTranscriptSnapshotIfMissing(
	input: TranscriptIdentity & { readonly transcript: string },
	knownSessionKeys?: Set<string>,
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean },
): Promise<string | null> {
	const turns = transcriptTextToTurns(input.transcript);
	if (turns.length === 0) return Promise.resolve(null);
	const path = canonicalTranscriptPath(input.basePath, input.harness);
	const key = sessionSeqCacheKey(input);
	if (knownSessionKeys?.has(key)) return Promise.resolve(path);
	const write = async (): Promise<string | null> => {
		const entries = await loadSessionSeqIndex(path);
		if (entries.has(key)) return path;
		const next = turns
			.map((turn, index) => makeRecord(input, turn, index + 1))
			.filter((record): record is CanonicalTranscriptRecord => record !== null);
		if (next.length === 0) return null;
		await appendIndexedRecords(path, entries, next);
		knownSessionKeys?.add(key);
		return path;
	};
	return withTranscriptFileLock(path, write, options);
}

export function rewriteReplacingLiveOnlySessions(
	jsonlPath: string,
	replacements: ReadonlyMap<string, { readonly identity: TranscriptIdentity; readonly transcript: string }>,
	options?: { readonly timeoutMs?: number; readonly lockHeld?: boolean },
): Promise<number> {
	if (replacements.size === 0 || !existsSync(jsonlPath)) return Promise.resolve(0);
	const write = async (): Promise<number> => {
		const healedKeys = new Set<string>();
		const prescan = createInterface({
			input: createReadStream(jsonlPath, { encoding: "utf8" }),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		try {
			for await (const line of prescan) {
				const trimmed = line.trim();
				if (trimmed.length === 0) continue;
				try {
					const parsed = JSON.parse(trimmed) as Partial<CanonicalTranscriptRecord>;
					if (parsed.schema !== "signet.transcript.v1" || typeof parsed.content !== "string") continue;
					const record = parsed as CanonicalTranscriptRecord;
					const key = recordSeqCacheKey(record);
					if (replacements.has(key) && record.source_format !== "live") {
						healedKeys.add(key);
					}
				} catch {}
			}
		} finally {
			prescan.close();
		}
		const effectiveReplacements =
			healedKeys.size > 0 ? new Map([...replacements].filter(([k]) => !healedKeys.has(k))) : replacements;
		if (effectiveReplacements.size === 0) return healedKeys.size;

		const tmpPath = `${jsonlPath}.rewrite-tmp`;
		const rewritten = new Set<string>();
		let fd: number | null = null;
		try {
			fd = openSync(tmpPath, "w");
			const lines = createInterface({
				input: createReadStream(jsonlPath, { encoding: "utf8" }),
				crlfDelay: Number.POSITIVE_INFINITY,
			});
			try {
				for await (const line of lines) {
					const trimmedLine = line.trim();
					if (trimmedLine.length === 0) continue;
					try {
						const parsed = JSON.parse(trimmedLine) as Partial<CanonicalTranscriptRecord>;
						if (parsed.schema !== "signet.transcript.v1" || typeof parsed.content !== "string") {
							writeSync(fd, `${line}\n`);
							continue;
						}
						const record = parsed as CanonicalTranscriptRecord;
						const key = recordSeqCacheKey(record);
						if (!effectiveReplacements.has(key)) {
							writeSync(fd, `${line}\n`);
							continue;
						}
						if (rewritten.has(key)) {
							if (record.source_format === "live") continue;
							writeSync(fd, `${line}\n`);
							continue;
						}
						const entry = effectiveReplacements.get(key);
						if (!entry) {
							writeSync(fd, `${line}\n`);
							continue;
						}
						const next = transcriptTextToTurns(entry.transcript)
							.map((turn, index) => makeRecord(entry.identity, turn, index + 1))
							.filter((r): r is CanonicalTranscriptRecord => r !== null);
						if (next.length === 0) {
							writeSync(fd, `${line}\n`);
							continue;
						}
						for (const r of next) {
							writeSync(fd, `${serializeRecord(r)}\n`);
						}
						rewritten.add(key);
					} catch {
						writeSync(fd, `${line}\n`);
					}
				}
			} finally {
				lines.close();
			}
			fsyncSync(fd);
			closeSync(fd);
			fd = null;
			renameSync(tmpPath, jsonlPath);
			sessionSeqIndexes.delete(jsonlPath);
			return rewritten.size + healedKeys.size;
		} catch (error) {
			if (fd !== null) closeSync(fd);
			rmSync(tmpPath, { force: true });
			throw error;
		}
	};
	return withTranscriptFileLock(jsonlPath, write, options);
}

export function inferTranscriptSourceFormat(raw: string): TranscriptSourceFormat {
	const lines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return "normalized";
	let parsed = 0;
	for (const line of lines) {
		if (!mayBeJsonValue(line)) continue;
		try {
			JSON.parse(line);
			parsed++;
		} catch {}
	}
	return parsed >= Math.ceil(lines.length * 0.6) ? "jsonl" : "markdown";
}
