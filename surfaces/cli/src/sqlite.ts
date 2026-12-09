import { dirname } from "node:path";
import { resolveSqliteJournalConfig } from "@signet/core";
import { openConnection } from "@signet/core-binding";

function openCliConnection(
	path: string,
	options: { readonly readonly?: boolean } | undefined,
	deferMigrations: boolean,
) {
	return openConnection(path, {
		networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(path) }).networkFilesystem,
		now: new Date().toISOString(),
		deferMigrations,
		readonly: options?.readonly,
	});
}

export function createCoreDatabase(path: string, options?: { readonly readonly?: boolean }) {
	return openCliConnection(path, options, true);
}

export function createDatabase(path: string, options?: { readonly readonly?: boolean }) {
	return openCliConnection(path, options, false);
}

export default createDatabase;
