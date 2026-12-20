import { appendFileSync } from "node:fs";
import { Connection } from "@signet/core-binding";
import { runDbOwnerWorker } from "../db-owner-worker";

const log = process.env.SIGNET_TEST_SCOPE_CALL_LOG;
if (log === undefined) throw new Error("SIGNET_TEST_SCOPE_CALL_LOG is required");
const connections = new WeakMap<Connection, number>();
let opened = 0;
const core = Connection.prototype.core;
Connection.prototype.core = function <T>(this: Connection, op: string, payload: unknown): T {
	if (op === "read_scope.scope_predicates") {
		const connection = connections.get(this) ?? opened++;
		connections.set(this, connection);
		appendFileSync(log, `${JSON.stringify({ connection, ...Object(payload) })}\n`);
	}
	return core.call<Connection, [string, unknown], T>(this, op, payload);
};
runDbOwnerWorker();
