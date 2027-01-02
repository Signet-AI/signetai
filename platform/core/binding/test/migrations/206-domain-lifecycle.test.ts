import { expect, test } from "bun:test";
import { createMigrationDb, migrationAt } from "./fixture.ts";

const now = "2026-12-27T00:00:00.000Z";
const tables = [
	"memory_jobs",
	"transcript_capture_jobs",
	"board_posts",
	"board_projection_recipients",
	"agent_purge_progress",
	"agent_purge_artifacts",
];

function artifacts(db: ReturnType<typeof createMigrationDb>): unknown {
	return {
		columns: tables.map((table) => db.prepare("SELECT name, type FROM pragma_table_info(?) ORDER BY cid").all(table)),
		fence: db
			.prepare("SELECT name, type, tbl_name, sql FROM sqlite_schema WHERE name GLOB 'agent_write_fence*' ORDER BY name")
			.all(),
	};
}

test("v206 preserves existing attempt caps and rows on upgrade and repeat", () => {
	const upgraded = createMigrationDb();
	const fresh = createMigrationDb();
	try {
		upgraded.migrate({ targetVersion: 205, now });
		upgraded
			.prepare(
				"INSERT INTO memory_jobs (id, job_type, status, max_attempts, created_at, updated_at) VALUES ('doc-job', 'document_ingest', 'pending', 2, ?, ?)",
			)
			.run(now, now);
		upgraded
			.prepare(
				"INSERT INTO transcript_capture_jobs (id, agent_id, harness, session_id, transcript, captured_at, status, error, created_at, updated_at) VALUES ('capture', 'other', 'codex', 'session', 'evidence', ?, 'dead', 'legacy error', ?, ?)",
			)
			.run(now, now, now);
		expect(upgraded.migrate({ targetVersion: 206, now }).applied).toEqual([206]);
		expect(fresh.migrate({ targetVersion: 206, now }).applied.at(-1)).toBe(206);
		const once = artifacts(upgraded);
		expect(once).toEqual(artifacts(fresh));
		upgraded
			.prepare(
				"INSERT INTO agent_purge_progress (agent_id, job_id, generation, phase, updated_at) VALUES ('other', 'purge', 1, 'artifacts', ?)",
			)
			.run(now);
		upgraded.exec(
			"INSERT INTO agent_purge_artifacts (job_id, generation, artifact_key, kind, path) VALUES ('purge', 1, 'head', 'generated_head', 'MEMORY.md'); UPDATE memory_jobs SET settled_request_id='settled' WHERE id='doc-job'",
		);
		const insert = upgraded.prepare(
			"INSERT INTO memories (id, agent_id, content, created_at, updated_at) VALUES (?, ?, 'late write', ?, ?)",
		);
		expect(() => insert.run("late", "other", now, now)).toThrow(/agent_write_fenced/);
		migrationAt(206)(upgraded);
		insert.run("peer", "peer", now, now);
		expect(() => insert.run("late-again", "other", now, now)).toThrow(/agent_write_fenced/);
		expect(
			upgraded
				.prepare(
					"SELECT artifact_key, path, removed_at FROM agent_purge_artifacts WHERE job_id = 'purge' AND generation = 1",
				)
				.get(),
		).toEqual({ artifact_key: "head", path: "MEMORY.md", removed_at: null });
		expect(artifacts(upgraded)).toEqual(once);
		expect(upgraded.migrate({ targetVersion: 206, now }).applied).toEqual([]);
		expect(
			upgraded
				.prepare(
					"SELECT max_attempts, lease_generation, lease_expires_at, settled_request_id FROM memory_jobs WHERE id='doc-job'",
				)
				.get(),
		).toEqual({ max_attempts: 2, lease_generation: 0, lease_expires_at: null, settled_request_id: "settled" });
		expect(
			upgraded
				.prepare(
					"SELECT agent_id, transcript, status, error, failure_phase, next_attempt_at FROM transcript_capture_jobs WHERE id='capture'",
				)
				.get(),
		).toEqual({
			agent_id: "other",
			transcript: "evidence",
			status: "dead",
			error: "legacy error",
			failure_phase: null,
			next_attempt_at: null,
		});
	} finally {
		upgraded.close();
		fresh.close();
	}
});

for (const [table, insertSql] of [
	["agents", "INSERT INTO agents (id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)"],
	["api_keys", "INSERT INTO api_keys (id,prefix,name,key_hash,agent_id,created_at) VALUES (?1,?1,?1,'fixture',?1,?2)"],
] as const) {
	test(`v206 restores the write fence in the same run as ${table}`, () => {
		const db = createMigrationDb();
		try {
			db.migrate({ now });
			const original = artifacts(db);
			db.prepare(
				"INSERT INTO agent_purge_progress (agent_id,job_id,generation,phase,updated_at) VALUES ('removed','purge',1,'complete',?)",
			).run(now);
			db.exec(`PRAGMA foreign_keys=OFF; DROP TABLE ${table}`);
			const repair = db.migrate({ now });
			expect(repair.repairedVersions).toContain(202);
			expect(repair.repairedVersions).toContain(206);
			expect(artifacts(db)).toEqual(original);
			const insert = db.prepare(insertSql);
			expect(() => insert.run("removed", now)).toThrow(/agent_write_fenced/);
			insert.run("peer", now);
			expect(db.migrate({ now }).applied).toEqual([]);
		} finally {
			db.close();
		}
	});
}

for (const from of [204, 205]) {
	test(`v206 keeps every trigger of an upgrade from ${from}`, () => {
		const upgraded = createMigrationDb();
		const fresh = createMigrationDb();
		const triggers = (db: ReturnType<typeof createMigrationDb>) =>
			db.prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type='trigger' ORDER BY name").all();
		const added = `CREATE TRIGGER "user ""added"" trigger" AFTER INSERT ON memory_jobs BEGIN SELECT NEW.id; END`;
		try {
			upgraded.migrate({ targetVersion: from, now });
			upgraded.exec(added);
			upgraded.migrate({ now });
			fresh.migrate({ now });
			fresh.exec(added);
			expect(triggers(upgraded)).toEqual(triggers(fresh));
		} finally {
			upgraded.close();
			fresh.close();
		}
	});
}
