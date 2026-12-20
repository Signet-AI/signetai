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
const scopeSlotSchema = z
	.object({
		reader: z.record(z.string(), z.unknown()),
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

const TOKEN = /\{\{scope:([A-Za-z0-9_-]+)\}\}/g;

export interface ScopePredicate {
	readonly sql: string;
	readonly params: readonly (string | number | null)[];
}

export type ScopePredicateSource = (db: object, slot: z.infer<typeof scopeSlotSchema>) => ScopePredicate;

export const nativeScopePredicate: ScopePredicateSource = (db, slot) =>
	coreCall<ScopePredicate>(db, "read_scope.scope_predicate", slot);

interface ResolvedSlot {
	readonly connection: object;
	readonly version: number;
	readonly predicate: ScopePredicate;
}

const requestSlots = new AsyncLocalStorage<Map<string, ResolvedSlot>>();

export function withRequestScopePredicates<Result>(run: () => Result): Result {
	return requestSlots.run(new Map(), run);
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

export function expandScopeSlots<Param>(
	db: object,
	sql: string,
	params: readonly Param[],
	resolve: ScopePredicateSource = nativeScopePredicate,
): { readonly sql: string; readonly params: readonly (Param | string | number | null)[] } {
	if (!hasScopeSlots(sql)) return { sql, params };
	const resolved = requestSlots.getStore();
	const version = resolved === undefined ? null : dataVersion(db);
	const outSql: string[] = [];
	const outParams: (Param | string | number | null)[] = [];
	let sqlCursor = 0;
	let paramCursor = 0;
	for (const token of sql.matchAll(TOKEN)) {
		const position = token.index;
		const before = placeholdersBefore(sql, position);
		outSql.push(sql.slice(sqlCursor, position));
		outParams.push(...params.slice(paramCursor, before));
		const encoded = token[1] ?? "";
		const known = version === null ? undefined : resolved?.get(encoded);
		const predicate =
			known !== undefined && known.connection === db && known.version === version
				? known.predicate
				: resolve(db, scopeSlotSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))));
		if (version !== null && predicate !== known?.predicate)
			resolved?.set(encoded, { connection: db, version, predicate });
		outSql.push(predicate.sql);
		outParams.push(...predicate.params);
		sqlCursor = position + token[0].length;
		paramCursor = before;
	}
	outSql.push(sql.slice(sqlCursor));
	outParams.push(...params.slice(paramCursor));
	return { sql: outSql.join(""), params: outParams };
}
