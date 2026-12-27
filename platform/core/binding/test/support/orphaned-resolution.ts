import { existsSync, writeFileSync } from "node:fs";
import { open } from "../../index.ts";

const [mode, dbPath, key, resultPath] = process.argv.slice(2);
if (mode === undefined || dbPath === undefined || key === undefined || resultPath === undefined)
	throw new Error("usage: orphaned-resolution.ts <parent|child> <db> <checkpoint key> <result file>");

if (mode === "parent") {
	const child = Bun.spawn([process.execPath, import.meta.path, "child", dbPath, key, resultPath], {
		detached: true,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "inherit",
	});
	try {
		writeFileSync(`${resultPath}.pid`, String(child.pid));
		const deadline = Date.now() + 15_000;
		while (!existsSync(`${resultPath}.calling`)) {
			if (child.exitCode !== null || child.signalCode !== null)
				throw new Error(`Resolution child exited before its handshake (${child.exitCode ?? child.signalCode})`);
			if (Date.now() >= deadline) throw new Error("Timed out waiting for the resolution child handshake");
			await Bun.sleep(5);
		}
		await Bun.sleep(300);
	} catch (error) {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
		throw error;
	}
	process.exit(0);
}

const principal = { kind: "workspaceMaintenance", operatorId: "orphan.test", local: true } as const;
const handle = open(dbPath, {
	networkFilesystem: false,
	now: new Date().toISOString(),
	bindToParent: process.ppid,
});
handle
	.connection()
	.exec(
		"CREATE TEMP TABLE pad(x INTEGER); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<450) INSERT INTO temp.pad SELECT i FROM n; CREATE TEMP TRIGGER hold_commit AFTER INSERT ON main.core_request_results BEGIN SELECT sum(a.x*b.x+c.x) FROM temp.pad a, temp.pad b, temp.pad c; END",
	);
writeFileSync(`${resultPath}.calling`, "");
let outcome: unknown;
try {
	outcome = {
		ok: handle.call(
			"integrity.checkpointResolveParked",
			{
				requestId: "orphaned",
				now: new Date().toISOString(),
				principal,
				checkpointKey: key,
				actor: "operator",
				reason: "orphaned owner",
				budget: { maxRows: 100_000, maxBytes: 1024 * 1024 * 1024, maxWorkUnits: 100_000, deadlineMs: 30_000 },
			},
			"orphaned",
		),
	};
} catch (error) {
	outcome = {
		error: error instanceof Error ? error.message : String(error),
		code: typeof error === "object" && error !== null && "code" in error ? error.code : undefined,
	};
}
handle.close();
writeFileSync(resultPath, JSON.stringify(outcome));
