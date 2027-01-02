import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Connection } from "@signet/core-binding";

const dbPath = process.env.SIGNET_DB_OWNER_DB_PATH;
if (dbPath === undefined) throw new Error("Missing fixture database path");
const entered = join(dirname(dbPath), "entered");
const release = join(dirname(dbPath), "release");
const onCommand = (chunk: string): void => {
	if (chunk.includes('"type":"retire_writes"')) writeFileSync(release, "");
};
const command = process.env.SIGNET_TEST_RETIRE_COMMAND;
if (command === "rollback") {
	let tracking = false;
	const exec = Connection.prototype.exec;
	Connection.prototype.exec = function (this: Connection, sql: string, ...args: readonly unknown[]): void {
		if (tracking && sql === "COMMIT") throw new Error("injected access-tracking commit failure");
		if (tracking && sql === "ROLLBACK") throw new Error("injected access-tracking rollback failure");
		exec.call(this, sql, ...args);
	};
	Connection.prototype.core = new Proxy(Connection.prototype.core, {
		apply(target, receiver: Connection, args: [string, unknown]) {
			const [op, payload] = args;
			if (op === "domain.parent" && typeof payload === "object" && payload !== null && "operation" in payload) {
				const { operation } = payload;
				if (
					typeof operation === "object" &&
					operation !== null &&
					"op" in operation &&
					operation.op === "memory.recordAccess"
				)
					tracking = true;
			}
			return Reflect.apply(target, receiver, args);
		},
	});
} else {
	if (command === "retire_writes") process.stdin.on("data", onCommand);
	writeFileSync(entered, "");
	const deadline = Date.now() + 10_000;
	while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(5);
	if (!existsSync(release)) throw new Error("Owner import was not released");
}

export { activeMemoryStateSql, hybridRecall } from "../src/recall/search/memory-search";
export { connectorErrorsInOwner } from "../src/auth/audit-owner";
export { convertToIncrementalVacuum } from "../src/db/maintenance/vacuum";
export { captureSessionTranscriptOwned } from "../src/transcripts/store/session-transcripts";
