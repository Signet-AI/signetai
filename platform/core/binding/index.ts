import type { MigrationVerifierResult, MigrateResult, OwnerAdmission } from "./generated/index.ts";
export type * from "./generated/index.ts";
import { ClassifiedDestinationError } from "./write-principal.ts";
import { pack } from "msgpackr/pack";

export { openRelativeDescriptor } from "./native.ts";
import { Unpackr, unpack } from "msgpackr/unpack";
import {
	invoke,
	native,
	type InputValue,
	type NativeHandle,
	type NativeStatement,
	type RunResult,
	SQLiteError,
} from "./native.ts";
export { MemoryStore } from "./offline-store.ts";
export * from "./constants.ts";
export * from "./maintenance.ts";
export * from "./isolation.ts";
export interface MigrationDb {
	exec(sql: string): void;
	prepare(sql: string): {
		run(...args: unknown[]): void;
		get(...args: unknown[]): Record<string, unknown> | null | undefined;
		all(...args: unknown[]): Record<string, unknown>[];
		finalize?: () => void;
	};
}
export * from "./compartments.ts";
export * from "./classifications.ts";
export * from "./read-scope.ts";
export * from "./fts.ts";
export * from "./evidence.ts";
export * from "./write-principal.ts";
export { SQLiteError } from "./native.ts";
export * from "./startup-lock.ts";
export type { RunResult } from "./native.ts";
export { detectSchema, ensureUnifiedSchema, initializeDatabaseSchema } from "./schema.ts";
export type { SchemaInfo, SchemaType, MigrationResult } from "./schema.ts";

export interface OpenOptions {
	readonly networkFilesystem: boolean;
	readonly readonly?: boolean;
	readonly repair?: boolean;
	readonly repairWrite?: boolean;
	readonly requireWorkspaceLock?: boolean;
	readonly deferMigrations?: boolean;
	readonly targetVersion?: number;
	readonly now: string;
	readonly lock?: "file" | "external";
	readonly joinEpoch?: number;
	readonly maintenance?: boolean;
	readonly bindToParent?: number;
	readonly retirementPath?: string;
	readonly strict?: boolean;
	readonly safeIntegers?: boolean;
	readonly create?: boolean;
	readonly resourceIdleMs?: number;
}
export interface MigrationProgress {
	readonly version: number;
	readonly name: string;
	readonly completedOperations: number;
	readonly maxQueryRows?: number;
	readonly phase: "running" | "complete";
}
export interface Status {
	readonly schemaVersion: number;
	readonly latestVersion: number;
	readonly epoch: number;
	readonly sqliteVersion: string;
	readonly sqliteVecVersion: string;
}
export interface Migration {
	readonly version: number;
	readonly name: string;
	readonly artifacts?: {
		readonly tables?: readonly string[];
		readonly indexes?: readonly string[];
		readonly columns?: readonly { readonly table: string; readonly column: string; readonly optional?: boolean }[];
	};
}
export function detectSchemaType(columns: readonly string[]): import("./schema.ts").SchemaType {
	return decode(native.detectSchemaType(columns));
}
export const LATEST_SCHEMA_VERSION = native.latestSchemaVersion();
export function ownerOrphaned(): boolean {
	return native.ownerOrphaned();
}
export const MAINTENANCE_CAPS: import("./generated/index.ts").MaintenanceCaps = pure("maintenance.caps", {});
export const MIGRATIONS: readonly Migration[] = decode(native.migrationCatalog());
export function runMigrations(connection: Connection, progress?: (event: MigrationProgress) => void): void {
	connection.migrate({ now: new Date().toISOString() }, progress);
}
export function hasPendingMigrations(connection: Connection): boolean {
	return connection.hasPendingMigrations();
}

function wellFormed(text: string): string {
	return text.replace(/[\ud800-\udfff]/gu, "\ufffd");
}

function wirePayload(value: unknown, encodeText = wellFormed, exactQuotes = false): unknown {
	if (typeof value === "string") return encodeText(value);
	if (typeof value === "number")
		return Number.isSafeInteger(value) && (value > 0xffff_ffff || value < -0x8000_0000) ? BigInt(value) : value;
	if (typeof value !== "object" || value === null || ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
		return value;
	if (Array.isArray(value)) return value.map((item) => wirePayload(item, encodeText, exactQuotes));
	const wired: Record<string, unknown> = {};
	const support = exactQuotes && (Object.hasOwn(value, "source_ref") || Object.hasOwn(value, "sourceRef"));
	for (const key of Object.keys(value)) {
		const item: unknown = Reflect.get(value, key);
		if (item === undefined) continue;
		const name = encodeText(key);
		const entry =
			support && key === "quote" && typeof item === "string" && wellFormed(item) !== item
				? { escaped: JSON.stringify(item) }
				: wirePayload(item, encodeText, exactQuotes);
		if (name === "__proto__")
			Object.defineProperty(wired, name, { value: entry, enumerable: true, writable: true, configurable: true });
		else wired[name] = entry;
	}
	return wired;
}

function wireRequestPayload(op: string, payload: unknown): unknown {
	const parent =
		op === "domain.parent" && typeof payload === "object" && payload !== null && "operation" in payload
			? payload.operation
			: null;
	const exactQuotes =
		op === "head.commit" ||
		op === "head.inputProblem" ||
		(typeof parent === "object" && parent !== null && "op" in parent && parent.op === "head.finalizeDreaming");
	return wirePayload(payload, wellFormed, exactQuotes);
}

function restoreHeadQuotes(value: unknown): void {
	if (
		typeof value !== "object" ||
		value === null ||
		!("committedEntries" in value) ||
		!Array.isArray(value.committedEntries)
	)
		return;
	const entries: readonly unknown[] = value.committedEntries;
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || !("support" in entry) || !Array.isArray(entry.support)) continue;
		const support: readonly unknown[] = entry.support;
		for (const item of support) {
			if (typeof item !== "object" || item === null) continue;
			const quote: unknown = Reflect.get(item, "quote");
			if (typeof quote === "object" && quote !== null && "escaped" in quote && typeof quote.escaped === "string") {
				Reflect.set(item, "quote", JSON.parse(quote.escaped));
			}
		}
	}
}

const utf16Escape = "\u{10ffff}";
function pointerWirePayload(payload: unknown): { payload: unknown; escaped: boolean } {
	if (typeof payload !== "object" || payload === null || !("value" in payload))
		return { payload: wirePayload(payload), escaped: false };
	const { value, ...rest } = payload;
	let escaped = false;
	const encoded = wirePayload(value, (text) =>
		text.replace(/[\ud800-\udfff]|\u{10ffff}/gu, (match) => {
			escaped = true;
			return utf16Escape + (match === utf16Escape ? match : String.fromCharCode(match.charCodeAt(0) + 0x800));
		}),
	);
	const fields = Object.fromEntries(Object.entries(rest).map(([key, item]) => [wellFormed(key), wirePayload(item)]));
	return { payload: { ...fields, value: encoded }, escaped };
}

function decodePointerText(text: string): string {
	return text.replace(/\u{10ffff}(\u{10ffff}|[\ue000-\ue7ff])/gu, (_, match: string) =>
		match === utf16Escape ? match : String.fromCharCode(match.charCodeAt(0) - 0x800),
	);
}

function restorePointerText(value: object): void {
	const renamed: [string, unknown][] = [];
	for (const key of Object.keys(value)) {
		const item: unknown = Reflect.get(value, key);
		const decoded = typeof item === "string" ? decodePointerText(item) : item;
		if (typeof decoded === "object" && decoded !== null) restorePointerText(decoded);
		const name = decodePointerText(key);
		if (name !== key) {
			Reflect.deleteProperty(value, key);
			renamed.push([name, decoded]);
		} else if (decoded !== item) Reflect.set(value, key, decoded);
	}
	for (const [key, item] of renamed)
		Object.defineProperty(value, key, { value: item, enumerable: true, writable: true, configurable: true });
}

export function pure<T>(op: string, payload: unknown): T {
	return decode(
		invoke(() => native.pure(pack({ op, payload: wireRequestPayload(op, payload) }))),
		op === "content.redactUnreferencedJson",
	);
}

export function coreOperationMutates(op: string): boolean {
	return pure("core.mutates", { op });
}

export interface CoreConnection {
	core<T>(op: string, payload: unknown): T;
}
function isCoreConnection(db: object): db is CoreConnection {
	return "core" in db && typeof db.core === "function";
}
export function coreCall<T>(db: object, op: string, payload: unknown): T {
	if (!isCoreConnection(db)) throw new Error("Core connection required");
	return db.core<T>(op, payload);
}

function normalizeWireNumbers(value: object): void {
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const entry: unknown = Reflect.get(value, key);
		if (typeof entry === "bigint" && entry >= -9007199254740991n && entry <= 9007199254740991n) {
			Reflect.set(value, key, Number(entry));
		} else if (typeof entry === "object" && entry !== null) {
			normalizeWireNumbers(entry);
		}
	}
}
const projectionUnpack = new Unpackr({ mapsAsObjects: false });

function projectionValue(value: unknown): unknown {
	if (value instanceof Map) return Object.fromEntries(Array.from(value, ([key, item]) => [key, projectionValue(item)]));
	if (Array.isArray(value)) return value.map(projectionValue);
	return value;
}

function decode<T>(bytes: Uint8Array, projection = false): T {
	const packet = projection ? projectionUnpack.unpack(bytes) : unpack(bytes);
	const response: {
		readonly ok: T;
		readonly error?: { readonly code: string; readonly message: string; readonly errno?: number };
	} =
		packet instanceof Map
			? Object.fromEntries(Array.from(packet, ([key, item]) => [key, projectionValue(item)]))
			: packet;
	normalizeWireNumbers(response);
	if (response.error !== undefined) {
		if (response.error.code === "classified_destination") throw new ClassifiedDestinationError();
		if (response.error.errno !== undefined)
			throw new SQLiteError(response.error.message, response.error.code, response.error.errno);
		throw Object.assign(new Error(response.error.message), { code: response.error.code });
	}
	return response.ok;
}

export class CoreHandle {
	private readonly native: NativeHandle;
	private readonly sql: Connection;
	constructor(path: string, options: OpenOptions) {
		this.native = invoke(() => new native.NativeHandle(openRequest(path, options)));
		const { strict, safeIntegers } = options;
		this.sql = new Connection(this.native, path, strict ?? false, safeIntegers ?? false);
	}
	get epoch(): number {
		return invoke(() => this.native.epoch);
	}
	connection(): Connection {
		return this.sql;
	}
	retireWrites(): void {
		invoke(() => this.native.retireWrites());
	}
	call<T>(op: string, payload: unknown, requestId?: string, admission?: OwnerAdmission): T {
		const projection = op === "content.redactPointers" || op === "content.publicResponse";
		const encoded = projection
			? pointerWirePayload(payload)
			: { payload: wireRequestPayload(op, payload), escaped: false };
		const result = decode<T>(
			invoke(() =>
				this.native.call(
					pack({
						op,
						payload: encoded.payload,
						...(requestId === undefined ? {} : { requestId }),
						...(admission === undefined ? {} : { admission }),
						...(encoded.escaped && op === "content.redactPointers" ? { escapedUtf16: true } : {}),
					}),
				),
			),
			projection,
		);
		if (op === "head.read") restoreHeadQuotes(result);
		if (encoded.escaped && typeof result === "object" && result !== null) restorePointerText(result);
		return result;
	}
	close(): void {
		this.sql.close();
	}
}

export function open(path: string, options: OpenOptions): CoreHandle {
	return new CoreHandle(path, options);
}
export function openConnection(path: string, options: OpenOptions): Connection {
	return open(path, options).connection();
}
export async function verifyMigrationSnapshot(path: string, request: string): Promise<MigrationVerifierResult> {
	return decode(await native.verifyMigrationSnapshot(path, request));
}

export function migrate(path: string, options: OpenOptions): MigrateResult {
	return decode(invoke(() => native.migrate(openRequest(path, options))));
}

function openRequest(path: string, options: OpenOptions): Uint8Array {
	const { strict: _strict, safeIntegers: _safeIntegers, ...storage } = options;
	const normalized = Object.fromEntries(Object.entries(storage).filter(([, value]) => value !== undefined));
	return pack({ path, options: normalized });
}

type Row = Record<string, null | number | bigint | string | Uint8Array>;
function bytes(value: unknown): unknown {
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return value;
}
function isValue(value: unknown): value is InputValue {
	return (
		value === null ||
		typeof value === "number" ||
		typeof value === "string" ||
		typeof value === "bigint" ||
		typeof value === "boolean" ||
		value instanceof Uint8Array
	);
}

export class Statement<ResultRow = Row, BoundParams extends readonly unknown[] = readonly unknown[]> {
	readonly columnNames: readonly string[];
	readonly paramsCount: number;
	readonly readonly: boolean;
	private readonly parameters: readonly (string | null)[];
	private readonly native: NativeStatement;
	private readonly strict: boolean;
	private bound: readonly InputValue[];
	private safe: boolean;
	private rowConstructor: (new () => object) | undefined;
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
		else if (
			args.length === 1 &&
			typeof first === "object" &&
			first !== null &&
			!ArrayBuffer.isView(first) &&
			!(first instanceof ArrayBuffer)
		) {
			values = this.parameters.map((parameter) => {
				if (parameter === null) return null;
				const key = this.strict ? parameter.slice(1) : parameter;
				if (!(key in first)) {
					if (this.strict) throw new Error(`Missing parameter ${parameter}`);
					return null;
				}
				return bytes(Reflect.get(first, key));
			});
		}
		values = values.map(bytes);
		if (values.length > this.paramsCount)
			throw new Error(`SQLite query expected ${this.paramsCount} values, received ${values.length}`);
		if (values.length !== this.paramsCount) throw new Error("Not enough parameter values were provided");
		values = values.map((value) =>
			ArrayBuffer.isView(value)
				? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
				: value instanceof ArrayBuffer
					? new Uint8Array(value)
					: value,
		);
		if (values.every(isValue)) {
			this.bound = values;
			return values;
		}
		this.bound = Array.from({ length: this.paramsCount }, (_, index) => {
			const raw = values[index] ?? null;
			const value = ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : raw;
			if (!isValue(value))
				throw new TypeError("SQLite parameter must be a number, string, bigint, boolean, null, or Uint8Array");
			return value;
		});
		return this.bound;
	}
	private row<T>(value: T): T {
		if (this.rowConstructor !== undefined && typeof value === "object" && value !== null)
			Object.setPrototypeOf(value, this.rowConstructor.prototype);
		return value;
	}
	as(rowType: new () => object): this {
		this.rowConstructor = rowType;
		return this;
	}
	bind(...args: BoundParams): this {
		this.args(args);
		return this;
	}
	safeIntegers(enabled = true): this {
		this.safe = enabled;
		return this;
	}
	run(...args: readonly unknown[]): RunResult {
		return invoke(() => this.native.run(this.args(args), this.safe));
	}
	all<T = ResultRow>(...args: readonly unknown[]): T[] {
		return invoke(() => this.native.rows<T>(this.args(args), this.safe, false, false)).map((row) => this.row(row));
	}
	get<T = ResultRow>(...args: readonly unknown[]): NoInfer<T> | null {
		return this.row(invoke(() => this.native.get<T>(this.args(args), this.safe)));
	}
	values<T = Row[keyof Row][]>(...args: readonly unknown[]): T[] {
		return invoke(() => this.native.rows<T>(this.args(args), this.safe, false, true));
	}
	*iterate<T = ResultRow>(...args: readonly unknown[]): IterableIterator<T> {
		if (!this.readonly) {
			yield* this.all<T>(...args);
			return;
		}
		const cursor = invoke(() => this.native.cursor(this.args(args), this.safe));
		try {
			while (true) {
				const row = invoke(() => cursor.next<T>());
				if (row === null) break;
				yield this.row(row);
			}
		} finally {
			invoke(() => cursor.close());
		}
	}
	finalize(): void {
		invoke(() => this.native.finalize());
		this.isFinalized = true;
	}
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
	constructor(native: NativeHandle, filename: string, strict: boolean, safe: boolean) {
		this.native = native;
		this.filename = filename;
		this.strict = strict;
		this.safe = safe;
	}
	status(): Status {
		return decode(invoke(() => this.native.call(pack({ op: "status", payload: {} }))));
	}
	get epoch(): number {
		return invoke(() => this.native.epoch);
	}
	legacySchema<T>(operation: "detect" | "ensure" | "initialize", now: string): T {
		return decode(invoke(() => this.native.legacySchema(operation, now)));
	}
	hasPendingMigrations(): boolean {
		return invoke(() => this.native.pendingMigrations());
	}
	migrate(
		options: { readonly now: string; readonly targetVersion?: number },
		progress?: (event: MigrationProgress) => void,
	): MigrateResult {
		return decode(invoke(() => this.native.migrateConnection(options.now, options.targetVersion, progress)));
	}
	core<T>(op: string, payload: unknown): T {
		return decode<T>(invoke(() => this.native.core(pack({ op, payload: wireRequestPayload(op, payload) }))));
	}
	get inTransaction(): boolean {
		return invoke(() => this.native.inTransaction);
	}
	exec(sql: string, ...args: readonly unknown[]): void {
		if (args.length === 0) {
			invoke(() => this.native.exec(sql));
			return;
		}
		const statement = this.prepare(sql);
		try {
			statement.run(...args);
		} finally {
			statement.finalize();
		}
	}
	run(sql: string, ...args: readonly unknown[]): RunResult {
		return this.query(sql).run(...args);
	}
	prepare<ResultRow = Row, P extends readonly unknown[] = readonly unknown[]>(
		sql: string,
		...args: readonly unknown[]
	): Statement<ResultRow, P> {
		const statement = new Statement(
			invoke(() => this.native.prepare(sql)),
			this.strict,
			this.safe,
		);
		if (args.length > 0) statement.bind(...args);
		return statement;
	}
	query<ResultRow = Row, P extends readonly unknown[] = readonly unknown[]>(
		sql: string,
	): Statement<NoInfer<ResultRow>, P> {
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
	pragma(sql: string): Row[] {
		return invoke(() => this.native.pragma<Row>(sql, this.safe));
	}
	transaction<A extends readonly unknown[], R>(operation: (...args: A) => R): Transaction<A, R> {
		const execute = (mode: string, receiver: unknown, args: A): R => {
			const nested = invoke(() => this.native.begin(mode)) !== 0;
			try {
				const result = operation.call(receiver, ...args);
				if (result instanceof Promise) throw new TypeError("SQLite transactions must be synchronous");
				invoke(() => this.native.end(nested, true));
				return result;
			} catch (error) {
				if (this.inTransaction) invoke(() => this.native.end(nested, false));
				throw error;
			}
		};
		return Object.assign(
			function (this: unknown, ...args: A): R {
				return execute("DEFERRED", this, args);
			},
			{
				deferred: function (this: unknown, ...args: A): R {
					return execute("DEFERRED", this, args);
				},
				immediate: function (this: unknown, ...args: A): R {
					return execute("IMMEDIATE", this, args);
				},
				exclusive: function (this: unknown, ...args: A): R {
					return execute("EXCLUSIVE", this, args);
				},
			},
		);
	}
	close(_throwOnError?: boolean): void {
		invoke(() => this.native.close());
		this.cache.clear();
	}
}

export * from "./domain.ts";
export * from "./ontology.ts";
