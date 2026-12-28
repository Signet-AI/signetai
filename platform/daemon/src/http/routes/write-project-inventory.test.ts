import { createMigrationDb } from "../../../../core/binding/test/migrations/fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { describe, expect, it } from "bun:test";
import type { Dirent } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { Glob } from "bun";
import ts from "typescript";
import { runMigrations } from "../../../../core/binding/test/migrations/fixture.ts";

const routesRoot = import.meta.dir;
const repoRoot = join(import.meta.dir, "../../../../..");
const scannedRoots = ["platform", "libs", "surfaces/cli"];
const scriptExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const textExtensions = new Set([".rs", ".sql", ".py"]);
const skippedDirectories = new Set([
	"node_modules",
	"dist",
	"target",
	"build",
	"__tests__",
	"test-support",
	"test",
	"tests",
]);
const nonProductionFile = /\.(?:test|spec|bench)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/;
const methods = new Set(["post", "put", "patch"]);
const dynamic = "__signet_dynamic_sql__";
const isUpdateFlag = 0x04;

const memoryInsertSites: Readonly<Record<string, { readonly count: number; readonly reason: string }>> = {
	"platform/daemon/src/memory/transactions.ts": { count: 1, reason: "txIngestEnvelope requires a WriteProject" },
	"platform/daemon/src/transcripts/store/session-transcripts.ts": {
		count: 1,
		reason: "commitCompactionSummaryInTx revalidates the WriteProject message the owner receives",
	},

	"platform/core/crates/signet-core/src/migrations/legacy.rs": {
		count: 2,
		reason: "faithful Rust port of the legacy schema import writers",
	},
	"platform/core/crates/signet-core/src/migrations/v102_attribute_semantic_memories.rs": {
		count: 1,
		reason: "faithful numbered migration projecting attributes with a NULL project",
	},
	"platform/core/crates/signet-core/src/memory_write.rs": {
		count: 1,
		reason: "the native memory owner derives the write project from the authorized permit",
	},
	"platform/core/crates/signet-core/src/offline_store.rs": {
		count: 1,
		reason: "Rust owner of the retired offline Database.addMemory transition",
	},
	"platform/core/crates/signet-core/src/offline_portable.rs": {
		count: 2,
		reason:
			"atomic operator-admitted bundle restore preserves project; log chunk ingestion creates agent-level evidence",
	},

	"platform/daemon/src/transcripts/import/staged-upload-owner.ts": {
		count: 1,
		reason: "dynamic target is a staged upload chunk table",
	},
};

const sqliteAcceptedSpellings = [
	"INSERT INTO memories (id) VALUES (?)",
	"INSERT INTO main.memories (id) VALUES (?)",
	'INSERT INTO "main"."memories" (id) VALUES (?)',
	"INSERT INTO [memories] (id) VALUES (?)",
	"INSERT INTO `memories` (id) VALUES (?)",
	"REPLACE INTO memories (id) VALUES (?)",
	"INSERT /* c */ INTO memories (id) VALUES (?)",
	"insert or ignore into\n	Memories (id) values (?)",
	"WITH s(id) AS (SELECT ?) INSERT INTO memories (id) SELECT id FROM s",
	"INSERT INTO memories (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET content=excluded.content",
] as const;

const nonCreatingStatements = [
	"UPDATE memories SET content=? WHERE id=?",
	"DELETE FROM main.memories WHERE id=?",
	"SELECT id FROM memories WHERE content LIKE 'INSERT INTO x%'",
	"INSERT INTO memory_history (id) VALUES (?)",
	"INSERT INTO memories_fts(memories_fts) VALUES('rebuild')",
] as const;

const principalProjects: Readonly<Record<string, string>> = {
	"http/routes/utils.ts": "resolveWriteProject",
};

const sourceProjects: Readonly<Record<string, string>> = {
	"ontology/proposals/proposals.ts": "Dreaming attribute projections are agent-level ontology rows",
};

interface SqlText {
	readonly line: number;
	readonly prepared: string;
	readonly lexical: string;
}

interface ExplainRow {
	readonly opcode: string;
	readonly p4: unknown;
	readonly p5: number;
}

async function productionFiles(): Promise<readonly string[]> {
	const files: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		const entries: Dirent[] = await readdir(join(repoRoot, directory), { withFileTypes: true });
		for (const entry of entries) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (
					path !== join("platform", "core", "schema", "reference") &&
					!skippedDirectories.has(entry.name) &&
					!entry.name.startsWith(".")
				)
					await walk(path);
				continue;
			}
			const extension = extname(entry.name);
			if (nonProductionFile.test(entry.name)) continue;
			if (scriptExtensions.has(extension) || textExtensions.has(extension)) files.push(path);
		}
	};
	for (const root of scannedRoots) await walk(root);
	return files.sort();
}

function constantStrings(source: ts.SourceFile): ReadonlyMap<string, ts.Expression> {
	const constants = new Map<string, ts.Expression>();
	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			ts.isVariableDeclarationList(node.parent) &&
			(node.parent.flags & ts.NodeFlags.Const) !== 0
		)
			constants.set(node.name.text, node.initializer);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return constants;
}

function isStringExpression(node: ts.Node): node is ts.Expression {
	return (
		ts.isStringLiteralLike(node) ||
		ts.isTemplateExpression(node) ||
		(ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
			(isStringExpression(node.left) || isStringExpression(node.right)))
	);
}

function foldString(
	node: ts.Expression,
	constants: ReadonlyMap<string, ts.Expression>,
	filler: string,
	seen: ReadonlySet<string> = new Set(),
): string {
	if (ts.isParenthesizedExpression(node)) return foldString(node.expression, constants, filler, seen);
	if (ts.isStringLiteralLike(node)) return node.text;
	if (ts.isTemplateExpression(node))
		return node.templateSpans.reduce(
			(text, span) => `${text}${foldString(span.expression, constants, filler, seen)}${span.literal.text}`,
			node.head.text,
		);
	if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
		return `${foldString(node.left, constants, filler, seen)}${foldString(node.right, constants, filler, seen)}`;
	if (ts.isIdentifier(node) && !seen.has(node.text)) {
		const value = constants.get(node.text);
		if (value && isStringExpression(value)) return foldString(value, constants, filler, new Set([...seen, node.text]));
	}
	return filler;
}

function sqlTexts(file: string, text: string): readonly SqlText[] {
	if (extname(file) === ".rs")
		return [...normalizeSql(text).matchAll(new RegExp(lexicalMemoryInsert.source, "gi"))].map((match) => ({
			line: 1,
			prepared: match[0],
			lexical: match[0],
		}));
	if (textExtensions.has(extname(file))) return [{ line: 1, prepared: text, lexical: text }];
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const constants = constantStrings(source);
	const texts: SqlText[] = [];
	const visit = (node: ts.Node): void => {
		if (
			isStringExpression(node) &&
			!(node.parent && isStringExpression(node.parent) && !ts.isTemplateSpan(node.parent))
		) {
			texts.push({
				line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
				prepared: foldString(node, constants, "?"),
				lexical: foldString(node, constants, dynamic),
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return texts;
}

function normalizeSql(sql: string): string {
	return sql
		.replace(/--[^\n]*/g, " ")
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/[`"[\]]/g, "")
		.replace(/\bmain\s*\.\s*/gi, "")
		.replace(/\s+/g, " ");
}

const lexicalMemoryInsert = new RegExp(
	`\\b(?:INSERT|REPLACE)\\b[^;]*?\\bINTO\\s+(?:memories|${dynamic})(?![\\w$])|\\b(?:INSERT|REPLACE)(?:\\s+OR\\s+\\w+)?\\s+INTO\\s*$`,
	"i",
);

function sqliteCreatesMemory(schema: Database, sql: string): boolean {
	const candidates = [sql, ...sql.split(";")];
	return candidates.some((statement) => {
		if (statement.trim().length === 0) return false;
		let rows: readonly ExplainRow[];
		try {
			const prepared = schema.prepare<ExplainRow, []>(`EXPLAIN ${statement}`);
			rows = prepared.all();
			prepared.finalize();
		} catch {
			return false;
		}
		return rows.some((row) => row.opcode === "Insert" && row.p4 === "memories" && (row.p5 & isUpdateFlag) === 0);
	});
}

function createsMemory(schema: Database, text: SqlText): boolean {
	if (!/insert|replace/i.test(text.lexical)) return false;
	return lexicalMemoryInsert.test(normalizeSql(text.lexical)) || sqliteCreatesMemory(schema, text.prepared);
}

function migratedSchema(): Database {
	const db = createMigrationDb(":memory:");
	runMigrations(db);
	return db;
}

async function memoryCreatingSites(schema: Database): Promise<ReadonlyMap<string, readonly number[]>> {
	const sites = new Map<string, number[]>();
	for (const file of await productionFiles()) {
		const text = await readFile(join(repoRoot, file), "utf8");
		if (!/insert|replace/i.test(text)) continue;
		for (const sql of sqlTexts(file, text)) {
			if (!createsMemory(schema, sql)) continue;
			sites.set(file, [...(sites.get(file) ?? []), sql.line]);
		}
	}
	return sites;
}

interface Registration {
	readonly signature: string;
	readonly text: string;
}

function functionBodies(source: ts.SourceFile): Map<string, string> {
	const bodies = new Map<string, string>();
	const visit = (node: ts.Node): void => {
		if (ts.isFunctionDeclaration(node) && node.name && node.body) bodies.set(node.name.text, node.body.getText(source));
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			(ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
		)
			bodies.set(node.name.text, node.initializer.getText(source));
		ts.forEachChild(node, visit);
	};
	visit(source);
	return bodies;
}

function referenced(node: ts.Node): Set<string> {
	const names = new Set<string>();
	const visit = (child: ts.Node): void => {
		if (ts.isIdentifier(child)) names.add(child.text);
		ts.forEachChild(child, visit);
	};
	visit(node);
	return names;
}

async function writeRoutes(): Promise<readonly Registration[]> {
	const routes: Registration[] = [];
	for await (const file of new Glob("*.ts").scan({ cwd: routesRoot })) {
		if (file.includes(".test.")) continue;
		const source = ts.createSourceFile(
			file,
			await readFile(join(routesRoot, file), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		const bodies = functionBodies(source);
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
				const path = node.arguments[0];
				if (
					methods.has(node.expression.name.text) &&
					path &&
					ts.isStringLiteralLike(path) &&
					path.text.startsWith("/api/")
				) {
					const helpers = [...referenced(node)].flatMap((name) => {
						const body = bodies.get(name);
						return body === undefined ? [] : [body];
					});
					routes.push({
						signature: `${node.expression.name.text.toUpperCase()} ${path.text}`,
						text: [node.getText(source), ...helpers].join("\n"),
					});
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(source);
	}
	return routes;
}

function filesMatching(sources: ReadonlyMap<string, string>, pattern: RegExp): string[] {
	return [...sources].flatMap(([file, text]) => (pattern.test(text) ? [file] : [])).sort();
}

async function daemonSources(): Promise<ReadonlyMap<string, string>> {
	const sources = new Map<string, string>();
	for (const file of await productionFiles()) {
		if (!file.startsWith("platform/daemon/src/") || !scriptExtensions.has(extname(file))) continue;
		sources.set(relative("platform/daemon/src", file), await readFile(join(repoRoot, file), "utf8"));
	}
	return sources;
}

describe("memory-creating write route inventory", () => {
	it("recognizes every memory insert spelling SQLite accepts and nothing else", () => {
		const schema = migratedSchema();
		try {
			for (const sql of sqliteAcceptedSpellings) {
				expect(() => schema.prepare(sql).finalize()).not.toThrow();
				expect({ sql, sqlite: sqliteCreatesMemory(schema, sql) }).toEqual({ sql, sqlite: true });
				const [found] = sqlTexts("probe.ts", `export const sql = ${JSON.stringify(sql)};`);
				expect({ sql, found: found !== undefined && createsMemory(schema, found) }).toEqual({ sql, found: true });
			}
			for (const sql of nonCreatingStatements) {
				const [found] = sqlTexts("probe.ts", `export const sql = ${JSON.stringify(sql)};`);
				expect({ sql, found: found !== undefined && createsMemory(schema, found) }).toEqual({ sql, found: false });
			}
			const built = sqlTexts(
				"probe.ts",
				[
					'const table = "mem" + "ories";',
					"export const concatenated = `INSERT INTO \u0024{table} (id) VALUES (?)`;",
					'export const dynamic = (target: string) => "REPLACE INTO " + target + " (id) VALUES (?)";',
					'export const trailing = ["INSERT OR IGNORE INTO", "memories"].join(" ");',
				].join("\n"),
			);
			expect(built.filter((sql) => createsMemory(schema, sql)).map((sql) => sql.line)).toEqual([2, 3, 4]);
			const rust = sqlTexts(
				"probe.rs",
				'db.exec("INSERT INTO memories(id) VALUES (?)"); db.exec(r#"REPLACE INTO memories(id) VALUES (?)"#);',
			);
			expect(rust.filter((sql) => createsMemory(schema, sql))).toHaveLength(2);
		} finally {
			schema.close();
		}
	});

	it("creates memory rows only through owners that require a resolved write project", async () => {
		const files = await productionFiles();
		for (const root of ["platform/core/src/", "platform/daemon/src/", "libs/sdk/src/", "surfaces/cli/src/"])
			expect(files.filter((file) => file.startsWith(root)).length).toBeGreaterThan(5);
		const schema = migratedSchema();
		try {
			const sites = await memoryCreatingSites(schema);
			expect(Object.fromEntries([...sites].map(([file, lines]) => [file, lines.length]))).toEqual(
				Object.fromEntries(Object.entries(memoryInsertSites).map(([file, site]) => [file, site.count])),
			);
			const nativeMemoryOwner = await readFile(
				join(repoRoot, "platform/core/crates/signet-core/src/memory_write.rs"),
				"utf8",
			);
			expect(nativeMemoryOwner).toContain("text(permit.scope()?.project.as_deref())");
			const triggers = schema
				.prepare<{ readonly name: string; readonly sql: string }, []>(
					"SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL",
				)
				.all();
			expect(triggers.length).toBeGreaterThan(0);
			expect(
				triggers.filter((trigger) => lexicalMemoryInsert.test(normalizeSql(trigger.sql))).map((t) => t.name),
			).toEqual([]);
		} finally {
			schema.close();
		}

		const sources = await daemonSources();
		expect(sources.size).toBeGreaterThan(200);
		expect(filesMatching(sources, /\bcommitCompactionSummaryInTx\b/)).toEqual(
			["db/owner/runtime.ts", "db/owner/db-owner-worker.ts", "transcripts/store/session-transcripts.ts"].sort(),
		);
		expect(filesMatching(sources, /\bdbOwnerCommitCompactionSummary\b/)).toEqual(
			["db/owner/runtime.ts", "transcripts/store/session-transcripts.ts"].sort(),
		);
		expect(filesMatching(sources, /\bsession_compaction_summary\b/)).toEqual(
			["db/owner/protocol.ts", "db/owner/runtime.ts", "db/owner/db-owner-worker.ts"].sort(),
		);
		expect(filesMatching(sources, /\bnew WriteProject\b/)).toEqual(["memory/write-project.ts"]);
		expect(filesMatching(sources, /\btoOwnerMessage\b/)).toEqual(
			["db/owner/runtime.ts", "memory/write-project.ts"].sort(),
		);
		expect(filesMatching(sources, /\bfromOwnerMessage\b/)).toEqual(
			["transcripts/store/session-transcripts.ts", "memory/write-project.ts"].sort(),
		);
		expect(filesMatching(sources, /\bresolved_write_project\b/)).toEqual(["memory/write-project.ts"]);
		expect(filesMatching(sources, /\bfromPrincipal\b/)).toEqual(
			[...Object.keys(principalProjects), "memory/write-project.ts"].sort(),
		);
		expect(filesMatching(sources, /\bfromSource\b/)).toEqual(
			[...Object.keys(sourceProjects), "memory/write-project.ts"].sort(),
		);
		const utils = sources.get("http/routes/utils.ts") ?? "";
		expect(utils.match(/\bfromPrincipal\b/g)?.length).toBe(1);
		const writeProjectOwner = utils.slice(utils.indexOf("export function resolveWriteProject("));
		expect(writeProjectOwner.slice(0, writeProjectOwner.indexOf("\n}\n"))).toContain("WriteProject.fromPrincipal(");
	});

	it("routes every hook write through the session validator that applies the write-project rule", async () => {
		const routes = await writeRoutes();
		const hooks = routes.filter((route) => route.signature.startsWith("POST /api/hooks/"));
		expect(hooks.length).toBeGreaterThan(8);
		const retry = "POST /api/hooks/transcript-capture/:jobId/retry-dead";
		const authorizedJobRetry = hooks.find((route) => route.signature === retry)?.text;
		expect(authorizedJobRetry).toContain('requirePermission("admin", authConfig)');
		expect(authorizedJobRetry).toMatch(
			/retryDeadCaptureJob\(\s*getDbAccessor\(\),\s*isolationPrincipal\(principal\),\s*\{ agentId, project: project \?\? null, sessionKey: sessionKey \?\? null, compartmentId: compartmentId \?\? null \}/,
		);
		const unvalidated = hooks
			.filter((route) => route.signature !== retry && !/\bvalidateSessionControl\(/.test(route.text))
			.map((route) => route.signature);
		expect(unvalidated).toEqual(["POST /api/hooks/synthesis/complete"]);
		expect(hooks.find((route) => route.signature === "POST /api/hooks/synthesis/complete")?.text).toContain(
			"SYNTHESIS_COMPLETION_RETIRED",
		);
	});
});
