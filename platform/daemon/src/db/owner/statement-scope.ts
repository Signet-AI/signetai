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

interface ReaderSlots {
	readonly reader: Readonly<Record<string, unknown>>;
	readonly slots: { readonly token: string; readonly shape: ScopeSlotShape }[];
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

interface DecodedSlot {
	readonly key: string;
	readonly reader: Readonly<Record<string, unknown>>;
	readonly shape: ScopeSlotShape;
}

const DECODED_SLOT_LIMIT = 64;
const decodedSlots = new Map<string, DecodedSlot>();

function decodeSlot(token: string): DecodedSlot {
	const hit = decodedSlots.get(token);
	if (hit) {
		decodedSlots.delete(token);
		decodedSlots.set(token, hit);
		return hit;
	}
	const { reader, ...shape } = scopeSlotSchema.parse(JSON.parse(Buffer.from(token, "base64url").toString("utf8")));
	const decoded = { key: JSON.stringify(reader), reader, shape };
	decodedSlots.set(token, decoded);
	for (const stale of decodedSlots.keys()) {
		if (decodedSlots.size <= DECODED_SLOT_LIMIT) break;
		decodedSlots.delete(stale);
	}
	return decoded;
}

interface ScopeMemo {
	readonly db: { readonly inTransaction: boolean };
	readonly predicates: Map<string, ScopePredicate>;
}

const scopeMemos = new WeakMap<object, ScopeMemo>();

export function memoizeScopeSlots(db: { readonly inTransaction: boolean }): () => void {
	if (!db.inTransaction) throw new Error("scope slot memo requires an open read transaction");
	if (scopeMemos.has(db)) throw new Error("scope slots are already memoized on this connection");
	scopeMemos.set(db, { db, predicates: new Map() });
	return () => {
		scopeMemos.delete(db);
	};
}

function resolveTokens(
	db: object,
	encoded: readonly string[],
	resolve: ScopePredicateSource,
): readonly ScopePredicate[] {
	const memo = scopeMemos.get(db);
	if (memo !== undefined && !memo.db.inTransaction) throw new Error("scope slot memo outlived its read transaction");
	const resolved = new Map<string, ScopePredicate>();
	const readers = new Map<string, ReaderSlots>();
	for (const token of new Set(encoded)) {
		const known = memo?.predicates.get(token);
		if (known !== undefined) {
			resolved.set(token, known);
			continue;
		}
		const { key, reader, shape } = decodeSlot(token);
		const group = readers.get(key) ?? { reader, slots: [] };
		group.slots.push({ token, shape });
		readers.set(key, group);
	}
	for (const { reader, slots } of readers.values()) {
		const predicates = resolve(
			db,
			reader,
			slots.map((slot) => slot.shape),
		);
		slots.forEach((slot, position) => {
			const predicate = predicates[position];
			if (predicate === undefined) throw new Error("scope slot was not resolved");
			resolved.set(slot.token, predicate);
			memo?.predicates.set(slot.token, predicate);
		});
	}
	return encoded.map((token) => {
		const predicate = resolved.get(token);
		if (predicate === undefined) throw new Error("scope slot was not resolved");
		return predicate;
	});
}

export function expandScopeSlots<Param>(
	db: object,
	sql: string,
	params: readonly Param[],
	resolve: ScopePredicateSource = nativeScopePredicates,
): { readonly sql: string; readonly params: readonly (Param | string | number | null)[] } {
	if (!hasScopeSlots(sql)) return { sql, params };
	const tokens = [...sql.matchAll(TOKEN)];
	const predicates = resolveTokens(
		db,
		tokens.map((token) => token[1] ?? ""),
		resolve,
	);
	const outSql: string[] = [];
	const outParams: (Param | string | number | null)[] = [];
	let sqlCursor = 0;
	let paramCursor = 0;
	tokens.forEach((token, index) => {
		const predicate = predicates[index];
		if (predicate === undefined) throw new Error("scope slot was not resolved");
		const position = token.index;
		const before = placeholdersBefore(sql, position);
		outSql.push(sql.slice(sqlCursor, position));
		outParams.push(...params.slice(paramCursor, before));
		outSql.push(predicate.sql);
		outParams.push(...predicate.params);
		sqlCursor = position + token[0].length;
		paramCursor = before;
	});
	outSql.push(sql.slice(sqlCursor));
	outParams.push(...params.slice(paramCursor));
	return { sql: outSql.join(""), params: outParams };
}
