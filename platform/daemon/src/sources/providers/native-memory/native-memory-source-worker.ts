import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, threadId } from "node:worker_threads";
import { resolveEmbeddedWorkerPath } from "../../../runtime/update/native-runtime-assets";
import { directoryCursor, encodeDirectoryCursor, isWithin, NativeSourceDirectory } from "./directory";
import { buildObsidianSourceChunks, type ObsidianSourceChunk } from "../obsidian/chunks";

export interface NativeSourceWorkerPattern {
	readonly glob: string;
	readonly kind: string;
	readonly excludeGlobs?: readonly string[];
	readonly excludeBasenames?: readonly string[];
}

export interface NativeSourceWorkerSource {
	readonly root: string;
	readonly sourceRoot?: string;
	readonly files: readonly NativeSourceWorkerPattern[];
	readonly excludedRoots?: readonly string[];
	readonly harness?: string;
	readonly sourceId?: string;
}

export interface NativeSourceWorkerFile {
	readonly path: string;
	readonly content: string;
	readonly mtimeMs: number;
	readonly kind: string;
	readonly contentHash: string;
	readonly sourceId?: string;
	readonly lineCount: number;
	readonly rolloutId?: string;
	readonly chunks?: readonly ObsidianSourceChunk[];
}

export interface NativeSourceWorkerRejection {
	readonly path: string;
	readonly mtimeMs: number;
	readonly sizeBytes: number;
	readonly contentHash: string;
	readonly code: "source_item_too_large";
	readonly message: string;
}

export interface NativeSourceWorkerPage {
	readonly files: readonly NativeSourceWorkerFile[];
	readonly rejected: readonly NativeSourceWorkerRejection[];
	readonly nextCursor: string | null;
	readonly scanned: number;
	readonly total: number;
	readonly complete: boolean;
	readonly frontier: readonly string[];
	readonly permissionDeniedPaths: readonly string[];
	readonly unreadable: number;
}

interface ScanCommand {
	readonly type: "scan";
	readonly id: string;
	readonly source: NativeSourceWorkerSource;
	readonly cursor: string | null;
	readonly frontier?: readonly string[];
	readonly pageSize: number;
}

type WorkerCommand = ScanCommand;

type WorkerEvent =
	| { readonly type: "ready"; readonly threadId: number }
	| { readonly type: "scan_started"; readonly id: string }
	| {
			readonly type: "result";
			readonly id: string;
			readonly result: NativeSourceWorkerPage;
	  }
	| { readonly type: "error"; readonly id: string; readonly message: string };

const NATIVE_SOURCE_WORKER_PROTOCOL_VERSION = 1;
const NATIVE_SOURCE_WORKER_ERROR_BYTES = 16 * 1024;

type WorkerPayload = WorkerEvent | ScanCommand;
type WorkerFrame = WorkerPayload & { readonly version: number };

function boundedWorkerPayload(payload: WorkerPayload): WorkerPayload {
	if (payload.type !== "error" || payload.message.length <= NATIVE_SOURCE_WORKER_ERROR_BYTES) return payload;
	return { ...payload, message: payload.message.slice(0, NATIVE_SOURCE_WORKER_ERROR_BYTES) };
}

function workerFrame(payload: WorkerPayload): WorkerFrame {
	return {
		version: NATIVE_SOURCE_WORKER_PROTOCOL_VERSION,
		...boundedWorkerPayload(payload),
	} as WorkerFrame;
}

function workerFrameBytes(payload: WorkerPayload): number {
	return Buffer.byteLength(JSON.stringify(workerFrame(payload)), "utf8");
}

function postWorkerFrame(port: Pick<MessagePort | Worker, "postMessage">, payload: WorkerPayload): void {
	port.postMessage(workerFrame(payload));
}
function boundedWorkerEvent(event: WorkerEvent): WorkerEvent {
	if (workerFrameBytes(event) <= NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES) return event;
	return {
		type: "error",
		id: "id" in event ? event.id : "worker",
		message: "native source worker frame exceeds IPC limit",
	};
}

function decodeWorkerFrame(value: unknown): WorkerEvent | null {
	if (
		typeof value !== "object" ||
		value === null ||
		(value as { version?: unknown }).version !== NATIVE_SOURCE_WORKER_PROTOCOL_VERSION
	)
		return null;
	const frame = value as WorkerEvent;
	return typeof frame.type === "string" ? frame : null;
}

interface PendingScan {
	readonly resolve: (page: NativeSourceWorkerPage) => void;
	readonly reject: (error: Error) => void;
	readonly checkpoint: string;
	timer?: ReturnType<typeof setTimeout>;
}

const NATIVE_SOURCE_WORKER_SCAN_DEADLINE_MS = 30_000;
const NATIVE_SOURCE_WORKER_PATH_BUDGET = 64;
const NATIVE_SOURCE_WORKER_ENTRY_BUDGET = 4_096;
const NATIVE_SOURCE_WORKER_PAGE_SLICE_MS = 100;
export const NATIVE_SOURCE_WORKER_MAX_SAME_CHECKPOINT_FAILURES = 3;
export const NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

function nativeSourceId(source: NativeSourceWorkerSource): string | undefined {
	if (source.sourceId !== undefined) return source.sourceId;
	if (source.harness === "codex")
		return `codex_native_memory:${createHash("sha256").update(source.root.replace(/\\/g, "/")).digest("hex").slice(0, 16)}`;
	if (source.harness === "hermes-agent")
		return `hermes_native_memory:${createHash("sha256")
			.update((source.sourceRoot ?? source.root).replace(/\\/g, "/"))
			.digest("hex")
			.slice(0, 16)}`;
	return undefined;
}

function matchSegment(glob: string, value: string): boolean {
	if (glob === "*") return value.length > 0;
	if (!glob.includes("*")) return glob === value;
	const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`).test(value);
}

function matchParts(glob: readonly string[], value: readonly string[]): boolean {
	if (glob.length === 0) return value.length === 0;
	const head = glob[0] ?? "";
	if (head === "**") return matchParts(glob.slice(1), value) || (value.length > 0 && matchParts(glob, value.slice(1)));
	return value.length > 0 && matchSegment(head, value[0] ?? "") && matchParts(glob.slice(1), value.slice(1));
}

function matchesGlob(glob: string, value: string): boolean {
	return matchParts(glob.replace(/\\/g, "/").split("/"), value.replace(/\\/g, "/").split("/"));
}

function relativeToRoot(source: NativeSourceWorkerSource, filePath: string): string {
	const normalized = filePath.replace(/\\/g, "/");
	const root = source.root.replace(/\\/g, "/").replace(/\/$/, "");
	if (normalized.replace(/\/$/, "") === root) return "";
	return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

function globCanMatchBelow(glob: readonly string[], directory: readonly string[]): boolean {
	const head = glob[0];
	if (head === undefined) return false;
	if (head === "**") return true;
	if (directory.length === 0) return true;
	return matchSegment(head, directory[0] ?? "") && globCanMatchBelow(glob.slice(1), directory.slice(1));
}

function directoryMayMatch(source: NativeSourceWorkerSource, directoryPath: string): boolean {
	if (source.excludedRoots?.some((root) => isWithin(directoryPath, root))) return false;
	const rel = relativeToRoot(source, directoryPath);
	const directory = rel === "" ? [] : rel.split("/");
	return source.files.some((pattern) => globCanMatchBelow(pattern.glob.replace(/\\/g, "/").split("/"), directory));
}

function matchesPattern(source: NativeSourceWorkerSource, filePath: string): string | null {
	if (source.excludedRoots?.some((root) => isWithin(filePath, root))) return null;
	const rel = relativeToRoot(source, filePath);
	for (const pattern of source.files) {
		if (pattern.excludeBasenames?.includes(rel.split("/").slice(-1)[0] ?? "")) continue;
		if (pattern.excludeGlobs?.some((glob) => matchesGlob(glob.includes("/") ? glob : `**/${glob}`, rel))) continue;
		if (matchesGlob(pattern.glob, rel)) return pattern.kind;
	}
	return null;
}

function normalizeMarkdownBody(body: string): string {
	const lines = body
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.join("\n");
}

function contentMetadata(content: string): Pick<NativeSourceWorkerFile, "contentHash" | "lineCount" | "rolloutId"> {
	const normalized = content.replace(/\r\n?/g, "\n").replace(/\n$/, "");
	const rolloutId = content.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i)?.[0];
	return {
		contentHash: createHash("sha256").update(normalizeMarkdownBody(content), "utf8").digest("hex"),
		lineCount: normalized.length === 0 ? 0 : normalized.split("\n").length,
		...(rolloutId === undefined ? {} : { rolloutId }),
	};
}

async function scan(
	command: ScanCommand,
	directories: Map<string, NativeSourceDirectory>,
): Promise<NativeSourceWorkerPage> {
	const retained = new Set(command.frontier?.map((entry) => directoryCursor(entry)?.token));
	for (const [token, directory] of directories) {
		if (retained.has(token)) continue;
		await directory.close();
		directories.delete(token);
	}
	const deadline = performance.now() + NATIVE_SOURCE_WORKER_PAGE_SLICE_MS;
	let enumerated = 0;
	const pageSize = Math.max(1, Math.min(100, Math.trunc(command.pageSize)));
	const frontier = [...(command.frontier ?? [command.source.root])];
	const files: NativeSourceWorkerFile[] = [];
	const rejected: NativeSourceWorkerRejection[] = [];
	const permissionDeniedPaths: string[] = [];
	let unreadable = 0;
	let nextCursor = command.cursor;
	let examined = 0;
	while (
		frontier.length > 0 &&
		files.length + rejected.length < pageSize &&
		examined < NATIVE_SOURCE_WORKER_PATH_BUDGET &&
		enumerated < NATIVE_SOURCE_WORKER_ENTRY_BUDGET &&
		(examined === 0 || performance.now() < deadline)
	) {
		const pending = frontier.pop();
		if (pending === undefined) break;
		const cursor = directoryCursor(pending);
		const path = cursor?.path ?? pending;
		const kind = matchesPattern(command.source, path);
		const directoryMatches = directoryMayMatch(command.source, path);
		if (kind === null && !directoryMatches) {
			examined++;
			continue;
		}
		try {
			if (cursor !== null) {
				if (!directoryMatches) continue;
				let directory = directories.get(cursor.token);
				if (directory === undefined || directory.path !== path || directory.read !== cursor.read) {
					examined++;
					if (!(await lstat(path)).isDirectory()) continue;
					await directory?.close();
					directories.delete(cursor.token);
					directory = await NativeSourceDirectory.open(path, cursor.after);
					directories.set(directory.token, directory);
				}
				if (!directory.complete) {
					enumerated += await directory.enumerate(NATIVE_SOURCE_WORKER_ENTRY_BUDGET - enumerated, deadline, (entry) => {
						if (entry.name === ".git" || entry.isSymbolicLink()) return false;
						const child = join(path, entry.name);
						if (entry.isDirectory()) return directoryMayMatch(command.source, child);
						if (entry.isFile()) return matchesPattern(command.source, child) !== null;
						return directoryMayMatch(command.source, child) || matchesPattern(command.source, child) !== null;
					});
				}
				const name = directory.complete ? directory.next(cursor.after) : null;
				if (!directory.complete || directory.hasNext) {
					frontier.push(
						encodeDirectoryCursor({ path, after: name ?? cursor.after, token: directory.token, read: directory.read }),
					);
				}
				if (directory.complete && !directory.hasNext) directories.delete(directory.token);
				if (name !== null) frontier.push(join(path, name));
				if (!directory.complete) break;
				continue;
			}
			examined++;
			const info = await lstat(path);
			if (info.isDirectory()) {
				if (!directoryMatches) continue;
				const directory = await NativeSourceDirectory.open(path, null);
				directories.set(directory.token, directory);
				frontier.push(encodeDirectoryCursor({ path, after: null, token: directory.token, read: 0 }));
				continue;
			}
			if (!info.isFile() || kind === null) continue;
			const content = await readFile(path, "utf8");
			if (!content.trim()) continue;
			const chunks =
				command.source.harness === "obsidian" &&
				command.source.sourceId !== undefined &&
				kind === "source_obsidian_markdown"
					? buildObsidianSourceChunks({
							sourceId: command.source.sourceId,
							root: command.source.root,
							filePath: path,
							content,
						})
					: undefined;
			const descriptor: NativeSourceWorkerFile = {
				path,
				content,
				mtimeMs: info.mtimeMs,
				kind,
				...contentMetadata(content),
				...(nativeSourceId(command.source) === undefined ? {} : { sourceId: nativeSourceId(command.source) }),
				...(chunks === undefined ? {} : { chunks }),
			};
			const candidate = {
				files: [...files, descriptor],
				rejected,
				nextCursor: descriptor.path,
				scanned: files.length + rejected.length + 1,
				total: files.length + rejected.length + 1,
				complete: frontier.length === 0,
				frontier,
				permissionDeniedPaths,
				unreadable,
			};
			const candidateBytes = workerFrameBytes({ type: "result", id: command.id, result: candidate });
			if (files.length + rejected.length > 0 && candidateBytes > NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES) {
				frontier.push(path);
				break;
			}
			if (candidateBytes > NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES) {
				rejected.push({
					path,
					mtimeMs: info.mtimeMs,
					sizeBytes: info.size,
					contentHash: descriptor.contentHash,
					code: "source_item_too_large",
					message: `Source item cannot fit within the ${NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES}-byte IPC frame`,
				});
				nextCursor = path;
				break;
			}
			files.push(descriptor);
			nextCursor = path;
		} catch (error) {
			unreadable++;
			if (
				typeof error === "object" &&
				error !== null &&
				((error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "EPERM")
			) {
				permissionDeniedPaths.push(path);
			}
		}
	}
	return {
		files,
		rejected,
		nextCursor,
		scanned: files.length + rejected.length,
		total: files.length + rejected.length,
		complete: frontier.length === 0,
		frontier,
		permissionDeniedPaths,
		unreadable,
	};
}

export function runNativeSourceWorker(): void {
	const port = parentPort;
	if (port === null) throw new Error("native source worker requires a parent port");
	const send = (event: WorkerEvent): void => {
		try {
			postWorkerFrame(port, boundedWorkerEvent(event));
		} catch (error) {
			if (event.type !== "error") {
				try {
					postWorkerFrame(port, {
						type: "error",
						id: "id" in event ? event.id : "worker",
						message: error instanceof Error ? error.message : String(error),
					});
				} catch {}
			}
		}
	};
	send({ type: "ready", threadId });
	const directories = new Map<string, NativeSourceDirectory>();
	let operation = Promise.resolve();
	port.on("message", (command: WorkerCommand) => {
		operation = operation.then(async () => {
			send({ type: "scan_started", id: command.id });
			try {
				send({ type: "result", id: command.id, result: await scan(command, directories) });
			} catch (error) {
				send({ type: "error", id: command.id, message: error instanceof Error ? error.message : String(error) });
			}
		});
	});
}

function workerPath(): string {
	const embedded = resolveEmbeddedWorkerPath("native-memory-source-worker");
	if (embedded !== null) return embedded;
	const directory = dirname(fileURLToPath(import.meta.url));
	const bundled = join(directory, "native-memory-source-worker.js");
	return existsSync(bundled) ? bundled : join(directory, "native-memory-source-worker.ts");
}

export interface NativeSourceWorkerHandle {
	readonly scan: (input: {
		readonly source: NativeSourceWorkerSource;
		readonly cursor: string | null;
		readonly frontier?: readonly string[] | null;
		readonly pageSize: number;
	}) => Promise<NativeSourceWorkerPage>;
	readonly cancel: () => void;
	readonly close: () => Promise<void>;
}

export function createNativeSourceWorker(
	options: {
		readonly onScanStarted?: () => void;
		readonly onScanResult?: () => void;
		readonly resolveEmbeddedPath?: () => string;
		readonly circuitCooldownMs?: number;
	} = {},
): NativeSourceWorkerHandle {
	let worker: Worker | null = null;
	let startPromise: Promise<void> | null = null;
	let rejectStart: ((error: Error) => void) | null = null;
	let terminationPromise: Promise<void> | null = null;
	let sequence = 0;
	let failedCheckpoint: string | null = null;
	let sameCheckpointFailures = 0;
	let circuitOpenedAt = 0;
	const circuitCooldownMs = options.circuitCooldownMs ?? 30_000;
	const pending = new Map<string, PendingScan>();
	const recordFailure = (checkpoint: string): void => {
		if (failedCheckpoint === checkpoint) sameCheckpointFailures++;
		else {
			failedCheckpoint = checkpoint;
			sameCheckpointFailures = 1;
		}
		if (sameCheckpointFailures >= NATIVE_SOURCE_WORKER_MAX_SAME_CHECKPOINT_FAILURES) circuitOpenedAt = Date.now();
	};
	const rejectPending = (error: Error): void => {
		for (const job of pending.values()) {
			if (job.timer) clearTimeout(job.timer);
			recordFailure(job.checkpoint);
			job.reject(error);
		}
		pending.clear();
	};
	const terminateWorker = async (target: Worker, error: Error): Promise<void> => {
		if (worker === target) {
			worker = null;
			rejectStart?.(error);
			rejectStart = null;
		}
		rejectPending(error);
		const termination = Promise.resolve()
			.then(() => target.terminate())
			.then(
				() => undefined,
				() => undefined,
			);
		terminationPromise = termination;
		void termination.then(() => {
			if (terminationPromise === termination) terminationPromise = null;
		});
		await termination;
	};
	const start = async (): Promise<void> => {
		if (worker !== null) return;
		const pendingTermination = terminationPromise;
		if (pendingTermination !== null) await pendingTermination;
		if (worker !== null) return;
		if (startPromise !== null) return await startPromise;
		startPromise = new Promise<void>((resolve, reject) => {
			rejectStart = reject;
			const current = new Worker(options.resolveEmbeddedPath?.() ?? workerPath());
			worker = current;
			let ready = false;
			const fail = (error: Error): void => {
				if (worker !== current) return;
				worker = null;
				rejectPending(error);
				if (!ready) {
					rejectStart = null;
					reject(error);
				}
			};
			current.on("message", (raw: unknown) => {
				if (worker !== current) return;
				const event = decodeWorkerFrame(raw);
				if (event === null) return;
				if (event.type === "ready") {
					ready = true;
					resolve();
					return;
				}
				if (event.type === "scan_started") {
					options.onScanStarted?.();
					return;
				}
				const job = pending.get(event.id);
				if (!job) return;
				pending.delete(event.id);
				if (job.timer) clearTimeout(job.timer);
				if (event.type === "result") {
					if (failedCheckpoint === job.checkpoint) {
						failedCheckpoint = null;
						sameCheckpointFailures = 0;
						circuitOpenedAt = 0;
					}
					options.onScanResult?.();
					job.resolve(event.result);
				} else {
					recordFailure(job.checkpoint);
					job.reject(new Error(event.message));
				}
			});
			current.once("error", (error: Error) => fail(error));
			current.once("exit", (code: number) => {
				if (worker !== current) return;
				fail(new Error(`native source worker exited with code ${code}`));
			});
		});
		try {
			await startPromise;
		} finally {
			startPromise = null;
		}
	};
	const scan = async (inputValue: {
		readonly source: NativeSourceWorkerSource;
		readonly cursor: string | null;
		readonly frontier?: readonly string[] | null;
		readonly pageSize: number;
	}): Promise<NativeSourceWorkerPage> => {
		const checkpoint = JSON.stringify({
			root: inputValue.source.root,
			cursor: inputValue.cursor,
			frontier: inputValue.frontier ?? null,
		});
		if (
			failedCheckpoint === checkpoint &&
			sameCheckpointFailures >= NATIVE_SOURCE_WORKER_MAX_SAME_CHECKPOINT_FAILURES
		) {
			if (Date.now() - circuitOpenedAt < circuitCooldownMs) {
				throw new Error(
					`native source worker circuit is open after ${sameCheckpointFailures} failures at the same checkpoint`,
				);
			}
			failedCheckpoint = null;
			sameCheckpointFailures = 0;
			circuitOpenedAt = 0;
		}
		await start();
		const current = worker;
		if (current === null) throw new Error("native source worker is unavailable");
		const id = `source-scan-${process.pid}-${++sequence}`;
		let rejectResult!: (error: Error) => void;
		let timer!: ReturnType<typeof setTimeout>;
		const result = new Promise<NativeSourceWorkerPage>((resolve, reject) => {
			rejectResult = reject;
			timer = setTimeout(() => {
				if (!pending.delete(id)) return;
				const error = new Error(`native source worker scan exceeded ${NATIVE_SOURCE_WORKER_SCAN_DEADLINE_MS}ms`);
				recordFailure(checkpoint);
				reject(error);
				void terminateWorker(current, error);
			}, NATIVE_SOURCE_WORKER_SCAN_DEADLINE_MS);
			pending.set(id, { resolve, reject, checkpoint, timer });
		});
		const command: ScanCommand = {
			type: "scan",
			id,
			source: inputValue.source,
			cursor: inputValue.cursor,
			...(inputValue.frontier === undefined || inputValue.frontier === null ? {} : { frontier: inputValue.frontier }),
			pageSize: inputValue.pageSize,
		};
		const commandBytes = workerFrameBytes(command);
		if (commandBytes > NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES) {
			pending.delete(id);
			clearTimeout(timer);
			rejectResult(
				new Error(`native source worker command exceeds the ${NATIVE_SOURCE_WORKER_MAX_MESSAGE_BYTES}-byte IPC limit`),
			);
			return await result;
		}
		try {
			postWorkerFrame(current, command);
		} catch (error: unknown) {
			if (pending.delete(id)) {
				clearTimeout(timer);
				recordFailure(checkpoint);
				rejectResult(error instanceof Error ? error : new Error(String(error)));
			}
		}
		return await result;
	};
	return {
		scan,
		cancel: () => {
			const current = worker;
			if (current === null) return;
			void terminateWorker(current, new Error("native source worker cancelled"));
		},
		async close(): Promise<void> {
			const current = worker;
			if (current === null) {
				const pendingTermination = terminationPromise;
				if (pendingTermination !== null) await pendingTermination;
				return;
			}
			await terminateWorker(current, new Error("native source worker closed"));
		},
	};
}

if (!isMainThread && parentPort !== null) {
	runNativeSourceWorker();
}
