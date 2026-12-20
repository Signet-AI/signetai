use crate::{Connection, Result};

pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["email_settings", "email_outbox", "password_reset_tokens"],
    indexes: &[
        "idx_email_outbox_due",
        "idx_email_outbox_ref",
        "idx_email_outbox_finished",
        "idx_password_reset_user",
    ],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS email_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			preset TEXT NOT NULL,
			host TEXT NOT NULL,
			port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
			security TEXT NOT NULL CHECK (security IN ('tls','starttls','none')),
			username TEXT,
			password_ref TEXT,
			from_name TEXT NOT NULL,
			from_address TEXT NOT NULL,
			reply_to TEXT,
			password_reset INTEGER NOT NULL DEFAULT 1,
			updated_at TEXT NOT NULL,
			updated_by TEXT
		);
		CREATE TABLE IF NOT EXISTS email_outbox (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL CHECK (kind IN ('invite','password_reset')),
			ref_id TEXT,
			recipient TEXT NOT NULL,
			subject TEXT NOT NULL,
			body_text TEXT,
			body_html TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued','sent','failed','cancelled')),
			attempts INTEGER NOT NULL DEFAULT 0,
			next_attempt_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			sent_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox (status, next_attempt_at);
		CREATE INDEX IF NOT EXISTS idx_email_outbox_ref ON email_outbox (ref_id, created_at);
		CREATE INDEX IF NOT EXISTS idx_email_outbox_finished ON email_outbox (status, updated_at);
		CREATE TABLE IF NOT EXISTS password_reset_tokens (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			token_hash TEXT UNIQUE NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			used_at TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens (user_id, used_at);
	"###,
    )?;

    Ok(())
}
