use crate::compartments::{exists, query, run};
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["groups", "group_members", "users"],
    indexes: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    for table in ["groups", "group_members", "users"] {
        if !exists(conn, table)? {
            return Err(crate::Error::Invalid(format!(
                "Migration 194 requires the {table} table"
            )));
        }
    }
    let now = query(conn, "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') now", &[])?
        .first("now")
        .cloned()
        .unwrap_or(crate::Value::Null);
    let taken = query(
        conn,
        "SELECT id FROM groups WHERE name=? AND id<>?",
        &["Everyone".into(), "everyone".into()],
    )?;
    if !taken.is_empty() {
        let mut suffix = 2;
        while !query(
            conn,
            "SELECT 1 FROM groups WHERE name=?",
            &[format!("Everyone ({suffix})").into()],
        )?
        .is_empty()
        {
            suffix += 1;
        }
        run(
            conn,
            "UPDATE groups SET name=?,updated_at=? WHERE id=?",
            &[
                format!("Everyone ({suffix})").into(),
                now.clone(),
                taken.first("id").cloned().unwrap_or(crate::Value::Null),
            ],
        )?;
    }
    run(
        conn,
        "INSERT INTO groups (id,name,description,managed_by,idp_group,created_at,updated_at) VALUES (?,?,NULL,'signet',NULL,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,managed_by='signet',idp_group=NULL,updated_at=excluded.updated_at WHERE groups.name IS NOT excluded.name OR groups.managed_by<>'signet' OR groups.idp_group IS NOT NULL",
        &[
            "everyone".into(),
            "Everyone".into(),
            now.clone(),
            now.clone(),
        ],
    )?;
    run(
        conn,
        "DELETE FROM group_members WHERE group_id=? AND user_id NOT IN (SELECT id FROM users WHERE status='active')",
        &["everyone".into()],
    )?;
    run(
        conn,
        "UPDATE group_members SET role='member',managed_by='signet' WHERE group_id=? AND (role<>'member' OR managed_by<>'signet')",
        &["everyone".into()],
    )?;
    run(
        conn,
        "INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT ?,id,'member','signet',COALESCE(created_at,?) FROM users WHERE status='active'",
        &["everyone".into(), now],
    )?;
    conn.execute_batch(r###"
		DROP TRIGGER IF EXISTS users_everyone_insert;
		CREATE TRIGGER users_everyone_insert AFTER INSERT ON users BEGIN INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT 'everyone',NEW.id,'member','signet',COALESCE(NEW.updated_at,NEW.created_at) WHERE NEW.status='active' AND EXISTS(SELECT 1 FROM groups WHERE id='everyone'); END;
		DROP TRIGGER IF EXISTS users_everyone_status;
		CREATE TRIGGER users_everyone_status AFTER UPDATE OF status ON users WHEN OLD.status IS NOT NEW.status BEGIN
			DELETE FROM group_members WHERE group_id='everyone' AND user_id=NEW.id AND NEW.status<>'active';
			INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT 'everyone',NEW.id,'member','signet',COALESCE(NEW.updated_at,NEW.created_at) WHERE NEW.status='active' AND EXISTS(SELECT 1 FROM groups WHERE id='everyone');
		END;
		DROP TRIGGER IF EXISTS users_everyone_delete;
		CREATE TRIGGER users_everyone_delete AFTER DELETE ON users BEGIN
			DELETE FROM group_members WHERE group_id='everyone' AND user_id=OLD.id;
		END;
		DROP TRIGGER IF EXISTS groups_everyone_delete;
		CREATE TRIGGER groups_everyone_delete BEFORE DELETE ON groups WHEN OLD.id='everyone' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS groups_everyone_update;
		CREATE TRIGGER groups_everyone_update BEFORE UPDATE OF id,name,managed_by,idp_group ON groups WHEN OLD.id='everyone' AND (NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name OR NEW.managed_by IS NOT 'signet' OR NEW.idp_group IS NOT NULL) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_insert;
		CREATE TRIGGER group_members_everyone_insert BEFORE INSERT ON group_members WHEN NEW.group_id='everyone' AND (NEW.role<>'member' OR NEW.managed_by<>'signet' OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND status='active')) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_update;
		CREATE TRIGGER group_members_everyone_update BEFORE UPDATE ON group_members WHEN OLD.group_id='everyone' OR NEW.group_id='everyone' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
		DROP TRIGGER IF EXISTS group_members_everyone_delete;
		CREATE TRIGGER group_members_everyone_delete BEFORE DELETE ON group_members WHEN OLD.group_id='everyone' AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id AND status='active') BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
	"###)?;

    Ok(())
}
