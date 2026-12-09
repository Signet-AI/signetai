import {
	openConnection,
	runMigrations as runNativeMigrations,
	MIGRATIONS as CATALOG,
	LATEST_SCHEMA_VERSION,
	Connection,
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

export function runMigrations(db: Connection, progress?: (event: MigrationProgress) => void): void {
	runNativeMigrations(db, progress);
}
export function runMigrationRunner(
	db: MigrationDb,
	progress?: (event: MigrationProgress) => void,
	owner?: Connection,
): void {
	const connection = nativeConnection(db, owner);
	connection.migrate({ targetVersion: LATEST_SCHEMA_VERSION, now: new Date().toISOString() }, progress);
}
function nativeConnection(db: MigrationDb, owner?: Connection): Connection {
	if (owner !== undefined) return owner;
	if (db instanceof Connection) return db;
	throw new Error("Migration fixtures require the native binding connection");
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
	return (db, owner) => {
		const connection = nativeConnection(db, owner);
		const metadata = connection
			.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'")
			.get();
		if (metadata !== null) connection.prepare("DELETE FROM schema_migrations WHERE version=?").run(version);
		connection.migrate({ targetVersion: version, now: new Date().toISOString() });
	};
}
export function migrationArtifacts(version: number): MigrationArtifacts {
	const migration = CATALOG.find((m) => m.version === version);
	if (migration === undefined || migration.artifacts === undefined)
		throw new Error(`Missing migration artifacts: ${version}`);
	return migration.artifacts;
}
export const MIGRATIONS = CATALOG.map((migration) => ({ ...migration, up: migrationAt(migration.version) }));
export function normalizeSchemaRows(rows: readonly unknown[]): readonly Record<string, unknown>[] {
	return rows.map((row) => {
		if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("Invalid schema row");
		const copy = Object.fromEntries(Object.entries(row));
		if (copy.sql !== null && typeof copy.sql !== "string") throw new Error("Invalid schema SQL");
		return { ...copy, sql: typeof copy.sql === "string" ? copy.sql.replace(/\s+/g, " ").trim() : null };
	});
}
