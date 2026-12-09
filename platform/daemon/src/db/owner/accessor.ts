import {
	configureEvidencePurgeConnection,
	createMemoriesFts,
	memoriesFtsIntegrityIsComplete,
	memoriesFtsNeedsTokenizerRepair,
	readMemoriesFtsIntegrity,
	readMemoriesFtsSql,
	recreateMemoriesFts,
	recreateMemoriesFtsSchema,
	refreshMemoriesFtsState,
	syncEmbeddingCompartment,
} from "@signet/core-binding";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statfsSync,
	statSync,
	truncateSync,
	unlinkSync,
} from "node:fs";
import {
	open as openAsync,
	readFile as readFileAsync,
	rename as renameAsync,
	rm as rmAsync,
	unlink as unlinkAsync,
	writeFile as writeFileAsync,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
	activeVectorProjectionTable,
	withFtsAdmissionWrites,
	findSqliteVecExtension,
	hasPendingMigrations,
	LATEST_SCHEMA_VERSION,
	MIGRATIONS,
	resolveSqliteJournalConfig,
	resolveWorkspacePath,
	missingCompartmentVectorSql,
	runMigrations,
} from "@signet/core";
import { closeDbAccessorParticipants } from "./accessor-lifecycle";
import {
	type DbOperationOutcome,
	type DbRuntimeMetrics,
	getDbRuntimeMetrics,
	recordDbOperation,
	resetDbObservability,
	setDbQueueTelemetry,
} from "../observability/observability";
import type { DbSpaceMetrics } from "../maintenance/vacuum";
import { convertToIncrementalVacuum, DbSpacePreflightError, ensureVacuumConversionState } from "../maintenance/vacuum";
import { ensureEmbeddingIndexState } from "../../embeddings/index/state";
import { resetFtsIndexState, setFtsIndexIncomplete } from "../integrity/fts-index-state";
import { loadMemoryConfig } from "../../config/memory-config";
import { observeDbLatency } from "../../telemetry/pressure/runtime-pressure";
import {
	beginSyncDbCall,
	captureSyncDbCallSiteToken,
	endSyncDbCall,
	type SyncDbCallSiteToken,
} from "../observability/sync-attribution";

export type { SyncDbCallSiteToken } from "../observability/sync-attribution";

export { DbSpacePreflightError };

const isBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";
const require = createRequire(import.meta.url);

export interface SqliteRunResult {
	readonly changes: number;
	readonly lastInsertRowid?: number | bigint;
}

export type SqliteStatement = {
	readonly isFinalized?: boolean;
	finalize?(): void;
	run(...params: unknown[]): SqliteRunResult;
	get(...params: unknown[]): Record<string, unknown> | undefined;
	all<Row = unknown>(...params: unknown[]): Row[];
};

export interface TypedSqliteStatement<Row extends object> {
	run(...params: unknown[]): SqliteRunResult;
	get(...params: unknown[]): Row | undefined;
	all(...params: unknown[]): Row[];
}

export function prepareTypedStatement<Row extends object>(
	db: {
		prepare(sql: string): {
			run(...params: unknown[]): unknown;
			get(...params: unknown[]): unknown;
			all(...params: unknown[]): unknown[];
		};
	},
	sql: string,
): TypedSqliteStatement<Row> {
	return db.prepare(sql) as unknown as TypedSqliteStatement<Row>;
}

type BorrowedStatement = { readonly isFinalized?: boolean; finalize?(): void };
type StatementOwner = {
	readonly release: () => void;
	readonly compile: (sql: string) => SqliteStatement;
	readonly lend: (statement: BorrowedStatement) => void;
};
const connectionStatementOwners = new WeakMap<SqliteDatabase, StatementOwner>();
function statementOwner(connection: SqliteDatabase): StatementOwner {
	const owner = connectionStatementOwners.get(connection);
	if (!owner) throw new Error("SQLite statement owner is missing");
	return owner;
}
function releaseConnectionStatements(connection: SqliteDatabase): void {
	statementOwner(connection).release();
}
function ownSqliteStatements(connection: SqliteDatabase): SqliteDatabase {
	const prepare = connection.prepare.bind(connection);
	const close = connection.close.bind(connection);
	const statements = new Set<BorrowedStatement>();
	const release = () => {
		connection.clearQueryCache?.();
		for (const statement of statements) if (!statement.isFinalized) statement.finalize?.();
		statements.clear();
	};
	connectionStatementOwners.set(connection, {
		release,
		compile: prepare,
		lend: (statement) => {
			statements.add(statement);
		},
	});
	connection.prepare = (sql) => {
		const statement = prepare(sql);
		const finalize = statement.finalize?.bind(statement);
		if (finalize) {
			statements.add(statement);
			statement.finalize = () => {
				statements.delete(statement);
				finalize();
			};
		}
		return statement;
	};
	connection.close = (strict) => {
		release();
		close(strict);
	};
	return connection;
}
type SqliteDatabase = {
	prepare(sql: string): SqliteStatement;
	exec(sql: string): void;
	clearQueryCache?(): void;
	close(throwOnError?: boolean): void;
	loadExtension?(path: string): void;
};

type SqliteWriteSurface = Pick<SqliteDatabase, "prepare" | "exec">;

type DatabaseConstructor = new (path: string, opts?: Record<string, unknown>) => SqliteDatabase;
let databaseConstructor: DatabaseConstructor | null = null;

function getDatabaseConstructor(): DatabaseConstructor {
	if (databaseConstructor !== null) return databaseConstructor;
	if (isBun) {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		databaseConstructor = require("bun:sqlite").Database as DatabaseConstructor;
		return databaseConstructor;
	}
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		databaseConstructor = require("better-sqlite3") as DatabaseConstructor;
		return databaseConstructor;
	} catch (error) {
		throw new Error(
			"Signet's Node database path requires the better-sqlite3 npm package. Install it before starting the daemon.",
			{ cause: error },
		);
	}
}

type SQLQueryBindings = unknown;

const HOMEBREW_SQLITE_PATHS = [
	"/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
	"/usr/local/opt/sqlite/lib/libsqlite3.dylib",
] as const;

type SqliteSource = "env" | "workspace" | "homebrew";

export interface SqliteChoice {
	readonly path: string;
	readonly source: SqliteSource;
}

export interface VectorRuntimeStatus {
	readonly sqlite: SqliteChoice | null;
	readonly sqliteAttempt: string | null;
	readonly sqliteWarning: string | null;
	readonly extensionPath: string | null;
	readonly extensionLoaded: boolean;
	readonly extensionLoadError: string | null;
}

interface SqliteRuntimeConfig {
	readonly choice: SqliteChoice | null;
	readonly attempt: string | null;
	readonly warning: string | null;
}

export interface WriteDb {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
}

export interface ReadDb {
	prepare(sql: string): SqliteStatement;
}

export interface WritePressure {
	readonly queued: number;
	readonly maxQueue: number;
	readonly oldestWaitMs: number | null;
	readonly lastDurationMs: number | null;
	readonly active: boolean;
	readonly oldestOperation: string | null;
	readonly rejected: number;
	readonly cancelled: number;
	readonly timedOut: number;
	readonly lastQueueWaitMs: number | null;
}

export interface ReadPressure {
	readonly activeLeases: number;
	readonly maxConnections: number;
	readonly queued: number;
	readonly maxQueue: number;
	readonly oldestWaitMs: number | null;
	readonly lastWaitMs: number | null;
	readonly rejected: number;
	readonly syncRejected: number;
	readonly cancelled: number;
	readonly timedOut: number;
}

export interface ReadAdmissionOptions {
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly operation?: string;
	readonly siteToken?: SyncDbCallSiteToken;
}

export interface WriteAdmissionOptions {
	readonly operation?: string;
	readonly siteToken?: SyncDbCallSiteToken;
	readonly deadlineMs?: number;
	readonly estimatedWorkUnits?: number;
	readonly signal?: AbortSignal;
}

export interface DbRuntimePressure {
	readonly writer: WritePressure;
	readonly reader: ReadPressure;
	readonly runtime: DbRuntimeMetrics;
}

export class DbWriteQueueFullError extends Error {
	readonly code = "DB_WRITE_QUEUE_FULL" as const;

	constructor() {
		super("Database write queue is full; retry after write pressure clears");
		this.name = "DbWriteQueueFullError";
	}
}

export class DbReadQueueFullError extends Error {
	readonly code = "DB_READ_QUEUE_FULL" as const;

	constructor() {
		super("Database read admission queue is full; retry after read pressure clears");
		this.name = "DbReadQueueFullError";
	}
}

export class DbReadAdmissionRejectedError extends Error {
	readonly code = "DB_READ_ADMISSION_REJECTED" as const;

	constructor(operation: string) {
		super(`Database read admission rejected for ${operation}; retry after read pressure clears`);
		this.name = "DbReadAdmissionRejectedError";
	}
}

export class DbReadAdmissionTimeoutError extends Error {
	readonly code = "DB_READ_ADMISSION_TIMEOUT" as const;

	constructor(timeoutMs: number) {
		super(`Database read admission timed out after ${timeoutMs}ms`);
		this.name = "DbReadAdmissionTimeoutError";
	}
}

export class DbReadAdmissionCancelledError extends Error {
	readonly code = "DB_READ_ADMISSION_CANCELLED" as const;

	constructor() {
		super("Database read admission was cancelled before a connection became available");
		this.name = "DbReadAdmissionCancelledError";
	}
}

export class DbWriteAdmissionCancelledError extends Error {
	readonly code = "DB_WRITE_ADMISSION_CANCELLED" as const;

	constructor() {
		super("Database write admission was cancelled before execution");
		this.name = "DbWriteAdmissionCancelledError";
	}
}

export class DbWriteAdmissionTimeoutError extends Error {
	readonly code = "DB_WRITE_ADMISSION_TIMEOUT" as const;

	constructor() {
		super("Database write admission deadline exceeded");
		this.name = "DbWriteAdmissionTimeoutError";
	}
}
export interface AsyncDbAccessor {
	withWriteTxAsync<T>(fn: (db: WriteDb) => T, options?: WriteAdmissionOptions): Promise<T>;
	withWriteDbAsync<T>(fn: (db: WriteDb) => T, options?: WriteAdmissionOptions): Promise<T>;
	checkpointWalAsync?(options?: WriteAdmissionOptions): Promise<void>;
	incrementalVacuumAsync?(options?: WriteAdmissionOptions): Promise<number>;
	vacuumConversionAsync?(options?: WriteAdmissionOptions): Promise<boolean>;
	getWritePressure?(): WritePressure;
	getReadPressure?(): ReadPressure;
	getDbRuntimePressure?(): DbRuntimePressure;
	withReadDbAsync<T>(fn: (db: ReadDb) => T | Promise<T>, options?: ReadAdmissionOptions): Promise<T>;
	close(): void;
}

/**
 * Production DB contract. Synchronous transaction and read methods are
 * intentionally absent. Legacy callers are marked at their call sites with a
 * tracked `@ts-expect-error LEGACY_SYNC_DB_ACCESS` until the A3 migration wave
 * removes them.
 */
export interface DbAccessor extends AsyncDbAccessor {}
interface SyncDbAccessorRuntime {
	withWriteTx<T>(fn: (db: WriteDb) => T): T;
	withReadDb<T>(fn: (db: ReadDb) => T): T;
	checkpointWal(): void;
	incrementalVacuum(): number;
	vacuumConversion(): boolean;
}

type RuntimeDbAccessor = DbAccessor & SyncDbAccessorRuntime;

let accessor: RuntimeDbAccessor | null = null;
let dbPath: string | null = null;
let sqliteChoice: SqliteChoice | null = null;
let sqliteAttempt: string | null = null;
let sqliteWarning: string | null = null;
let vecLoaded = false;
let vecLoadError: string | null = null;
let databaseIntegrityWritesBlocked = false;

export class DatabaseIntegrityCorruptError extends Error {
	readonly code = "db-integrity-corrupt" as const;

	constructor() {
		super("Database writes are blocked because integrity verification confirmed corruption");
		this.name = "DatabaseIntegrityCorruptError";
	}
}

export function setDatabaseIntegrityWritesBlocked(blocked: boolean): void {
	databaseIntegrityWritesBlocked = blocked;
}

function assertDatabaseIntegrityWritesAllowed(): void {
	if (databaseIntegrityWritesBlocked) throw new DatabaseIntegrityCorruptError();
}

function configurePragmas(db: SqliteDatabase, path: string): void {
	db.exec("PRAGMA busy_timeout = 5000");
	db.exec("PRAGMA auto_vacuum = INCREMENTAL");
	const journal = resolveSqliteJournalConfig({ directory: dirname(path) });
	db.exec(`PRAGMA journal_mode = ${journal.journalMode}`);
	db.exec(`PRAGMA synchronous = ${journal.networkFilesystem ? "FULL" : "NORMAL"}`);
	db.exec("PRAGMA temp_store = MEMORY");
}

function toRecordOrUndefined(row: unknown): Record<string, unknown> | undefined {
	if (typeof row !== "object" || row === null) return undefined;
	return row as Record<string, unknown>;
}

function toMigrationDb(db: SqliteDatabase): {
	exec(sql: string): void;
	prepare(sql: string): {
		run(...args: unknown[]): void;
		get(...args: unknown[]): Record<string, unknown> | undefined;
		all(...args: unknown[]): Record<string, unknown>[];
	};
} {
	return {
		exec(sql: string): void {
			db.exec(sql);
		},
		prepare(sql: string) {
			const stmt = db.prepare(sql);
			return {
				run(...args: SQLQueryBindings[]): void {
					stmt.run(...args);
				},
				get(...args: SQLQueryBindings[]): Record<string, unknown> | undefined {
					return toRecordOrUndefined(stmt.get(...args));
				},
				all(...args: SQLQueryBindings[]): Record<string, unknown>[] {
					const rows = stmt.all(...args);
					return rows
						.map((row) => toRecordOrUndefined(row))
						.filter((row): row is Record<string, unknown> => row !== undefined);
				},
			};
		},
	};
}

export function toFtsSchemaQueryDb(db: { prepare(sql: string): SqliteStatement }): {
	prepare(sql: string): {
		get(...args: SQLQueryBindings[]): Record<string, unknown> | undefined;
	};
} {
	return {
		prepare(sql: string) {
			const stmt = db.prepare(sql);
			return {
				get(...args: SQLQueryBindings[]): Record<string, unknown> | undefined {
					return toRecordOrUndefined(stmt.get(...args));
				},
			};
		},
	};
}
let vecExtPath: string | null | undefined;

export function resolveSqliteAgentsDir(opts?: {
	readonly env?: NodeJS.ProcessEnv;
	readonly home?: () => string;
}): string {
	const env = opts?.env ?? process.env;
	return resolveWorkspacePath({ env, home: (opts?.home ?? homedir)() }).path;
}

export function resolveCustomSqlitePath(opts?: {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly agentsDir?: string;
	readonly exists?: (path: string) => boolean;
}): SqliteChoice | null {
	const platform = opts?.platform ?? process.platform;
	if (platform !== "darwin") return null;

	const env = opts?.env ?? process.env;
	const exists = opts?.exists ?? existsSync;
	const agentsDir = opts?.agentsDir ?? resolveSqliteAgentsDir({ env });

	const envPath = env.SIGNET_SQLITE_PATH;
	if (envPath) {
		if (exists(envPath)) {
			return { path: envPath, source: "env" };
		}
		return null;
	}

	const local = join(agentsDir, "libsqlite3.dylib");
	if (exists(local)) {
		return { path: local, source: "workspace" };
	}

	for (const path of HOMEBREW_SQLITE_PATHS) {
		if (exists(path)) {
			return { path, source: "homebrew" };
		}
	}

	return null;
}

function resolveHomebrewSqlitePath(exists: (path: string) => boolean): SqliteChoice | null {
	for (const path of HOMEBREW_SQLITE_PATHS) {
		if (exists(path)) {
			return { path, source: "homebrew" };
		}
	}

	return null;
}

function explainSqliteSetup(agentsDir: string): string {
	return [
		"macOS system SQLite may block loadExtension() and force keyword-only recall.",
		`Set SIGNET_SQLITE_PATH, place libsqlite3.dylib in ${agentsDir}, or install Homebrew sqlite.`,
	].join(" ");
}

export function resolveSqliteRuntimeConfig(opts?: {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly agentsDir?: string;
	readonly exists?: (path: string) => boolean;
	readonly set?: (path: string) => void;
}): SqliteRuntimeConfig {
	const platform = opts?.platform ?? process.platform;
	if (platform !== "darwin") {
		return {
			choice: null,
			attempt: null,
			warning: null,
		};
	}

	const env = opts?.env ?? process.env;
	const exists = opts?.exists ?? existsSync;
	const set =
		opts?.set ??
		((path: string) => {
			const sqliteCtor = getDatabaseConstructor() as unknown as { setCustomSQLite?: (p: string) => void };
			if (typeof sqliteCtor.setCustomSQLite === "function") {
				sqliteCtor.setCustomSQLite(path);
			}
		});
	const agentsDir = opts?.agentsDir ?? resolveSqliteAgentsDir({ env });
	const envPath = env.SIGNET_SQLITE_PATH;
	if (envPath && !exists(envPath)) {
		return {
			choice: null,
			attempt: envPath,
			warning: `SIGNET_SQLITE_PATH does not exist: ${envPath}. Explicit override is authoritative, refusing fallback to workspace/Homebrew SQLite.`,
		};
	}

	const choice = resolveCustomSqlitePath({ platform, env, agentsDir, exists });
	if (!choice) {
		return {
			choice: null,
			attempt: null,
			warning: explainSqliteSetup(agentsDir),
		};
	}

	try {
		set(choice.path);
		return {
			choice,
			attempt: choice.path,
			warning: null,
		};
	} catch (e) {
		const msg = e instanceof Error ? e.message : String(e);
		if (choice.source !== "workspace") {
			return {
				choice: null,
				attempt: choice.path,
				warning: `Failed to activate custom SQLite at ${choice.path}: ${msg}. ${explainSqliteSetup(agentsDir)}`,
			};
		}

		const fallback = resolveHomebrewSqlitePath(exists);
		if (fallback === null || fallback.path === choice.path) {
			return {
				choice: null,
				attempt: choice.path,
				warning: `Failed to activate custom SQLite at ${choice.path}: ${msg}. ${explainSqliteSetup(agentsDir)}`,
			};
		}

		try {
			set(fallback.path);
			console.warn(`[db-accessor] workspace SQLite at ${choice.path} failed (${msg}), fell back to ${fallback.path}`);
			return {
				choice: fallback,
				attempt: fallback.path,
				warning: null,
			};
		} catch (err) {
			const next = err instanceof Error ? err.message : String(err);
			return {
				choice: null,
				attempt: fallback.path,
				warning: `Failed to activate workspace SQLite at ${choice.path}: ${msg}. Fallback Homebrew SQLite at ${fallback.path} also failed: ${next}. ${explainSqliteSetup(agentsDir)}`,
			};
		}
	}
}

function configureCustomSqlite(agentsDir?: string): void {
	const cfg = resolveSqliteRuntimeConfig({ agentsDir });
	sqliteChoice = cfg.choice;
	sqliteAttempt = cfg.attempt;
	sqliteWarning = cfg.warning;
	if (cfg.warning !== null) {
		console.warn(`[db-accessor] ${cfg.warning}`);
	}
}

function loadVecExtension(db: SqliteDatabase): void {
	if (vecExtPath === undefined) {
		vecExtPath = findSqliteVecExtension();
		if (!vecExtPath) {
			vecLoaded = false;
			vecLoadError = "sqlite-vec extension not found";
			console.warn("[db-accessor] sqlite-vec extension not found — using bounded canonical-vector fallback");
		}
	}
	if (vecExtPath) {
		try {
			if (typeof db.loadExtension !== "function") throw new Error("SQLite loadExtension API unavailable");
			db.loadExtension(vecExtPath);
			vecLoaded = true;
			vecLoadError = null;
		} catch (e) {
			vecLoaded = false;
			vecLoadError = e instanceof Error ? e.message : String(e);
			console.warn("[db-accessor] loadExtension failed:", vecLoadError);
		}
	}
}

export function getVectorRuntimeStatus(): VectorRuntimeStatus {
	return {
		sqlite: sqliteChoice,
		sqliteAttempt,
		sqliteWarning,
		extensionPath: vecExtPath ?? null,
		extensionLoaded: vecLoaded,
		extensionLoadError: vecLoadError,
	};
}

export function isVectorRuntimeUsable(): boolean {
	return vecLoaded && vecLoadError === null;
}

const MAX_MIGRATION_BACKUPS = 1;
export const MIGRATION_BACKUP_CHUNK_BYTES = 64 * 1024 * 1024;
const MIGRATION_BACKUP_SPACE_MARGIN_BYTES = MIGRATION_BACKUP_CHUNK_BYTES * 2;
const MIGRATION_BACKUP_STARTUP_RESERVE_MS = 5_000;

export type MigrationBackupAdmissionReason = "space" | "throughput" | "retained-unverified-backup";

const MIGRATION_CHECKPOINT_TABLE = "db_integrity_checkpoints";
const MIGRATION_CHECKPOINT_COMPLETE_STATUS = "complete";
const MIGRATION_CHECKPOINT_PARKED_STATUS = "degraded:integrity-unverified";
const MIGRATION_CHECKPOINT_FAILED_STATUS = "failed:integrity-unverified";
const MIGRATION_VERIFY_CHECKPOINT_PREFIX = "database.migration-verify:";
export function isGeneratedMigrationBackupName(base: string, name: string): boolean {
	const escapedBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`^${escapedBase}\\.bak-v\\d+-\\d+$`).test(name);
}

type MigrationBackupDb = {
	exec(sql: string): unknown;
	prepare?: (sql: string) => {
		get(...params: unknown[]): Record<string, unknown> | undefined;
	};
};

export class MigrationBackupAdmissionError extends Error {
	readonly code = "DB_MIGRATION_BACKUP_ADMISSION_FAILED" as const;

	constructor(
		readonly reason: MigrationBackupAdmissionReason,
		message: string,
		cause?: unknown,
	) {
		super(`[migration_backup] admission refused (${reason}): ${message}`, cause === undefined ? undefined : { cause });
		this.name = "MigrationBackupAdmissionError";
	}
}

function assertMigrationStartupBudget(deadlineAt: number | undefined, stage: string): void {
	if (deadlineAt !== undefined && Date.now() >= deadlineAt - MIGRATION_BACKUP_STARTUP_RESERVE_MS) {
		throw new MigrationBackupAdmissionError(
			"throughput",
			`migration backup startup budget exhausted before ${stage}; resume cursor retained`,
		);
	}
}

interface MigrationBackupCursor {
	readonly sourcePath: string;
	readonly sourceSize: number;
	readonly sourceMtimeMs: number;
	readonly destination: string;
	readonly offset: number;
}

export interface MigrationBackupDeps {
	readonly copyFileSync: (source: string, destination: string) => void;
	readonly readdirSync: (path: string) => string[];
	readonly statSync: (path: string) => { readonly mtimeMs: number; readonly size?: number };
	readonly lstatSync?: (path: string) => {
		readonly mtimeMs: number;
		readonly size?: number;
		readonly isFile: () => boolean;
	};
	readonly statfsSync?: (path: string) => { readonly bavail: number; readonly bsize: number };
	readonly unlinkSync: (path: string) => void;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly warn?: (message: string) => void;
	readonly readVerificationCheckpoint?: (backupPath: string) => string | undefined;
}

const migrationBackupDeps: MigrationBackupDeps = {
	copyFileSync,
	readdirSync,
	statSync,
	lstatSync,
	statfsSync,
	unlinkSync,
	now: Date.now,
	log: console.error,
	warn: console.warn,
};

function readErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function isMissingPathError(err: unknown): boolean {
	return err instanceof Error && "code" in err && (err.code === "ENOENT" || err.code === "ENOTDIR");
}

function migrationBackups(
	dbPath: string,
	deps: MigrationBackupDeps,
): Array<{ readonly name: string; readonly mtime: number; readonly size: number }> {
	const dir = dirname(dbPath);
	const base = basename(dbPath);
	return deps
		.readdirSync(dir)
		.filter(
			(f) =>
				isGeneratedMigrationBackupName(base, f) &&
				!f.endsWith(".cursor.json") &&
				!f.includes(".probe-") &&
				!f.includes(".space-probe-"),
		)
		.flatMap((f) => {
			try {
				const path = join(dir, f);
				if (deps.lstatSync !== undefined) {
					const stat = deps.lstatSync(path);
					if (!stat.isFile()) {
						deps.log(`[db-accessor] Skipped non-regular migration backup: ${f}`);
						return [];
					}
					return [{ name: f, mtime: stat.mtimeMs, size: stat.size ?? 0 }];
				}
				const stat = deps.statSync(path);
				return [{ name: f, mtime: stat.mtimeMs, size: stat.size ?? 0 }];
			} catch (err) {
				if (isMissingPathError(err)) return [];
				throw err;
			}
		})
		.sort((a, b) => b.mtime - a.mtime);
}
export function readMigrationBackupVerdictStatus(backupPath: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(`${backupPath}.verdict.json`, "utf8")) as { status?: unknown };
		return typeof parsed.status === "string" ? parsed.status : undefined;
	} catch {
		return undefined;
	}
}

function isTerminalMigrationBackupStatus(status: string | undefined): boolean {
	return (
		status === MIGRATION_CHECKPOINT_FAILED_STATUS ||
		status === MIGRATION_CHECKPOINT_PARKED_STATUS ||
		status === "failed" ||
		status === "parked"
	);
}

function readMigrationBackupCheckpointStatus(
	backupPath: string,
	db: MigrationBackupDb | undefined,
	deps: MigrationBackupDeps,
): string | undefined {
	const sidecarStatus = readMigrationBackupVerdictStatus(backupPath);
	if (sidecarStatus !== undefined) return sidecarStatus;
	const overridden = deps.readVerificationCheckpoint?.(backupPath);
	if (overridden !== undefined) return overridden;
	if (db?.prepare === undefined) return undefined;
	try {
		const row = db
			.prepare(`SELECT status FROM ${MIGRATION_CHECKPOINT_TABLE} WHERE checkpoint_key = ?`)
			.get(`${MIGRATION_VERIFY_CHECKPOINT_PREFIX}${basename(backupPath)}`);
		return typeof row?.status === "string" ? row.status : undefined;
	} catch {
		return undefined;
	}
}

function migrationBackupCursor(
	dbPath: string,
	backupPath: string,
): Pick<MigrationBackupCursor, "sourceSize" | "sourceMtimeMs" | "offset"> | undefined {
	try {
		const parsed = JSON.parse(readFileSync(`${backupPath}.cursor.json`, "utf8")) as Partial<MigrationBackupCursor>;
		if (
			parsed.sourcePath !== dbPath ||
			parsed.destination !== backupPath ||
			typeof parsed.sourceSize !== "number" ||
			!Number.isFinite(parsed.sourceSize) ||
			typeof parsed.sourceMtimeMs !== "number" ||
			!Number.isFinite(parsed.sourceMtimeMs) ||
			typeof parsed.offset !== "number" ||
			!Number.isInteger(parsed.offset) ||
			parsed.offset < 0 ||
			parsed.offset > parsed.sourceSize
		)
			return undefined;
		return { sourceSize: parsed.sourceSize, sourceMtimeMs: parsed.sourceMtimeMs, offset: parsed.offset };
	} catch {
		return undefined;
	}
}
function isCursorlessLegacyMigrationBackup(backupPath: string, cursor: unknown): boolean {
	return cursor === undefined && !existsSync(`${backupPath}.cursor.json`);
}
function pruneStaleMigrationBackups(
	dbPath: string,
	sourceSize: number,
	sourceMtimeMs: number,
	deps: MigrationBackupDeps,
	db?: MigrationBackupDb,
): void {
	for (const backup of migrationBackups(dbPath, deps)) {
		const backupPath = join(dirname(dbPath), backup.name);
		const cursor = migrationBackupCursor(dbPath, backupPath);
		if (isCursorlessLegacyMigrationBackup(backupPath, cursor)) {
			const legacyStatus = readMigrationBackupCheckpointStatus(backupPath, db, deps);
			if (legacyStatus !== MIGRATION_CHECKPOINT_COMPLETE_STATUS) {
				deps.log(`[db-accessor] Preserving unverified legacy rollback point: ${backup.name}`);
				continue;
			}
		}
		if (cursor === undefined || (cursor.sourceSize === sourceSize && cursor.sourceMtimeMs === sourceMtimeMs)) continue;
		const checkpointStatus = readMigrationBackupCheckpointStatus(backupPath, db, deps);
		if (checkpointStatus !== MIGRATION_CHECKPOINT_COMPLETE_STATUS) {
			deps.log(`[db-accessor] Preserving unverified rollback point: ${backup.name}`);
			continue;
		}
		try {
			deps.unlinkSync(backupPath);
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
			continue;
		}
		try {
			deps.unlinkSync(`${backupPath}.verdict.json`);
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
		}
		try {
			deps.unlinkSync(`${backupPath}.cursor.json`);
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
		}
		deps.log(`[db-accessor] Reclaimed stale migration backup: ${backup.name}`);
	}
}

function assertNoRetainedUnverifiedMigrationBackup(
	dbPath: string,
	sourceSize: number,
	sourceMtimeMs: number,
	deps: MigrationBackupDeps,
	db?: MigrationBackupDb,
): void {
	for (const backup of migrationBackups(dbPath, deps)) {
		const backupPath = join(dirname(dbPath), backup.name);
		const cursor = migrationBackupCursor(dbPath, backupPath);
		if (isCursorlessLegacyMigrationBackup(backupPath, cursor)) {
			const legacyStatus = readMigrationBackupCheckpointStatus(backupPath, db, deps);
			if (legacyStatus !== MIGRATION_CHECKPOINT_COMPLETE_STATUS) {
				throw new MigrationBackupAdmissionError(
					"retained-unverified-backup",
					`retained legacy rollback file ${backup.name} is unverified; restore or rename the retained file before retrying`,
				);
			}
		}
		if (cursor === undefined || (cursor.sourceSize === sourceSize && cursor.sourceMtimeMs === sourceMtimeMs)) continue;
		const checkpointStatus = readMigrationBackupCheckpointStatus(backupPath, db, deps);
		if (checkpointStatus === MIGRATION_CHECKPOINT_COMPLETE_STATUS) continue;
		throw new MigrationBackupAdmissionError(
			"retained-unverified-backup",
			`retained rollback file ${backup.name} is unverified; restore or rename the retained file before retrying`,
		);
	}
}
function shouldDeferPendingMigration(dbPath: string, db: MigrationBackupDb, deps: MigrationBackupDeps): boolean {
	if (!existsSync(dbPath) || !hasPendingMigrations(db as never)) return false;
	const source = deps.statSync(dbPath);
	let deferred = false;
	for (const backup of migrationBackups(dbPath, deps)) {
		const backupPath = join(dirname(dbPath), backup.name);
		const cursor = migrationBackupCursor(dbPath, backupPath);
		if (isCursorlessLegacyMigrationBackup(backupPath, cursor)) {
			const legacyStatus = readMigrationBackupCheckpointStatus(backupPath, db, deps);
			if (legacyStatus === MIGRATION_CHECKPOINT_COMPLETE_STATUS) continue;
			if (isTerminalMigrationBackupStatus(legacyStatus)) {
				throw new MigrationBackupAdmissionError(
					"retained-unverified-backup",
					`retained legacy rollback file ${backup.name} has terminal verification status ${legacyStatus}; operator repair is required`,
				);
			}
			deferred = true;
			continue;
		}
		if (cursor?.offset === 0 && (source.size ?? 0) > 0) {
			const status = readMigrationBackupCheckpointStatus(backupPath, db, deps);
			if (isTerminalMigrationBackupStatus(status)) {
				throw new MigrationBackupAdmissionError(
					"retained-unverified-backup",
					`retained rollback file ${backup.name} has terminal verification status ${status}; operator repair is required`,
				);
			}
			if (status !== MIGRATION_CHECKPOINT_COMPLETE_STATUS) deferred = true;
			continue;
		}
		if (cursor === undefined || (cursor.sourceSize === source.size && cursor.sourceMtimeMs === source.mtimeMs))
			continue;
		const status = readMigrationBackupCheckpointStatus(backupPath, db, deps);
		if (status === MIGRATION_CHECKPOINT_COMPLETE_STATUS) continue;
		if (isTerminalMigrationBackupStatus(status)) {
			throw new MigrationBackupAdmissionError(
				"retained-unverified-backup",
				`retained rollback file ${backup.name} has terminal verification status ${status}; operator repair is required`,
			);
		}
		deferred = true;
	}
	if (deferred) deps.log("[db-accessor] migration deferred pending prior-generation verification");
	return deferred;
}

function pruneMigrationBackups(
	dbPath: string,
	keep: number,
	deps: MigrationBackupDeps,
	keepName?: string,
	strict = false,
	db?: MigrationBackupDb,
	verifiedBackupPath?: string,
): void {
	const dir = dirname(dbPath);
	for (const old of migrationBackups(dbPath, deps)
		.filter((backup) => backup.name !== keepName)
		.slice(Math.max(0, keep))) {
		try {
			const backupPath = join(dir, old.name);
			const cursor = migrationBackupCursor(dbPath, backupPath);
			const legacyUnverified =
				isCursorlessLegacyMigrationBackup(backupPath, cursor) && backupPath !== verifiedBackupPath;
			if (
				(legacyUnverified || cursor !== undefined) &&
				backupPath !== verifiedBackupPath &&
				readMigrationBackupCheckpointStatus(backupPath, db, deps) !== MIGRATION_CHECKPOINT_COMPLETE_STATUS
			) {
				deps.log(
					`[db-accessor] Preserving ${legacyUnverified ? "unverified legacy " : "unverified "}rollback point: ${old.name}`,
				);
				continue;
			}
			try {
				deps.unlinkSync(backupPath);
			} catch (err) {
				if (!isMissingPathError(err)) throw err;
			}
			if (migrationBackups(dbPath, deps).some((backup) => backup.name === old.name)) {
				throw new Error(`Migration backup still exists after unlink: ${backupPath}`);
			}
			try {
				deps.unlinkSync(`${backupPath}.cursor.json`);
			} catch {}
			try {
				deps.unlinkSync(`${backupPath}.verdict.json`);
			} catch {}
			deps.log(`[db-accessor] Pruned old backup: ${old.name}`);
		} catch (error) {
			if (strict) throw error;
		}
	}
}

function availableBytes(path: string, deps: MigrationBackupDeps): number | null {
	if (!deps.statfsSync) return null;
	try {
		const stat = deps.statfsSync(path);
		if (!Number.isFinite(stat.bavail) || stat.bavail < 0) return null;
		if (!Number.isFinite(stat.bsize) || stat.bsize <= 0) return null;
		const available = stat.bavail * stat.bsize;
		return Number.isFinite(available) && available >= 0 ? available : null;
	} catch {
		return null;
	}
}

function fileSize(path: string, deps: MigrationBackupDeps): number | null {
	try {
		const size = deps.statSync(path).size;
		return typeof size === "number" && Number.isFinite(size) && size >= 0 ? size : null;
	} catch {
		return null;
	}
}

function isDbFullError(err: unknown): boolean {
	if (!(err instanceof Error)) return false;
	const code = "code" in err ? err.code : undefined;
	return (
		code === "ENOSPC" ||
		code === "SQLITE_FULL" ||
		err.message.includes("ENOSPC") ||
		err.message.includes("SQLITE_FULL") ||
		err.message.toLowerCase().includes("no space left on device") ||
		err.message.toLowerCase().includes("database or disk is full")
	);
}

function preflightMigrationBackupSpace(dbPath: string, deps: MigrationBackupDeps): DbSpaceMetrics | null {
	const dbBytes = fileSize(dbPath, deps);
	const freeBytes = availableBytes(dirname(dbPath), deps);
	if (dbBytes === null) return null;
	const metrics = {
		dbBytes,
		freeBytes,
		requiredBytes: dbBytes + MIGRATION_BACKUP_SPACE_MARGIN_BYTES,
	} satisfies DbSpaceMetrics;
	if (freeBytes === null) {
		(deps.warn ?? deps.log)(
			"[db-accessor] Migration backup free space is unknown; proceeding without the space preflight.",
		);
		return metrics;
	}
	if (freeBytes < metrics.requiredBytes) throw new DbSpacePreflightError("migration_backup", metrics);
	return metrics;
}

function migrationBackupSpaceError(
	dbPath: string,
	metrics: DbSpaceMetrics,
	deps: MigrationBackupDeps,
	err: unknown,
): DbSpacePreflightError {
	const freeBytes = availableBytes(dirname(dbPath), deps) ?? metrics.freeBytes;
	return new DbSpacePreflightError("migration_backup", { ...metrics, freeBytes }, err);
}
export function backupBeforeMigration(
	db: { exec(sql: string): unknown },
	dbPath: string,
	schemaVersion: number,
	deps: MigrationBackupDeps = migrationBackupDeps,
): string {
	const space = prepareMigrationBackup(db, dbPath, deps);
	const backupDest = migrationBackupDestination(dbPath, schemaVersion, deps);
	try {
		deps.copyFileSync(dbPath, backupDest);
	} catch (err) {
		cleanupPartialMigrationBackup(backupDest, deps);
		if (isDbFullError(err) && space !== null) {
			throw migrationBackupSpaceError(dbPath, space, deps, err);
		}
		throw migrationBackupError(backupDest, err);
	}
	finishMigrationBackup(dbPath, backupDest, deps);
	pruneMigrationBackups(dbPath, MAX_MIGRATION_BACKUPS, deps, undefined, false, db);
	return backupDest;
}

export async function backupBeforeMigrationAsync(
	db: { exec(sql: string): unknown },
	dbPath: string,
	schemaVersion: number,
	deps: MigrationBackupDeps = migrationBackupDeps,
	deadlineAt = Number.POSITIVE_INFINITY,
	onProgress?: (copiedBytes: number) => void,
): Promise<string> {
	if (deps !== migrationBackupDeps) {
		const space = prepareMigrationBackup(db, dbPath, deps);
		const backupDest = migrationBackupDestination(dbPath, schemaVersion, deps);
		try {
			deps.copyFileSync(dbPath, backupDest);
		} catch (err) {
			await cleanupPartialMigrationBackupAsync(backupDest, deps);
			if (isDbFullError(err) && space !== null) {
				throw migrationBackupSpaceError(dbPath, space, deps, err);
			}
			throw migrationBackupError(backupDest, err);
		}
		finishMigrationBackup(dbPath, backupDest, deps);
		pruneMigrationBackups(dbPath, MAX_MIGRATION_BACKUPS, deps, undefined, false, db);
		return backupDest;
	}
	return await streamedMigrationBackup(db, dbPath, schemaVersion, deadlineAt, onProgress);
}

async function streamedMigrationBackup(
	db: { exec(sql: string): unknown },
	dbPath: string,
	schemaVersion: number,
	deadlineAt: number,
	onProgress?: (copiedBytes: number) => void,
): Promise<string> {
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} catch {}
	const sourceStat = statSync(dbPath);
	const sourceSize = sourceStat.size;
	const sourceMtimeMs = sourceStat.mtimeMs;
	const sourceMode = sourceStat.mode & 0o7777;
	const resume = await readMigrationBackupCursor(dbPath, sourceSize, sourceMtimeMs);
	const backupDest = resume?.destination ?? migrationBackupDestination(dbPath, schemaVersion, migrationBackupDeps);
	const offset = resume?.offset ?? 0;
	onProgress?.(offset);
	if (resume === undefined) {
		try {
			prepareMigrationBackup(db, dbPath, migrationBackupDeps);
		} catch (error) {
			if (error instanceof DbSpacePreflightError) {
				throw new MigrationBackupAdmissionError("space", error.message, error);
			}
			throw error;
		}
		await probeMigrationBackupThroughput(dbPath, sourceSize, backupDest, sourceMode, 0, deadlineAt);
		await copyMigrationBackupChunks(
			dbPath,
			backupDest,
			sourceSize,
			sourceMtimeMs,
			sourceMode,
			offset,
			deadlineAt,
			undefined,
			onProgress,
		);
	} else {
		pruneStaleMigrationBackups(dbPath, sourceSize, sourceMtimeMs, migrationBackupDeps, db);
		preflightResumedMigrationBackupSpace(dbPath, sourceSize, offset, migrationBackupDeps);
		await probeMigrationBackupThroughput(dbPath, sourceSize, backupDest, sourceMode, offset, deadlineAt);
		await copyMigrationBackupChunks(
			dbPath,
			backupDest,
			sourceSize,
			sourceMtimeMs,
			sourceMode,
			offset,
			deadlineAt,
			undefined,
			onProgress,
		);
	}
	finishMigrationBackup(dbPath, backupDest, migrationBackupDeps);
	pruneMigrationBackups(dbPath, MAX_MIGRATION_BACKUPS, migrationBackupDeps, undefined, false, db);
	return backupDest;
}

async function readMigrationBackupCursor(
	dbPath: string,
	sourceSize: number,
	sourceMtimeMs: number,
): Promise<MigrationBackupCursor | undefined> {
	const dir = dirname(dbPath);
	const base = basename(dbPath);
	for (const name of readdirSync(dir).filter(
		(entry) =>
			entry.endsWith(".cursor.json") && isGeneratedMigrationBackupName(base, entry.slice(0, -".cursor.json".length)),
	)) {
		const cursorPath = join(dir, name);
		try {
			const parsed = JSON.parse(await readFileAsync(cursorPath, "utf8")) as Partial<MigrationBackupCursor>;
			const cursorMatchesSource =
				parsed.sourcePath === dbPath && parsed.sourceSize === sourceSize && parsed.sourceMtimeMs === sourceMtimeMs;
			const destination = typeof parsed.destination === "string" ? parsed.destination : undefined;
			const safeDestination =
				destination !== undefined &&
				destination === join(dir, basename(destination)) &&
				basename(destination).startsWith(`${base}.bak-v`);
			let destinationStat: ReturnType<typeof lstatSync> | undefined;
			let destinationExists = false;
			if (destination !== undefined) {
				try {
					destinationStat = lstatSync(destination);
					destinationExists = true;
				} catch (error) {
					if (!isMissingPathError(error)) throw error;
				}
			}
			const regularDestinationStat = destinationStat?.isFile() === true ? destinationStat : undefined;
			const destinationIsRegularFile = regularDestinationStat !== undefined;
			const destinationSize = regularDestinationStat?.size;
			const cursorOffsetValid =
				typeof parsed.offset === "number" &&
				Number.isInteger(parsed.offset) &&
				parsed.offset >= 0 &&
				parsed.offset <= sourceSize;
			const destinationSizeValid =
				destinationIsRegularFile &&
				destinationSize !== undefined &&
				cursorOffsetValid &&
				destinationSize >= parsed.offset;
			if (
				cursorMatchesSource &&
				safeDestination &&
				cursorOffsetValid &&
				destinationExists &&
				!destinationIsRegularFile
			) {
				try {
					unlinkSync(destination);
				} catch (error) {
					migrationBackupDeps.log(
						`[db-accessor] Ignored non-regular migration backup destination ${destination}: ${readErrorMessage(error)}`,
					);
				}
				try {
					unlinkSync(cursorPath);
				} catch (error) {
					if (!isMissingPathError(error)) throw error;
				}
			}
			if (!cursorMatchesSource || !safeDestination || !cursorOffsetValid || !destinationSizeValid) {
				if (
					cursorMatchesSource &&
					safeDestination &&
					cursorOffsetValid &&
					destinationIsRegularFile &&
					destinationSize !== undefined &&
					destinationSize < parsed.offset
				) {
					await rmAsync(destination, { force: true });
					await rmAsync(cursorPath, { force: true });
				}
				continue;
			}
			if (destinationSize > parsed.offset) truncateSync(destination, parsed.offset);
			return { ...parsed, destination } as MigrationBackupCursor;
		} catch {}
	}
	return undefined;
}

async function writeMigrationBackupCursor(cursor: MigrationBackupCursor): Promise<void> {
	const cursorPath = `${cursor.destination}.cursor.json`;
	const tempPath = `${cursorPath}.tmp-${process.pid}`;
	await writeFileAsync(tempPath, `${JSON.stringify(cursor)}\n`, "utf8");
	await renameAsync(tempPath, cursorPath);
}

async function probeMigrationBackupThroughput(
	dbPath: string,
	sourceSize: number,
	backupDest: string,
	sourceMode: number,
	resumeOffset = 0,
	deadlineAt: number,
): Promise<void> {
	if (sourceSize === 0 || resumeOffset >= sourceSize) return;
	if (Date.now() >= deadlineAt - MIGRATION_BACKUP_STARTUP_RESERVE_MS) {
		throw new MigrationBackupAdmissionError(
			"throughput",
			"migration backup throughput probe reached the owner deadline reserve",
		);
	}
	const probeDest = `${backupDest}.probe-${process.pid}`;
	let source: Awaited<ReturnType<typeof openAsync>> | undefined;
	let probe: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		source = await openAsync(dbPath, "r");
		probe = await openAsync(probeDest, "w", sourceMode);
		const buffer = Buffer.allocUnsafe(Math.min(MIGRATION_BACKUP_CHUNK_BYTES, sourceSize));
		const probeStartedAt = performance.now();
		const result = await source.read(buffer, 0, buffer.length, resumeOffset);
		let probeWritten = 0;
		while (probeWritten < result.bytesRead) {
			const written = await probe.write(buffer, probeWritten, result.bytesRead - probeWritten, probeWritten);
			if (written.bytesWritten === 0) {
				throw new Error("Migration backup throughput probe write stalled");
			}
			probeWritten += written.bytesWritten;
		}
		await probe.sync();
		const probeElapsedMs = Math.max(1, performance.now() - probeStartedAt);
		const bytesPerMs = result.bytesRead / probeElapsedMs;
		const remainingBytes = sourceSize - resumeOffset;
		const estimatedMs = Math.ceil(remainingBytes / bytesPerMs);
		const copyWindowMs = deadlineAt - Date.now() - MIGRATION_BACKUP_STARTUP_RESERVE_MS;
		if (!Number.isFinite(estimatedMs) || copyWindowMs <= 0 || estimatedMs > copyWindowMs) {
			throw new MigrationBackupAdmissionError(
				"throughput",
				`measured copy rate predicts ${estimatedMs}ms for the remaining ${remainingBytes} of ${sourceSize} bytes; copy window is ${copyWindowMs}ms after probe time and startup reserve`,
			);
		}
	} catch (error) {
		if (error instanceof MigrationBackupAdmissionError) throw error;
		if (isDbFullError(error)) {
			throw new MigrationBackupAdmissionError(
				"space",
				"throughput probe could not write its bounded scratch chunk",
				error,
			);
		}
		throw error;
	} finally {
		await source?.close();
		await probe?.close();
		try {
			await unlinkAsync(probeDest);
		} catch {}
	}
}

type MigrationBackupReadChunk = (
	buffer: Buffer,
	length: number,
	position: number,
) => Promise<{ readonly bytesRead: number }>;

export async function copyMigrationBackupChunks(
	dbPath: string,
	backupDest: string,
	sourceSize: number,
	sourceMtimeMs: number,
	sourceMode: number,
	offset: number,
	deadlineAt: number,
	readChunk?: MigrationBackupReadChunk,
	onProgress?: (copiedBytes: number) => void,
): Promise<void> {
	const source = await openAsync(dbPath, "r");
	let destination: Awaited<ReturnType<typeof openAsync>> | undefined;
	try {
		destination = await openAsync(backupDest, offset === 0 ? "w" : "r+", sourceMode);
		if (destination === undefined) throw new Error("Migration backup destination did not open");
		await destination.truncate(offset);
		if (offset === 0) {
			await writeMigrationBackupCursor({
				sourcePath: dbPath,
				sourceSize,
				sourceMtimeMs,
				destination: backupDest,
				offset: 0,
			});
		}
		const buffer = Buffer.allocUnsafe(Math.min(MIGRATION_BACKUP_CHUNK_BYTES, Math.max(1, sourceSize)));
		while (offset < sourceSize) {
			if (Date.now() >= deadlineAt - MIGRATION_BACKUP_STARTUP_RESERVE_MS) {
				throw new MigrationBackupAdmissionError(
					"throughput",
					`migration backup copy exceeded its budget at ${offset} of ${sourceSize} bytes; resume cursor retained`,
				);
			}
			const length = Math.min(buffer.length, sourceSize - offset);
			const result = await (readChunk === undefined
				? source.read(buffer, 0, length, offset)
				: readChunk(buffer, length, offset));
			if (result.bytesRead === 0) throw new Error(`Migration backup source ended at ${offset} of ${sourceSize} bytes`);
			let chunkOffset = 0;
			while (chunkOffset < result.bytesRead) {
				const written = await destination.write(
					buffer,
					chunkOffset,
					result.bytesRead - chunkOffset,
					offset + chunkOffset,
				);
				if (written.bytesWritten === 0)
					throw new Error(`Migration backup write stalled at ${offset + chunkOffset} of ${sourceSize} bytes`);
				chunkOffset += written.bytesWritten;
			}
			offset += result.bytesRead;
			await destination.sync();
			await writeMigrationBackupCursor({
				sourcePath: dbPath,
				sourceSize,
				sourceMtimeMs,
				destination: backupDest,
				offset,
			});
			onProgress?.(offset);
		}
		if (Date.now() >= deadlineAt - MIGRATION_BACKUP_STARTUP_RESERVE_MS) {
			throw new MigrationBackupAdmissionError(
				"throughput",
				`migration backup copy exhausted its deadline reserve at ${offset} of ${sourceSize} bytes; resume cursor retained`,
			);
		}
	} catch (error) {
		if (isDbFullError(error)) {
			throw new MigrationBackupAdmissionError("space", "database backup copy ran out of space after admission", error);
		}
		throw error;
	} finally {
		await source.close();
		await destination?.close();
	}
}

function sweepStaleMigrationBackupProbes(dbPath: string, deps: MigrationBackupDeps): void {
	const dir = dirname(dbPath);
	const base = basename(dbPath);
	let entries: string[];
	try {
		entries = deps.readdirSync(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		const isProbe = entry.includes(".probe-") || entry.includes(".space-probe-");
		const probeName = entry.includes(".space-probe-")
			? entry.slice(0, entry.indexOf(".space-probe-"))
			: entry.slice(0, entry.indexOf(".probe-"));
		if (
			!isGeneratedMigrationBackupName(base, probeName) ||
			!isProbe ||
			entry.endsWith(`.probe-${process.pid}`) ||
			entry.endsWith(`.space-probe-${process.pid}`)
		)
			continue;
		const path = join(dir, entry);
		try {
			deps.unlinkSync(path);
			deps.log(`[db-accessor] Reclaimed stale migration backup probe: ${entry}`);
		} catch {}
	}
}

function prepareMigrationBackup(
	db: MigrationBackupDb,
	dbPath: string,
	deps: MigrationBackupDeps,
): DbSpaceMetrics | null {
	try {
		db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	} catch {}

	try {
		const source = deps.statSync(dbPath);
		if (typeof source.size === "number" && Number.isFinite(source.size)) {
			assertNoRetainedUnverifiedMigrationBackup(dbPath, source.size, source.mtimeMs, deps, db);
			pruneStaleMigrationBackups(dbPath, source.size, source.mtimeMs, deps, db);
		}
	} catch (error) {
		if (error instanceof MigrationBackupAdmissionError) throw error;
	}
	sweepStaleMigrationBackupProbes(dbPath, deps);
	return preflightMigrationBackupSpace(dbPath, deps);
}
function preflightResumedMigrationBackupSpace(
	dbPath: string,
	sourceSize: number,
	offset: number,
	deps: MigrationBackupDeps,
): void {
	const remaining = sourceSize - offset;
	if (remaining <= 0) return;
	const freeBytes = availableBytes(dirname(dbPath), deps);
	const metrics = {
		dbBytes: sourceSize,
		freeBytes,
		requiredBytes: remaining + MIGRATION_BACKUP_SPACE_MARGIN_BYTES,
	} satisfies DbSpaceMetrics;
	if (freeBytes === null) {
		(deps.warn ?? deps.log)(
			"[db-accessor] Migration backup resume free space is unknown; proceeding without the space preflight.",
		);
		return;
	}
	if (freeBytes < metrics.requiredBytes) throw new DbSpacePreflightError("migration_backup", metrics);
}

function migrationBackupDestination(dbPath: string, schemaVersion: number, deps: MigrationBackupDeps): string {
	return `${dbPath}.bak-v${schemaVersion}-${deps.now()}`;
}

function cleanupPartialMigrationBackup(backupDest: string, deps: MigrationBackupDeps): void {
	try {
		deps.unlinkSync(backupDest);
	} catch {}
}

async function cleanupPartialMigrationBackupAsync(backupDest: string, deps: MigrationBackupDeps): Promise<void> {
	try {
		if (deps === migrationBackupDeps) await unlinkAsync(backupDest);
		else deps.unlinkSync(backupDest);
	} catch {}
}

function migrationBackupError(backupDest: string, err: unknown): Error {
	return new Error(
		`Failed to create pre-migration backup at ${backupDest}. ` +
			`Free disk space and retry; the database was not migrated. Cause: ${readErrorMessage(err)}`,
	);
}

function finishMigrationBackup(_dbPath: string, backupDest: string, deps: MigrationBackupDeps): void {
	deps.log(`[db-accessor] Pre-migration backup: ${backupDest}`);
}
export function hasPendingMigrationBackup(dbPath: string): boolean {
	return migrationBackups(dbPath, migrationBackupDeps).length > 0;
}
export function pendingMigrationBackupPath(dbPath: string): string | null {
	const pending = migrationBackups(dbPath, migrationBackupDeps)[0];
	return pending === undefined ? null : join(dirname(dbPath), pending.name);
}
export function pendingMigrationBackupSizeBytes(dbPath: string): number | null {
	const pending = migrationBackups(dbPath, migrationBackupDeps)[0];
	return pending?.size ?? null;
}
export function pruneMigrationBackupsAfterIntegrity(
	dbPath: string,
	deps: MigrationBackupDeps = migrationBackupDeps,
	verifiedBackupPath?: string,
): void {
	pruneMigrationBackups(dbPath, 0, deps, undefined, true, undefined, verifiedBackupPath);
	const dir = dirname(dbPath);
	const base = basename(dbPath);
	for (const name of deps
		.readdirSync(dir)
		.filter(
			(entry) =>
				entry.endsWith(".cursor.json") && isGeneratedMigrationBackupName(base, entry.slice(0, -".cursor.json".length)),
		)) {
		const backupName = name.slice(0, -".cursor.json".length);
		if (migrationBackups(dbPath, deps).some((backup) => backup.name === backupName)) continue;
		try {
			deps.unlinkSync(join(dir, name));
		} catch {}
	}
}
function migrationAuditHighWaterMark(writeConn: SqliteDatabase): number {
	try {
		const row = writeConn.prepare("SELECT MAX(id) AS maxId FROM schema_migrations_audit").get() as
			| { maxId?: unknown }
			| undefined;
		const maxId = Number(row?.maxId);
		return Number.isFinite(maxId) && maxId > 0 ? maxId : 0;
	} catch {
		return 0;
	}
}
function appliedMigrationVersions(writeConn: SqliteDatabase, auditHighWaterMark: number): Set<number> {
	try {
		const rows = writeConn
			.prepare("SELECT version FROM schema_migrations_audit WHERE id > ?")
			.all(auditHighWaterMark) as ReadonlyArray<{ version?: unknown }>;
		return new Set(rows.map((row) => Number(row.version)).filter((v) => Number.isFinite(v)));
	} catch {
		return new Set(MIGRATIONS.map((m) => m.version));
	}
}

function verifyMigrationArtifacts(writeConn: SqliteDatabase, auditHighWaterMark: number): void {
	const version = readCurrentSchemaVersion(writeConn);
	if (version !== LATEST_SCHEMA_VERSION) {
		throw new Error(
			`Migration artifact verification found schema version ${version}; expected ${LATEST_SCHEMA_VERSION}`,
		);
	}
	const missing: string[] = [];
	const appliedVersions = appliedMigrationVersions(writeConn, auditHighWaterMark);
	for (const migration of MIGRATIONS) {
		if (!appliedVersions.has(migration.version)) continue;
		for (const [type, names] of [
			["table", migration.artifacts?.tables],
			["index", migration.artifacts?.indexes],
		] as const) {
			for (const name of names ?? []) {
				const row = writeConn
					.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type = ? AND name = ? LIMIT 1")
					.get(type, name);
				if (!row) missing.push(`${type} ${name} (migration ${migration.version})`);
			}
		}
		for (const column of migration.artifacts?.columns ?? []) {
			const rows = writeConn.prepare(`PRAGMA table_info(${JSON.stringify(column.table)})`).all() as ReadonlyArray<{
				name?: unknown;
			}>;
			const tableExists = rows.length > 0;
			if (!tableExists && column.optional === true) continue;
			if (!rows.some((row) => row.name === column.column))
				missing.push(`column ${column.table}.${column.column} (migration ${migration.version})`);
		}
	}
	if (missing.length > 0) throw new Error(`Migration artifact verification failed: ${missing.join(", ")}`);
}
export function initDbAccessor(path: string, opts?: { readonly agentsDir?: string }): void {
	const writeConn = openDbAccessorConnection(path, opts);
	const deferMigrations = shouldDeferPendingMigration(path, toMigrationDb(writeConn) as never, migrationBackupDeps);
	if (deferMigrations) {
		writeConn.close();
		initDbAccessorReadOnly(path, vecExtPath ?? "", opts);
		return;
	}
	const migrationBackup = deferMigrations ? null : backupBeforePendingMigrations(writeConn, path);
	finishDbAccessorInit(writeConn, opts, migrationBackup, undefined, deferMigrations);
}

export interface DbAccessorInitializationResult {
	readonly pendingVecBackfill: boolean;
	readonly extensionPath?: string | null;
	readonly deferredMigrationVerification: boolean;
}

interface DbAccessorInitializationOptions {
	readonly agentsDir?: string;
	readonly deadlineAt?: number;
	readonly onMigrationProgress?: (progress: import("@signet/core").MigrationProgress) => void;
	readonly onMigrationsComplete?: () => number;
}

export async function initDbAccessorAsync(
	path: string,
	opts?: DbAccessorInitializationOptions,
): Promise<DbAccessorInitializationResult> {
	const writeConn = openDbAccessorConnection(path, opts);
	const deferMigrations = shouldDeferPendingMigration(path, toMigrationDb(writeConn) as never, migrationBackupDeps);
	if (deferMigrations) {
		writeConn.close();
		initDbAccessorReadOnly(path, vecExtPath ?? "", opts);
		return {
			pendingVecBackfill: false,
			extensionPath: vecExtPath ?? null,
			deferredMigrationVerification: true,
		};
	}
	const migrationBackup = deferMigrations
		? null
		: await backupBeforePendingMigrationsAsync(writeConn, path, opts?.deadlineAt, opts?.onMigrationProgress);
	return finishDbAccessorInit(
		writeConn,
		opts,
		migrationBackup,
		opts?.onMigrationProgress ? Number.POSITIVE_INFINITY : opts?.deadlineAt,
		false,
	);
}

function openDbAccessorConnection(path: string, opts?: { readonly agentsDir?: string }): SqliteDatabase {
	if (accessor) {
		throw new Error("DbAccessor already initialised");
	}

	const dir = dirname(path);
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}

	dbPath = path;

	configureCustomSqlite(opts?.agentsDir);

	const writeConn = ownSqliteStatements(new (getDatabaseConstructor())(path));
	configurePragmas(writeConn, path);
	loadVecExtension(writeConn);
	return writeConn;
}

function readCurrentSchemaVersion(writeConn: SqliteDatabase): number {
	const row = writeConn.prepare("SELECT MAX(version) as version FROM schema_migrations").get() as
		| { version: number }
		| undefined;
	return row && typeof row.version === "number" ? row.version : 0;
}

function backupBeforePendingMigrations(writeConn: SqliteDatabase, path: string): string | null {
	if (existsSync(path) && hasPendingMigrations(toMigrationDb(writeConn))) {
		return backupBeforeMigration(writeConn, path, readCurrentSchemaVersion(writeConn));
	}
	return null;
}

async function backupBeforePendingMigrationsAsync(
	writeConn: SqliteDatabase,
	path: string,
	deadlineAt?: number,
	onProgress?: (progress: import("@signet/core").MigrationProgress) => void,
): Promise<string | null> {
	if (existsSync(path) && hasPendingMigrations(toMigrationDb(writeConn))) {
		const schemaVersion = readCurrentSchemaVersion(writeConn);
		return await backupBeforeMigrationAsync(
			writeConn,
			path,
			schemaVersion,
			migrationBackupDeps,
			onProgress ? Number.POSITIVE_INFINITY : deadlineAt,
			onProgress
				? (copiedBytes) =>
						onProgress({
							version: Math.max(1, schemaVersion),
							name: "Pre-migration backup",
							phase: "running",
							completedOperations: copiedBytes,
						})
				: undefined,
		);
	}
	return null;
}

function finishDbAccessorInit(
	writeConn: SqliteDatabase,
	opts?: DbAccessorInitializationOptions,
	migrationBackup?: string | null,
	deadlineAt?: number,
	skipMigrations = false,
): DbAccessorInitializationResult {
	configureEvidencePurgeConnection(toMigrationDb(writeConn));
	const auditHighWaterMark = migrationAuditHighWaterMark(writeConn);
	if (!skipMigrations) {
		assertMigrationStartupBudget(deadlineAt, "migrations");
		runMigrations(toMigrationDb(writeConn), opts?.onMigrationProgress);
		deadlineAt = opts?.onMigrationsComplete?.() ?? deadlineAt;
	}
	if (!skipMigrations && migrationBackup !== null && migrationBackup !== undefined) {
		assertMigrationStartupBudget(deadlineAt, "migration artifact verification");
		verifyMigrationArtifacts(writeConn, auditHighWaterMark);
	}
	assertMigrationStartupBudget(deadlineAt, "vacuum conversion state");
	ensureVacuumConversionState(toMigrationDb(writeConn));
	assertMigrationStartupBudget(deadlineAt, "FTS setup");
	resetFtsIndexState();
	ensureFtsTable(writeConn, { deferBackfill: true });
	const ftsIntegrity = readMemoriesFtsIntegrity(toFtsSchemaQueryDb(writeConn));
	setFtsIndexIncomplete(ftsIntegrity === null || !memoriesFtsIntegrityIsComplete(ftsIntegrity));
	const configuredEmbedding = loadMemoryConfig(opts?.agentsDir ?? resolveSqliteAgentsDir()).embedding;
	const legacyVecSql = writeConn
		.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_embeddings' AND type = 'table'")
		.get() as { sql?: string } | undefined;
	const legacyDimensions = readVecEmbeddingDimensions(legacyVecSql?.sql);
	const embeddingIndexState = ensureEmbeddingIndexState(
		writeConn,
		legacyDimensions === null ? configuredEmbedding : { ...configuredEmbedding, dimensions: legacyDimensions },
	);
	if (vecExtPath) {
		assertMigrationStartupBudget(deadlineAt, "vector setup");
		const vecDimensions = embeddingIndexState.active.dimensions;
		try {
			ensureVecTable(writeConn, vecDimensions);
		} catch (err) {
			vecLoaded = false;
			vecLoadError = err instanceof Error ? err.message : String(err);
			console.warn("[db-accessor] vec0 unavailable after extension load:", vecLoadError);
		}
		if (vecLoaded) {
			const pendingVecBackfill = hasMissingVecEmbeddings(writeConn, vecDimensions);
			accessor = createAccessor(writeConn);
			return { pendingVecBackfill, extensionPath: vecExtPath ?? null, deferredMigrationVerification: false };
		}
	}

	accessor = createAccessor(writeConn);
	return { pendingVecBackfill: false, extensionPath: vecExtPath ?? null, deferredMigrationVerification: false };
}

export function initDbAccessorLite(dbPathParam: string, vecExtensionPath: string): void {
	if (accessor !== null) throw new Error("DbAccessor already initialised");

	dbPath = dbPathParam;
	vecExtPath = vecExtensionPath;

	const writeConn = ownSqliteStatements(new (getDatabaseConstructor())(dbPathParam));
	configurePragmas(writeConn, dbPathParam);

	if (vecExtensionPath) {
		try {
			if (typeof writeConn.loadExtension !== "function") throw new Error("SQLite loadExtension API unavailable");
			writeConn.loadExtension(vecExtensionPath);
			vecLoaded = true;
			vecLoadError = null;
		} catch (e) {
			vecLoaded = false;
			vecLoadError = e instanceof Error ? e.message : String(e);
		}
	} else {
		vecLoaded = false;
		vecLoadError = "no extension path provided";
	}

	accessor = createAccessor(writeConn);
}
export function initDbAccessorReadOnly(
	dbPathParam: string,
	vecExtensionPath: string,
	opts?: { readonly agentsDir?: string },
): void {
	if (accessor !== null) throw new Error("DbAccessor already initialised");

	dbPath = dbPathParam;
	vecExtPath = vecExtensionPath;
	configureCustomSqlite(opts?.agentsDir);
	const readConn = ownSqliteStatements(new (getDatabaseConstructor())(dbPathParam, { readonly: true }));
	loadVecExtension(readConn);
	accessor = createAccessor(readConn);
}
export function ensureFtsTable(db: SqliteDatabase, options: { readonly deferBackfill?: boolean } = {}): void {
	const sql = readMemoriesFtsSql(toFtsSchemaQueryDb(db));

	if (sql === null) {
		console.error("[db-accessor] memories_fts missing — recreating FTS5 table");
		if (options.deferBackfill === true) createMemoriesFts(db);
		else recreateMemoriesFts(db);
		return;
	}

	if (!memoriesFtsNeedsTokenizerRepair(sql)) {
		createMemoriesFts(db);
		if (options.deferBackfill !== true) refreshMemoriesFtsState(db);
		return;
	}

	console.error("[db-accessor] memories_fts tokenizer drift detected — recreating FTS5 table");
	if (options.deferBackfill === true) recreateMemoriesFtsSchema(db);
	else recreateMemoriesFts(db);
	if (options.deferBackfill !== true) refreshMemoriesFtsState(db);
}

export function readVecEmbeddingDimensions(sql: string | null | undefined): number | null {
	if (!sql) return null;
	const match = /\bembedding\s+FLOAT\s*\[\s*(\d+)\s*\]/i.exec(sql);
	if (!match) return null;
	const parsed = Number.parseInt(match[1], 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function vecEmbeddingsSchemaNeedsRepair(sql: string | null | undefined, expectedDimensions: number): boolean {
	if (!sql) return true;
	if (!/\bid\s+TEXT\b/i.test(sql)) return true;
	return readVecEmbeddingDimensions(sql) !== expectedDimensions;
}

function ensureVecEmbeddingsQuarantineTable(db: SqliteWriteSurface): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS vec_embeddings_quarantine (
			rowid TEXT PRIMARY KEY,
			dimensions INTEGER NOT NULL,
			reason TEXT NOT NULL,
			quarantinedAt TEXT NOT NULL
		)
	`);
}

function decodeBackfillVector(
	vector: unknown,
	expectedDimensions: number,
): { readonly vector: Float32Array } | { readonly reason: string } {
	if (vector === null || vector === undefined) return { reason: "embedding blob is NULL" };
	if (!(vector instanceof Uint8Array)) return { reason: "embedding blob is not a binary buffer" };
	const expectedBytes = expectedDimensions * Float32Array.BYTES_PER_ELEMENT;
	if (vector.byteLength !== expectedBytes) {
		return {
			reason: `embedding blob has ${vector.byteLength} bytes; expected ${expectedBytes} for ${expectedDimensions} dimensions`,
		};
	}
	try {
		const decoded = new Float32Array(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
		if (decoded.some((value) => !Number.isFinite(value))) {
			return { reason: "embedding vector contains a non-finite value" };
		}
		return { vector: decoded };
	} catch (error) {
		return { reason: `embedding blob could not be decoded: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function ensureVecTable(db: SqliteDatabase, expectedDimensions: number): void {
	const existing = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_embeddings' AND type = 'table'").get() as
		| { sql: string }
		| undefined;

	if (existing) {
		if (!vecEmbeddingsSchemaNeedsRepair(existing.sql, expectedDimensions)) {
			ensureVecEmbeddingsQuarantineTable(db);
			return;
		}
		if (/\bid\s+TEXT\b/i.test(existing.sql)) {
			console.warn(`[db-accessor] vec_embeddings schema drift detected; recreating with FLOAT[${expectedDimensions}]`);
		}
		db.exec("DROP TABLE vec_embeddings");
	}

	db.exec(`
		CREATE VIRTUAL TABLE vec_embeddings USING vec0(
			id TEXT PRIMARY KEY,
			embedding FLOAT[${expectedDimensions}] distance_metric=cosine
		);
	`);
	ensureVecEmbeddingsQuarantineTable(db);
}

function activeVecTables(db: SqliteWriteSurface): { readonly table: string; readonly idTable: string } {
	const table = activeVectorProjectionTable(db);
	try {
		const rowids = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(`${table}_rowids`);
		return { table, idTable: rowids ? `${table}_rowids` : table };
	} catch {
		return { table, idTable: table };
	}
}

function hasMissingVecEmbeddings(db: SqliteWriteSurface, expectedDimensions: number): boolean {
	try {
		const targetTable = activeVecTables(db).idTable;
		return Boolean(
			db
				.prepare(
					`SELECT 1 FROM embeddings e
					 LEFT JOIN ${targetTable} v ON v.id = e.id
					 LEFT JOIN vec_embeddings_quarantine q ON q.rowid = e.id
					 WHERE ${missingCompartmentVectorSql(db, targetTable, "e")} AND q.rowid IS NULL AND e.dimensions = ? LIMIT 1`,
				)
				.get(expectedDimensions),
		);
	} catch {
		return false;
	}
}

const VEC_EMBEDDING_BACKFILL_BATCH_SIZE = 10_000;
export const VEC_EMBEDDING_POST_READY_BUDGET_MS = 65_000;

let pendingVecBackfillDimensions: number | null = null;

function missingVecEmbeddingsRows(
	db: SqliteWriteSurface,
	expectedDimensions: number,
	lastId: string,
	limit: number,
): Array<{ id: string; vector: unknown }> {
	const targetTable = activeVecTables(db).idTable;
	return db
		.prepare(
			`SELECT e.id, e.vector FROM embeddings e
			 LEFT JOIN ${targetTable} v ON v.id = e.id
			 LEFT JOIN vec_embeddings_quarantine q ON q.rowid = e.id
			 WHERE ${missingCompartmentVectorSql(db, targetTable, "e")} AND q.rowid IS NULL AND e.dimensions = ? AND e.id > ?
			 ORDER BY e.id LIMIT ?`,
		)
		.all(expectedDimensions, lastId, limit) as Array<{ id: string; vector: unknown }>;
}

export interface VecBackfillOptions {
	readonly maxBatches?: number;
	readonly batchSize?: number;
	readonly afterId?: string;
	readonly budgetMs?: number;
	readonly log?: (message: string) => void;
	readonly warn?: (message: string) => void;
}

export function backfillVecEmbeddings(
	db: SqliteWriteSurface,
	expectedDimensions: number,
	deadlineAt?: number,
	options: VecBackfillOptions = {},
): { readonly lastId: string; readonly processed: number } {
	const startedAt = performance.now();
	const log = options.log ?? console.error;
	const warn = options.warn ?? console.warn;
	ensureVecEmbeddingsQuarantineTable(db);
	const batchSize = Math.max(
		1,
		Math.min(options.batchSize ?? VEC_EMBEDDING_BACKFILL_BATCH_SIZE, VEC_EMBEDDING_BACKFILL_BATCH_SIZE),
	);
	const vecTable = activeVecTables(db).table;

	const quarantine = db.prepare(
		"INSERT OR IGNORE INTO vec_embeddings_quarantine (rowid, dimensions, reason, quarantinedAt) VALUES (?, ?, ?, ?)",
	);
	let lastId = options.afterId ?? "";
	let migrated = 0;
	let totalRows = 0;
	let batches = 0;
	let deferred = false;
	let lastBatchSize = batchSize;
	let remainingRowsAtLeast = 0;
	let sliced = false;
	let processedTotal = 0;
	const stopForBudget = (error: unknown, remainingHint = 1): boolean => {
		if (!(error instanceof MigrationBackupAdmissionError) || error.reason !== "throughput") throw error;
		deferred = true;
		pendingVecBackfillDimensions = expectedDimensions;
		remainingRowsAtLeast = remainingHint;
		return true;
	};
	for (;;) {
		if (options.maxBatches !== undefined && batches >= options.maxBatches) {
			if (lastBatchSize < batchSize) break;
			deferred = true;
			pendingVecBackfillDimensions = expectedDimensions;
			remainingRowsAtLeast = 1;
			break;
		}
		try {
			assertMigrationStartupBudget(deadlineAt, "vector embedding backfill batch");
		} catch (error) {
			if (stopForBudget(error)) break;
			throw error;
		}
		const rows = missingVecEmbeddingsRows(db, expectedDimensions, lastId, batchSize);
		if (rows.length === 0) break;
		lastBatchSize = rows.length;
		batches++;
		totalRows += rows.length;
		let batchLastId = lastId;
		let processedRows = 0;
		try {
			db.exec("BEGIN");
			for (const [index, row] of rows.entries()) {
				if (processedRows > 0 && options.budgetMs !== undefined && performance.now() - startedAt >= options.budgetMs) {
					sliced = true;
					break;
				}
				if (index % 100 === 0) assertMigrationStartupBudget(deadlineAt, "vector embedding backfill");
				const decoded = decodeBackfillVector(row.vector, expectedDimensions);
				if ("reason" in decoded) {
					const reason = decoded.reason.slice(0, 1_000);
					const result = quarantine.run(row.id, expectedDimensions, reason, new Date().toISOString());
					if (result.changes > 0) {
						warn(`[db-accessor] Quarantined malformed embedding row ${row.id}: ${reason}`);
					}
				} else {
					syncEmbeddingCompartment(
						db,
						"embeddings",
						row.id,
						vecTable === "vec_embeddings_staging" ? "vec_embeddings_staging" : "vec_embeddings",
					);
					migrated++;
				}
				batchLastId = row.id;
				processedRows++;
			}
			db.exec("COMMIT");
			lastId = batchLastId;
			processedTotal += processedRows;
		} catch (e) {
			if (e instanceof MigrationBackupAdmissionError && e.reason === "throughput") {
				try {
					db.exec("COMMIT");
				} catch (commitError) {
					try {
						db.exec("ROLLBACK");
					} catch {}
					throw commitError;
				}
				lastId = batchLastId;
				processedTotal += processedRows;
				stopForBudget(e, Math.max(1, rows.length - processedRows));
				break;
			}
			try {
				db.exec("ROLLBACK");
			} catch {}
			throw e;
		}
		if (sliced) {
			deferred = true;
			pendingVecBackfillDimensions = expectedDimensions;
			remainingRowsAtLeast = Math.max(1, rows.length - processedRows);
			break;
		}
		if (rows.length < batchSize) break;
	}

	const result = { lastId, processed: processedTotal };
	if (sliced) return result;
	if (migrated > 0) {
		log(`[db-accessor] Backfilled ${migrated}/${totalRows} missing embeddings into ${vecTable}`);
	}
	if (deferred) {
		warn(
			`[db-accessor] Deferred vector embedding backfill after ${migrated} rows; remaining rows at least ${remainingRowsAtLeast} will be completed post-ready`,
		);
		return result;
	}

	try {
		assertMigrationStartupBudget(deadlineAt, "vector embedding cleanup");
	} catch (error) {
		if (stopForBudget(error, 0)) return result;
		throw error;
	}
	try {
		const orphanRow = db
			.prepare(
				`SELECT COUNT(*) AS n FROM ${vecTable} v
				 LEFT JOIN embeddings e ON e.id = v.id
				 WHERE e.id IS NULL`,
			)
			.get() as { n: number } | undefined;
		const orphanCount = orphanRow?.n ?? 0;
		if (orphanCount > 0) {
			db.prepare(`DELETE FROM ${vecTable} WHERE id NOT IN (SELECT id FROM embeddings)`).run();
			log(`[db-accessor] Cleaned ${orphanCount} orphaned ${vecTable} rows`);
		}
	} catch {}
	pendingVecBackfillDimensions = null;
	return result;
}

export function hasPendingVecBackfill(): boolean {
	return pendingVecBackfillDimensions !== null;
}

export function pendingVecBackfillDimensionsValue(): number | null {
	return pendingVecBackfillDimensions;
}

export function continuePendingVecBackfill(
	db: SqliteWriteSurface,
	deadlineAt = Date.now() + VEC_EMBEDDING_POST_READY_BUDGET_MS,
): void {
	const dimensions = pendingVecBackfillDimensions;
	if (dimensions === null) return;
	backfillVecEmbeddings(db, dimensions, deadlineAt);
}

const READ_POOL_SIZE = 4;
export const MAX_READ_CONNECTIONS = 16;
export const MAX_READ_WAITERS = 64;
export const DEFAULT_READ_WAIT_TIMEOUT_MS = 5_000;
export const MAX_WRITE_QUEUE = 64;

type WriteJob<T> = {
	readonly run: () => T;
	readonly queuedAt: number;
	readonly operation: string;
	readonly deadlineAt: number | null;
	readonly estimatedWorkUnits: number | null;
	readonly signal: AbortSignal | undefined;
	readonly onAbort: () => void;
	readonly transactional: boolean;
	cancellation: "pending" | "requested" | "started";
	readonly resolve: (value: T | PromiseLike<T>) => void;
	readonly reject: (reason?: unknown) => void;
};

type ReadWaiter = {
	readonly enqueuedAt: number;
	readonly operation: string;
	readonly timeoutMs: number;
	readonly signal: AbortSignal | undefined;
	readonly resolve: (lease: { readonly conn: SqliteDatabase; readonly waitMs: number }) => void;
	readonly reject: (reason?: unknown) => void;
	readonly onAbort: () => void;
	readonly timer: ReturnType<typeof setTimeout>;
};

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function createAccessor(rawWriteConn: SqliteDatabase): RuntimeDbAccessor {
	const owner = statementOwner(rawWriteConn);
	const writeConn = withFtsAdmissionWrites(rawWriteConn, owner);
	connectionStatementOwners.set(writeConn, owner);
	let closed = false;
	let writeDraining = false;
	let writeActive = false;
	let lastWriteDurationMs: number | null = null;
	let lastWriteQueueWaitMs: number | null = null;
	let writeRejected = 0;
	let writeCancelled = 0;
	let writeTimedOut = 0;
	const writeQueue: WriteJob<unknown>[] = [];
	const readPool: SqliteDatabase[] = [];
	const readInUse = new Set<SqliteDatabase>();
	const readWaiters: ReadWaiter[] = [];
	let lastReadWaitMs: number | null = null;
	let readRejected = 0;
	let readSyncRejected = 0;
	let readCancelled = 0;
	let readTimedOut = 0;

	function updateQueueTelemetry(): void {
		const oldestRead = readWaiters[0];
		const oldestWrite = writeQueue[0];
		setDbQueueTelemetry({
			readDepth: readWaiters.length,
			readMaxDepth: MAX_READ_WAITERS,
			readOldestAgeMs: oldestRead ? Math.max(0, performance.now() - oldestRead.enqueuedAt) : null,
			readActiveLeases: readInUse.size,
			writeDepth: writeQueue.length,
			writeMaxDepth: MAX_WRITE_QUEUE,
			writeOldestAgeMs: oldestWrite ? Math.max(0, performance.now() - oldestWrite.queuedAt) : null,
			writeActive,
		});
	}

	function openReadConnection(): SqliteDatabase {
		if (dbPath === null) throw new Error("DbAccessor not initialised");
		const conn = ownSqliteStatements(new (getDatabaseConstructor())(dbPath, { readonly: true }));
		conn.exec("PRAGMA busy_timeout = 5000");
		loadVecExtension(conn);
		readInUse.add(conn);
		updateQueueTelemetry();
		return conn;
	}

	function acquireReadSync(operation: string): SqliteDatabase {
		const pooled = readPool.pop();
		if (pooled) {
			readInUse.add(pooled);
			updateQueueTelemetry();
			return pooled;
		}
		if (readInUse.size >= MAX_READ_CONNECTIONS) {
			readRejected++;
			readSyncRejected++;
			recordDbOperation({
				owner: "read",
				operation,
				durationMs: 0,
				queueWaitMs: 0,
				queueDepth: readWaiters.length,
				queueAgeMs: readWaiters[0] ? performance.now() - readWaiters[0].enqueuedAt : null,
				estimatedWorkUnits: null,
				outcome: "rejected",
			});
			throw new DbReadAdmissionRejectedError(operation);
		}
		return openReadConnection();
	}

	function acquireRead(
		options: ReadAdmissionOptions = {},
	): Promise<{ readonly conn: SqliteDatabase; readonly waitMs: number }> {
		const operation = options.operation ?? "db.read";
		const timeoutMs =
			typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
				? options.timeoutMs
				: DEFAULT_READ_WAIT_TIMEOUT_MS;
		if (closed) return Promise.reject(new Error("DbAccessor is closed"));
		if (options.signal?.aborted) {
			readCancelled++;
			recordDbOperation({
				owner: "read",
				operation,
				durationMs: 0,
				queueWaitMs: 0,
				queueDepth: readWaiters.length,
				queueAgeMs: null,
				estimatedWorkUnits: null,
				outcome: "cancelled",
			});
			return Promise.reject(new DbReadAdmissionCancelledError());
		}
		const pooled = readPool.pop();
		if (pooled) {
			readInUse.add(pooled);
			updateQueueTelemetry();
			return Promise.resolve({ conn: pooled, waitMs: 0 });
		}
		if (readInUse.size < MAX_READ_CONNECTIONS) return Promise.resolve({ conn: openReadConnection(), waitMs: 0 });
		if (readWaiters.length >= MAX_READ_WAITERS) {
			readRejected++;
			recordDbOperation({
				owner: "read",
				operation,
				durationMs: 0,
				queueWaitMs: 0,
				queueDepth: readWaiters.length,
				queueAgeMs: readWaiters[0] ? performance.now() - readWaiters[0].enqueuedAt : null,
				estimatedWorkUnits: null,
				outcome: "rejected",
			});
			return Promise.reject(new DbReadQueueFullError());
		}

		return new Promise((resolve, reject) => {
			let settled = false;
			const enqueuedAt = performance.now();
			const waiter = {} as ReadWaiter;
			const rejectQueued = (error: Error, outcome: DbOperationOutcome): void => {
				if (settled) return;
				settled = true;
				const index = readWaiters.indexOf(waiter);
				if (index >= 0) readWaiters.splice(index, 1);
				if (outcome === "cancelled") readCancelled++;
				else readTimedOut++;
				const waitMs = Math.max(0, performance.now() - enqueuedAt);
				recordDbOperation({
					owner: "read",
					operation,
					durationMs: 0,
					queueWaitMs: waitMs,
					queueDepth: readWaiters.length,
					queueAgeMs: waitMs,
					estimatedWorkUnits: null,
					outcome,
				});
				clearTimeout(waiter.timer);
				options.signal?.removeEventListener("abort", waiter.onAbort);
				reject(error);
				updateQueueTelemetry();
			};
			const onAbort = (): void => rejectQueued(new DbReadAdmissionCancelledError(), "cancelled");
			const timer = setTimeout(() => rejectQueued(new DbReadAdmissionTimeoutError(timeoutMs), "timed_out"), timeoutMs);
			Object.assign(waiter, {
				enqueuedAt,
				operation,
				timeoutMs,
				signal: options.signal,
				resolve,
				reject,
				onAbort,
				timer,
			});
			readWaiters.push(waiter);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			updateQueueTelemetry();
		});
	}

	function releaseRead(conn: SqliteDatabase): void {
		releaseConnectionStatements(conn);
		readInUse.delete(conn);
		const waiter = readWaiters.shift();
		if (waiter) {
			clearTimeout(waiter.timer);
			waiter.signal?.removeEventListener("abort", waiter.onAbort);
			const waitMs = Math.max(0, performance.now() - waiter.enqueuedAt);
			lastReadWaitMs = waitMs;
			readInUse.add(conn);
			waiter.resolve({ conn, waitMs });
			updateQueueTelemetry();
			return;
		}
		if (readPool.length < READ_POOL_SIZE) readPool.push(conn);
		else conn.close(true);
		updateQueueTelemetry();
	}

	function runWriteOperation<T>(
		fn: () => T,
		meta: {
			readonly operation: string;
			readonly queuedAt?: number;
			readonly queueDepth?: number;
			readonly queueAgeMs?: number | null;
			readonly estimatedWorkUnits?: number | null;
		},
	): T {
		const startedAt = performance.now();
		let outcome: DbOperationOutcome = "completed";
		try {
			return fn();
		} catch (error) {
			outcome = "failed";
			throw error;
		} finally {
			releaseConnectionStatements(writeConn);
			lastWriteDurationMs = performance.now() - startedAt;
			lastWriteQueueWaitMs = meta.queuedAt === undefined ? 0 : Math.max(0, startedAt - meta.queuedAt);
			observeDbLatency(lastWriteDurationMs);
			recordDbOperation({
				owner: "write",
				operation: meta.operation,
				durationMs: lastWriteDurationMs,
				queueWaitMs: lastWriteQueueWaitMs,
				queueDepth: meta.queueDepth ?? writeQueue.length,
				queueAgeMs: meta.queueAgeMs ?? (meta.queuedAt === undefined ? null : lastWriteQueueWaitMs),
				estimatedWorkUnits: meta.estimatedWorkUnits ?? null,
				outcome,
			});
		}
	}

	type WriteOperationMeta = Parameters<typeof runWriteOperation>[1];

	function runWriteTx<T>(fn: (db: WriteDb) => T, meta: WriteOperationMeta = { operation: "db.write" }): T {
		assertDatabaseIntegrityWritesAllowed();
		return runWriteOperation(() => {
			writeConn.exec("BEGIN IMMEDIATE");
			try {
				const result = fn(writeConn);
				writeConn.exec("COMMIT");
				return result;
			} catch (err) {
				writeConn.exec("ROLLBACK");
				throw err;
			}
		}, meta);
	}

	function runCheckpointWal(): void {
		assertDatabaseIntegrityWritesAllowed();
		writeConn.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	}

	function runIncrementalVacuum(): number {
		assertDatabaseIntegrityWritesAllowed();
		writeConn.exec("PRAGMA incremental_vacuum");
		const row = writeConn.prepare("PRAGMA freelist_count").get() as { freelist_count?: number } | undefined;
		return typeof row?.freelist_count === "number" ? row.freelist_count : 0;
	}

	function runVacuumConversion(): boolean {
		assertDatabaseIntegrityWritesAllowed();
		return convertToIncrementalVacuum(toMigrationDb(writeConn), { dbPath: dbPath ?? undefined });
	}

	function enqueueWrite<T>(run: () => T, options: WriteAdmissionOptions = {}, transactional = true): Promise<T> {
		const operation = options.operation ?? "db.write";
		if (closed) return Promise.reject(new Error("DbAccessor is closed"));
		if (options.signal?.aborted) {
			writeCancelled++;
			recordDbOperation({
				owner: "write",
				operation,
				durationMs: 0,
				queueWaitMs: 0,
				queueDepth: writeQueue.length,
				queueAgeMs: null,
				estimatedWorkUnits: options.estimatedWorkUnits ?? null,
				outcome: "cancelled",
			});
			return Promise.reject(new DbWriteAdmissionCancelledError());
		}
		if (writeQueue.length >= MAX_WRITE_QUEUE) {
			writeRejected++;
			recordDbOperation({
				owner: "write",
				operation,
				durationMs: 0,
				queueWaitMs: 0,
				queueDepth: writeQueue.length,
				queueAgeMs: writeQueue[0] ? performance.now() - writeQueue[0].queuedAt : null,
				estimatedWorkUnits: options.estimatedWorkUnits ?? null,
				outcome: "rejected",
			});
			return Promise.reject(new DbWriteQueueFullError());
		}
		return new Promise<T>((resolve, reject) => {
			const queuedAt = performance.now();
			const job = {} as WriteJob<unknown>;
			const onAbort = (): void => {
				const index = writeQueue.indexOf(job);
				if (index < 0) {
					job.cancellation = "requested";
					return;
				}
				writeQueue.splice(index, 1);
				job.cancellation = "requested";
				writeCancelled++;
				const waitMs = Math.max(0, performance.now() - queuedAt);
				recordDbOperation({
					owner: "write",
					operation,
					durationMs: 0,
					queueWaitMs: waitMs,
					queueDepth: writeQueue.length,
					queueAgeMs: waitMs,
					estimatedWorkUnits: job.estimatedWorkUnits,
					outcome: "cancelled",
				});
				reject(new DbWriteAdmissionCancelledError());
				updateQueueTelemetry();
			};
			Object.assign(job, {
				run,
				queuedAt,
				operation,
				deadlineAt:
					typeof options.deadlineMs === "number" && Number.isFinite(options.deadlineMs) && options.deadlineMs > 0
						? queuedAt + options.deadlineMs
						: null,
				estimatedWorkUnits:
					typeof options.estimatedWorkUnits === "number" && Number.isFinite(options.estimatedWorkUnits)
						? Math.max(0, options.estimatedWorkUnits)
						: null,
				signal: options.signal,
				onAbort,
				transactional,
				cancellation: "pending",
				resolve: (value: T | PromiseLike<T>) => resolve(value),
				reject,
			});
			writeQueue.push(job);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			updateQueueTelemetry();
			drainWriteQueue();
		});
	}

	function drainWriteQueue(): void {
		if (writeDraining) return;
		writeDraining = true;
		const next = (): void => {
			const job = writeQueue.shift();
			if (!job) {
				writeDraining = false;
				updateQueueTelemetry();
				return;
			}
			job.signal?.removeEventListener("abort", job.onAbort);
			if (closed) {
				job.reject(new Error("DbAccessor is closed"));
				void yieldToEventLoop().then(next);
				return;
			}
			const now = performance.now();
			if (job.signal?.aborted) {
				job.cancellation = "requested";
				writeCancelled++;
				job.reject(new DbWriteAdmissionCancelledError());
				void yieldToEventLoop().then(next);
				return;
			}
			if (job.deadlineAt !== null && now >= job.deadlineAt) {
				writeTimedOut++;
				recordDbOperation({
					owner: "write",
					operation: job.operation,
					durationMs: 0,
					queueWaitMs: Math.max(0, now - job.queuedAt),
					queueDepth: writeQueue.length,
					queueAgeMs: Math.max(0, now - job.queuedAt),
					estimatedWorkUnits: job.estimatedWorkUnits,
					outcome: "timed_out",
				});
				job.reject(new DbWriteAdmissionTimeoutError());
				void yieldToEventLoop().then(next);
				return;
			}
			job.cancellation = "started";
			writeActive = true;
			updateQueueTelemetry();
			const busyRow = job.deadlineAt === null ? null : writeConn.prepare("PRAGMA busy_timeout").get();
			const busyTimeout =
				typeof busyRow === "object" && busyRow !== null && "timeout" in busyRow && typeof busyRow.timeout === "number"
					? busyRow.timeout
					: null;
			if (busyTimeout !== null && job.deadlineAt !== null) {
				writeConn.exec(`PRAGMA busy_timeout = ${Math.max(1, Math.min(busyTimeout, Math.ceil(job.deadlineAt - now)))}`);
			}
			try {
				job.resolve(
					job.transactional
						? runWriteTx(() => job.run(), {
								operation: job.operation,
								queuedAt: job.queuedAt,
								queueDepth: writeQueue.length,
								queueAgeMs: Math.max(0, now - job.queuedAt),
								estimatedWorkUnits: job.estimatedWorkUnits,
							})
						: runWriteOperation(job.run, {
								operation: job.operation,
								queuedAt: job.queuedAt,
								queueDepth: writeQueue.length,
								queueAgeMs: Math.max(0, now - job.queuedAt),
								estimatedWorkUnits: job.estimatedWorkUnits,
							}),
				);
			} catch (err) {
				job.reject(err);
			} finally {
				if (busyTimeout !== null) writeConn.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
				writeActive = false;
			}
			updateQueueTelemetry();
			if (writeQueue.length > 0) void yieldToEventLoop().then(next);
			else {
				writeDraining = false;
				updateQueueTelemetry();
			}
		};
		void yieldToEventLoop().then(next);
	}

	return {
		withWriteTx<T>(fn: (db: WriteDb) => T, siteToken?: SyncDbCallSiteToken): T {
			if (closed) throw new Error("DbAccessor is closed");
			const attribution = beginSyncDbCall("withWriteTx", Date.now(), siteToken);
			try {
				return runWriteTx(fn);
			} finally {
				endSyncDbCall(attribution);
			}
		},

		withWriteTxAsync<T>(fn: (db: WriteDb) => T, options?: WriteAdmissionOptions): Promise<T> {
			return enqueueWrite(() => {
				const attribution = beginSyncDbCall("withWriteTxAsync", Date.now(), options?.siteToken);
				try {
					return fn(writeConn);
				} finally {
					endSyncDbCall(attribution);
				}
			}, options);
		},

		withWriteDbAsync<T>(fn: (db: WriteDb) => T, options?: WriteAdmissionOptions): Promise<T> {
			return enqueueWrite(
				() => {
					const attribution = beginSyncDbCall("withWriteDbAsync", Date.now(), options?.siteToken);
					try {
						assertDatabaseIntegrityWritesAllowed();
						return fn(writeConn);
					} finally {
						endSyncDbCall(attribution);
					}
				},
				options,
				false,
			);
		},

		checkpointWalAsync(options?: WriteAdmissionOptions): Promise<void> {
			return enqueueWrite(
				() => {
					const attribution = beginSyncDbCall("checkpointWalAsync", Date.now(), options?.siteToken);
					try {
						return runCheckpointWal();
					} finally {
						endSyncDbCall(attribution);
					}
				},
				{ ...options, operation: options?.operation ?? "db.checkpoint_wal" },
				false,
			);
		},

		incrementalVacuumAsync(options?: WriteAdmissionOptions): Promise<number> {
			return enqueueWrite(
				() => {
					const attribution = beginSyncDbCall("incrementalVacuumAsync", Date.now(), options?.siteToken);
					try {
						return runIncrementalVacuum();
					} finally {
						endSyncDbCall(attribution);
					}
				},
				{ ...options, operation: options?.operation ?? "db.incremental_vacuum" },
				false,
			);
		},

		vacuumConversionAsync(options?: WriteAdmissionOptions): Promise<boolean> {
			return enqueueWrite(
				() => {
					const attribution = beginSyncDbCall("vacuumConversionAsync", Date.now(), options?.siteToken);
					try {
						return runVacuumConversion();
					} finally {
						endSyncDbCall(attribution);
					}
				},
				{ ...options, operation: options?.operation ?? "db.vacuum_conversion" },
				false,
			);
		},

		checkpointWal(): void {
			if (closed) throw new Error("DbAccessor is closed");
			runWriteOperation(runCheckpointWal, { operation: "db.checkpoint_wal" });
		},

		incrementalVacuum(): number {
			if (closed) throw new Error("DbAccessor is closed");
			return runWriteOperation(runIncrementalVacuum, { operation: "db.incremental_vacuum" });
		},

		vacuumConversion(): boolean {
			if (closed) throw new Error("DbAccessor is closed");
			return runWriteOperation(runVacuumConversion, { operation: "db.vacuum_conversion" });
		},

		getWritePressure(): WritePressure {
			const oldest = writeQueue[0];
			return {
				queued: writeQueue.length,
				maxQueue: MAX_WRITE_QUEUE,
				oldestWaitMs: oldest ? Math.max(0, performance.now() - oldest.queuedAt) : null,
				lastDurationMs: lastWriteDurationMs,
				active: writeActive,
				oldestOperation: oldest?.operation ?? null,
				rejected: writeRejected,
				cancelled: writeCancelled,
				timedOut: writeTimedOut,
				lastQueueWaitMs: lastWriteQueueWaitMs,
			};
		},

		getReadPressure(): ReadPressure {
			const oldest = readWaiters[0];
			return {
				activeLeases: readInUse.size,
				maxConnections: MAX_READ_CONNECTIONS,
				queued: readWaiters.length,
				maxQueue: MAX_READ_WAITERS,
				oldestWaitMs: oldest ? Math.max(0, performance.now() - oldest.enqueuedAt) : null,
				lastWaitMs: lastReadWaitMs,
				rejected: readRejected,
				syncRejected: readSyncRejected,
				cancelled: readCancelled,
				timedOut: readTimedOut,
			};
		},

		getDbRuntimePressure(): DbRuntimePressure {
			updateQueueTelemetry();
			const self = this as unknown as { getWritePressure: () => WritePressure; getReadPressure: () => ReadPressure };
			return { writer: self.getWritePressure(), reader: self.getReadPressure(), runtime: getDbRuntimeMetrics() };
		},

		withReadDb<T>(fn: (db: ReadDb) => T, siteToken?: SyncDbCallSiteToken): T {
			if (closed) throw new Error("DbAccessor is closed");
			const attribution = beginSyncDbCall("withReadDb", Date.now(), siteToken);
			const startedAt = performance.now();
			let conn: SqliteDatabase | null = null;
			let outcome: DbOperationOutcome = "completed";
			try {
				conn = acquireReadSync("db.read.sync");
				return fn(conn);
			} catch (error) {
				outcome = "failed";
				throw error;
			} finally {
				endSyncDbCall(attribution);
				if (conn !== null) releaseRead(conn);
				const durationMs = performance.now() - startedAt;
				observeDbLatency(durationMs);
				recordDbOperation({
					owner: "read",
					operation: "db.read.sync",
					durationMs,
					queueWaitMs: 0,
					queueDepth: readWaiters.length,
					queueAgeMs: null,
					estimatedWorkUnits: null,
					outcome,
				});
			}
		},

		async withReadDbAsync<T>(fn: (db: ReadDb) => T | Promise<T>, options?: ReadAdmissionOptions): Promise<T> {
			if (closed) throw new Error("DbAccessor is closed");
			const startedAt = performance.now();
			const lease = await acquireRead(options);
			let outcome: DbOperationOutcome = "completed";
			let result: T | Promise<T>;
			try {
				const attribution = beginSyncDbCall("withReadDbAsync", Date.now(), options?.siteToken);
				try {
					result = fn(lease.conn);
				} finally {
					endSyncDbCall(attribution);
				}
			} catch (error) {
				outcome = "failed";
				releaseRead(lease.conn);
				const durationMs = performance.now() - startedAt;
				lastReadWaitMs = lease.waitMs;
				observeDbLatency(durationMs);
				recordDbOperation({
					owner: "read",
					operation: options?.operation ?? "db.read",
					durationMs,
					queueWaitMs: lease.waitMs,
					queueDepth: readWaiters.length,
					queueAgeMs: lease.waitMs,
					estimatedWorkUnits: null,
					outcome,
				});
				throw error;
			}
			releaseRead(lease.conn);
			try {
				return await result;
			} catch (error) {
				outcome = "failed";
				throw error;
			} finally {
				const durationMs = performance.now() - startedAt;
				lastReadWaitMs = lease.waitMs;
				observeDbLatency(durationMs);
				recordDbOperation({
					owner: "read",
					operation: options?.operation ?? "db.read",
					durationMs,
					queueWaitMs: lease.waitMs,
					queueDepth: readWaiters.length,
					queueAgeMs: lease.waitMs,
					estimatedWorkUnits: null,
					outcome,
				});
			}
		},

		close(): void {
			if (closed) return;
			closed = true;
			writeConn.close(true);
			for (const conn of readPool) conn.close(true);
			for (const conn of readInUse) conn.close(true);
			for (const waiter of readWaiters) {
				clearTimeout(waiter.timer);
				waiter.signal?.removeEventListener("abort", waiter.onAbort);
				waiter.reject(new Error("DbAccessor is closed"));
			}
			readWaiters.length = 0;
			readPool.length = 0;
			readInUse.clear();
			updateQueueTelemetry();
		},
	};
}

export async function runWriteTxAsync<T>(
	accessor: DbAccessor,
	fn: (db: WriteDb) => T,
	options?: WriteAdmissionOptions,
): Promise<T> {
	const siteToken = options?.siteToken ?? captureSyncDbCallSiteToken();
	// DYNAMIC_SITE_TOKEN: this helper captures its actual caller before queueing.
	return await accessor.withWriteTxAsync(fn, siteToken === undefined ? options : { ...options, siteToken });
}
export function getDbAccessor(): DbAccessor {
	if (!accessor) {
		throw new Error("DbAccessor not initialised — call initDbAccessor() first");
	}
	return accessor;
}

export function hasDbAccessor(): boolean {
	return accessor !== null;
}
export function getDbAccessorPath(): string {
	if (dbPath === null) throw new Error("DbAccessor not initialised — call initDbAccessor() first");
	return dbPath;
}
export async function closeDbAccessor(): Promise<void> {
	databaseIntegrityWritesBlocked = false;
	pendingVecBackfillDimensions = null;
	const closingDbPath = dbPath;
	if (accessor) {
		accessor.close();
		accessor = null;
		dbPath = null;
	}
	sqliteChoice = null;
	sqliteAttempt = null;
	sqliteWarning = null;
	vecLoaded = false;
	vecLoadError = null;
	vecExtPath = undefined;
	resetDbObservability();
	await closeDbAccessorParticipants(closingDbPath ?? undefined);
}
