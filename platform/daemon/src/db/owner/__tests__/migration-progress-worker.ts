import { Connection, openConnection, type MigrationProgress } from "@signet/core-binding";
import { runDbOwnerWorker } from "../db-owner-worker";

const path = process.env.SIGNET_DB_OWNER_DB_PATH;
if (!path) throw new Error("Fixture database required");
const rehearsal = openConnection(path, { networkFilesystem: false, now: new Date().toISOString(), repair: true });
let operationCount = 0;
try {
    rehearsal.exec("BEGIN");
    rehearsal.migrate({ now: new Date().toISOString(), targetVersion: 183 }, (event) => {
        if (event.version === 183) operationCount++;
    });
    rehearsal.exec("ROLLBACK");
} finally {
    rehearsal.close();
}
if (operationCount <= 10) throw new Error("Fixture migration must expose real incremental progress");
const migrate = Connection.prototype.migrate;
Connection.prototype.migrate = function (options, progress) {
    const result = migrate.call(this, options, (event: MigrationProgress) => {
        progress?.(event);
        if (event.version !== 183) return;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0,
            path.includes("stalled") ? 120000 : Math.ceil(65000 / operationCount));
    });
    this.exec("CREATE TABLE migration_fixture_rows(id INTEGER PRIMARY KEY)");
    this.transaction(() => {
        const insert = this.prepare("INSERT INTO migration_fixture_rows VALUES(?)");
        for (let i = 0; i < 130; i++) insert.run(i);
    })();
    return result;
};
runDbOwnerWorker();
