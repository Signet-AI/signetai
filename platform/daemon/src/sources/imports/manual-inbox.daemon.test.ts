import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, initDbAccessor } from "../../db/owner/accessor";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	if (address === null || typeof address === "string") throw new Error("no port");
	return address.port;
}

async function until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await Bun.sleep(100);
	}
	return condition();
}

test("the running inbox gives every entry one outcome and never loses a good one", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-inbox-daemon-"));
	const home = join(root, "home");
	const workspace = join(root, "ws");
	const inbox = join(workspace, "files");
	const database = join(workspace, "data", "signet.db");
	for (const path of [home, inbox, join(workspace, "data", "imports")]) mkdirSync(path, { recursive: true });
	cleanups.push(async () => {
		chmodSync(join(inbox, "h-locked.md"), 0o600);
		rmSync(root, { recursive: true, force: true });
	});
	writeFileSync(join(workspace, "workspace-layout.json"), '{"version":2}\n');
	writeFileSync(join(workspace, "agent.yaml"), "configVersion: 11\nembedding:\n  provider: none\n");
	writeFileSync(join(workspace, "data", "imports", ".manual-inbox-enabled"), "enabled\n");
	await initDbAccessor(database);
	await closeDbAccessor();

	const good = ["a-note.md", "c-note.md", "e-note.md", "g-note.md", "i-note.md", "k-note.md"];
	for (const name of good) writeFileSync(join(inbox, name), `# ${name}\n`);
	mkdirSync(join(inbox, "b-folder"));
	writeFileSync(join(inbox, "d-empty.md"), "");
	writeFileSync(join(inbox, "f-oversized.md"), "x".repeat(25 * 1024 * 1024 + 1));
	writeFileSync(join(inbox, "h-locked.md"), "locked\n");
	chmodSync(join(inbox, "h-locked.md"), 0o000);
	writeFileSync(join(inbox, "j-unsupported.bin"), "\u0000\u0001\u0002");
	const bad = ["b-folder", "d-empty.md", "f-oversized.md", "h-locked.md", "j-unsupported.bin"];

	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		TMPDIR: root,
		SIGNET_PATH: workspace,
		SIGNET_PORT: String(await freePort()),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_TELEMETRY_OPTOUT: "1",
	};
	const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "daemon.ts")], {
		env,
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	cleanups.push(async () => {
		process.kill(-daemon.pid, "SIGTERM");
		await daemon.exited;
	});

	const waiting = () => good.filter((name) => existsSync(join(inbox, name)));
	await until(() => waiting().length === 0, 120_000);
	expect(waiting()).toEqual([]);

	const rows = (): { file_name: string; status: string; error: string | null; events: number }[] => {
		const db = new Database(database, { readonly: true });
		try {
			return db
				.query<{ file_name: string; status: string; error: string | null; events: number }, []>(
					`SELECT file_name, status, error,
					 (SELECT COUNT(*) FROM import_admission_events e WHERE e.admission_key = l.key) AS events
					 FROM import_admission_ledger l ORDER BY file_name`,
				)
				.all();
		} finally {
			db.close();
		}
	};
	await until(() => rows().filter((row) => row.status === "quarantined").length === bad.length, 15_000);
	const settled = rows();
	expect(settled.map((row) => [row.file_name, row.status])).toEqual(
		[...good.map((name) => [name, "imported"]), ...bad.map((name) => [name, "quarantined"])].sort(),
	);
	for (const row of settled) if (row.status === "quarantined") expect(row.error).toBeTruthy();
	for (const name of bad) expect(existsSync(join(inbox, name))).toBe(true);

	await Bun.sleep(3_500);
	expect(rows()).toEqual(settled);

	writeFileSync(join(inbox, "a-note.md"), "# a-note.md\n");
	writeFileSync(join(inbox, "c-note.md"), "# the same name with new content\n");
	writeFileSync(join(inbox, "d-empty.md"), "# filled in later\n");
	const later = ["a-note.md", "c-note.md", "d-empty.md"];
	await until(() => later.every((name) => !existsSync(join(inbox, name))), 30_000);
	expect(later.filter((name) => existsSync(join(inbox, name)))).toEqual([]);
	expect(rows().filter((row) => row.file_name === "a-note.md")).toHaveLength(1);
	expect(rows().filter((row) => row.file_name === "c-note.md" && row.status === "imported")).toHaveLength(2);
	expect(rows().filter((row) => row.file_name === "d-empty.md" && row.status === "imported")).toHaveLength(1);
}, 240_000);
