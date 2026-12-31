import "../../../../tests/support/connector-safety.js";
import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
	type WorkspaceLayoutOverrides,
	getLocalSecretValue,
	persistWorkspaceLayout,
	putLocalSecret,
	readConfiguredWorkspacePath,
	resolveWorkspaceLayout,
	setMachineIdResolverForTests,
} from "@signet/core";
import { open } from "@signet/core-binding";
import { type FakeKeyring, createFakeKeyring } from "../../../../tests/support/fake-keyring";
import { acquireWorkspaceStartupLock } from "../../../../platform/daemon/src/workspace/startup-lock";
import { setWorkspacePath } from "./workspace.js";

const roots: string[] = [];
const children: { kill(signal: "SIGKILL"): void; readonly exited: Promise<number> }[] = [];
const environment = { ...process.env };
const BACKUP = "bak-v7-1700000000000";

afterEach(async () => {
	for (const child of children.splice(0)) {
		child.kill("SIGKILL");
		await child.exited;
	}
	setMachineIdResolverForTests(null);
	for (const name of ["PATH", "DBUS_SESSION_BUS_ADDRESS", "SIGNET_KEYRING_NATIVE_MODULE_PATH", "SIGNET_PATH"])
		if (environment[name] === undefined) delete process.env[name];
		else process.env[name] = environment[name];
	for (const root of roots.splice(0)) {
		if (process.platform !== "win32") Bun.spawnSync(["chmod", "-R", "u+w", root]);
		rmSync(root, { recursive: true, force: true });
	}
});

function temporary(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "signet-move-")));
	roots.push(root);
	return root;
}

function makeEnv(root: string): NodeJS.ProcessEnv {
	return { ...process.env, XDG_CONFIG_HOME: join(root, "config"), SIGNET_PATH: undefined, SIGNET_WORKSPACE: undefined };
}

function selected(root: string): string | null {
	return readConfiguredWorkspacePath(makeEnv(root));
}

const database = (path: string, readonly = false) =>
	open(path, { now: new Date().toISOString(), networkFilesystem: false, readonly, create: !readonly });

function writeDatabase(path: string, rows: number): void {
	mkdirSync(dirname(path), { recursive: true });
	const building = `${path}.building`;
	const handle = database(building);
	const connection = handle.connection();
	connection.prepare("PRAGMA journal_mode=WAL").get();
	connection.prepare("PRAGMA wal_autocheckpoint=0").get();
	connection.prepare("CREATE TABLE move_rows (note TEXT)").run();
	for (let row = 0; row < rows; row += 1)
		connection.prepare("INSERT INTO move_rows (rowid, note) VALUES (?, ?)").run(row * 3 + 1, `note ${row}`);
	copyFileSync(building, path);
	copyFileSync(`${building}-wal`, `${path}-wal`);
	handle.close();
	for (const suffix of ["", "-wal", "-shm", ".core.lock"]) rmSync(building + suffix, { force: true });
	chmodSync(path, 0o600);
}

function readRows(path: string): unknown[] {
	const handle = database(path, true);
	try {
		expect(handle.connection().prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
		return handle.connection().prepare("SELECT rowid, note FROM move_rows ORDER BY rowid").all();
	} finally {
		handle.close();
	}
}

interface Fixture {
	readonly root: string;
	readonly src: string;
	readonly dst: string;
}

function workspace(
	version: 1 | 2 = 2,
	overrides?: (root: string, src: string) => WorkspaceLayoutOverrides,
	rows = 50,
): Fixture {
	const root = temporary();
	const src = join(root, "src");
	mkdirSync(src, { mode: 0o700 });
	if (version === 2 || overrides) persistWorkspaceLayout(src, { version, overrides: overrides?.(root, src) });
	const layout = resolveWorkspaceLayout(src);
	for (const directory of [layout.runtime, layout.transcripts, join(layout.runtime, "logs"), join(src, "skills", "a")])
		mkdirSync(directory, { recursive: true });
	writeFileSync(join(src, "agent.yaml"), "configVersion: 11\n");
	writeFileSync(join(src, "AGENTS.md"), "# Agent\n");
	writeFileSync(join(src, "skills", "a", "SKILL.md"), "skill");
	writeFileSync(join(layout.transcripts, "session.jsonl"), "{}\n");
	writeFileSync(join(layout.runtime, "auth-secret"), "synthetic", { mode: 0o600 });
	writeFileSync(join(layout.runtime, "pid"), "12345\n");
	writeFileSync(join(layout.runtime, "logs", "runtime.log"), "log data");
	writeDatabase(layout.database, rows);
	for (const suffix of ["", ".cursor.json", ".verdict.json"]) {
		writeFileSync(`${layout.database}.${BACKUP}${suffix}`, `backup${suffix}`);
		utimesSync(`${layout.database}.${BACKUP}${suffix}`, 1_700_000_000, 1_700_000_000);
	}
	return { root, src, dst: join(root, "new", "dst") };
}

function contents(root: string): Record<string, string> {
	const found: Record<string, string> = {};
	const walk = (directory: string): void => {
		for (const name of readdirSync(directory)) {
			const path = join(directory, name);
			const stat = lstatSync(path);
			if (/(?:-shm|\.core\.lock)$|^daemon\.lock$/.test(name)) continue;
			if (stat.isDirectory()) walk(path);
			else
				found[relative(root, path)] = stat.isSymbolicLink()
					? `link ${readlinkSync(path)}`
					: readFileSync(path).toString("base64");
		}
	};
	walk(root);
	return found;
}

const STEPS = ["locked", "staged", "secrets", "files", "database", "renamed", "selected"] as const;

function staged({ dst }: Fixture): string[] {
	const parent = dirname(dst);
	return (existsSync(parent) ? readdirSync(parent) : [])
		.filter((name) => name.startsWith(`${basename(dst)}.signet-move-`))
		.map((name) => join(parent, name));
}

function saveRow(root: string): string {
	const path = resolveWorkspaceLayout(root).database;
	mkdirSync(dirname(path), { recursive: true });
	const handle = database(path);
	handle.connection().prepare("CREATE TABLE IF NOT EXISTS move_rows (note TEXT)").run();
	handle.connection().prepare("INSERT INTO move_rows (note) VALUES ('mine')").run();
	handle.close();
	return path;
}

const hasRow = (path: string): boolean => JSON.stringify(readRows(path)).includes('"mine"');

function move({ root, src, dst }: Fixture, options: Parameters<typeof setWorkspacePath>[1] = {}) {
	return setWorkspacePath(dst, { currentPath: src, patchOpenClaw: false, env: makeEnv(root), ...options });
}

function useKeyring(root: string): FakeKeyring {
	const keyring = createFakeKeyring(join(root, "keyring"));
	Object.assign(process.env, keyring.env);
	return keyring;
}

const CHILD = `
import { setWorkspacePath } from ${JSON.stringify(join(import.meta.dir, "workspace.ts"))};
const [src, dst, stop] = process.argv.slice(-3);
await setWorkspacePath(dst, {
	currentPath: src,
	patchOpenClaw: false,
	move: { onStep: (step) => { if (step === stop) process.kill(process.pid, "SIGKILL"); } },
});
`;

async function moveAndStop({ root, src, dst }: Fixture, stop: string): Promise<void> {
	const child = Bun.spawn([process.execPath, "-e", CHILD, src, dst, stop], {
		cwd: import.meta.dir,
		env: makeEnv(root),
		stderr: "pipe",
	});
	await child.exited;
	if (child.signalCode !== "SIGKILL") throw new Error(await new Response(child.stderr).text());
}

const HOLDER = `
import { open } from "@signet/core-binding";
import { resolveWorkspaceLayout } from "@signet/core";
import { acquireWorkspaceStartupLock } from ${JSON.stringify(join(import.meta.dir, "../../../../platform/daemon/src/workspace/startup-lock.ts"))};
const [kind, root] = process.argv.slice(-2);
const lock = kind === "startup" ? acquireWorkspaceStartupLock(root) : null;
const handle = open(resolveWorkspaceLayout(root).database, { now: new Date().toISOString(), networkFilesystem: false });
const insert = handle.connection().prepare("INSERT INTO move_rows (note) VALUES (?)");
insert.run("held");
console.log("held");
setInterval(() => { insert.run("more"); return lock; }, 1);
`;

describe("moving a workspace", () => {
	const layouts: readonly [string, () => Fixture][] = [
		["layout v1", () => workspace(1)],
		["layout v2", () => workspace(2)],
		["a database path inside, written absolute", () => workspace(2, (_, src) => ({ database: join(src, "db/my.db") }))],
		["a database path outside", () => workspace(2, (root) => ({ database: join(root, "disk/my.db") }))],
		["a v1 database path outside", () => workspace(1, () => ({ database: "../disk/my.db" }))],
		[
			"state directories outside",
			() =>
				workspace(2, (root) => ({
					data: join(root, "disk/data"),
					transcripts: join(root, "disk/data/transcripts"),
					runtime: join(root, "disk/runtime"),
				})),
		],
	];
	for (const [name, create] of layouts)
		it(`carries everything with ${name}`, async () => {
			const fixture = create();
			const { root, src, dst } = fixture;
			const before = contents(src);
			const disk = existsSync(join(root, "disk")) ? contents(join(root, "disk")) : {};
			const source = resolveWorkspaceLayout(src);

			const result = await move(fixture);

			expect(result).toMatchObject({ migrated: true, changed: true, previousPath: src, nextPath: dst, notes: [] });
			expect(selected(root)).toBe(dst);
			const next = resolveWorkspaceLayout(dst);
			expect(next.version).toBe(source.version);
			for (const path of [next.database, next.transcripts, next.runtime, next.data])
				expect(relative(dst, path).startsWith("..")).toBe(false);
			expect(basename(next.database)).toBe(basename(source.database));
			expect(readRows(next.database)).toHaveLength(50);
			expect(readRows(next.database)).toEqual(readRows(source.database));
			expect(existsSync(`${next.database}-wal`)).toBe(false);
			expect(statSync(next.database).mode & 0o777).toBe(0o600);
			for (const suffix of ["", ".cursor.json", ".verdict.json"]) {
				expect(readFileSync(`${next.database}.${BACKUP}${suffix}`, "utf8")).toBe(`backup${suffix}`);
				expect(statSync(`${next.database}.${BACKUP}${suffix}`).mtimeMs).toBe(1_700_000_000_000);
			}
			expect(readFileSync(join(next.transcripts, "session.jsonl"), "utf8")).toBe("{}\n");
			expect(statSync(join(next.runtime, "auth-secret")).mode & 0o777).toBe(0o600);
			expect(existsSync(join(next.runtime, "pid"))).toBe(false);
			expect(existsSync(join(next.runtime, "logs"))).toBe(false);
			expect(readFileSync(join(dst, "skills", "a", "SKILL.md"), "utf8")).toBe("skill");
			expect(statSync(dst).mode & 0o777).toBe(0o700);
			expect(staged(fixture)).toEqual([]);
			expect(contents(src)).toEqual(before);
			if (existsSync(join(root, "disk"))) expect(contents(join(root, "disk"))).toEqual(disk);

			rmSync(src, { recursive: true });
			rmSync(join(root, "disk"), { recursive: true, force: true });
			expect(readRows(next.database)).toHaveLength(50);
		});

	it.skipIf(process.platform === "win32")("follows links to Signet's state and keeps the user's links", async () => {
		const fixture = workspace(2);
		const { root, src, dst } = fixture;
		const outside = join(root, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "note.md"), "note");
		const real = join(root, "real");
		Bun.spawnSync(["mv", src, real]);
		symlinkSync(real, src);
		Bun.spawnSync(["mv", join(real, "data"), join(root, "disk")]);
		symlinkSync(join(root, "disk"), join(real, "data"));
		symlinkSync(join(outside, "note.md"), join(real, "absolute.md"));
		symlinkSync("../outside/note.md", join(real, "relative.md"));
		symlinkSync(join(src, "AGENTS.md"), join(real, "CLAUDE.md"));
		symlinkSync("a", join(real, "skills", "b"));

		await move(fixture);

		expect(lstatSync(join(dst, "data")).isSymbolicLink()).toBe(false);
		expect(readRows(join(dst, "data", "signet.db"))).toHaveLength(50);
		expect(readFileSync(join(dst, "absolute.md"), "utf8")).toBe("note");
		expect(readFileSync(join(dst, "relative.md"), "utf8")).toBe("note");
		expect(readlinkSync(join(dst, "CLAUDE.md"))).toBe(join(dst, "AGENTS.md"));
		expect(readlinkSync(join(dst, "skills", "b"))).toBe("a");
	});

	for (const kind of ["startup", "database"] as const)
		it(`refuses while a writer holds the ${kind} lock, before it writes`, async () => {
			const fixture = workspace(2);
			const child = Bun.spawn([process.execPath, "-e", HOLDER, kind, fixture.src], {
				cwd: import.meta.dir,
				env: makeEnv(fixture.root),
				stdout: "pipe",
				stderr: "pipe",
			});
			children.push(child);
			const { value } = await child.stdout.getReader().read();
			if (!value) throw new Error(await new Response(child.stderr).text());

			await expect(move(fixture)).rejects.toThrow("signet daemon stop");

			expect(existsSync(dirname(fixture.dst))).toBe(false);
			expect(selected(fixture.root)).toBeNull();
			expect(child.exitCode).toBeNull();
			child.kill("SIGKILL");
			await child.exited;
			await move(fixture);
			expect(readRows(join(fixture.dst, "data", "signet.db"))).toEqual(
				readRows(join(fixture.src, "data", "signet.db")),
			);
		}, 60_000);

	it("keeps the old workspace after a kill at any step, and a second run finishes", async () => {
		for (const step of STEPS) {
			const fixture = workspace(2);
			const { root, src, dst } = fixture;
			const before = contents(src);
			await moveAndStop(fixture, step);
			expect(contents(src)).toEqual(before);
			expect(selected(root)).toBe(step === "selected" ? dst : null);
			const isPlaced = step === "renamed" || step === "selected";
			expect(existsSync(dst)).toBe(isPlaced);
			expect(staged(fixture)).toHaveLength(step === "locked" || isPlaced ? 0 : 1);
			writeFileSync(join(src, "AGENTS.md"), "# Later\n");
			if (step === "renamed") {
				await expect(move(fixture)).rejects.toThrow("--use-existing");
				expect(await move(fixture, { useExisting: true })).toMatchObject({ migrated: false, notes: [] });
			} else if (step === "selected") {
				const again = await setWorkspacePath(dst, { patchOpenClaw: false, env: makeEnv(root) });
				expect(again).toMatchObject({ changed: false, migrated: false });
			} else {
				expect((await move(fixture)).removedUnfinishedCopy).toBe(step !== "locked");
				expect(readFileSync(join(dst, "AGENTS.md"), "utf8")).toBe("# Later\n");
			}
			expect(selected(root)).toBe(dst);
			expect(readRows(join(dst, "data", "signet.db"))).toHaveLength(50);
			expect(staged(fixture)).toEqual([]);
		}
	}, 120_000);

	it("never removes a workspace made at the destination after a kill at any step", async () => {
		for (const step of STEPS) {
			const fixture = workspace(2);
			const { root, dst } = fixture;
			await moveAndStop(fixture, step);
			if (!existsSync(dst)) persistWorkspaceLayout(dst, { version: 2 });
			const path = saveRow(dst);
			writeFileSync(join(dst, "AGENTS.md"), "# Mine\n");
			const before = contents(dst);
			await expect(move(fixture)).rejects.toThrow("missing or empty directory");
			expect(contents(dst)).toEqual(before);
			expect(hasRow(path)).toBe(true);
			expect(selected(root)).toBe(step === "selected" ? dst : null);
		}
	}, 120_000);

	it("leaves a staging directory alone that was used, is in use, or is not its own", async () => {
		const fixture = workspace(2);
		const { dst } = fixture;
		await moveAndStop(fixture, "files");
		expect(staged(fixture)).toHaveLength(1);
		const [used = ""] = staged(fixture);
		const path = saveRow(join(used, "workspace"));
		const lookalike = `${dst}.signet-move-mine`;
		mkdirSync(lookalike);
		writeFileSync(join(lookalike, "source"), join(fixture.root, "other"));

		const first = await move(fixture);
		expect(first.removedUnfinishedCopy).toBe(false);
		expect(first.notes).toEqual([expect.stringContaining(used)]);
		expect(hasRow(path)).toBe(true);

		rmSync(dst, { recursive: true });
		await moveAndStop(fixture, "database");
		const [held = ""] = staged(fixture).filter((name) => name !== used && name !== lookalike);
		const lock = acquireWorkspaceStartupLock(join(held, "workspace"));
		expect(lock).not.toBeNull();
		expect((await move(fixture)).notes).toHaveLength(2);
		expect(existsSync(join(held, "workspace", "data", "signet.db"))).toBe(true);
		lock?.release();

		rmSync(dst, { recursive: true });
		expect((await move(fixture)).removedUnfinishedCopy).toBe(true);
		expect(staged(fixture).sort()).toEqual([used, lookalike].sort());
	}, 60_000);

	it("keeps the complete copy when it cannot be selected", async () => {
		const fixture = workspace(2);
		const { root, src, dst } = fixture;
		const before = contents(src);
		const onStep = (step: string): void => {
			if (step !== "renamed") return;
			if (process.platform !== "win32") expect(acquireWorkspaceStartupLock(dst, false)).toBeNull();
			throw new Error("injected");
		};
		await expect(move(fixture, { move: { onStep } })).rejects.toThrow(/injected.*--use-existing/);
		expect(selected(root)).toBeNull();
		expect(contents(src)).toEqual(before);
		expect(staged(fixture)).toEqual([]);
		expect(readRows(join(dst, "data", "signet.db"))).toHaveLength(50);
		await move(fixture, { useExisting: true });
		expect(selected(root)).toBe(dst);
	});

	it.each(["database", "agent config"])("does not advise --use-existing for a copy without %s", async (missing) => {
		const fixture = workspace(2);
		const { database: source } = resolveWorkspaceLayout(fixture.src);
		if (missing === "database") for (const suffix of ["", "-wal"]) rmSync(source + suffix);
		else rmSync(join(fixture.src, "agent.yaml"));
		const onStep = (step: string): void => {
			if (step === "renamed") throw new Error("injected");
		};
		await expect(move(fixture, { move: { onStep } })).rejects.toThrow(
			`injected. Nothing was removed. Delete ${fixture.dst} and run this command again.`,
		);
		rmSync(fixture.dst, { recursive: true });
		expect((await move(fixture)).migrated).toBe(true);
		expect(selected(fixture.root)).toBe(fixture.dst);
	});

	it.skipIf(process.platform === "win32")("removes a copy with read-only directories", async () => {
		const outside = temporary();
		chmodSync(outside, 0o555);
		const locked = (): Fixture => {
			const fixture = workspace(2);
			const directory = join(fixture.src, "skills", "locked", "inner");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "SKILL.md"), "skill");
			symlinkSync(outside, join(directory, "outside"));
			for (const path of [directory, dirname(directory)]) chmodSync(path, 0o555);
			return fixture;
		};
		const stopped = locked();
		await moveAndStop(stopped, "database");
		expect((await move(stopped)).removedUnfinishedCopy).toBe(true);
		expect(statSync(join(stopped.dst, "skills", "locked")).mode & 0o777).toBe(0o555);

		const failed = locked();
		const onStep = (step: string): void => {
			if (step === "database") throw new Error("injected");
		};
		await expect(move(failed, { move: { onStep } })).rejects.toThrow("injected");
		expect(existsSync(dirname(failed.dst))).toBe(false);
		expect(statSync(join(failed.src, "skills", "locked")).mode & 0o777).toBe(0o555);
		expect(statSync(outside).mode & 0o777).toBe(0o555);
	});

	it("refuses when configured state is not there, before it writes", async () => {
		for (const key of ["database", "data", "transcripts", "runtime", "imports"] as const) {
			const fixture = workspace(2, (root) => ({ [key]: join(root, "disk", key) }));
			const disk = join(fixture.root, "disk");
			rmSync(disk, { recursive: true, force: true });
			const before = contents(fixture.src);
			await expect(move(fixture)).rejects.toThrow(`${join(disk, key)}. Its disk may not be mounted`);
			expect(contents(fixture.src)).toEqual(before);
			for (const path of [disk, dirname(fixture.dst)]) expect(existsSync(path)).toBe(false);
			expect(selected(fixture.root)).toBeNull();
		}
		const cache = workspace(2, (root) => ({ cache: join(root, "disk", "cache") }));
		expect((await move(cache)).migrated).toBe(true);

		if (process.platform === "win32") return;
		const linked = workspace(2);
		rmSync(join(linked.src, "data"), { recursive: true });
		symlinkSync(join(linked.root, "disk"), join(linked.src, "data"));
		await expect(move(linked)).rejects.toThrow("Its disk may not be mounted");
	});

	it.skipIf(process.platform === "win32")(
		"replaces an empty directory and gives it the mode of the source",
		async () => {
			const fixture = workspace(2);
			mkdirSync(fixture.dst, { recursive: true, mode: 0o755 });
			await move(fixture);
			expect(statSync(fixture.dst).mode & 0o777).toBe(0o700);

			if (process.getuid?.() === 0) return;
			const fixed = workspace(2);
			mkdirSync(fixed.dst, { recursive: true });
			chmodSync(dirname(fixed.dst), 0o555);
			await expect(move(fixed)).rejects.toThrow(`for example ${join(fixed.dst, "signet")}`);
			expect(selected(fixed.root)).toBeNull();
			await move({ ...fixed, dst: join(fixed.dst, "signet") });
			expect(selected(fixed.root)).toBe(join(fixed.dst, "signet"));
		},
	);

	it("copies one external directory that two settings share", async () => {
		const shared = (root: string): string => join(root, "outside");
		const fixture = workspace(1, (root) => ({ data: shared(root), transcripts: shared(root) }));
		mkdirSync(join(shared(fixture.root), "imports"));
		writeFileSync(join(shared(fixture.root), "imports", "note.md"), "note");
		await move(fixture);
		const { database: path, imports, transcripts } = resolveWorkspaceLayout(fixture.dst);
		expect(readRows(path)).toHaveLength(50);
		expect(readFileSync(join(imports, "note.md"), "utf8")).toBe("note");
		expect(readFileSync(join(transcripts, "session.jsonl"), "utf8")).toBe("{}\n");
	});

	it.skipIf(process.platform === "win32")("copies a shared directory to every path that Signet reads", async () => {
		const fixture = workspace(2, (root) => ({ transcripts: join(root, "outside") }));
		const outside = join(fixture.root, "outside");
		const data = join(fixture.src, "data");
		for (const name of readdirSync(data)) copyFileSync(join(data, name), join(outside, name));
		rmSync(data, { recursive: true });
		symlinkSync(outside, data);
		mkdirSync(join(outside, "imports"));
		writeFileSync(join(outside, "imports", "note.md"), "note");
		await move(fixture);
		const { database: path, imports, transcripts } = resolveWorkspaceLayout(fixture.dst);
		expect(readRows(path)).toHaveLength(50);
		expect(readFileSync(join(imports, "note.md"), "utf8")).toBe("note");
		expect(readFileSync(join(transcripts, "session.jsonl"), "utf8")).toBe("{}\n");
	});

	it("--use-existing selects nothing that is not a workspace, also when the old one is gone", async () => {
		const fixture = workspace(2);
		rmSync(fixture.src, { recursive: true });
		await expect(move(fixture, { useExisting: true })).rejects.toThrow("is not a complete Signet workspace");
		expect(existsSync(fixture.dst)).toBe(false);
		expect(selected(fixture.root)).toBeNull();
	});

	it("refuses a directory with other files, and can go back to the old workspace", async () => {
		const fixture = workspace(2);
		const { root, src, dst } = fixture;
		mkdirSync(dst, { recursive: true });
		writeFileSync(join(dst, "OTHER.md"), "# Other\n");
		await expect(move(fixture)).rejects.toThrow("missing or empty directory");
		expect(readdirSync(dst)).toEqual(["OTHER.md"]);
		expect(selected(root)).toBeNull();

		rmSync(join(dst, "OTHER.md"));
		await move(fixture);
		const back = { currentPath: dst, patchOpenClaw: false, env: makeEnv(root) };
		await expect(setWorkspacePath(src, back)).rejects.toThrow("--use-existing");
		expect(await setWorkspacePath(src, { ...back, useExisting: true })).toMatchObject({ migrated: false });
		expect(selected(root)).toBe(src);
	});

	it("finds missing space, two files for one target, and an overlap before it writes", async () => {
		const small = workspace(2);
		await expect(move(small, { move: { freeBytes: () => 1024 } })).rejects.toThrow("Not enough space");
		expect(existsSync(dirname(small.dst))).toBe(false);

		const twice = workspace(2, (root) => ({ database: join(root, "disk/signet.db") }));
		mkdirSync(join(twice.src, "data"), { recursive: true });
		writeFileSync(join(twice.src, "data", "signet.db"), "older");
		await expect(move(twice)).rejects.toThrow("would both arrive at");
		expect(existsSync(dirname(twice.dst))).toBe(false);

		await expect(move({ ...small, dst: join(small.src, "inner") })).rejects.toThrow("belongs to the current workspace");
		for (const { root } of [small, twice]) expect(selected(root)).toBeNull();
	});

	it("removes its copy when a file or a secret changes during the copy", async () => {
		for (const file of ["AGENTS.md", ".secrets/secrets.enc"]) {
			const fixture = workspace(2);
			const onStep = (step: string): void => {
				if (step !== "files") return;
				mkdirSync(join(fixture.src, ".secrets"), { recursive: true });
				writeFileSync(join(fixture.src, file), "changed during the copy");
			};
			await expect(move(fixture, { move: { onStep } })).rejects.toThrow("changed during the copy");
			expect(existsSync(dirname(fixture.dst))).toBe(false);
			expect(selected(fixture.root)).toBeNull();
		}
	});

	it("says which settings still name the old path", async () => {
		const fixture = workspace(2);
		writeFileSync(join(fixture.src, "sources.json"), JSON.stringify({ root: join(fixture.src, "vault") }));
		const env = { ...makeEnv(fixture.root), SIGNET_PATH: fixture.src };
		const { notes } = await move(fixture, { env });
		expect(notes).toEqual([
			expect.stringContaining(`still selects ${fixture.src}`),
			expect.stringContaining("sources.json contains paths"),
		]);
	});

	it("selects the same workspace again without copying", async () => {
		const { root, src } = workspace(2);
		const result = await setWorkspacePath(src, { currentPath: src, patchOpenClaw: false, env: makeEnv(root) });
		expect(result).toMatchObject({ changed: false, migrated: false, copiedFiles: 0 });
	});
});

describe("moving saved secrets", () => {
	it.skipIf(process.platform !== "linux")("reads them at both paths with a system keyring", async () => {
		const fixture = workspace(2);
		const keyring = useKeyring(fixture.root);
		process.env.SIGNET_PATH = fixture.src;
		await putLocalSecret("TOKEN", "synthetic");
		await move(fixture);
		expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
		process.env.SIGNET_PATH = fixture.dst;
		expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
		expect(statSync(join(fixture.dst, ".secrets", "secrets.enc")).mode & 0o777).toBe(0o600);
		const files = Object.values({ ...contents(fixture.dst), ...contents(join(fixture.root, "config")) });
		for (const key of Object.values(keyring.accounts()))
			for (const file of files) expect(Buffer.from(file, "base64").includes(key)).toBe(false);
	});

	it.skipIf(process.platform !== "linux")("does not select the new path while the keyring is locked", async () => {
		for (const scope of ["read", "write"] as const) {
			const fixture = workspace(2);
			const keyring = useKeyring(fixture.root);
			process.env.SIGNET_PATH = fixture.src;
			await putLocalSecret("TOKEN", "synthetic");
			keyring.lock(scope);
			await expect(move(fixture)).rejects.toThrow("cannot be carried");
			expect(selected(fixture.root)).toBeNull();
			expect(existsSync(dirname(fixture.dst))).toBe(false);
			keyring.unlock();
			expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
			await move(fixture);
			process.env.SIGNET_PATH = fixture.dst;
			expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
		}
	});

	it.skipIf(process.platform !== "linux")("uses a key that the new path already has, and replaces none", async () => {
		const fixture = workspace(2);
		const keyring = useKeyring(fixture.root);
		process.env.SIGNET_PATH = fixture.dst;
		await putLocalSecret("EARLIER", "synthetic");
		rmSync(dirname(fixture.dst), { recursive: true });
		process.env.SIGNET_PATH = fixture.src;
		await putLocalSecret("TOKEN", "synthetic");
		const keys = keyring.accounts();
		expect(Object.keys(keys)).toHaveLength(2);
		await move(fixture);
		expect(keyring.accounts()).toEqual(keys);
		process.env.SIGNET_PATH = fixture.dst;
		expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
	});

	it.skipIf(process.platform !== "linux")("says how to continue when the key is gone", async () => {
		const fixture = workspace(2);
		useKeyring(fixture.root);
		process.env.SIGNET_PATH = fixture.src;
		await putLocalSecret("TOKEN", "synthetic");
		rmSync(join(fixture.root, "keyring", "accounts"), { recursive: true });
		const store = join(fixture.src, ".secrets", "secrets.enc");
		await expect(move(fixture)).rejects.toThrow(`Move ${store} away`);
		expect(selected(fixture.root)).toBeNull();
		rmSync(store);
		await move(fixture);
		expect(selected(fixture.root)).toBe(fixture.dst);
	});

	it.skipIf(process.platform !== "linux")("blames the new path for its own unusable key", async () => {
		const fixture = workspace(2);
		const keyring = useKeyring(fixture.root);
		process.env.SIGNET_PATH = fixture.dst;
		await putLocalSecret("EARLIER", "synthetic");
		rmSync(dirname(fixture.dst), { recursive: true });
		const [account = ""] = Object.keys(keyring.accounts());
		writeFileSync(join(fixture.root, "keyring", "accounts", account), "not a key");
		process.env.SIGNET_PATH = fixture.src;
		await putLocalSecret("TOKEN", "synthetic");
		await expect(move(fixture)).rejects.toThrow(`no valid key for ${fixture.dst}`);
		expect(keyring.accounts()[account]).toBe("not a key");
		expect(selected(fixture.root)).toBeNull();
		expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
	});

	it.skipIf(process.platform !== "linux")("reads them at the new path without a system keyring", async () => {
		const fixture = workspace(2);
		delete process.env.DBUS_SESSION_BUS_ADDRESS;
		process.env.SIGNET_PATH = fixture.src;
		setMachineIdResolverForTests(() => "synthetic-machine");
		await putLocalSecret("TOKEN", "synthetic");
		await move(fixture);
		process.env.SIGNET_PATH = fixture.dst;
		expect(await getLocalSecretValue("TOKEN")).toBe("synthetic");
	});
});
