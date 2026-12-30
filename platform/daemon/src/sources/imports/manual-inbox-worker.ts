import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, unlink } from "node:fs/promises";
import type { Stats } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { attemptAsync } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import { type ImportOutcome, readManagedOriginal } from "./inbox";
import { IMPORT_MAX_FILE_BYTES } from "./normalizer";

export type ManualInboxRow = {
	key: string;
	fileName: string;
	originalPath: string;
	bytes?: Uint8Array;
	status: "pending" | "processing" | "imported" | "duplicate" | "failed" | "quarantined" | "original_unavailable";
	sourceId?: string;
	error?: string;
};
export interface ManualInboxRejection {
	readonly fileName: string;
	readonly path: string;
	readonly signature: string;
	readonly size: number;
	readonly error: string;
}
export type SourceHold = (() => void) | "missing" | { readonly error: string };
export interface ManualInboxAdmission {
	holdSource(sourceId: string): SourceHold;
	isEnabled(): Promise<boolean>;
	enable(): Promise<void>;
	claim(input: { key: string; fileName: string; originalPath: string; bytes: Uint8Array }): Promise<ManualInboxRow>;
	record(row: ManualInboxRow): Promise<void>;
	reject(rejection: ManualInboxRejection): Promise<void>;
	recordPublication?(row: ManualInboxRow): Promise<void>;
	reconcile?(): Promise<void>;
}
export interface ManualInboxWorkerOptions {
	root: string;
	inboxPath?: string;
	admission: ManualInboxAdmission;
	dispatchTranscript?: (row: ManualInboxRow) => Promise<ImportOutcome>;
	dispatchDocument?: (row: ManualInboxRow) => Promise<ImportOutcome>;
	pollMs?: number;
	settleMs?: number;
	maxFiles?: number;
	unlinkFile?: (path: string) => Promise<void>;
	renameFile?: (from: string, to: string) => Promise<void>;
}
export interface ManualInboxWorkerHandle {
	readonly running: boolean;
	stop(): Promise<void>;
	nudge(): void;
	status(): { scanned: number; imported: number; failed: number; quarantined: number };
}

const hash = (bytes: Uint8Array, name: string) =>
	createHash("sha256").update(bytes).update("\0").update(name).digest("hex");
const temporary = (name: string) =>
	name.startsWith(".") || name.endsWith(".part") || name.endsWith(".tmp") || name.endsWith(".crdownload");
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const ASIDE = ".signet-removing-";

async function putBack(held: string, inbox: string, name: string): Promise<void> {
	const target = join(inbox, name);
	try {
		await link(held, target);
	} catch {
		const [moved, taken] = await Promise.all([lstat(held), attemptAsync(() => lstat(target))]);
		if (taken?.dev !== moved.dev || taken.ino !== moved.ino) {
			const extension = extname(name);
			const suffix = Buffer.byteLength(extension) > 20 ? "" : extension;
			return rename(held, join(inbox, `restored-${randomUUID()}${suffix}`));
		}
	}
	await unlink(held);
}

async function restoreAside(inbox: string): Promise<void> {
	for (const entry of await readdir(inbox, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith(ASIDE)) continue;
		const aside = join(inbox, entry.name);
		try {
			for (const name of await readdir(aside)) await putBack(join(aside, name), inbox, name);
			await rmdir(aside);
		} catch (error) {
			logger.warn("documents", "Could not restore an inbox entry", { path: aside, error: message(error) });
		}
	}
}

export function startManualInboxWorker(options: ManualInboxWorkerOptions): ManualInboxWorkerHandle {
	let active = true;
	let wake: (() => void) | undefined;
	let loop: Promise<void>;
	const counts = { scanned: 0, imported: 0, failed: 0, quarantined: 0 };
	const remove = options.unlinkFile ?? ((path: string) => unlink(path));
	const move = options.renameFile ?? rename;
	const rejected = new Map<string, string>();
	const deferred = new Set<string>();
	const wait = () =>
		new Promise<void>((resolveWait) => {
			const timer = setTimeout(
				() => {
					wake = undefined;
					resolveWait();
				},
				Math.max(10, options.pollMs ?? 1000),
			);
			wake = () => {
				clearTimeout(timer);
				wake = undefined;
				resolveWait();
			};
		});
	const retained = async (path: string, original: string): Promise<boolean> => {
		const kept = await attemptAsync(() => readManagedOriginal(original));
		return kept !== undefined && (await lstat(path)).isFile() && (await readFile(path)).equals(kept);
	};
	const removeCopy = async (
		inbox: string,
		name: string,
		original: string,
		sourceId: string,
	): Promise<Extract<ImportOutcome, { error: string }> | undefined> => {
		const release = options.admission.holdSource(sourceId);
		if (release === "missing") return { outcome: "retry", error: "the source that kept this file is gone" };
		if (typeof release !== "function") return { outcome: "retry", error: release.error };
		try {
			if (!(await retained(join(inbox, name), original)))
				return { outcome: "rejected", error: "retained original is missing or differs from this file" };
			const aside = await mkdtemp(join(inbox, ASIDE));
			const held = join(aside, name);
			await move(join(inbox, name), held);
			const same = await retained(held, original);
			if (same) await remove(held);
			else await putBack(held, inbox, name);
			await rmdir(aside);
			return same ? undefined : { outcome: "retry", error: "file changed while it was being removed" };
		} finally {
			release();
		}
	};
	const admit = async (inbox: string, fileName: string, before: Stats, signature: string): Promise<ImportOutcome> => {
		const path = join(inbox, fileName);
		const refuse = async (error: string): Promise<ImportOutcome> => {
			await options.admission.reject({ fileName, path, signature, size: before.size, error });
			return { outcome: "rejected", error };
		};
		if (!before.isFile()) return refuse("not a regular file");
		if (before.size === 0) return refuse("file is empty");
		if (before.size > IMPORT_MAX_FILE_BYTES) return refuse(`file exceeds ${IMPORT_MAX_FILE_BYTES} bytes`);
		if ((options.settleMs ?? 50) > 0)
			await new Promise((resolveWait) => setTimeout(resolveWait, options.settleMs ?? 50));
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(await readFile(path));
		} catch (error) {
			const code = error instanceof Error && "code" in error ? error.code : undefined;
			if (code === "EACCES" || code === "EPERM") return refuse("file cannot be read: permission denied");
			throw error;
		}
		const after = await lstat(path);
		if (after.size !== before.size || after.mtimeMs !== before.mtimeMs)
			return { outcome: "retry", error: "file changed while it was read" };
		const claimed = await options.admission.claim({
			key: hash(bytes, fileName),
			fileName,
			originalPath: path,
			bytes,
		});
		if (claimed.status === "quarantined" || claimed.status === "original_unavailable")
			return { outcome: "rejected", error: claimed.error ?? "import was rejected" };
		if (claimed.status === "imported" || claimed.status === "duplicate") {
			if (!claimed.sourceId) return { outcome: "rejected", error: "the import record names no source" };
			const left = await removeCopy(inbox, fileName, claimed.originalPath, claimed.sourceId);
			return left ?? { outcome: "already_imported", sourceId: claimed.sourceId };
		}
		const dispatch = fileName.endsWith(".jsonl") ? options.dispatchTranscript : options.dispatchDocument;
		let result: ImportOutcome;
		try {
			if (!dispatch) throw new Error("no dispatcher configured");
			result = await dispatch(claimed);
		} catch (error) {
			result = { outcome: "retry", error: message(error) };
		}
		if (!("sourceId" in result)) {
			const status = result.outcome === "rejected" ? "quarantined" : "failed";
			await options.admission.record({ ...claimed, status, error: result.error });
			return result;
		}
		const terminal: ManualInboxRow = {
			...claimed,
			status: result.outcome === "imported" ? "imported" : "duplicate",
			sourceId: result.sourceId,
		};
		await options.admission.recordPublication?.(terminal);
		try {
			await options.admission.record(terminal);
		} catch (recordError) {
			await options.admission.record(terminal).catch(() => {
				throw recordError;
			});
		}
		await attemptAsync(() => removeCopy(inbox, fileName, claimed.originalPath, result.sourceId));
		return result;
	};
	const tick = async () => {
		const inbox = resolve(options.inboxPath ?? join(resolve(options.root), "files"));
		await mkdir(inbox, { recursive: true });
		await restoreAside(inbox);
		const names = (await readdir(inbox))
			.filter((name) => !temporary(name))
			.sort((a, b) => Number(deferred.has(a)) - Number(deferred.has(b)) || a.localeCompare(b));
		const enabled = await options.admission.isEnabled();
		if (!enabled) {
			if (names.length === 0) await options.admission.enable();
			else return;
		}
		let budget = options.maxFiles ?? 10;
		for (const fileName of names) {
			if (!active || budget === 0) return;
			const path = join(inbox, fileName);
			const before = await attemptAsync(() => lstat(path));
			if (!before) continue;
			const signature = `${before.mode}:${before.size}:${before.mtimeMs}:${before.ctimeMs}`;
			if (rejected.get(fileName) === signature) continue;
			budget--;
			counts.scanned++;
			let result: ImportOutcome;
			try {
				result = await admit(inbox, fileName, before, signature);
			} catch (error) {
				result = { outcome: "retry", error: message(error) };
			}
			if (result.outcome === "retry") {
				if (!deferred.has(fileName))
					logger.warn("documents", "Inbox entry will be retried", { fileName, error: result.error });
				deferred.add(fileName);
				counts.failed++;
				continue;
			}
			deferred.delete(fileName);
			if (result.outcome === "imported") counts.imported++;
			if (result.outcome === "rejected") {
				rejected.set(fileName, signature);
				counts.quarantined++;
				logger.warn("documents", "Inbox entry rejected and left in place", { fileName, error: result.error });
			}
		}
	};
	const run = async () => {
		let recovered = false;
		let failure: string | undefined;
		while (active) {
			try {
				if (!recovered) await options.admission.reconcile?.();
				recovered = true;
				await tick();
				failure = undefined;
			} catch (error) {
				if (failure !== message(error)) logger.warn("documents", "Inbox poll failed", { error: message(error) });
				failure = message(error);
			}
			if (active) await wait();
		}
	};
	loop = run();
	return {
		get running() {
			return active;
		},
		nudge: () => wake?.(),
		stop: async () => {
			active = false;
			wake?.();
			await loop;
		},
		status: () => ({ ...counts }),
	};
}
