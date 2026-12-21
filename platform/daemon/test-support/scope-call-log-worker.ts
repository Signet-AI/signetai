import { appendFileSync } from "node:fs";
import { Connection, CoreHandle } from "@signet/core-binding";
import { runDbOwnerWorker } from "../src/db/owner/db-owner-worker";

const log = process.env.SIGNET_TEST_SCOPE_CALL_LOG;
if (log === undefined) throw new Error("SIGNET_TEST_SCOPE_CALL_LOG is required");
const connections = new WeakMap<Connection, number>();
let opened = 0;
function connectionId(connection: Connection): number {
	const id = connections.get(connection) ?? opened++;
	connections.set(connection, id);
	return id;
}
const exec = Connection.prototype.exec;
Connection.prototype.exec = function (this: Connection, sql: string, ...args: readonly unknown[]): void {
	const tx = sql.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
	if (tx === "BEGIN" || tx === "COMMIT" || tx === "ROLLBACK") {
		appendFileSync(log, `${JSON.stringify({ connection: connectionId(this), tx })}\n`);
	}
	exec.call(this, sql, ...args);
};
const core = Connection.prototype.core;
Connection.prototype.core = function <T>(this: Connection, op: string, payload: unknown): T {
	if (op === "read_scope.scope_predicates") {
		appendFileSync(log, `${JSON.stringify({ connection: connectionId(this), ...Object(payload) })}\n`);
	}
	return core.call<Connection, [string, unknown], T>(this, op, payload);
};
const call = CoreHandle.prototype.call;
CoreHandle.prototype.call = function <T>(this: CoreHandle, op: string, payload: unknown, requestId?: string): T {
	if (op === "content.read") appendFileSync(log, `${JSON.stringify({ content: Object(payload).read })}\n`);
	return call.call<CoreHandle, [string, unknown, string | undefined], T>(this, op, payload, requestId);
};
runDbOwnerWorker();
