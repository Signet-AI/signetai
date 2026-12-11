import { openConnection } from "@signet/core-binding";
function createMigrationDb(path: string): Database {
	return openConnection(path, { deferMigrations: true, networkFilesystem: false, now: new Date().toISOString() });
}
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection as Database } from "@signet/core-binding";
import assert from "node:assert/strict";

export function repairFixture(size: number, path = ":memory:", template?: string): Database {
	if (template !== undefined) copyFileSync(template, path);
	const db = createMigrationDb(path);
	if (template === undefined) db.migrate({ targetVersion: 182, now: new Date().toISOString() });
	db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i+1<?)
		INSERT INTO embeddings(id,source_id,source_type,agent_id,compartment_id,content_hash,vector,dimensions,chunk_text,created_at)
		SELECT 'e'||i,'missing'||i,'memory',NULL,NULL,'hash'||i,zeroblob(12),3,'fixture','now' FROM n`).run(size);
	return db;
}

if (import.meta.main) {
	const root = mkdtempSync(join(tmpdir(), "legacy-scope-scale-"));
	const template = join(root, "template.db");
	const schema = createMigrationDb(template);
	schema.migrate({ targetVersion: 182, now: new Date().toISOString() });
	schema.close();
	let sequence = 0;
	const measure = (size: number): number => {
		const path = join(root, `${sequence++}.db`);
		const db = repairFixture(size, path, template);
		try {
			const started = performance.now();
			db.migrate({ targetVersion: 183, now: new Date().toISOString() });
			const elapsed = performance.now() - started;
			assert.deepEqual(
				db.query("SELECT unresolved FROM legacy_child_scope_repairs WHERE table_name='embeddings'").get(),
				{ unresolved: size },
			);
			return elapsed;
		} finally {
			db.close();
			rmSync(path, { force: true });
		}
	};
	try {
		measure(1000);
		const small = [measure(20000), measure(20000), measure(20000)].sort((a, b) => a - b)[1] ?? 0;
		const large = [measure(40000), measure(40000), measure(40000)].sort((a, b) => a - b)[1] ?? Infinity;
		console.log(JSON.stringify({ small, large }));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
