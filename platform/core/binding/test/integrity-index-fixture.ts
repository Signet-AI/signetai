import { expect } from "bun:test";
import type { CoreHandle } from "../index";

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const literal = "(?:'[^']*'|-?\\d+)";

type Seed = { readonly rows: number; readonly indexNames: readonly string[] };

export function seedIndexFixture(handle: CoreHandle, tables: readonly string[]): ReadonlyMap<string, Seed> {
	const db = handle.connection();
	const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger'").all();
	const sizes = new Map<string, Seed>();
	db.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; BEGIN");
	try {
		for (const trigger of triggers) db.exec(`DROP TRIGGER ${quote(String(trigger.name))}`);
		for (const table of tables) {
			const columns = db.prepare("SELECT name,type FROM pragma_table_xinfo(?) WHERE hidden=0 ORDER BY cid").all(table);
			const indexes = db
				.prepare(`SELECT p.name, s.sql FROM pragma_index_list(?) p
				JOIN sqlite_schema s ON s.name=p.name AND s.type='index' ORDER BY p.name`)
				.all(table);
			const where = (sql: unknown): string =>
				typeof sql === "string" ? (/\bWHERE\s+([\s\S]+)/i.exec(sql)?.[1]?.trim() ?? "1") : "1";
			const predicates = Array.from(new Set(indexes.map((index) => where(index.sql))));
			const names = columns.map((column) => quote(String(column.name))).join(", ");
			for (const [slot, predicate] of predicates.entries()) {
				const pinned = new Map<string, string>();
				for (const hit of predicate.matchAll(
					new RegExp(
						`\\b(?:coalesce\\(\\s*)?(\\w+)(?:\\s*,\\s*'[^']*'\\s*\\))?\\s*(?:=\\s*|IN\\s*\\(\\s*)(${literal})`,
						"gi",
					),
				)) {
					if (hit[1] && hit[2]) pinned.set(hit[1], hit[2]);
				}
				for (const hit of predicate.matchAll(/\b(\w+)\s+IS\s+NULL/gi)) {
					if (hit[1]) pinned.set(hit[1], "NULL");
				}
				const values = columns.map((column) => {
					const name = String(column.name);
					const type = String(column.type).toUpperCase();
					const fixed = pinned.get(name);
					if (fixed !== undefined) return fixed;
					if (type.includes("INT")) return "i";
					if (/REAL|FLOA|DOUB/.test(type)) return "i + 0.5";
					if (type.includes("BLOB")) return "CAST(printf('%08d',i) AS BLOB)";
					return `printf('{"seq":%d,"supersedes":%d,"target":{"agentId":%d,"kind":"agent","id":%d}}',i,i,i,i)`;
				});
				const start = 10_000 + slot * 48;
				db.exec(`WITH RECURSIVE n(i) AS (SELECT ${start} UNION ALL SELECT i+1 FROM n WHERE i<${start + 47})
					INSERT OR IGNORE INTO ${quote(table)}(${names}) SELECT ${values.join(", ")} FROM n`);
			}
			for (const index of indexes) {
				const count = db
					.prepare(`SELECT count(*) AS entries FROM ${quote(table)} INDEXED BY ${quote(String(index.name))}
					WHERE ${where(index.sql)}`)
					.get()?.entries;
				expect(Number(count), `${table}.${index.name}`).toBeGreaterThanOrEqual(48);
			}
			sizes.set(table, {
				rows: Number(db.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get()?.n),
				indexNames: indexes.map((index) => String(index.name)),
			});
		}
		for (const trigger of triggers) db.exec(String(trigger.sql));
		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally {
		db.exec("PRAGMA ignore_check_constraints=OFF; PRAGMA foreign_keys=ON");
	}
	return sizes;
}
