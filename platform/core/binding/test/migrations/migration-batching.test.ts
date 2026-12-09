import { createMigrationDb } from "./fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_SCHEMA_VERSION, runMigrationRunner as runMigrations } from "./fixture.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "migration-batching-"));
	dirs.push(dir);
	return dir;
}

function fileChangeCounter(path: string): number {
	return readFileSync(path).readUInt32BE(24);
}

function appliedVersions(db: Database): number[] {
	return db
		.prepare("SELECT version FROM schema_migrations ORDER BY version")
		.all()
		.map((row) => Number((row as { version: number }).version));
}

function schema(db: Database): string[] {
	return db
		.prepare("SELECT type || ':' || name || ':' || coalesce(sql, '') AS entry FROM sqlite_master ORDER BY type, name")
		.all()
		.map((row) => String((row as { entry: string }).entry));
}

test("a brand-new database commits its migrations in a few transactions", () => {
	const path = join(scratch(), "fresh.db");
	const db = createMigrationDb(path);
	try {
		db.exec("PRAGMA journal_mode=DELETE");
		runMigrations(db);
		expect(appliedVersions(db).at(-1)).toBe(LATEST_SCHEMA_VERSION);
	} finally {
		db.close();
	}
	expect(fileChangeCounter(path)).toBeLessThan(10);
}, 60_000);

test("a database with applied migrations still commits each pending migration on its own", () => {
	const path = join(scratch(), "existing.db");
	const db = createMigrationDb(path);
	try {
		db.exec("PRAGMA journal_mode=DELETE");
		runMigrations(db);
		const latest = LATEST_SCHEMA_VERSION;
		db.prepare("DELETE FROM schema_migrations WHERE version >= ?").run(latest - 2);
		const before = fileChangeCounter(path);
		runMigrations(db);
		expect(appliedVersions(db).at(-1)).toBe(latest);
		expect(fileChangeCounter(path) - before).toBeGreaterThanOrEqual(3);
	} finally {
		db.close();
	}
}, 60_000);

test("a crash in the middle of a batched first migration leaves only whole migrations recorded", async () => {
	const dir = scratch();
	const path = join(dir, "crash.db");
	const script = join(dir, "crash.ts");
	writeFileSync(
		script,
		[
			'import { type Connection as Database } from "@signet/core-binding";',
			`import { createMigrationDb, runMigrationRunner as runMigrations } from ${JSON.stringify(join(import.meta.dir, "fixture.ts"))};`,
			`const db = createMigrationDb(${JSON.stringify(path)});`,
			'db.exec("PRAGMA journal_mode=DELETE");',
			"runMigrations(db, (progress) => {",
			'	if (progress.version === 120 && progress.phase === "running" && progress.completedOperations > 0) process.kill(process.pid, "SIGKILL");',
			"});",
			"",
		].join("\n"),
	);
	const child = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
	expect(await child.exited).not.toBe(0);
	expect(child.signalCode).toBe("SIGKILL");

	const crashed = createMigrationDb(path);
	try {
		expect(crashed.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
		const applied = new Set(appliedVersions(crashed));
		expect(applied.has(120)).toBe(false);
		const phantoms: string[] = [];
		const original = console.error;
		console.error = (...args: unknown[]) => {
			phantoms.push(args.map(String).join(" "));
		};
		try {
			runMigrations(crashed);
		} finally {
			console.error = original;
		}
		expect(phantoms.filter((line) => line.includes("phantom migration"))).toEqual([]);
		expect(appliedVersions(crashed).at(-1)).toBe(LATEST_SCHEMA_VERSION);

		const clean = createMigrationDb(join(dir, "clean.db"));
		try {
			runMigrations(clean);
			expect(schema(crashed)).toEqual(schema(clean));
		} finally {
			clean.close();
		}
	} finally {
		crashed.close();
	}
}, 60_000);
