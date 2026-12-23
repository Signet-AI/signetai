import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, open, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { resolveWorkspaceLayout } from "@signet/core";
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
	const tmp = `${target.original}.tmp-${process.pid}-${Date.now()}`;
	await Bun.write(tmp, input.bytes);
	const written = new Uint8Array(await Bun.file(tmp).arrayBuffer());
	if (digest(written) !== inputDigest) {
		await unlink(tmp).catch(() => {});
		throw new Error("original verification failed");
	}
	const row: ImportRow = {
		key,
		fileName: input.fileName,
		status: "pending",
		originalPath: target.original,
		sha256: inputDigest,
		size: input.bytes.byteLength,
	};
	try {
		await copyFile(tmp, target.original, constants.COPYFILE_EXCL);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = await readManagedOriginal(target.original);
		if (digest(existing) !== row.sha256) throw new ImportAdmissionConflictError(key);
	} finally {
		await unlink(tmp).catch(() => {});
	}
	const committed = await input.ledger.upsert(row);
	return committed;
}
export function managedImportRoot(root: string): string {
	return resolve(resolveWorkspaceLayout(root).imports);
}
