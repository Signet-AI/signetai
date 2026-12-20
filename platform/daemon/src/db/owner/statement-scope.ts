import { AsyncLocalStorage } from "node:async_hooks";
import { coreCall, type ReaderInput } from "@signet/core-binding";
import { z } from "zod";

export interface ScopeSlotColumns {
	readonly current?: boolean;
	readonly memory?: string | null;
	readonly session?: string | null;
	readonly source?: string | null;
}

export interface ScopeSlot {
	readonly reader: ReaderInput;
	readonly alias: string;
	readonly kind: "memory" | "evidence" | "derived";
	readonly cols?: ScopeSlotColumns;
	readonly child?: boolean;
	readonly unprojected?: boolean;
}

const column = z.string().min(1).nullable().optional();
const slotShapeSchema = z
	.object({
		alias: z.string().min(1),
		kind: z.enum(["memory", "evidence", "derived"]),
		cols: z
			.object({ current: z.boolean().optional(), memory: column, session: column, source: column })
			.strict()
			.optional(),
		child: z.boolean().optional(),
		unprojected: z.boolean().optional(),
	})
	.strict();
const scopeSlotSchema = slotShapeSchema.extend({ reader: z.record(z.string(), z.unknown()) }).strict();

export type ScopeSlotShape = z.infer<typeof slotShapeSchema>;

const TOKEN = /\{\{scope:([A-Za-z0-9_-]+)\}\}/g;
const MAX_KNOWN_SHAPES = 64;

export interface ScopePredicate {
	readonly sql: string;
	readonly params: readonly (string | number | null)[];
}

export type ScopePredicateSource = (
	db: object,
	reader: Readonly<Record<string, unknown>>,
	slots: readonly ScopeSlotShape[],
) => readonly ScopePredicate[];

export const nativeScopePredicates: ScopePredicateSource = (db, reader, slots) =>
	coreCall<ScopePredicate[]>(db, "read_scope.scope_predicates", { reader, slots });

interface DecodedSlot {
	readonly key: string;
	readonly readerKey: string;
	readonly shapeKey: string;
	readonly reader: Readonly<Record<string, unknown>>;
	readonly shape: ScopeSlotShape;
}

interface ConnectionSnapshot {
	readonly version: number;
	readonly predicates: Map<string, ScopePredicate>;
}

interface RequestScope {
	readonly decoded: Map<string, DecodedSlot>;
	readonly snapshots: Map<object, ConnectionSnapshot>;
}

const requestScopes = new AsyncLocalStorage<RequestScope>();
const knownShapes = new Map<string, ScopeSlotShape>();

export function withRequestScopePredicates<Result>(run: () => Result): Result {
	return requestScopes.run({ decoded: new Map(), snapshots: new Map() }, run);
}

function dataVersion(db: object): number | null {
	const prepare: unknown = Reflect.get(db, "prepare");
	if (typeof prepare !== "function") return null;
	const statement: unknown = Reflect.apply(prepare, db, ["PRAGMA data_version"]);
	const get: unknown = typeof statement === "object" && statement !== null ? Reflect.get(statement, "get") : undefined;
	if (typeof get !== "function") return null;
	const row: unknown = Reflect.apply(get, statement, []);
	const version = typeof row === "object" && row !== null ? Reflect.get(row, "data_version") : undefined;
	return typeof version === "number" && Number.isSafeInteger(version) ? version : null;
}

function connectionSnapshot(request: RequestScope, db: object): ConnectionSnapshot | null {
	const version = dataVersion(db);
	if (version === null) return null;
	const current = request.snapshots.get(db);
	if (current?.version === version) return current;
	const snapshot = { version, predicates: new Map<string, ScopePredicate>() };
	request.snapshots.set(db, snapshot);
	return snapshot;
}

function slotKey(readerKey: string, shapeKey: string): string {
	return `${readerKey}\n${shapeKey}`;
}

function decodeSlot(encoded: string): DecodedSlot {
	const { reader, ...shape } = scopeSlotSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
	const readerKey = JSON.stringify(reader);
	const shapeKey = JSON.stringify(shape);
	return { key: slotKey(readerKey, shapeKey), readerKey, shapeKey, reader, shape };
}

export function scopeSlotSql(slot: ScopeSlot): string {
	return `{{scope:${Buffer.from(JSON.stringify(slot)).toString("base64url")}}}`;
}

export function hasScopeSlots(sql: string): boolean {
	return sql.includes("{{scope:");
}

function placeholdersBefore(sql: string, end: number): number {
	let count = 0;
	let quote: string | null = null;
	for (let index = 0; index < end; index++) {
		const char = sql[index];
		if (quote !== null) {
			if (char === quote) quote = null;
		} else if (char === "'" || char === '"') {
			quote = char;
		} else if (char === "?") {
			count++;
		}
	}
	return count;
}

function resolveSlots(
	db: object,
	missing: readonly DecodedSlot[],
	resolve: ScopePredicateSource,
	snapshot: ConnectionSnapshot | null,
): Map<string, ScopePredicate> {
	for (const slot of missing)
		if (knownShapes.size < MAX_KNOWN_SHAPES || knownShapes.has(slot.shapeKey))
			knownShapes.set(slot.shapeKey, slot.shape);
	const out = new Map<string, ScopePredicate>();
	const readers = new Map<string, DecodedSlot>();
	for (const slot of missing) readers.set(slot.readerKey, slot);
	for (const { readerKey, reader } of readers.values()) {
		const wanted = new Map(
			missing.filter((slot) => slot.readerKey === readerKey).map((slot) => [slot.shapeKey, slot.shape]),
		);
		if (snapshot !== null)
			for (const [shapeKey, shape] of knownShapes)
				if (!snapshot.predicates.has(slotKey(readerKey, shapeKey))) wanted.set(shapeKey, shape);
		const shapeKeys = [...wanted.keys()];
		resolve(db, reader, [...wanted.values()]).forEach((predicate, index) => {
			const key = slotKey(readerKey, shapeKeys[index] ?? "");
			out.set(key, predicate);
			snapshot?.predicates.set(key, predicate);
		});
	}
	return out;
}

export function expandScopeSlots<Param>(
	db: object,
	sql: string,
	params: readonly Param[],
	resolve: ScopePredicateSource = nativeScopePredicates,
): { readonly sql: string; readonly params: readonly (Param | string | number | null)[] } {
	if (!hasScopeSlots(sql)) return { sql, params };
	const request = requestScopes.getStore();
	const snapshot = request === undefined ? null : connectionSnapshot(request, db);
	const tokens = [...sql.matchAll(TOKEN)].map((token) => {
		const encoded = token[1] ?? "";
		const decoded = request?.decoded.get(encoded) ?? decodeSlot(encoded);
		request?.decoded.set(encoded, decoded);
		return { token, decoded };
	});
	const predicates = new Map<string, ScopePredicate>();
	const missing = new Map<string, DecodedSlot>();
	for (const { decoded } of tokens) {
		const known = snapshot?.predicates.get(decoded.key);
		if (known !== undefined) predicates.set(decoded.key, known);
		else missing.set(decoded.key, decoded);
	}
	if (missing.size > 0)
		for (const [key, predicate] of resolveSlots(db, [...missing.values()], resolve, snapshot))
			predicates.set(key, predicate);
	const outSql: string[] = [];
	const outParams: (Param | string | number | null)[] = [];
	let sqlCursor = 0;
	let paramCursor = 0;
	for (const { token, decoded } of tokens) {
		const predicate = predicates.get(decoded.key);
		if (predicate === undefined) throw new Error("scope slot was not resolved");
		const position = token.index;
		const before = placeholdersBefore(sql, position);
		outSql.push(sql.slice(sqlCursor, position));
		outParams.push(...params.slice(paramCursor, before));
		outSql.push(predicate.sql);
		outParams.push(...predicate.params);
		sqlCursor = position + token[0].length;
		paramCursor = before;
	}
	outSql.push(sql.slice(sqlCursor));
	outParams.push(...params.slice(paramCursor));
	return { sql: outSql.join(""), params: outParams };
}
