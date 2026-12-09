import { EVERYONE_GROUP_ID, createMigrationDb } from "./fixture.ts";

import type { Connection as Database } from "@signet/core-binding";
import { describe, expect, it } from "bun:test";

import { MIGRATIONS, runMigrations } from "./fixture.ts";

const PRE_195_TRIGGERS = [
	"users_everyone_insert",
	"users_everyone_status",
	"users_everyone_delete",
	"groups_everyone_delete",
	"groups_everyone_update",
	"group_members_everyone_insert",
	"group_members_everyone_update",
	"group_members_everyone_delete",
];

function members(db: Database): unknown[] {
	return db
		.query("SELECT user_id,role,managed_by FROM group_members WHERE group_id=? ORDER BY user_id")
		.all(EVERYONE_GROUP_ID);
}

function rewindTo194(db: Database): void {
	for (const trigger of PRE_195_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
	db.exec(`DELETE FROM group_members WHERE group_id='${EVERYONE_GROUP_ID}'`);
	db.exec(`DELETE FROM groups WHERE id='${EVERYONE_GROUP_ID}'`);
	db.exec("DELETE FROM schema_migrations WHERE version=194");
}

function seedClaimedOrganization(db: Database): void {
	db.exec(`UPDATE organization SET claimed_at='2026-11-01T00:00:00.000Z',claimed_by='admin',name='Acme',organization_agent_id='organization' WHERE id=1;
	INSERT INTO users(id,username,display_name,role,status,created_at) VALUES
		('admin','admin','Admin','admin','active','2026-11-01'),
		('alice','alice','Alice','member','active','2026-11-02'),
		('gone','gone','Gone','member','deactivated','2026-11-03');
	INSERT INTO groups(id,name,created_at) VALUES('grp_eng','Engineering','2026-11-01'),('grp_old','Everyone','2026-11-01');
	INSERT INTO group_members(group_id,user_id,role) VALUES('grp_eng','alice','owner'),('grp_old','admin','owner');
	INSERT INTO agents(id,name,kind,created_at,updated_at) VALUES('organization','Acme','organization','now','now');
	INSERT INTO agents(id,name,kind,owner_user_id,created_at,updated_at) VALUES('personal-alice','Alice','personal','alice','now','now');
	INSERT INTO agents(id,name,kind,owner_group_id,created_at,updated_at) VALUES('agent-eng','Eng','team','grp_eng','now','now');
	INSERT INTO memories(id,content,type,agent_id,visibility,created_at,updated_at) VALUES
		('m-org','shared fact','fact','organization','global','now','now'),
		('m-alice','alice fact','fact','personal-alice','private','now','now');`);
}

function golden(db: Database) {
	return {
		organization: db.query("SELECT name,claimed_at,organization_agent_id,agent_model FROM organization").get(),
		agents: db.query("SELECT id,name,kind,owner_user_id,owner_group_id,archived_at FROM agents ORDER BY id").all(),
		memories: db.query("SELECT id,content,agent_id,visibility,project FROM memories ORDER BY id").all(),
		teams: db
			.query("SELECT group_id,user_id,role,managed_by FROM group_members WHERE group_id<>? ORDER BY group_id,user_id")
			.all(EVERYONE_GROUP_ID),
	};
}

describe("migration 194 everyone team", () => {
	it("creates the built-in team on a fresh database and keeps it in step with active people", () => {
		const db = createMigrationDb(":memory:");
		try {
			runMigrations(db);
			expect(db.query("SELECT id,name,managed_by,idp_group FROM groups").all()).toEqual([
				{ id: EVERYONE_GROUP_ID, name: "Everyone", managed_by: "signet", idp_group: null },
			]);
			db.exec("INSERT INTO users(id,username,display_name,role) VALUES('ann','ann','Ann','member')");
			expect(members(db)).toEqual([{ user_id: "ann", role: "member", managed_by: "signet" }]);
			db.exec("UPDATE users SET status='deactivated' WHERE id='ann'");
			expect(members(db)).toEqual([]);
			db.exec("UPDATE users SET status='active' WHERE id='ann'");
			expect(members(db)).toEqual([{ user_id: "ann", role: "member", managed_by: "signet" }]);
			db.exec("DELETE FROM users WHERE id='ann'");
			expect(members(db)).toEqual([]);
		} finally {
			db.close();
		}
	});

	it("refuses hand edits of the team and its membership", () => {
		const db = createMigrationDb(":memory:");
		try {
			runMigrations(db);
			db.exec("INSERT INTO users(id,username,display_name,role) VALUES('ann','ann','Ann','member')");
			db.exec(
				"INSERT INTO users(id,username,display_name,role,status) VALUES('off','off','Off','member','deactivated')",
			);
			for (const sql of [
				`DELETE FROM groups WHERE id='${EVERYONE_GROUP_ID}'`,
				`UPDATE groups SET name='All' WHERE id='${EVERYONE_GROUP_ID}'`,
				`UPDATE groups SET managed_by='idp',idp_group='all' WHERE id='${EVERYONE_GROUP_ID}'`,
				`DELETE FROM group_members WHERE group_id='${EVERYONE_GROUP_ID}' AND user_id='ann'`,
				`UPDATE group_members SET role='owner' WHERE group_id='${EVERYONE_GROUP_ID}'`,
				`INSERT INTO group_members(group_id,user_id,role) VALUES('${EVERYONE_GROUP_ID}','off','member')`,
				`INSERT INTO group_members(group_id,user_id,role,managed_by) VALUES('${EVERYONE_GROUP_ID}','x','member','idp')`,
			])
				expect(() => db.exec(sql)).toThrow("everyone_team");
			expect(() =>
				db.exec(
					`INSERT OR IGNORE INTO group_members(group_id,user_id,role) VALUES('${EVERYONE_GROUP_ID}','ann','member')`,
				),
			).not.toThrow();
			expect(members(db)).toEqual([{ user_id: "ann", role: "member", managed_by: "signet" }]);
		} finally {
			db.close();
		}
	});

	it("upgrades a claimed organization without changing agents, memories or other teams, idempotently", () => {
		const db = createMigrationDb(":memory:");
		try {
			runMigrations(db);
			rewindTo194(db);
			seedClaimedOrganization(db);
			const before = golden(db);
			runMigrations(db);
			const migration = MIGRATIONS.find((m) => m.version === 194);
			if (!migration) throw new Error("missing migration 194");
			migration.up(db);
			const after = golden(db);
			expect(after.organization).toEqual(before.organization);
			expect(after.agents).toEqual(before.agents);
			expect(after.memories).toEqual(before.memories);
			expect(after.teams).toEqual(before.teams);
			expect(members(db)).toEqual([
				{ user_id: "admin", role: "member", managed_by: "signet" },
				{ user_id: "alice", role: "member", managed_by: "signet" },
			]);
			expect(db.query("SELECT id,name FROM groups ORDER BY id").all()).toEqual([
				{ id: EVERYONE_GROUP_ID, name: "Everyone" },
				{ id: "grp_eng", name: "Engineering" },
				{ id: "grp_old", name: "Everyone (2)" },
			]);
		} finally {
			db.close();
		}
	});

	it("adopts a provider group that already uses the reserved id", () => {
		const db = createMigrationDb(":memory:");
		try {
			runMigrations(db);
			rewindTo194(db);
			db.exec(`INSERT INTO users(id,username,display_name,role,status) VALUES('ann','ann','Ann','member','active'),('off','off','Off','member','deactivated');
			INSERT INTO groups(id,name,managed_by,idp_group) VALUES('${EVERYONE_GROUP_ID}','all-staff','idp','all-staff');
			INSERT INTO group_members(group_id,user_id,role,managed_by) VALUES('${EVERYONE_GROUP_ID}','ann','owner','idp'),('${EVERYONE_GROUP_ID}','off','member','idp');`);
			runMigrations(db);
			expect(db.query("SELECT name,managed_by,idp_group FROM groups WHERE id=?").get(EVERYONE_GROUP_ID)).toEqual({
				name: "Everyone",
				managed_by: "signet",
				idp_group: null,
			});
			expect(members(db)).toEqual([{ user_id: "ann", role: "member", managed_by: "signet" }]);
		} finally {
			db.close();
		}
	});
});
