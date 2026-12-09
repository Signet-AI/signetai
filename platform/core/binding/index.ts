import { pack, unpack } from "msgpackr";
import { invoke, native, type InputValue, type NativeHandle, type NativeStatement, type RunResult } from "./native.ts";
export { SQLiteError } from "./native.ts";
export type { RunResult } from "./native.ts";

export interface OpenOptions {
    readonly networkFilesystem: boolean;
    readonly readonly?: boolean;
    readonly repair?: boolean;
    readonly targetVersion?: number;
    readonly now?: string;
    readonly lock?: "file" | "external";
    readonly strict?: boolean;
    readonly safeIntegers?: boolean;
    readonly create?: boolean;
}
export interface MigrateResult {
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly applied: readonly number[];
}
export interface Status {
    readonly schemaVersion: number;
    readonly latestVersion: number;
    readonly epoch: number;
    readonly sqliteVersion: string;
}
export const LATEST_SCHEMA_VERSION = native.latestSchemaVersion();

function decode<T>(bytes: Uint8Array): T {
    const response: { readonly ok: T; readonly error?: { readonly code: string; readonly message: string } } = unpack(bytes);
    if (response.error !== undefined) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.ok;
}

export class CoreHandle {
    private readonly native: NativeHandle;
    private readonly sql: Connection;
    constructor(path: string, options: OpenOptions) {
        const { strict, safeIntegers, create, ...storage } = options;
        if (create === false && path !== ":memory:") {
            const { existsSync } = require("node:fs");
            if (!existsSync(path)) throw new Error(`Database does not exist: ${path}`);
        }
        this.native = invoke(() => new native.NativeHandle(pack({ path, options: { ...storage, now: storage.now ?? new Date().toISOString() } })));
        this.sql = new Connection(this.native, path, strict ?? false, safeIntegers ?? false);
    }
    get epoch(): number { return invoke(() => this.native.epoch); }
    connection(): Connection { return this.sql; }
    call<T>(op: string, payload: unknown, requestId?: string): T {
        return decode(invoke(() => this.native.call(pack({ op, payload, ...(requestId === undefined ? {} : { requestId }) }))));
    }
    migration(): MigrateResult { return decode(invoke(() => this.native.migration())); }
    close(): void { this.sql.close(); }
}

export function open(path: string, options: OpenOptions): CoreHandle { return new CoreHandle(path, options); }
export function openConnection(path: string, options: OpenOptions): Connection { return open(path, options).connection(); }
export function migrate(path: string, options: OpenOptions): MigrateResult {
    const handle = open(path, options);
    try { return handle.migration(); } finally { handle.close(); }
}

type Row = Record<string, null | number | bigint | string | Uint8Array>;
function isValue(value: unknown): value is InputValue {
    return value === null || typeof value === "number" || typeof value === "string" || typeof value === "bigint" ||
        typeof value === "boolean" || value instanceof Uint8Array;
}

export class Statement {
    readonly columnNames: readonly string[];
    readonly paramsCount: number;
    readonly readonly: boolean;
    private readonly parameters: readonly (string | null)[];
    private readonly native: NativeStatement;
    private readonly strict: boolean;
    private bound: readonly InputValue[];
    private safe: boolean;
    isFinalized = false;
    constructor(statement: NativeStatement, strict: boolean, safe: boolean) {
        this.native = statement;
        this.strict = strict;
        this.safe = safe;
        const metadata = statement.metadata();
        this.parameters = metadata.parameters;
        this.paramsCount = this.parameters.length;
        this.columnNames = metadata.columns;
        this.readonly = metadata.readonly;
        this.bound = Array.from({ length: this.paramsCount }, () => null);
    }
    private args(args: readonly unknown[]): readonly InputValue[] {
        if (args.length === 0) return this.bound;
        const first = args[0];
        let values: readonly unknown[] = args;
        if (args.length === 1 && Array.isArray(first)) values = first;
        else if (args.length === 1 && typeof first === "object" && first !== null && !(first instanceof Uint8Array)) {
            values = this.parameters.map((parameter) => {
                if (parameter === null) return null;
                const key = parameter in first ? parameter : this.strict ? parameter.slice(1) : parameter;
                if (!(key in first)) {
                    if (this.strict) throw new Error(`Missing parameter ${parameter}`);
                    return null;
                }
                return Reflect.get(first, key);
            });
        }
        if (values.length > this.paramsCount) throw new Error("Too many parameter values were provided");
        if (this.strict && values.length !== this.paramsCount) throw new Error("Not enough parameter values were provided");
        this.bound = Array.from({ length: this.paramsCount }, (_, index) => {
            const value = values[index] ?? null;
            if (!isValue(value)) throw new TypeError("SQLite parameter must be a number, string, bigint, boolean, null, or Uint8Array");
            return value;
        });
        return this.bound;
    }
    bind(...args: readonly unknown[]): this { this.args(args); return this; }
    safeIntegers(enabled = true): this { this.safe = enabled; return this; }
    run(...args: readonly unknown[]): RunResult { return invoke(() => this.native.run(this.args(args), this.safe)); }
    all<T = Row>(...args: readonly unknown[]): T[] { return invoke(() => this.native.rows<T>(this.args(args), this.safe, false, false)); }
    get<T = Row>(...args: readonly unknown[]): T | null { return invoke(() => this.native.rows<T>(this.args(args), this.safe, true, false)[0] ?? null); }
    values<T = Row[keyof Row][]>(...args: readonly unknown[]): T[] { return invoke(() => this.native.rows<T>(this.args(args), this.safe, false, true)); }
    *iterate<T = Row>(...args: readonly unknown[]): IterableIterator<T> { yield* this.all<T>(...args); }
    finalize(): void { invoke(() => this.native.finalize()); this.isFinalized = true; }
}

interface Transaction<A extends readonly unknown[], R> {
    (...args: A): R;
    readonly deferred: (...args: A) => R;
    readonly immediate: (...args: A) => R;
    readonly exclusive: (...args: A) => R;
}

export class Connection {
    readonly filename: string;
    private readonly native: NativeHandle;
    private readonly strict: boolean;
    private readonly safe: boolean;
    private readonly cache = new Map<string, Statement>();
    private savepoint = 0;
    constructor(native: NativeHandle, filename: string, strict: boolean, safe: boolean) {
        this.native = native; this.filename = filename; this.strict = strict; this.safe = safe;
    }
    get inTransaction(): boolean { return invoke(() => this.native.inTransaction); }
    exec(sql: string): void { invoke(() => this.native.exec(sql)); }
    run(sql: string, ...args: readonly unknown[]): RunResult { return this.query(sql).run(...args); }
    prepare(sql: string, ...args: readonly unknown[]): Statement {
        const statement = new Statement(invoke(() => this.native.prepare(sql)), this.strict, this.safe);
        if (args.length > 0) statement.bind(...args);
        return statement;
    }
    query(sql: string): Statement {
        const existing = this.cache.get(sql);
        if (existing !== undefined && !existing.isFinalized) return existing;
        const statement = this.prepare(sql);
        this.cache.set(sql, statement);
        if (this.cache.size > 256) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
        }
        return statement;
    }
    pragma(sql: string): Row[] { return this.query(`PRAGMA ${sql}`).all(); }
    transaction<A extends readonly unknown[], R>(operation: (...args: A) => R): Transaction<A, R> {
        const execute = (mode: string, args: A): R => {
            const nested = this.inTransaction;
            const savepoint = `signet_transaction_${++this.savepoint}`;
            this.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`);
            try {
                const result = operation(...args);
                if (result instanceof Promise) throw new TypeError("SQLite transactions must be synchronous");
                this.exec(nested ? `RELEASE ${savepoint}` : "COMMIT");
                return result;
            } catch (error) {
                if (this.inTransaction) this.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
                throw error;
            }
        };
        return Object.assign((...args: A) => execute("DEFERRED", args), {
            deferred: (...args: A) => execute("DEFERRED", args),
            immediate: (...args: A) => execute("IMMEDIATE", args),
            exclusive: (...args: A) => execute("EXCLUSIVE", args),
        });
    }
    close(_throwOnError?: boolean): void { invoke(() => this.native.close()); this.cache.clear(); }
}
