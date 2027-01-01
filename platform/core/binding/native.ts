import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface NativeMetadata {
	readonly readonly: boolean;
	readonly parameters: readonly (string | null)[];
	readonly columns: readonly string[];
}
export interface RunResult {
	readonly changes: number;
	readonly lastInsertRowid: number | bigint;
}
export type InputValue = null | number | string | Uint8Array | bigint | boolean;
export interface NativeCursor {
	next<T>(): T | null;
	close(): void;
}
export interface NativeStatement {
	cursor(params: readonly InputValue[], safe: boolean): NativeCursor;
	metadata(): NativeMetadata;
	get<T>(params: readonly InputValue[], safe: boolean): T | null;
	run(params: readonly InputValue[], safe: boolean): RunResult;
	rows<T>(params: readonly InputValue[], safe: boolean, first: boolean, arrays: boolean): T[];
	finalize(): void;
}
export interface NativeHandle {
	readonly epoch: number;
	readonly inTransaction: boolean;
	call(request: Uint8Array): Uint8Array;
	pendingMigrations(): boolean;
	legacySchema(operation: string, now: string): Uint8Array;
	migrateConnection(
		now: string,
		target?: number,
		progress?: (event: import("./index.ts").MigrationProgress) => void,
	): Uint8Array;
	core(request: Uint8Array): Uint8Array;
	prepare(sql: string): NativeStatement;
	exec(sql: string): void;
	pragma<T>(sql: string, safe: boolean): T[];
	retireWrites(): void;
	begin(mode: string): number;
	end(nested: boolean, commit: boolean): void;
	close(): void;
}
export interface StartupLock {
	release(): void;
}
interface Addon {
	readonly NativeHandle: new (request: Uint8Array) => NativeHandle;
	latestSchemaVersion(): number;
	ownerOrphaned(): boolean;
	migrationCatalog(): Uint8Array;
	detectSchemaType(columns: readonly string[]): Uint8Array;
	migrate(request: Uint8Array): Uint8Array;
	verifyMigrationSnapshot(path: string, request: string): Promise<Uint8Array>;
	pure(request: Uint8Array): Uint8Array;
	openRelativeDescriptor?(parent: number, name: string, flags: number, mode: number): number;
	acquireStartupLock(directories: readonly string[], create: string | null): StartupLock | null;
}
function isAddon(value: unknown): value is Addon {
	return (
		typeof value === "object" &&
		value !== null &&
		"NativeHandle" in value &&
		typeof value.NativeHandle === "function" &&
		"latestSchemaVersion" in value &&
		typeof value.latestSchemaVersion === "function" &&
		"ownerOrphaned" in value &&
		typeof value.ownerOrphaned === "function" &&
		"migrate" in value &&
		typeof value.migrate === "function" &&
		"pure" in value &&
		typeof value.pure === "function" &&
		"acquireStartupLock" in value &&
		typeof value.acquireStartupLock === "function"
	);
}
const suffix =
	process.platform === "linux"
		? `${process.platform}-${process.arch}-${existsSync("/etc/alpine-release") ? "musl" : "gnu"}`
		: process.platform === "win32"
			? `win32-${process.arch}-msvc`
			: `${process.platform}-${process.arch}`;
const name = `signet-core.${suffix}.node`;
const directory = dirname(fileURLToPath(import.meta.url));
const paths = [
	process.env.SIGNET_CORE_NATIVE_MODULE_PATH,
	join(directory, name),
	join(directory, "..", name),
	join(directory, "..", "binding", name),
	join(directory, "..", "..", "core", "binding", name),
	join(dirname(process.execPath), name),
	join(dirname(process.execPath), "runtime", "core", name),
].filter((path): path is string => path !== undefined);
const path = paths.find((path) => existsSync(path));
if (path === undefined)
	throw new Error(`Required Signet core addon is missing: ${name}. Run bun scripts/build-core-binding.ts`);
const loaded: unknown = createRequire(import.meta.url)(path);
if (!isAddon(loaded)) throw new Error(`Invalid Signet core addon: ${path}`);
export const native = loaded;

export function openRelativeDescriptor(parent: number, name: string, flags: number, mode: number): number {
	if (typeof native.openRelativeDescriptor !== "function") throw new Error("POSIX descriptor opening is unavailable");
	return native.openRelativeDescriptor(parent, name, flags, mode);
}

export class SQLiteError extends Error {
	readonly code: string;
	readonly errno: number;
	constructor(message: string, code: string, errno: number) {
		super(message);
		this.name = "SQLiteError";
		this.code = code;
		this.errno = errno;
	}
}
export function invoke<T>(operation: () => T): T {
	try {
		return operation();
	} catch (error) {
		if (!(error instanceof Error) || !error.message.startsWith("{")) throw error;
		const parsed: unknown = JSON.parse(error.message);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"message" in parsed &&
			typeof parsed.message === "string" &&
			"code" in parsed &&
			typeof parsed.code === "string"
		) {
			if (parsed.code === "DB_SCHEMA_TOO_NEW") throw Object.assign(new Error(parsed.message), { code: parsed.code });
			if ("errno" in parsed && typeof parsed.errno === "number")
				throw new SQLiteError(parsed.message, parsed.code, parsed.errno);
		}
		throw error;
	}
}
