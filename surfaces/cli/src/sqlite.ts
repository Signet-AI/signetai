import { configureEvidencePurgeConnection, resolveSqliteJournalConfig } from "@signet/core";
import { openConnection } from "@signet/core-binding";

export function createCoreDatabase(path: string, options?: { readonly readonly?: boolean }) {
	return openConnection(path, {
		networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(path) }).networkFilesystem,
		now: new Date().toISOString(),
		repair: true,
		readonly: options?.readonly,
	});
}
import { dirname } from "node:path";

interface SQLiteDatabase {
	transaction<T>(operation: () => T): () => T;
	pragma(pragma: string): void;
	exec(sql: string): void;
	prepare(sql: string): {
		run(...args: unknown[]): void;
		get(...args: unknown[]): Record<string, unknown> | undefined;
		all(...args: unknown[]): Record<string, unknown>[];
	};
	close(): void;
}
const isBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";
const createDatabase = (dbPath: string, options?: { readonly?: boolean }): SQLiteDatabase => {
	const db: SQLiteDatabase = isBun
		? new (require("bun:sqlite").Database)(dbPath, options)
		: new (require("better-sqlite3"))(dbPath, options);
	if (!options?.readonly) {
		const journal = resolveSqliteJournalConfig({ directory: dirname(dbPath) });
		db.exec(`PRAGMA journal_mode = ${journal.journalMode}`);
		if (journal.networkFilesystem) db.exec("PRAGMA synchronous = FULL");
	}
	configureEvidencePurgeConnection(db);
	return db;
};

export { createDatabase };
export default createDatabase;
