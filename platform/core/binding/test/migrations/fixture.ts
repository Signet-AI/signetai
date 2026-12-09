import {
	openConnection,
	runMigrations as runNativeMigrations,
	MIGRATIONS as CATALOG,
	type Connection,
	type Migration,
	type OpenOptions,
} from "@signet/core-binding";
export {
	LATEST_SCHEMA_VERSION,
	hasPendingMigrations,
	EVERYONE_GROUP_ID,
	SUPERSEDE_DETACHED_PREDECESSOR_SQL,
} from "@signet/core-binding";
export { HISTORICAL_COMPARTMENT_TABLES as COMPARTMENT_TABLES } from "@signet/core-binding";
export type { MigrationDb } from "@signet/core-binding";
import type { MigrationDb, MigrationProgress } from "@signet/core-binding";
import { driveMigration } from "./rust-driver.ts";
export function runMigrations(db: Connection, progress?: (event: MigrationProgress) => void): void {
	runNativeMigrations(db, progress);
}
export function runMigrationRunner(
	db: MigrationDb,
	progress?: (event: MigrationProgress) => void,
	owner?: Connection,
): void {
	driveMigration(db, undefined, progress, owner);
}
export type MigrationArtifacts = NonNullable<Migration["artifacts"]>;
export function createMigrationDb(path = ":memory:", options: Partial<OpenOptions> = {}): Connection {
	return openConnection(path, {
		networkFilesystem: false,
		now: new Date().toISOString(),
		...options,
		deferMigrations: options.readonly !== true,
	});
}
export function migrationAt(version: number): (db: MigrationDb, owner?: Connection) => void {
	return (db, owner) => driveMigration(db, version, undefined, owner);
}
export function migrationArtifacts(version: number): MigrationArtifacts {
	const migration = CATALOG.find((m) => m.version === version);
	if (migration === undefined || migration.artifacts === undefined)
		throw new Error(`Missing migration artifacts: ${version}`);
	return migration.artifacts;
}
export const MIGRATIONS = CATALOG.map((migration) => ({ ...migration, up: migrationAt(migration.version) }));
export function installWriteGuards(db: Connection): void {
	driveMigration(db, "writeGuards");
}
export function installEvidencePurgeLifecycle(db: Connection): void {
	driveMigration(db, "purge");
}

export function normalizeSchemaRows(rows: readonly unknown[]): readonly Record<string, unknown>[] {
	return rows.map((row) => {
		if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("Invalid schema row");
		const copy = Object.fromEntries(Object.entries(row));
		if (copy.sql !== null && typeof copy.sql !== "string") throw new Error("Invalid schema SQL");
		return { ...copy, sql: typeof copy.sql === "string" ? copy.sql.replace(/\s+/g, " ").trim() : null };
	});
}
