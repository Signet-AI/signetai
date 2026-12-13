import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt, migrationArtifacts } from "./fixture";

const up = migrationAt(199);
const now = "2026-12-12T12:00:00.000Z";

test("199 creates the checkpoint schema and declares every adopted column", () => {
	const db = createMigrationDb();
	try {
		up(db);
		expect(
			db
				.prepare("PRAGMA index_info(idx_recovery_embeddings_duplicate)")
				.all<{ name: string }>()
				.map((column) => column.name),
		).toEqual(["content_hash", "source_type", "source_id", "agent_id", "compartment_id"]);
		const columns = db
			.prepare("PRAGMA table_info(db_integrity_checkpoints)")
			.all<{ name: string }>()
			.map((c) => c.name);
		expect(columns).toEqual([
			"checkpoint_key",
			"cursor",
			"checked_tables",
			"failed_tables",
			"pages_checked",
			"bytes_checked",
			"attempt_count",
			"skipped_objects",
			"scanned_objects",
			"object_cursor",
			"object_rowid",
			"schema_version",
			"status",
			"updated_at",
		]);
		expect(migrationArtifacts(199).tables).toContain("db_integrity_checkpoints");
		expect(migrationArtifacts(199).columns?.map((c) => c.column)).toEqual(columns);
		up(db);
		expect(db.prepare("SELECT count(*) n FROM db_integrity_checkpoints").get()).toEqual({ n: 0 });
	} finally {
		db.close();
	}
});

for (const variant of ["legacy", "partial"] as const) {
	test(`199 adopts ${variant} checkpoints without resetting counters or terminal verdicts`, () => {
		const db = createMigrationDb();
		try {
			db.migrate({ targetVersion: 198, now });
			db.exec(
				"CREATE TABLE db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL); CREATE TABLE unrelated_checkpoint_evidence(value TEXT); INSERT INTO unrelated_checkpoint_evidence VALUES('preserve me')",
			);
			if (variant === "partial")
				db.exec(
					"ALTER TABLE db_integrity_checkpoints ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0; ALTER TABLE db_integrity_checkpoints ADD COLUMN skipped_objects INTEGER NOT NULL DEFAULT 0; ALTER TABLE db_integrity_checkpoints ADD COLUMN object_cursor TEXT NOT NULL DEFAULT ''; ALTER TABLE db_integrity_checkpoints ADD COLUMN object_rowid INTEGER",
				);
			for (const status of [
				"running",
				"complete",
				"degraded:fts-unverifiable",
				"degraded:integrity-unverified",
				"failed:integrity-unverified",
			])
				db.prepare(
					"INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,checked_tables,failed_tables,pages_checked,bytes_checked,status,updated_at) VALUES(?,?,3,1,7,28672,?,'original')",
				).run(status, "evidence:table", status);
			if (variant === "partial")
				db.exec(
					"UPDATE db_integrity_checkpoints SET attempt_count=5,skipped_objects=2,object_cursor='large:table',object_rowid=9007199254740993",
				);
			db.exec("UPDATE db_integrity_checkpoints SET updated_at='' WHERE checkpoint_key='complete'");
			const before = db
				.prepare(
					"SELECT checkpoint_key,cursor,checked_tables,failed_tables,pages_checked,bytes_checked,status,updated_at FROM db_integrity_checkpoints ORDER BY checkpoint_key",
				)
				.all();
			for (let run = 0; run < 2; run++) {
				up(db);
				expect(
					db
						.prepare(
							"SELECT checkpoint_key,cursor,checked_tables,failed_tables,pages_checked,bytes_checked,status,updated_at FROM db_integrity_checkpoints ORDER BY checkpoint_key",
						)
						.all(),
				).toEqual(before);
				expect(db.prepare("SELECT value FROM unrelated_checkpoint_evidence").all()).toEqual([{ value: "preserve me" }]);
				const cp = db
					.prepare(
						"SELECT attempt_count,skipped_objects,scanned_objects,object_cursor,CAST(object_rowid AS TEXT) AS object_rowid,schema_version FROM db_integrity_checkpoints WHERE checkpoint_key='complete'",
					)
					.get();
				expect(cp).toEqual(
					variant === "legacy"
						? {
								attempt_count: 0,
								skipped_objects: 0,
								scanned_objects: 0,
								object_cursor: "",
								object_rowid: null,
								schema_version: -1,
							}
						: {
								attempt_count: 5,
								skipped_objects: 2,
								scanned_objects: 0,
								object_cursor: "large:table",
								object_rowid: "9007199254740993",
								schema_version: -1,
							},
				);
			}
		} finally {
			db.close();
		}
	});
}

test("199 interruption rolls back adoption before a retry preserves the original row", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 198, now });
		db.exec(
			"CREATE TABLE db_integrity_checkpoints(checkpoint_key TEXT PRIMARY KEY,cursor TEXT NOT NULL DEFAULT '',checked_tables INTEGER NOT NULL DEFAULT 0,failed_tables INTEGER NOT NULL DEFAULT 0,pages_checked INTEGER NOT NULL DEFAULT 0,bytes_checked INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'running',updated_at TEXT NOT NULL); INSERT INTO db_integrity_checkpoints(checkpoint_key,cursor,status,updated_at) VALUES('retained','evidence:table','complete','original'); CREATE TRIGGER interrupt_integrity_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=199 BEGIN SELECT RAISE(ABORT,'interrupted adoption'); END",
		);
		expect(() => up(db)).toThrow("interrupted adoption");
		expect(
			db
				.prepare("PRAGMA table_info(db_integrity_checkpoints)")
				.all<{ name: string }>()
				.some((c) => c.name === "attempt_count"),
		).toBe(false);
		expect(
			db.prepare("SELECT status,cursor FROM db_integrity_checkpoints WHERE checkpoint_key='retained'").get(),
		).toEqual({ status: "complete", cursor: "evidence:table" });
		db.exec("DROP TRIGGER interrupt_integrity_migration");
		up(db);
		expect(
			db
				.prepare("SELECT status,cursor,attempt_count FROM db_integrity_checkpoints WHERE checkpoint_key='retained'")
				.get(),
		).toEqual({ status: "complete", cursor: "evidence:table", attempt_count: 0 });
	} finally {
		db.close();
	}
});
