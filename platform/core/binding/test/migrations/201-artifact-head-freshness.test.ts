import { expect, test } from "bun:test";
import type { Connection } from "@signet/core-binding";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const up = migrationAt(201);
const NOW = "2026-12-21T00:00:00.000Z";

function seed(db: Connection): void {
	for (const agent of ["agent-a", "agent-b"]) {
		db.prepare(
			"INSERT INTO agents (id, name, read_policy, created_at, updated_at) VALUES (?, ?, 'isolated', ?, ?)",
		).run(agent, agent, NOW, NOW);
	}
	for (const [path, endedAt] of [
		["live.md", null],
		["finished.md", NOW],
	] as const) {
		db.prepare(
			`INSERT INTO memory_artifacts (agent_id, source_path, source_sha256, source_kind, session_id, session_token, captured_at, ended_at, content, updated_at)
			 VALUES ('agent-a', ?, 'sha', 'transcript', ?, ?, ?, ?, 'first', ?)`,
		).run(path, path, path, NOW, endedAt, NOW);
	}
}

let passes = 0;
function afterUpdate(db: Connection, sql: string): { readonly stale: boolean; readonly bumped: number } {
	const id = `pass-${++passes}`;
	db.prepare(
		"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, 'agent-a', 'incremental-content', 'running')",
	).run(id);
	const before = db.prepare("SELECT revision FROM memory_md_heads WHERE agent_id = 'agent-a'").get();
	expect(db.prepare("SELECT head_base_revision AS base FROM dreaming_passes WHERE id = ?").get(id)).toEqual({
		base: before?.revision ?? null,
	});
	db.exec(sql);
	const base = db.prepare("SELECT head_base_revision AS base FROM dreaming_passes WHERE id = ?").get(id)?.base;
	const revision = db.prepare("SELECT revision FROM memory_md_heads WHERE agent_id = 'agent-a'").get()?.revision;
	db.prepare("UPDATE dreaming_passes SET status = 'completed' WHERE id = ?").run(id);
	return { stale: base === -1, bumped: Number(revision) - Number(before?.revision) };
}

function assertArtifactFreshness(db: Connection): void {
	seed(db);
	expect(afterUpdate(db, "UPDATE memory_artifacts SET content = 'appended' WHERE source_path = 'live.md'")).toEqual({
		stale: false,
		bumped: 0,
	});
	for (const sql of [
		"UPDATE memory_artifacts SET content = 'rewritten' WHERE source_path = 'finished.md'",
		"UPDATE memory_artifacts SET is_deleted = 1 WHERE source_path = 'live.md'",
		"UPDATE memory_artifacts SET ended_at = NULL WHERE source_path = 'finished.md'",
		"UPDATE memory_artifacts SET agent_id = 'agent-b' WHERE source_path = 'live.md'",
	]) {
		expect(afterUpdate(db, sql)).toEqual({ stale: true, bumped: 1 });
	}
	db.prepare("UPDATE memory_artifacts SET agent_id = 'agent-a', ended_at = ? WHERE source_path = 'live.md'").run(NOW);
	expect(afterUpdate(db, "DELETE FROM memory_artifacts WHERE source_path = 'live.md'")).toEqual({
		stale: true,
		bumped: 1,
	});
}

test("live transcript artifact appends keep running content passes fresh", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ now: NOW });
		assertArtifactFreshness(db);
	} finally {
		db.close();
	}
});

test("artifact head freshness upgrades a v200 database and reruns idempotently", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 200, now: NOW });
		up(db);
		up(db);
		expect(
			db
				.prepare(
					"SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'trigger' AND name = 'memory_artifacts_head_freshness_au'",
				)
				.get(),
		).toEqual({ count: 1 });
		assertArtifactFreshness(db);
	} finally {
		db.close();
	}
});
