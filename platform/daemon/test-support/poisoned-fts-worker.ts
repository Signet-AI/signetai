import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Connection } from "@signet/core-binding";
import { runDbOwnerWorker } from "../src/db/owner/db-owner-worker";

const trace = process.env.SIGNET_TEST_POISONED_SQL_TRACE;
const arm = process.env.SIGNET_TEST_POISONED_FTS_ARM;
if (trace === undefined || arm === undefined)
	throw new Error("poisoned-fts-worker requires SIGNET_TEST_POISONED_SQL_TRACE and SIGNET_TEST_POISONED_FTS_ARM");
const exec = Connection.prototype.exec;
const prepare = Connection.prototype.prepare;
let inFtsRepair = false;
let poisoned = false;
Connection.prototype.exec = function (this: Connection, sql: string, ...args: readonly unknown[]): void {
	if (poisoned) appendFileSync(trace, `exec ${sql}\n`);
	if (sql === "PRAGMA busy_timeout=0" && existsSync(arm)) {
		inFtsRepair = true;
		process.stdin.emit("data", readFileSync(arm, "utf8"));
	}
	if (inFtsRepair && sql === "COMMIT") throw new Error("injected FTS commit failure");
	if (inFtsRepair && sql === "ROLLBACK") {
		inFtsRepair = false;
		poisoned = true;
		throw new Error("injected rollback failure");
	}
	exec.call(this, sql, ...args);
};
Connection.prototype.prepare = new Proxy(prepare, {
	apply(target, receiver: Connection, args: [string, ...unknown[]]) {
		if (poisoned) appendFileSync(trace, `prepare ${args[0]}\n`);
		return Reflect.apply(target, receiver, args);
	},
});
runDbOwnerWorker();
