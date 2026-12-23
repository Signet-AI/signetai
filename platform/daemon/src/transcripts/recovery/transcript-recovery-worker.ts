import { attempt, spawnHidden as spawn, type ChildProcess } from "@signet/core";
import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DbAccessor, WriteDb } from "../../db/owner/accessor";
import { DbOwnerLineBuffer } from "../../db/owner/line-buffer";
import { handleRecoveryStoreRequest, isRecoveryStoreRequest, RECOVERY_STORE_FRAME_BYTES } from "./store-transport";
import { isBackgroundRunDirectory, recordsBackgroundPrompt } from "../../inference/router/background-run";
import { logger } from "../../runtime/logging/logger";
import { hasNativeRuntimeAssets } from "../../runtime/update/native-runtime-assets";
import { deriveSessionEndFallbackId } from "./session-end";
import { enqueueTranscriptCaptureJob, type WorkspaceRoots } from "../capture/worker";

export const TRANSCRIPT_RECOVERY_INTERVAL_MS = 5 * 60_000;
export const TRANSCRIPT_RECOVERY_SETTLE_MS = 60_000;
export const TRANSCRIPT_RECOVERY_MAX_BYTES = 50 * 1024 * 1024;
export const TRANSCRIPT_RECOVERY_MAX_FILES_PER_SCAN = 50;
export const TRANSCRIPT_RECOVERY_MAX_DISCOVERED_FILES = 50_000;
export const TRANSCRIPT_RECOVERY_MAX_RETRY_DELAY_MS = 30 * 60_000;
export const TRANSCRIPT_RECOVERY_STOP_GRACE_MS = 5_000;
const CLAUDE_CODE_SUBAGENT_DIRECTORY = "subagents";

export interface RecoveryCandidate {
	readonly harness: "claude-code" | "codex";
	readonly rootPath: string;
	readonly path: string;
	readonly size: number;
	readonly mtimeMs: number;
}

export interface TranscriptMetadata {
	readonly sessionKey: string;
	readonly project: string | null;
	readonly capturedAt: string;
}

export interface TranscriptRecoveryRoots {
	readonly claudeCode: string;
	readonly codex: string;
}

export interface TranscriptRecoveryScanOptions {
	readonly roots?: Partial<TranscriptRecoveryRoots>;
	readonly nowMs?: number;
	readonly settleMs?: number;
	readonly maxBytes?: number;
	readonly maxFiles?: number;
	readonly maxDiscoveredFiles?: number;
	readonly signal?: AbortSignal;
}

export interface TranscriptRecoveryScanResult {
	readonly discovered: number;
	readonly examined: number;
	readonly enqueued: number;
	readonly deduplicated: number;
	readonly skippedRecent: number;
	readonly skippedOversized: number;
	readonly skippedUnchanged: number;
	readonly skippedInvalid: number;
}

export function parseTranscriptRecoveryResult(output: string): TranscriptRecoveryScanResult | null {
	for (const line of output.split("\n")) {
		try {
			const event = JSON.parse(line) as { type?: string; result?: TranscriptRecoveryScanResult };
			if (event.type === "result" && event.result !== undefined) return event.result;
		} catch {}
	}
	return null;
}

function parseTranscriptRecoveryChildPid(output: string): number | null {
	for (const line of output.split("\n")) {
		try {
			const event = JSON.parse(line) as { type?: string; pid?: unknown };
			if (event.type === "started" && typeof event.pid === "number" && Number.isInteger(event.pid)) return event.pid;
		} catch {}
	}
	return null;
}

export interface TranscriptRecoveryWorkerHandle {
	stop(): Promise<void>;
	nudge(): void;
	readonly running: boolean;
	readonly childPid: number | null;
}

type TranscriptRecoveryRunOptions = TranscriptRecoveryScanOptions & {
	readonly workspaceRoots?: WorkspaceRoots;
};

type TranscriptRecoveryWorkerOptions = TranscriptRecoveryRunOptions & {
	readonly intervalMs?: number;
	readonly execution?: "child" | "in-process";
	readonly childPath?: string;
	readonly supervisorPath?: string;
};

function supervisorLaunch(options: TranscriptRecoveryWorkerOptions): {
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
} {
	if (options.supervisorPath === undefined && hasNativeRuntimeAssets()) {
		return { args: [], env: { SIGNET_TRANSCRIPT_RECOVERY_PROCESS: "supervisor" } };
	}
	const modulePath = fileURLToPath(import.meta.url);
	const extension = modulePath.endsWith(".ts") ? "ts" : "js";
	const directory = dirname(modulePath);
	return {
		args: [options.supervisorPath ?? join(directory, `transcript-recovery-supervisor.${extension}`)],
		env: {
			SIGNET_TRANSCRIPT_RECOVERY_CHILD_PATH:
				options.childPath ?? join(directory, `transcript-recovery-child.${extension}`),
		},
	};
}

function defaultRoots(): TranscriptRecoveryRoots {
	const home = homedir();
	return {
		claudeCode: join(home, ".claude", "projects"),
		codex: join(home, ".codex", "sessions"),
	};
}

async function discoverFiles(
	root: string,
	harness: RecoveryCandidate["harness"],
	maxFiles: number,
	output: RecoveryCandidate[],
	signal?: AbortSignal,
): Promise<boolean> {
	const pending = [root];
	while (pending.length > 0) {
		if (signal?.aborted) return false;
		if (output.length >= maxFiles) return false;
		const directory = pending.pop();
		if (!directory) break;
		let entries: Array<{
			readonly name: string;
			isDirectory(): boolean;
			isFile(): boolean;
		}>;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (signal?.aborted) return false;
			if (output.length >= maxFiles) return false;
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (harness === "claude-code" && entry.name === CLAUDE_CODE_SUBAGENT_DIRECTORY) continue;
				pending.push(path);
				continue;
			}
			if (!entry.name.endsWith(".jsonl")) continue;
			if (harness === "codex" && !entry.name.startsWith("rollout-")) continue;
			try {
				const resolvedPath = await realpath(path);
				const metadata = await stat(resolvedPath);
				if (!metadata.isFile()) continue;
				output.push({ harness, rootPath: root, path: resolvedPath, size: metadata.size, mtimeMs: metadata.mtimeMs });
			} catch {}
		}
	}
	return !signal?.aborted;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function nonEmptyString(...values: unknown[]): string | null {
	for (const value of values) {
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
	}
	return null;
}

interface TranscriptIdentity {
	sessionKey: string | null;
	project: string | null;
}

function belongsToUserSession(candidate: RecoveryCandidate, line: string, identity: TranscriptIdentity): boolean {
	if (recordsBackgroundPrompt(line)) return false;
	const parsed = record(attempt(() => JSON.parse(line)));
	if (!parsed) return true;
	const payload = record(parsed.payload);
	const sessionKey =
		candidate.harness === "codex"
			? nonEmptyString(payload?.session_id, payload?.id, parsed.session_id, parsed.sessionId)
			: nonEmptyString(parsed.sessionId, parsed.session_id, payload?.session_id, payload?.id);
	if (!sessionKey) return true;
	identity.sessionKey ??= sessionKey;
	if (identity.project !== null) return true;
	if (candidate.harness === "claude-code" && parsed.isSidechain === true) return false;
	identity.project = nonEmptyString(payload?.cwd, parsed.cwd);
	return identity.project === null || !isBackgroundRunDirectory(identity.project);
}

const RECOVERY_METADATA_MAX_BYTES = 256 * 1024;

async function readMetadataFromSource(
	candidate: RecoveryCandidate,
	signal?: AbortSignal,
): Promise<TranscriptMetadata | null> {
	throwIfAborted(signal);
	if (candidate.size <= 0) return null;
	const identity: TranscriptIdentity = { sessionKey: null, project: null };
	const handle = await open(candidate.path, "r");
	try {
		const buffer = Buffer.alloc(Math.min(candidate.size, RECOVERY_METADATA_MAX_BYTES));
		const decoder = new TextDecoder();
		let partial: string[] = [];
		for (let offset = 0; offset < candidate.size; ) {
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
			throwIfAborted(signal);
			if (bytesRead === 0) break;
			offset += bytesRead;
			partial.push(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }));
			if (!partial.at(-1)?.includes("\n")) continue;
			const lines = partial.join("").split("\n");
			partial = [lines.pop() ?? ""];
			if (!lines.every((line) => belongsToUserSession(candidate, line, identity))) return null;
			if (identity.project !== null) break;
		}
		if (!belongsToUserSession(candidate, partial.join(""), identity)) return null;
	} finally {
		await handle.close().catch(() => undefined);
	}
	const sessionKey =
		identity.sessionKey ??
		basename(candidate.path, ".jsonl").match(
			candidate.harness === "codex" ? /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i : /^(.+)$/,
		)?.[1];
	if (!sessionKey) return null;
	return { sessionKey, project: identity.project, capturedAt: new Date(candidate.mtimeMs).toISOString() };
}

function sourceMetadataFingerprint(candidate: RecoveryCandidate): string {
	return createHash("sha256")
		.update(String(candidate.size))
		.update("\0")
		.update(String(Math.trunc(candidate.mtimeMs)))
		.digest("hex");
}

function markScanned(
	db: WriteDb,
	agentId: string,
	candidate: RecoveryCandidate,
	contentSha256: string,
	sessionId: string,
	scannedAt: string,
): void {
	db.prepare(
		`INSERT INTO transcript_recovery_files (
			agent_id, source_path, harness, size_bytes, mtime_ms, content_sha256, session_id, last_scanned_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(agent_id, source_path) DO UPDATE SET
			harness = excluded.harness,
			size_bytes = excluded.size_bytes,
			mtime_ms = excluded.mtime_ms,
			content_sha256 = excluded.content_sha256,
			session_id = excluded.session_id,
			last_scanned_at = excluded.last_scanned_at`,
	).run(
		agentId,
		candidate.path,
		candidate.harness,
		candidate.size,
		Math.trunc(candidate.mtimeMs),
		contentSha256,
		sessionId,
		scannedAt,
	);
}

function frontierKey(candidate: RecoveryCandidate): string {
	return `${candidate.harness}\\0${candidate.rootPath}`;
}

async function loadFrontiers(
	dbAccessor: DbAccessor,
	agentId: string,
	signal?: AbortSignal,
): Promise<Map<string, string | null>> {
	return dbAccessor.withReadDbAsync(
		(db) => {
			const rows = db
				.prepare("SELECT harness, root_path, cursor_path FROM transcript_recovery_frontiers WHERE agent_id = ?")
				.all(agentId) as Array<{ harness: string; root_path: string; cursor_path?: string | null }>;
			return new Map(rows.map((row) => [`${row.harness}\\0${row.root_path}`, row.cursor_path ?? null]));
		},
		{
			siteToken: "db:transcript-recovery.scan.load-frontiers",
			operation: "transcript-recovery.load-frontiers",
			signal,
		},
	);
}

async function loadRecoveryFingerprints(
	dbAccessor: DbAccessor,
	agentId: string,
	candidates: readonly RecoveryCandidate[],
	signal?: AbortSignal,
): Promise<Map<string, string>> {
	if (candidates.length === 0) return new Map();
	return dbAccessor.withReadDbAsync(
		(db) => {
			const placeholders = candidates.map(() => "?").join(", ");
			const rows = db
				.prepare(
					`SELECT source_path, content_sha256
					 FROM transcript_recovery_files
					 WHERE agent_id = ? AND source_path IN (${placeholders})`,
				)
				.all(agentId, ...candidates.map((candidate) => candidate.path)) as Array<{
				source_path: string;
				content_sha256: string;
			}>;
			return new Map(rows.map((row) => [row.source_path, row.content_sha256]));
		},
		{
			siteToken: "db:transcript-recovery.scan.load-fingerprints",
			operation: "transcript-recovery.load-fingerprints",
			signal,
		},
	);
}

async function saveFrontier(
	dbAccessor: DbAccessor,
	agentId: string,
	candidate: RecoveryCandidate,
	cursorPath: string | null,
	signal?: AbortSignal,
): Promise<void> {
	await dbAccessor.withWriteTxAsync(
		(db) => {
			db.prepare(
				`INSERT INTO transcript_recovery_frontiers (agent_id, harness, root_path, cursor_path, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(agent_id, harness, root_path) DO UPDATE SET
					cursor_path = excluded.cursor_path,
					updated_at = excluded.updated_at`,
			).run(agentId, candidate.harness, candidate.rootPath, cursorPath, new Date().toISOString());
		},
		{ siteToken: "db:transcript-recovery.scan.save-frontier", operation: "transcript-recovery.save-frontier", signal },
	);
}

async function clearFrontiers(
	dbAccessor: DbAccessor,
	agentId: string,
	roots: TranscriptRecoveryRoots,
	signal?: AbortSignal,
): Promise<void> {
	await dbAccessor.withWriteTxAsync(
		(db) => {
			db.prepare("DELETE FROM transcript_recovery_frontiers WHERE agent_id = ? AND root_path IN (?, ?)").run(
				agentId,
				roots.claudeCode,
				roots.codex,
			);
		},
		{
			siteToken: "db:transcript-recovery.scan.clear-frontiers",
			operation: "transcript-recovery.clear-frontiers",
			signal,
		},
	);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Transcript recovery aborted");
}

export interface TranscriptRecoveryStore {
	loadFrontiers(): Promise<Map<string, string | null>>;
	loadFingerprints(candidates: readonly RecoveryCandidate[]): Promise<Map<string, string>>;
	saveFrontier(candidate: RecoveryCandidate, cursorPath: string | null): Promise<void>;
	clearFrontiers(roots: TranscriptRecoveryRoots): Promise<void>;
	markInvalid(candidate: RecoveryCandidate, fingerprint: string, sessionId: string, scannedAt: string): Promise<void>;
	markEnqueued(candidate: RecoveryCandidate, fingerprint: string, sessionId: string, scannedAt: string): Promise<void>;
	captureReceipt(
		path: string,
	): Promise<{ readonly source_size_bytes: number | null; readonly source_mtime_ms: number | null } | undefined>;
	enqueue(candidate: RecoveryCandidate, metadata: TranscriptMetadata, sessionId: string): Promise<string | null>;
}

export function createTranscriptRecoveryStore(
	dbAccessor: DbAccessor,
	basePath: string,
	agentId: string,
	signal?: AbortSignal,
	workspaceRoots: WorkspaceRoots = () => [basePath],
): TranscriptRecoveryStore {
	return {
		loadFrontiers: () => loadFrontiers(dbAccessor, agentId, signal),
		loadFingerprints: (candidates) => loadRecoveryFingerprints(dbAccessor, agentId, candidates, signal),
		saveFrontier: (candidate, cursorPath) => saveFrontier(dbAccessor, agentId, candidate, cursorPath, signal),
		clearFrontiers: (roots) => clearFrontiers(dbAccessor, agentId, roots, signal),
		markInvalid: async (candidate, fingerprint, sessionId, scannedAt) => {
			await dbAccessor.withWriteTxAsync(
				(db) => markScanned(db, agentId, candidate, fingerprint, sessionId, scannedAt),
				{
					siteToken: "db:transcript-recovery.scan.mark-invalid",
					operation: "transcript-recovery.mark-scanned",
					signal,
				},
			);
		},
		markEnqueued: async (candidate, fingerprint, sessionId, scannedAt) => {
			await dbAccessor.withWriteTxAsync(
				(db) => markScanned(db, agentId, candidate, fingerprint, sessionId, scannedAt),
				{
					siteToken: "db:transcript-recovery.scan.mark-enqueued",
					operation: "transcript-recovery.mark-scanned",
					signal,
				},
			);
		},
		captureReceipt: (path) =>
			dbAccessor.withReadDbAsync(
				(db) => {
					const row = db
						.prepare(
							"SELECT source_size_bytes, source_mtime_ms FROM transcript_capture_jobs WHERE agent_id = ? AND transcript_path = ? ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 1",
						)
						.get(agentId, path);
					if (row == null) return undefined;
					const size = row.source_size_bytes;
					const mtime = row.source_mtime_ms;
					if ((size !== null && typeof size !== "number") || (mtime !== null && typeof mtime !== "number"))
						throw new Error("Invalid transcript recovery capture receipt");
					return { source_size_bytes: size, source_mtime_ms: mtime };
				},
				{
					siteToken: "db:transcript-recovery.scan.capture-receipt",
					operation: "transcript-recovery.lookup-capture-receipt",
					signal,
				},
			),
		enqueue: (candidate, metadata, sessionId) =>
			enqueueTranscriptCaptureJob(
				dbAccessor,
				{
					agentId,
					harness: candidate.harness,
					sessionKey: metadata.sessionKey,
					sessionId,
					project: metadata.project,
					transcript: "",
					transcriptPath: candidate.path,
					basePath,
					workspaceRoots: workspaceRoots(),
					capturedAt: metadata.capturedAt,
					endedAt: metadata.capturedAt,
				},
				signal,
			),
	};
}

export async function runTranscriptRecoveryScan(
	dbAccessor: DbAccessor,
	basePath: string,
	agentId: string,
	options: TranscriptRecoveryRunOptions = {},
): Promise<TranscriptRecoveryScanResult> {
	return await runTranscriptRecoveryScanWithStore(
		createTranscriptRecoveryStore(dbAccessor, basePath, agentId, options.signal, options.workspaceRoots),
		options,
	);
}

export async function runTranscriptRecoveryScanWithStore(
	store: TranscriptRecoveryStore,
	options: TranscriptRecoveryScanOptions = {},
): Promise<TranscriptRecoveryScanResult> {
	const roots = { ...defaultRoots(), ...options.roots };
	const nowMs = options.nowMs ?? Date.now();
	const settleMs = options.settleMs ?? TRANSCRIPT_RECOVERY_SETTLE_MS;
	const maxBytes = options.maxBytes ?? TRANSCRIPT_RECOVERY_MAX_BYTES;
	const maxFiles = options.maxFiles ?? TRANSCRIPT_RECOVERY_MAX_FILES_PER_SCAN;
	const maxDiscoveredFiles = options.maxDiscoveredFiles ?? TRANSCRIPT_RECOVERY_MAX_DISCOVERED_FILES;
	const discoveredCandidates: RecoveryCandidate[] = [];
	const claudeDiscoveryLimit = Math.max(1, Math.floor(maxDiscoveredFiles / 2));
	const claudeDiscoveryComplete = await discoverFiles(
		roots.claudeCode,
		"claude-code",
		claudeDiscoveryLimit,
		discoveredCandidates,
		options.signal,
	);
	const codexDiscoveryComplete = await discoverFiles(
		roots.codex,
		"codex",
		maxDiscoveredFiles,
		discoveredCandidates,
		options.signal,
	);
	const discoveryComplete = claudeDiscoveryComplete && codexDiscoveryComplete;
	const candidates = Array.from(
		new Map(discoveredCandidates.map((candidate) => [`${candidate.harness}\0${candidate.path}`, candidate])).values(),
	);
	candidates.sort((a, b) => a.path.localeCompare(b.path));
	const frontiers = await store.loadFrontiers();
	const recoveryFingerprints = await store.loadFingerprints(candidates);
	const resumableCandidates = candidates.filter((candidate) => {
		const cursor = frontiers.get(frontierKey(candidate));
		if (cursor === undefined || cursor === null || candidate.path > cursor) return true;
		return recoveryFingerprints.get(candidate.path) !== sourceMetadataFingerprint(candidate);
	});
	const skippedUnchanged = candidates.length - resumableCandidates.length;

	let examined = 0;
	let enqueued = 0;
	let deduplicated = 0;
	let skippedRecent = 0;
	let skippedOversized = 0;
	let skippedInvalid = 0;

	for (const candidate of resumableCandidates) {
		throwIfAborted(options.signal);
		if (nowMs - candidate.mtimeMs < settleMs) {
			skippedRecent++;
			await store.saveFrontier(candidate, candidate.path);
			continue;
		}
		if (candidate.size > maxBytes) {
			skippedOversized++;
			await store.saveFrontier(candidate, candidate.path);
			continue;
		}
		if (examined >= maxFiles) break;
		examined++;

		let metadata: TranscriptMetadata | null;
		try {
			metadata = await readMetadataFromSource(candidate, options.signal);
		} catch (error) {
			throwIfAborted(options.signal);
			logger.debug("transcripts", "Transcript recovery metadata read failed", {
				path: candidate.path,
				error: error instanceof Error ? error.message : String(error),
			});
			skippedInvalid++;
			await store.saveFrontier(candidate, candidate.path);
			continue;
		}
		const sourceFingerprint = sourceMetadataFingerprint(candidate);
		if (!metadata) {
			const skippedSessionId = `recovery-skip:${createHash("sha256")
				.update(candidate.path)
				.update("\0")
				.update(sourceFingerprint)
				.digest("hex")
				.slice(0, 24)}`;
			await store.markInvalid(candidate, sourceFingerprint, skippedSessionId, new Date(nowMs).toISOString());
			skippedInvalid++;
			await store.saveFrontier(candidate, candidate.path);
			continue;
		}

		const sessionId = await deriveSessionEndFallbackId(metadata.sessionKey, candidate.path, "");
		const existingCapture = await store.captureReceipt(candidate.path);
		const jobId = await store.enqueue(candidate, metadata, sessionId);
		if (!jobId) {
			skippedInvalid++;
			await store.saveFrontier(candidate, candidate.path);
			continue;
		}
		await store.markEnqueued(candidate, sourceFingerprint, sessionId, new Date(nowMs).toISOString());
		await store.saveFrontier(candidate, candidate.path);
		if (
			existingCapture &&
			existingCapture.source_size_bytes === candidate.size &&
			existingCapture.source_mtime_ms === Math.trunc(candidate.mtimeMs)
		) {
			deduplicated++;
		} else enqueued++;
	}
	if (!options.signal?.aborted && discoveryComplete && resumableCandidates.length === 0) {
		await store.clearFrontiers(roots);
	}

	return {
		discovered: candidates.length,
		examined,
		enqueued,
		deduplicated,
		skippedRecent,
		skippedOversized,
		skippedUnchanged,
		skippedInvalid,
	};
}

export function startTranscriptRecoveryWorker(
	dbAccessor: DbAccessor,
	basePath: string,
	agentId: string,
	options: TranscriptRecoveryWorkerOptions = {},
): TranscriptRecoveryWorkerHandle {
	let stopped = false;
	let running = false;
	let completed = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let activeScan: Promise<void> | null = null;
	let activeChild: ChildProcess | null = null;
	let activeTargetPid: number | null = null;
	const cancellation = new AbortController();
	const execution = options.execution ?? "child";
	let retryDelayMs = options.intervalMs ?? TRANSCRIPT_RECOVERY_INTERVAL_MS;

	const scheduleRetry = (): void => {
		if (stopped || completed || timer) return;
		timer = setTimeout(() => {
			timer = null;
			void scan();
		}, retryDelayMs);
		retryDelayMs = Math.min(retryDelayMs * 2, TRANSCRIPT_RECOVERY_MAX_RETRY_DELAY_MS);
	};

	const signalActiveProcesses = (signal: NodeJS.Signals): void => {
		if (activeTargetPid !== null) {
			try {
				if (process.platform !== "win32") process.kill(-activeTargetPid, signal);
			} catch {}
			try {
				process.kill(activeTargetPid, signal);
			} catch {}
		}
		if (activeChild !== null) {
			try {
				activeChild.kill(signal);
			} catch {}
		}
	};

	const runChild = async (): Promise<TranscriptRecoveryScanResult> => {
		const {
			intervalMs: _intervalMs,
			signal: _signal,
			workspaceRoots: _workspaceRoots,
			execution: _execution,
			childPath: _childPath,
			supervisorPath: _supervisorPath,
			...scanOptions
		} = options;
		const launch = supervisorLaunch(options);
		const child = spawn(process.execPath, launch.args, {
			env: {
				...process.env,
				...launch.env,
				SIGNET_TRANSCRIPT_RECOVERY_INPUT: JSON.stringify({ basePath, agentId, options: scanOptions }),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		activeChild = child;
		const childCancellation = new AbortController();
		const abort = (): void => childCancellation.abort();
		cancellation.signal.addEventListener("abort", abort, { once: true });
		if (cancellation.signal.aborted) abort();
		const store = createTranscriptRecoveryStore(
			dbAccessor,
			basePath,
			agentId,
			childCancellation.signal,
			options.workspaceRoots,
		);
		try {
			return await new Promise<TranscriptRecoveryScanResult>((resolve, reject) => {
				let pendingStore: Promise<void> | null = null;
				const frames = new DbOwnerLineBuffer(RECOVERY_STORE_FRAME_BYTES, undefined, RECOVERY_STORE_FRAME_BYTES);
				let output = "";
				let errorOutput = "";
				let settled = false;
				const settle = (callback: () => void): void => {
					if (settled) return;
					settled = true;
					childCancellation.abort();
					frames.reset();
					void (pendingStore ?? Promise.resolve()).then(callback);
				};
				child.stdout?.setEncoding("utf8");
				const protocolFailure = (error: unknown): void => {
					errorOutput = error instanceof Error ? error.message : String(error);
					child.kill("SIGTERM");
				};
				child.stdin?.on("error", protocolFailure);
				child.stdout?.on("data", (chunk: string) => {
					if (settled) return;
					try {
						for (const line of frames.read(chunk)) {
							if (isRecoveryStoreRequest(line)) {
								if (pendingStore !== null) throw new Error("Recovery store admission is already occupied");
								const work = handleRecoveryStoreRequest(store, line)
									.then(async (reply) => {
										if (Buffer.byteLength(reply) > RECOVERY_STORE_FRAME_BYTES)
											throw new Error("Recovery store response exceeds its byte limit");
										if (settled || child.stdin === null || child.stdin.destroyed) return;
										await new Promise<void>((resolve, reject) =>
											child.stdin?.write(`${reply}\n`, (error) => (error ? reject(error) : resolve())),
										);
									})
									.catch(protocolFailure)
									.finally(() => {
										if (pendingStore === work) pendingStore = null;
									});
								pendingStore = work;
							} else {
								output = `${output}${line}\n`.slice(-8192);
								activeTargetPid = parseTranscriptRecoveryChildPid(line) ?? activeTargetPid;
							}
						}
					} catch (error) {
						protocolFailure(error);
					}
				});
				child.stderr?.setEncoding("utf8");
				child.stderr?.on("data", (chunk: string) => {
					errorOutput = `${errorOutput}${chunk}`.slice(-2_000);
				});
				child.on("error", (error) => settle(() => reject(error)));
				child.on("close", (code, signal) => {
					const result = parseTranscriptRecoveryResult(output);
					if (code === 0 && signal === null) {
						settle(() =>
							resolve(
								result ?? {
									discovered: 0,
									examined: 0,
									enqueued: 0,
									deduplicated: 0,
									skippedRecent: 0,
									skippedOversized: 0,
									skippedUnchanged: 0,
									skippedInvalid: 0,
								},
							),
						);
						return;
					}
					const detail = signal === null ? `exit code ${code ?? "unknown"}` : `signal ${signal}`;
					const cause = errorOutput.trim().split("\n")[0]?.trim();
					settle(() =>
						reject(new Error(`Transcript recovery child exited with ${detail}${cause ? `: ${cause}` : ""}`)),
					);
				});
			});
		} finally {
			cancellation.signal.removeEventListener("abort", abort);
		}
	};

	const scan = async (): Promise<void> => {
		if (stopped || running) return;
		running = true;
		activeScan = (async () => {
			try {
				const result =
					execution === "in-process"
						? await runTranscriptRecoveryScan(dbAccessor, basePath, agentId, {
								...options,
								signal: cancellation.signal,
							})
						: await runChild();
				if (result.enqueued > 0 || result.deduplicated > 0) {
					logger.info("transcripts", "Transcript recovery scan complete", { ...result });
				}
				completed = true;
			} catch (error) {
				if (cancellation.signal.aborted || stopped) return;
				logger.warn("transcripts", "Transcript recovery scan failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		})();
		try {
			await activeScan;
		} finally {
			activeScan = null;
			activeChild = null;
			activeTargetPid = null;
			running = false;
			if (!completed) scheduleRetry();
		}
	};

	queueMicrotask(() => void scan());
	return {
		async stop(): Promise<void> {
			stopped = true;
			cancellation.abort();
			if (timer) clearTimeout(timer);
			timer = null;
			const scanToStop = activeScan;
			if (scanToStop === null) return;
			activeChild?.stdin?.end();
			signalActiveProcesses("SIGTERM");
			let graceTimer: ReturnType<typeof setTimeout> | undefined;
			const stoppedGracefully = await Promise.race([
				scanToStop.then(
					() => true,
					() => true,
				),
				new Promise<boolean>((resolve) => {
					graceTimer = setTimeout(() => resolve(false), TRANSCRIPT_RECOVERY_STOP_GRACE_MS);
				}),
			]);
			if (graceTimer !== undefined) clearTimeout(graceTimer);
			if (!stoppedGracefully) {
				signalActiveProcesses("SIGKILL");
				await scanToStop;
			}
		},
		nudge(): void {
			completed = false;
			retryDelayMs = options.intervalMs ?? TRANSCRIPT_RECOVERY_INTERVAL_MS;
			if (timer) clearTimeout(timer);
			timer = null;
			queueMicrotask(() => void scan());
		},
		get running(): boolean {
			return !stopped;
		},
		get childPid(): number | null {
			return activeTargetPid ?? activeChild?.pid ?? null;
		},
	};
}
