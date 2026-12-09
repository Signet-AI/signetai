import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { buildEmbeddingHealth } from "./health";

describe("buildEmbeddingHealth", () => {
	test("reports bundled vector recovery guidance when vec table is missing", () => {
		const db = new Database(":memory:");
		db.exec(`
			CREATE TABLE memories (
				id TEXT PRIMARY KEY,
				content TEXT NOT NULL,
				is_deleted INTEGER NOT NULL DEFAULT 0,
				embedding_model TEXT
			);
			CREATE TABLE embeddings (
				id TEXT PRIMARY KEY,
				source_type TEXT NOT NULL,
				source_id TEXT NOT NULL,
				dimensions INTEGER NOT NULL,
				vector BLOB
			);
		`);

		const report = buildEmbeddingHealth(
			db,
			{
				provider: "ollama",
				model: "nomic-embed-text",
				dimensions: 768,
				base_url: "http://127.0.0.1:11434",
			},
			{
				provider: "ollama",
				model: "nomic-embed-text",
				available: true,
				base_url: "http://127.0.0.1:11434",
				checkedAt: new Date().toISOString(),
			},
			{
				sqlite: null,
				sqliteAttempt: "/tmp/bad-sqlite.dylib",
				sqliteWarning: "custom sqlite not configured",
				extensionPath: "/tmp/vec0.dylib",
				extensionLoaded: false,
				extensionLoadError: "loadExtension blocked",
			},
		);

		const vec = report.checks.find((check) => check.name === "vec-table-sync");
		expect(vec?.status).toBe("warn");
		expect(vec?.fix).toBe("Vector extension failed to load: loadExtension blocked");
		expect(vec?.detail).toEqual({
			sqlite: null,
			sqliteAttempt: "/tmp/bad-sqlite.dylib",
			sqliteWarning: "custom sqlite not configured",
			extensionPath: "/tmp/vec0.dylib",
			extensionLoaded: false,
			extensionLoadError: "loadExtension blocked",
			error: "no such table: vec_embeddings",
		});

		const missingBundle = buildEmbeddingHealth(
			db,
			{ provider: "ollama", model: "nomic-embed-text", dimensions: 768, base_url: "http://127.0.0.1:11434" },
			{
				provider: "ollama",
				model: "nomic-embed-text",
				available: true,
				base_url: "http://127.0.0.1:11434",
				checkedAt: new Date().toISOString(),
			},
			{
				sqlite: null,
				sqliteAttempt: null,
				sqliteWarning: null,
				extensionPath: null,
				extensionLoaded: false,
				extensionLoadError: null,
			},
		);
		expect(missingBundle.checks.find((check) => check.name === "vec-table-sync")?.fix).toBe(
			"Restart daemon; if the bundled vector extension remains unavailable, reinstall Signet",
		);
		db.close();
	});

	test("surfaces non-missing vec query errors instead of masking them as setup issues", () => {
		const db = new Database(":memory:");
		db.exec(`
			CREATE TABLE memories (
				id TEXT PRIMARY KEY,
				content TEXT NOT NULL,
				is_deleted INTEGER NOT NULL DEFAULT 0,
				embedding_model TEXT
			);
			CREATE TABLE embeddings (
				id TEXT PRIMARY KEY,
				source_type TEXT NOT NULL,
				source_id TEXT NOT NULL,
				dimensions INTEGER NOT NULL,
				vector BLOB
			);
			CREATE VIEW vec_embeddings AS SELECT * FROM broken_source;
		`);

		const report = buildEmbeddingHealth(
			db,
			{
				provider: "ollama",
				model: "nomic-embed-text",
				dimensions: 768,
				base_url: "http://127.0.0.1:11434",
			},
			{
				provider: "ollama",
				model: "nomic-embed-text",
				available: true,
				base_url: "http://127.0.0.1:11434",
				checkedAt: new Date().toISOString(),
			},
			{
				sqlite: null,
				sqliteAttempt: null,
				sqliteWarning: null,
				extensionPath: "/tmp/vec0.dylib",
				extensionLoaded: true,
				extensionLoadError: null,
			},
		);

		const nulls = report.checks.find((check) => check.name === "null-vectors");
		expect(nulls?.status).toBe("fail");
		expect(nulls?.message).toContain("Failed to verify");
		expect(nulls?.detail).toEqual({
			sqlite: null,
			sqliteAttempt: null,
			sqliteWarning: null,
			extensionPath: "/tmp/vec0.dylib",
			extensionLoaded: true,
			extensionLoadError: null,
			error: "no such table: main.broken_source",
		});

		const vec = report.checks.find((check) => check.name === "vec-table-sync");
		expect(vec?.status).toBe("fail");
		expect(vec?.message).toContain("Failed to inspect");
		expect(vec?.detail).toEqual({
			sqlite: null,
			sqliteAttempt: null,
			sqliteWarning: null,
			extensionPath: "/tmp/vec0.dylib",
			extensionLoaded: true,
			extensionLoadError: null,
			error: "no such table: main.broken_source",
		});

		db.close();
	});
});
