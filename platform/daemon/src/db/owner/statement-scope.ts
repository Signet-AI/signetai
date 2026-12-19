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
): { readonly sql: string; readonly params: readonly (Param | string | number | null)[] } {
	if (!hasScopeSlots(sql)) return { sql, params };
	const outSql: string[] = [];
	const outParams: (Param | string | number | null)[] = [];
	let sqlCursor = 0;
	let paramCursor = 0;
	for (const token of sql.matchAll(TOKEN)) {
		const position = token.index;
		const before = placeholdersBefore(sql, position);
		outSql.push(sql.slice(sqlCursor, position));
		outParams.push(...params.slice(paramCursor, before));
		const slot = scopeSlotSchema.parse(JSON.parse(Buffer.from(token[1] ?? "", "base64url").toString("utf8")));
		const predicate = coreCall<{ readonly sql: string; readonly params: readonly (string | number | null)[] }>(
			db,
			"read_scope.scope_predicate",
			slot,
		);
		outSql.push(predicate.sql);
		outParams.push(...predicate.params);
		sqlCursor = position + token[0].length;
		paramCursor = before;
	}
	outSql.push(sql.slice(sqlCursor));
	outParams.push(...params.slice(paramCursor));
	return { sql: outSql.join(""), params: outParams };
}
