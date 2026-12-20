use crate::compartments::columns;
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &["idx_user_invites_mail_token"],
    triggers: &[],
    columns: &[super::ColumnArtifact {
        table: "user_invites",
        column: "mail_token_hash",
        optional: false,
    }],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let fields = columns(conn, "user_invites")?;
    if fields.is_empty() {
        return Ok(());
    }
    if !fields.contains("mail_token_hash") {
        conn.execute_batch(r###"ALTER TABLE user_invites ADD COLUMN mail_token_hash TEXT"###)?;
    }
    conn.execute_batch(r###"CREATE UNIQUE INDEX IF NOT EXISTS idx_user_invites_mail_token ON user_invites (mail_token_hash) WHERE mail_token_hash IS NOT NULL"###)?;

    Ok(())
}
