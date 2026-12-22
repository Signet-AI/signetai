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

test("upgrading stales only current heads that cite an unfinished artifact, once", () => {
	const db = createMigrationDb();
	try {
		db.migrate({ targetVersion: 200, now: NOW });
		for (const agent of [
			"agent-live",
			"agent-alias",
			"agent-done",
			"agent-old",
			"agent-shadow",
			"agent-typed",
			"agent-hidden",
			"agent-prefixed",
			"agent-tab",
		]) {
			db.prepare(
				"INSERT INTO agents (id, name, read_policy, created_at, updated_at) VALUES (?, ?, 'isolated', ?, ?)",
			).run(agent, agent, NOW, NOW);
		}
		db.prepare("INSERT INTO compartments (id, key, created_at) VALUES (9, 'hidden', ?)").run(NOW);
		const EARLIER = "2026-12-20T00:00:00.000Z";
		for (const [agent, path, session, endedAt, capturedAt, compartment] of [
			["agent-live", "live.md", "live-session", null, NOW, null],
			["agent-alias", "alias.md", "alias-session", null, NOW, null],
			["agent-done", "done.md", "done-session", NOW, NOW, null],
			["agent-old", "old.md", "old-session", null, NOW, null],
			["agent-shadow", "shadow-live.md", "shadow-session", null, EARLIER, null],
			["agent-shadow", "shadow-done.md", "shadow-session", NOW, NOW, null],
			["agent-typed", "typed.md", "typed-session", null, NOW, null],
			["agent-hidden", "hidden-live.md", "hidden-session", null, EARLIER, null],
			["agent-hidden", "hidden-done.md", "hidden-session", NOW, NOW, 9],
			["agent-prefixed", "prefixed-live.md", "prefixed-session", null, EARLIER, null],
			["agent-prefixed", "prefixed-done.md", "session:session:prefixed-session", NOW, NOW, null],
			["agent-tab", "tab.md", "tab-session", null, NOW, null],
		] as const) {
			db.prepare(
				`INSERT INTO memory_artifacts (agent_id, source_path, source_sha256, source_kind, session_id, session_key, session_token, captured_at, ended_at, content, updated_at, compartment_id)
				 VALUES (?, ?, 'sha', 'transcript', ?, ?, ?, ?, ?, 'evidence', ?, ?)`,
			).run(agent, path, session, session, `${path}-token`, capturedAt, endedAt, NOW, compartment);
		}
		const head = (
			agent: string,
			compartment: number | null,
			ref: string | Record<string, unknown>,
			current: number,
		) => {
			const revisionId = `${agent}-revision`;
			db.prepare(
				`INSERT INTO memory_head_revisions (id, agent_id, revision, content, content_hash, rendered_token_count, pass_id, base_revision, base_hash, created_at, compartment_id, is_current)
				 VALUES (?, ?, 3, '- evidence', 'hash', 2, 'old-pass', 2, 'base', ?, ?, ?)`,
			).run(revisionId, agent, NOW, compartment, current);
			db.prepare(
				`INSERT INTO memory_head_revision_entries (agent_id, revision, entry_id, ordinal, operation, provenance_json, compartment_id, pass_id, revision_id)
				 VALUES (?, 3, 'entry', 0, 'add', ?, ?, 'old-pass', ?)`,
			).run(
				agent,
				JSON.stringify([typeof ref === "string" ? { source_ref: ref, quote: "evidence" } : ref]),
				compartment,
				revisionId,
			);
			if (compartment === null)
				db.prepare(
					"INSERT INTO memory_md_heads (agent_id, content, content_hash, revision, updated_at, revision_id, is_current) VALUES (?, '- evidence', 'hash', 3, ?, ?, ?)",
				).run(agent, NOW, revisionId, current);
		};
		head("agent-live", null, "artifact:live.md", 1);
		head("agent-alias", 7, "artifact:session:alias-session", 1);
		head("agent-done", null, "artifact:done.md", 1);
		head("agent-old", null, "artifact:old.md", 0);
		head("agent-shadow", null, "artifact:session:shadow-session", 1);
		head("agent-typed", null, { source_ref: 0, sourceRef: "artifact:typed.md", quote: "evidence" }, 1);
		head("agent-hidden", null, "artifact:session:hidden-session", 1);
		head("agent-prefixed", null, "artifact:session:prefixed-session", 1);
		head("agent-tab", null, "artifact:\ttab-session", 1);
		for (const agent of ["agent-live", "agent-done", "agent-shadow"]) {
			db.prepare(
				"INSERT INTO dreaming_passes (id, agent_id, mode, status) VALUES (?, ?, 'incremental-content', 'running')",
			).run(`${agent}-pass`, agent);
		}
		const state = () => ({
			heads: db.prepare("SELECT agent_id, revision, is_current FROM memory_md_heads ORDER BY agent_id").all(),
			revisions: db.prepare("SELECT agent_id, is_current FROM memory_head_revisions ORDER BY agent_id").all(),
			passes: db.prepare("SELECT agent_id, head_base_revision FROM dreaming_passes ORDER BY agent_id").all(),
		});
		const expected = {
			heads: [
				{ agent_id: "agent-done", revision: 3, is_current: 1 },
				{ agent_id: "agent-hidden", revision: 4, is_current: 0 },
				{ agent_id: "agent-live", revision: 4, is_current: 0 },
				{ agent_id: "agent-old", revision: 3, is_current: 0 },
				{ agent_id: "agent-prefixed", revision: 4, is_current: 0 },
				{ agent_id: "agent-shadow", revision: 3, is_current: 1 },
				{ agent_id: "agent-tab", revision: 4, is_current: 0 },
				{ agent_id: "agent-typed", revision: 4, is_current: 0 },
			],
			revisions: [
				{ agent_id: "agent-alias", is_current: 0 },
				{ agent_id: "agent-done", is_current: 1 },
				{ agent_id: "agent-hidden", is_current: 0 },
				{ agent_id: "agent-live", is_current: 0 },
				{ agent_id: "agent-old", is_current: 0 },
				{ agent_id: "agent-prefixed", is_current: 0 },
				{ agent_id: "agent-shadow", is_current: 1 },
				{ agent_id: "agent-tab", is_current: 0 },
				{ agent_id: "agent-typed", is_current: 0 },
			],
			passes: [
				{ agent_id: "agent-done", head_base_revision: 3 },
				{ agent_id: "agent-live", head_base_revision: -1 },
				{ agent_id: "agent-shadow", head_base_revision: 3 },
			],
		};
		up(db);
		expect(state()).toEqual(expected);
		up(db);
		expect(state()).toEqual(expected);
	} finally {
		db.close();
	}
});
