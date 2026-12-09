import {
	openConnection,
	MIGRATIONS as CATALOG,
	type Connection,
	type Migration,
	type OpenOptions,
} from "@signet/core-binding";
export {
	LATEST_SCHEMA_VERSION,
	hasPendingMigrations,
	runMigrations,
	EVERYONE_GROUP_ID,
	SUPERSEDE_DETACHED_PREDECESSOR_SQL,
} from "@signet/core-binding";
export { HISTORICAL_COMPARTMENT_TABLES as COMPARTMENT_TABLES } from "@signet/core-binding";
export type MigrationDb = Connection;
export type MigrationArtifacts = NonNullable<Migration["artifacts"]>;
export function createMigrationDb(path = ":memory:", options: Partial<OpenOptions> = {}): Connection {
	return openConnection(path, {
		networkFilesystem: false,
		now: new Date().toISOString(),
		...options,
		deferMigrations: options.readonly !== true,
	});
}
export function migrationAt(version: number): (db: Connection) => void {
	return (db) => {
		const targetVersion = version;
		db.migrate({ targetVersion: 0, now: new Date().toISOString() });
		db.prepare("DELETE FROM schema_migrations WHERE version=?").run(targetVersion);
		db.migrate({ targetVersion, now: new Date().toISOString() });
	};
}
export function migrationArtifacts(version: number): MigrationArtifacts {
	const migration = CATALOG.find((m) => m.version === version);
	if (migration === undefined || migration.artifacts === undefined)
		throw new Error(`Missing migration artifacts: ${version}`);
	return migration.artifacts;
}
export const MIGRATIONS = CATALOG.map((migration) => ({ ...migration, up: migrationAt(migration.version) }));
export function installWriteGuards(db: Connection): void {
	migrationAt(177)(db);
}
export function installEvidencePurgeLifecycle(db: Connection): void {
	migrationAt(177)(db);
}
