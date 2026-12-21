import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const [workerPath, dbPath, releaseFile] = process.argv.slice(2);
if (workerPath === undefined || dbPath === undefined || releaseFile === undefined)
	throw new Error("usage: orphan-parent.ts <worker> <db> <release file>");
const worker = spawn(process.execPath, [workerPath], {
	env: {
		...process.env,
		SIGNET_DB_OWNER_DB_PATH: dbPath,
		SIGNET_DB_OWNER_WORKER: "1",
		SIGNET_DB_OWNER_PARENT_PID: String(process.pid),
	},
	stdio: "inherit",
});
process.stderr.write(`orphan-parent worker ${worker.pid}\n`);
while (!existsSync(releaseFile)) await Bun.sleep(5);
process.exit(0);
