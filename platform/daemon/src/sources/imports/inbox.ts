import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { attemptAsync, resolveWorkspaceLayout } from "@signet/core";
import type { DocumentImportStatus } from "./document-import-service";
import { IMPORT_MAX_FILE_BYTES } from "./normalizer";

export type ImportStatus =
	| "pending"
	| "processing"
	| "imported"
	| "duplicate"
	| "failed"
	| "quarantined"
	| "original_unavailable";
export class ImportAdmissionConflictError extends Error {
	constructor(key: string) {
		super(`import admission key conflict: ${key}`);
		this.name = "ImportAdmissionConflictError";
	}
}
export interface ImportRow {
	key: string;
	fileName: string;
	status: ImportStatus;
	originalPath: string;
	sha256: string;
	size: number;
	sourceId?: string;
	error?: string;
}
export interface ImportLedger {
	upsert(row: ImportRow): Promise<ImportRow> | ImportRow;
	find(key: string): Promise<ImportRow | undefined> | ImportRow | undefined;
	appendEvent?(key: string, event: string): Promise<void> | void;
	transition?(
		key: string,
		from: ImportStatus | ImportStatus[],
		to: ImportStatus,
		error?: string,
		options?: { readonly sourceId?: string },
	): Promise<ImportRow>;
	list?(status?: ImportStatus): Promise<ImportRow[]>;
	claimed?(key: string): Promise<boolean>;
}
export interface Admission {
	root: string;
	layout?: ReturnType<typeof resolveWorkspaceLayout>;
	fileName: string;
	bytes: Uint8Array;
	ledger: ImportLedger;
	idempotencyKey?: string;
	maxFileBytes?: number;
}
export interface DurableImportAdmission {
	admit(input: {
		readonly fileName: string;
		readonly bytes: Uint8Array;
		readonly contentType?: string;
		readonly idempotencyKey?: string;
	}): Promise<{
		readonly key: string;
		readonly originalPath: string;
		readonly sha256: string;
		readonly size: number;
		readonly status?: ImportStatus;
		readonly sourceId?: string;
		readonly error?: string;
	}>;
	begin(key: string): Promise<void>;
	complete(input: {
		readonly key: string;
		readonly status: "imported" | "duplicate" | "failed" | "quarantined";
		readonly sourceId?: string;
		readonly error?: string;
	}): Promise<void>;
}

export type ImportOutcome =
	| { readonly outcome: "imported" | "already_imported"; readonly sourceId: string }
	| { readonly outcome: "rejected" | "retry"; readonly error: string };

export function documentOutcome(status: DocumentImportStatus): ImportOutcome {
	if (status.status === "failed") return { outcome: status.retryable ? "retry" : "rejected", error: status.error };
	return { outcome: status.status === "duplicate" ? "already_imported" : "imported", sourceId: status.sourceId };
}

const keyFor = (bytes: Uint8Array, name: string, supplied?: string) =>
	supplied ?? createHash("sha256").update(bytes).update("\0").update(name).digest("hex");
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function readManagedOriginal(path: string): Promise<Uint8Array> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error("managed original is not a regular file");
		return new Uint8Array(await handle.readFile());
	} finally {
		await handle.close();
	}
}

export function managedImportPaths(root: string, key: string, layout = resolveWorkspaceLayout(root)) {
	const managed = join(resolve(layout.imports), key);
	return { managed, original: join(managed, "original") };
}
export async function admitImport(input: Admission): Promise<ImportRow> {
	if (!input.fileName.trim() || input.fileName !== basename(input.fileName))
		throw new Error("file name must be a leaf name");
	const max = input.maxFileBytes ?? IMPORT_MAX_FILE_BYTES;
	if (input.bytes.byteLength === 0) throw new Error("file is empty");
	if (input.bytes.byteLength > max) throw new Error(`file exceeds ${max} bytes`);
	const key = keyFor(input.bytes, input.fileName, input.idempotencyKey);
	const inputDigest = digest(input.bytes);
	const prior = await input.ledger.find(key);
	if (prior) {
		if (prior.fileName !== input.fileName || prior.sha256 !== inputDigest || prior.size !== input.bytes.byteLength)
			throw new ImportAdmissionConflictError(key);
		return prior;
	}
	const target = managedImportPaths(input.root, key, input.layout);
	await mkdir(target.managed, { recursive: true });
	const row: ImportRow = {
		key,
		fileName: input.fileName,
		status: "pending",
		originalPath: target.original,
		sha256: inputDigest,
		size: input.bytes.byteLength,
	};
	return withOriginalLock(target.original, async () => {
		await publishOriginal(target.original, input.bytes, row, input.ledger);
		return input.ledger.upsert(row);
	});
}

const originalLocks = new Map<string, Promise<unknown>>();

async function withOriginalLock<T>(path: string, run: () => Promise<T>): Promise<T> {
	const next = (originalLocks.get(path) ?? Promise.resolve()).then(run, run);
	originalLocks.set(path, next);
	try {
		return await next;
	} finally {
		if (originalLocks.get(path) === next) originalLocks.delete(path);
	}
}

async function publishOriginal(path: string, bytes: Uint8Array, row: ImportRow, ledger: ImportLedger): Promise<void> {
	const existing = await attemptAsync(() => readManagedOriginal(path));
	if (existing && digest(existing) === row.sha256) return;
	const owned = ledger.claimed ? await ledger.claimed(row.key) : (await ledger.find(row.key)) !== undefined;
	if (owned) throw new ImportAdmissionConflictError(row.key);
	const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
	try {
		const handle = await open(tmp, "wx", 0o600);
		try {
			await handle.writeFile(bytes);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, path);
	} catch (error) {
		await attemptAsync(() => unlink(tmp));
		throw error;
	}
}
export function managedImportRoot(root: string): string {
	return resolve(resolveWorkspaceLayout(root).imports);
}
