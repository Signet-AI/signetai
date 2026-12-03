import type { MigrationArtifacts, MigrationDb } from "./contract";

export const EVERYONE_GROUP_ID = "everyone";
const NAME = "Everyone";

export const artifacts: MigrationArtifacts = {
	tables: ["groups", "group_members", "users"],
};

const MEMBER_INSERT = `INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT '${EVERYONE_GROUP_ID}',NEW.id,'member','signet',COALESCE(NEW.updated_at,NEW.created_at) WHERE NEW.status='active' AND EXISTS(SELECT 1 FROM groups WHERE id='${EVERYONE_GROUP_ID}')`;

export function up(db: MigrationDb): void {
	for (const table of ["groups", "group_members", "users"])
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))
			throw new Error(`Migration 194 requires the ${table} table`);
	const now = new Date().toISOString();
	const taken = db.prepare("SELECT id FROM groups WHERE name=? AND id<>?").get(NAME, EVERYONE_GROUP_ID);
	if (taken) {
		let suffix = 2;
		while (db.prepare("SELECT 1 FROM groups WHERE name=?").get(`${NAME} (${suffix})`)) suffix += 1;
		db.prepare("UPDATE groups SET name=?,updated_at=? WHERE id=?").run(`${NAME} (${suffix})`, now, String(taken.id));
	}
	db.prepare(
		"INSERT INTO groups (id,name,description,managed_by,idp_group,created_at,updated_at) VALUES (?,?,NULL,'signet',NULL,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,managed_by='signet',idp_group=NULL,updated_at=excluded.updated_at WHERE groups.name IS NOT excluded.name OR groups.managed_by<>'signet' OR groups.idp_group IS NOT NULL",
	).run(EVERYONE_GROUP_ID, NAME, now, now);
	db.prepare(
		"DELETE FROM group_members WHERE group_id=? AND user_id NOT IN (SELECT id FROM users WHERE status='active')",
	).run(EVERYONE_GROUP_ID);
	db.prepare(
		"UPDATE group_members SET role='member',managed_by='signet' WHERE group_id=? AND (role<>'member' OR managed_by<>'signet')",
	).run(EVERYONE_GROUP_ID);
	db.prepare(
		"INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT ?,id,'member','signet',COALESCE(created_at,?) FROM users WHERE status='active'",
	).run(EVERYONE_GROUP_ID, now);
	db.exec(`
		DROP TRIGGER IF EXISTS users_everyone_insert;
		CREATE TRIGGER users_everyone_insert AFTER INSERT ON users BEGIN ${MEMBER_INSERT}; END;
		DROP TRIGGER IF EXISTS users_everyone_status;
		CREATE TRIGGER users_everyone_status AFTER UPDATE OF status ON users WHEN OLD.status IS NOT NEW.status BEGIN
			DELETE FROM group_members WHERE group_id='${EVERYONE_GROUP_ID}' AND user_id=NEW.id AND NEW.status<>'active';
			${MEMBER_INSERT};
		END;
		DROP TRIGGER IF EXISTS users_everyone_delete;
		CREATE TRIGGER users_everyone_delete AFTER DELETE ON users BEGIN
			DELETE FROM group_members WHERE group_id='${EVERYONE_GROUP_ID}' AND user_id=OLD.id;
		END;
		DROP TRIGGER IF EXISTS groups_everyone_delete;
		CREATE TRIGGER groups_everyone_delete BEFORE DELETE ON groups WHEN OLD.id='${EVERYONE_GROUP_ID}' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS groups_everyone_update;
		CREATE TRIGGER groups_everyone_update BEFORE UPDATE OF id,name,managed_by,idp_group ON groups WHEN OLD.id='${EVERYONE_GROUP_ID}' AND (NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name OR NEW.managed_by IS NOT 'signet' OR NEW.idp_group IS NOT NULL) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_insert;
		CREATE TRIGGER group_members_everyone_insert BEFORE INSERT ON group_members WHEN NEW.group_id='${EVERYONE_GROUP_ID}' AND (NEW.role<>'member' OR NEW.managed_by<>'signet' OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND status='active')) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_update;
		CREATE TRIGGER group_members_everyone_update BEFORE UPDATE ON group_members WHEN OLD.group_id='${EVERYONE_GROUP_ID}' OR NEW.group_id='${EVERYONE_GROUP_ID}' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_delete;
		CREATE TRIGGER group_members_everyone_delete BEFORE DELETE ON group_members WHEN OLD.group_id='${EVERYONE_GROUP_ID}' AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id AND status='active') BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
	`);
}
