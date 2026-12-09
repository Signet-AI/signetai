import type { Connection, MigrationDb, MigrationProgress } from "@signet/core-binding";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repository = resolve(import.meta.dir, "../../../../..");
function buildDriver(): string {
	const buildRoot = mkdtempSync(join(tmpdir(), "signet-migration-build-"));
	const target = process.env.CARGO_TARGET_DIR ?? join(tmpdir(), "signet-migration-target");
	writeFileSync(
		join(buildRoot, "Cargo.toml"),
		[
			"[package]",
			'name = "signet-migration-test-driver"',
			'version = "0.0.0"',
			'edition = "2024"',
			"[dependencies]",
			`signet-core = { path = ${JSON.stringify(join(repository, "platform/core/crates/signet-core"))} }`,
			'serde_json = "1"',
			`signet-core-sqlite = { path = ${JSON.stringify(join(repository, "platform/core/crates/signet-core-sqlite"))} }`,
			"[[bin]]",
			'name = "signet-migration-test-driver"',
			`path = ${JSON.stringify(join(repository, "tests/native/migration-driver.rs"))}`,
		].join("\n"),
	);
	copyFileSync(join(repository, "platform/core/Cargo.lock"), join(buildRoot, "Cargo.lock"));
	const built = spawnSync(
		"cargo",
		["build", "--offline", "--quiet", "--manifest-path", join(buildRoot, "Cargo.toml")],
		{
			env: { ...process.env, CARGO_TARGET_DIR: target },
			encoding: "utf8",
			timeout: 300_000,
		},
	);
	rmSync(buildRoot, { recursive: true, force: true });
	if (built.status !== 0) throw new Error(`Migration test driver build failed: ${built.stderr}`);
	return join(target, "debug", `signet-migration-test-driver${process.platform === "win32" ? ".exe" : ""}`);
}
export const migrationDriverExecutable = process.env.SIGNET_MIGRATION_TEST_DRIVER ?? buildDriver();
const executable = migrationDriverExecutable;

export function applyNativeMigration(path: string, version: number): void {
	const child = spawnSync(executable, ["--local", path, String(version), new Date().toISOString()], {
		encoding: "utf8",
		timeout: 10_000,
	});
	if (child.status !== 0) throw new Error(`Native migration driver failed: ${child.stderr}`);
}

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Invalid migration host record");
	return Object.fromEntries(Object.entries(value));
}
function decode(value: unknown): unknown {
	const item = record(value);
	switch (item.kind) {
		case "null":
			return null;
		case "integer": {
			if (typeof item.value !== "string") throw new Error("Missing migration integer");
			const number = Number(item.value);
			return Number.isSafeInteger(number) ? number : BigInt(item.value);
		}
		case "real":
		case "text":
			return item.value;
		case "blob": {
			if (!Array.isArray(item.value) || !item.value.every((byte: unknown) => typeof byte === "number"))
				throw new Error("Invalid migration blob");
			return Uint8Array.from(item.value);
		}
		default:
			throw new Error("Invalid migration scalar");
	}
}
function encode(value: unknown): unknown {
	if (value === null) return { kind: "null" };
	if (typeof value === "string") return { kind: "text", value };
	if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)))
		return { kind: "integer", value: String(value) };
	if (typeof value === "number") return { kind: "real", value };
	if (value instanceof Uint8Array) return { kind: "blob", value: Array.from(value) };
	throw new Error("Unsupported migration result scalar");
}
function args(value: unknown): unknown[] {
	if (Array.isArray(value)) return value.map(decode);
	return [Object.fromEntries(Object.entries(record(value)).map(([key, value]) => [key, decode(value)]))];
}
function perform(db: MigrationDb, request: Record<string, unknown>, owner: Connection | undefined): unknown {
	if (request.kind === "autocommit") {
		const value: unknown = Reflect.get(owner ?? db, "inTransaction");
		if (typeof value !== "boolean") throw new Error("Migration observer must identify its native connection");
		return !value;
	}
	if (typeof request.sql !== "string") throw new Error("Missing migration SQL");
	if (request.kind === "exec") {
		db.exec(request.sql);
		return null;
	}
	const statement = db.prepare(request.sql);
	try {
		if (request.kind === "run") {
			statement.run(...args(request.params));
			const changes = db.prepare("SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid");
			try {
				const result = record(changes.get());
				return { changes: String(result.changes), lastInsertRowid: String(result.lastInsertRowid) };
			} finally {
				changes.finalize?.();
			}
		}
		if (request.kind !== "all") throw new Error("Unknown migration host request");
		const rows = statement.all(...args(request.params));
		const columns = rows.length === 0 ? [] : Object.keys(record(rows[0]));
		return { columns, rows: rows.map((row) => columns.map((column) => encode(record(row)[column]))) };
	} finally {
		statement.finalize?.();
	}
}
export function driveMigration(
	db: MigrationDb,
	version?: number | "writeGuards" | "purge",
	progress?: (event: MigrationProgress) => void,
	owner?: Connection,
): void {
	const root = mkdtempSync(join(tmpdir(), "signet-migration-call-"));
	writeFileSync(join(root, "requests"), "");
	writeFileSync(join(root, "responses"), "");
	const input = openSync(join(root, "requests"), "r");
	const output = openSync(join(root, "responses"), "a");
	const child = Bun.spawn(
		[executable, root, JSON.stringify({ version, now: new Date().toISOString(), progress: progress !== undefined })],
		{ stdin: "ignore", stdout: "ignore", stderr: "inherit" },
	);
	const buffer = Buffer.alloc(8192);
	let pending = Buffer.alloc(0);
	const deadline = performance.now() + 10_000;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	try {
		while (performance.now() < deadline) {
			const count = readSync(input, buffer);
			if (count > 0) pending = Buffer.concat([pending, buffer.subarray(0, count)]);
			let end = pending.indexOf(10);
			while (end >= 0) {
				const request = record(JSON.parse(pending.subarray(0, end).toString()));
				pending = pending.subarray(end + 1);
				if (request.kind === "done") {
					if (typeof request.error === "string") throw new Error(request.error);
					return;
				}
				if (request.kind === "progress") {
					const event = record(request.event);
					if (
						typeof event.version !== "number" ||
						typeof event.name !== "string" ||
						typeof event.completedOperations !== "number" ||
						(event.phase !== "running" && event.phase !== "complete")
					)
						throw new Error("Invalid migration progress");
					progress?.({
						version: event.version,
						name: event.name,
						completedOperations: event.completedOperations,
						phase: event.phase,
					});
				} else {
					let response: unknown;
					try {
						response = { ok: perform(db, request, owner) };
					} catch (error) {
						response = {
							error: error instanceof Error ? error.message : String(error),
							errno: typeof error === "object" && error !== null ? Reflect.get(error, "errno") : undefined,
						};
					}
					writeSync(output, `${JSON.stringify(response)}\n`);
				}
				end = pending.indexOf(10);
			}
			if (count === 0) {
				if (child.exitCode !== null) throw new Error(`Migration driver exited: ${child.exitCode}`);
				Atomics.wait(wait, 0, 0, 0.05);
			}
		}
		throw new Error("Migration driver deadline");
	} finally {
		child.kill();
		closeSync(input);
		closeSync(output);
		rmSync(root, { recursive: true, force: true });
	}
}
