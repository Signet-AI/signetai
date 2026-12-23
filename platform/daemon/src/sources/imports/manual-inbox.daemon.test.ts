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

async function until(condition: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition() && Date.now() < deadline) await Bun.sleep(100);
}

interface Row {
	readonly file_name: string;
	readonly status: string;
	readonly error: string | null;
	readonly events: number;
}

async function startInbox(drop: (inbox: string) => void): Promise<{
	readonly inbox: string;
	readonly rows: () => Row[];
}> {
	const root = mkdtempSync(join(tmpdir(), "signet-inbox-daemon-"));
	const home = join(root, "home");
	const workspace = join(root, "ws");
	const inbox = join(workspace, "files");
	const imports = join(workspace, "data", "imports");
	const database = join(workspace, "data", "signet.db");
	for (const path of [home, inbox, imports]) mkdirSync(path, { recursive: true });
	cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(workspace, "workspace-layout.json"), '{"version":2}\n');
	writeFileSync(join(workspace, "agent.yaml"), "configVersion: 11\nembedding:\n  provider: none\n");
	writeFileSync(join(imports, ".manual-inbox-enabled"), "enabled\n");
	await initDbAccessor(database);
	await closeDbAccessor();
	drop(inbox);

	const daemon = Bun.spawn([process.execPath, join(import.meta.dir, "..", "..", "daemon.ts")], {
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			TMPDIR: root,
			SIGNET_PATH: workspace,
			SIGNET_PORT: String(await freePort()),
			SIGNET_HOST: "127.0.0.1",
			SIGNET_BIND: "127.0.0.1",
			SIGNET_TELEMETRY_OPTOUT: "1",
		},
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	cleanups.push(async () => {
		process.kill(-daemon.pid, "SIGTERM");
		await daemon.exited;
	});
	return {
		inbox,
		rows: () => {
			const db = new Database(database, { readonly: true });
			try {
				return db
					.query<Row, []>(
						`SELECT file_name, status, error,
						 (SELECT COUNT(*) FROM import_admission_events e WHERE e.admission_key = l.key) AS events
						 FROM import_admission_ledger l ORDER BY file_name`,
					)
					.all();
			} finally {
				db.close();
			}
		},
	};
}

const posixTest = test.skipIf(process.platform === "win32");

const present = (inbox: string, names: readonly string[]): string[] =>
	names.filter((name) => existsSync(join(inbox, name)));

posixTest(
	"the running inbox rejects each bad entry once and imports every good one",
	async () => {
		const good = ["a-note.md", "c-note.md", "e-note.md", "g-note.md", "i-note.md", "k-note.md"];
		const bad = ["b-folder", "d-empty.md", "f-oversized.md", "h-locked.md", "j-unsupported.bin"];
		const { inbox, rows } = await startInbox((path) => {
			for (const name of good) writeFileSync(join(path, name), `# ${name}\n`);
			mkdirSync(join(path, "b-folder"));
			writeFileSync(join(path, "d-empty.md"), "");
			writeFileSync(join(path, "f-oversized.md"), "x".repeat(25 * 1024 * 1024 + 1));
			writeFileSync(join(path, "h-locked.md"), "locked\n");
			chmodSync(join(path, "h-locked.md"), 0o000);
			writeFileSync(join(path, "j-unsupported.bin"), "\u0000\u0001\u0002");
		});

		await until(() => present(inbox, good).length === 0, 120_000);
		expect(present(inbox, good)).toEqual([]);

		await until(() => rows().filter((row) => row.status === "quarantined").length === bad.length, 15_000);
		const settled = rows();
		expect(settled.map((row) => [row.file_name, row.status])).toEqual(
			[...good.map((name) => [name, "imported"]), ...bad.map((name) => [name, "quarantined"])].sort(),
		);
		for (const row of settled) if (row.status === "quarantined") expect(row.error).toBeTruthy();
		expect(present(inbox, bad)).toEqual(bad);

		await Bun.sleep(3_500);
		expect(rows()).toEqual(settled);

		writeFileSync(join(inbox, "d-empty.md"), "# filled in later\n");
		await until(() => present(inbox, ["d-empty.md"]).length === 0, 30_000);
		expect(rows().filter((row) => row.file_name === "d-empty.md" && row.status === "imported")).toHaveLength(1);
	},
	240_000,
);

posixTest(
	"the running inbox removes a redundant copy of an imported file",
	async () => {
		const { inbox, rows } = await startInbox((path) => writeFileSync(join(path, "note.md"), "# note\n"));
		await until(() => present(inbox, ["note.md"]).length === 0, 120_000);
		expect(present(inbox, ["note.md"])).toEqual([]);

		writeFileSync(join(inbox, "note.md"), "# note\n");
		await until(() => present(inbox, ["note.md"]).length === 0, 15_000);

		expect(present(inbox, ["note.md"])).toEqual([]);
		expect(rows().map((row) => [row.file_name, row.status])).toEqual([["note.md", "imported"]]);

		writeFileSync(join(inbox, "note.md"), "# the same name with new content\n");
		await until(() => present(inbox, ["note.md"]).length === 0, 30_000);
		expect(rows().filter((row) => row.status === "imported")).toHaveLength(2);
	},
	240_000,
);
