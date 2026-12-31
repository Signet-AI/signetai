import { Connection, openConnection, type MigrationProgress } from "@signet/core-binding";
import { runDbOwnerWorker } from "../db-owner-worker";

const path = process.env.SIGNET_DB_OWNER_DB_PATH;
if (!path) throw new Error("Fixture database required");
const stalled = path.includes("signet-stalled-");
const singleStatement = path.includes("signet-single-statement-");
const openRehearsal = () =>
	openConnection(path, {
		networkFilesystem: false,
		now: new Date().toISOString(),
		repair: true,
		lock: "external",
	});
const workload = (rows: number) => `WITH RECURSIVE work(n) AS (
	VALUES(1) UNION ALL SELECT n+1 FROM work WHERE n<${rows}
) SELECT sum(length(randomblob(65536))) FROM work`;
let operationCount = 0;
if (!stalled) {
	const rehearsal = openRehearsal();
	try {
		if (singleStatement) {
			const started = performance.now();
			rehearsal.prepare(workload(12000)).get();
			const rows = Math.ceil(12000 * (45000 / (performance.now() - started)));
			rehearsal.exec(`CREATE TRIGGER migration_fixture_work BEFORE INSERT ON schema_migrations
			WHEN NEW.version=183 BEGIN ${workload(rows)}; END`);
		} else {
			rehearsal.exec("BEGIN");
			rehearsal.migrate({ now: new Date().toISOString(), targetVersion: 183 }, (event) => {
				if (event.version === 183) operationCount++;
			});
			rehearsal.exec("ROLLBACK");
			if (operationCount <= 10) throw new Error("Fixture migration must expose real incremental progress");
		}
	} finally {
		rehearsal.close();
	}
}
const migrate = Connection.prototype.migrate;
Connection.prototype.migrate = function (options, progress) {
	if (stalled) this.exec("PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=120000");
	const blocker = stalled ? openRehearsal() : undefined;
	let result: ReturnType<typeof migrate>;
	try {
		result = migrate.call(this, stalled ? { ...options, targetVersion: 183 } : options, (event: MigrationProgress) => {
			progress?.(event);
			if (event.version !== 183) return;
			if (blocker && event.completedOperations === 0) {
				blocker.exec("BEGIN");
				blocker.prepare("SELECT version FROM schema_migrations LIMIT 1").get();
				return;
			}
			if (!stalled && !singleStatement) {
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(65000 / operationCount));
			}
		});
	} finally {
		blocker?.close();
	}
	this.exec("CREATE TABLE migration_fixture_rows(id INTEGER PRIMARY KEY)");
	this.transaction(() => {
		const insert = this.prepare("INSERT INTO migration_fixture_rows VALUES(?)");
		for (let i = 0; i < 130; i++) insert.run(i);
	})();
	return result;
};
runDbOwnerWorker();
