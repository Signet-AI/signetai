use super::{add_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_table(conn, "cross_agent_messages")? {
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_state",
            r###"TEXT NOT NULL DEFAULT 'pending'"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_attempt_id",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_attempts",
            r###"INTEGER NOT NULL DEFAULT 0"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_lease_token",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_lease_expires_at",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_attempt_started_at",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "delivery_updated_at",
            r###"TEXT"###,
        )?;
        add_column(conn, "cross_agent_messages", "acp_base_url", r###"TEXT"###)?;
        add_column(
            conn,
            "cross_agent_messages",
            "acp_target_agent_name",
            r###"TEXT"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "acp_timeout_ms",
            r###"INTEGER"###,
        )?;
        add_column(
            conn,
            "cross_agent_messages",
            "acp_metadata_json",
            r###"TEXT"###,
        )?;
        conn.execute_batch(r###"
		UPDATE cross_agent_messages
		SET delivery_state = CASE delivery_status
			WHEN 'delivered' THEN 'delivered'
			WHEN 'failed' THEN 'failed'
			ELSE 'pending'
		END
		WHERE delivery_state = 'pending';

		UPDATE cross_agent_messages
		SET delivery_attempt_id = id
		WHERE delivery_attempt_id IS NULL;

		UPDATE cross_agent_messages
		SET delivery_updated_at = created_at
		WHERE delivery_updated_at IS NULL;

		CREATE INDEX IF NOT EXISTS idx_cross_agent_messages_delivery_reconciliation
			ON cross_agent_messages(delivery_path, delivery_state, delivery_lease_expires_at, delivery_updated_at);
	"###)?;
    }
    Ok(())
}
