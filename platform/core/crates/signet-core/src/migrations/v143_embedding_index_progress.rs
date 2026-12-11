use super::{add_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(
        conn,
        "embedding_index_state",
        "migration_phase",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "progress_staged",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "progress_total",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "projection_cursor_last_id",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "projection_cursor_slot",
        r###"TEXT"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "no_progress_ticks",
        r###"INTEGER NOT NULL DEFAULT 0"###,
    )?;
    add_column(
        conn,
        "embedding_index_state",
        "provider_endpoint",
        r###"TEXT"###,
    )?;
    conn.execute_batch(
        r###"
		UPDATE embedding_index_state
		SET provider_endpoint = COALESCE(
			provider_endpoint,
			json_extract(active_profile_json, '$.baseUrl')
		)
		WHERE id = 1
	"###,
    )?;
    if has_table(conn, "embeddings")? && has_table(conn, "embeddings_staging")? {
        conn.execute_batch(r###"
			UPDATE embedding_index_state
			SET migration_phase = COALESCE(migration_phase, CASE WHEN state = 'building' THEN 'staging' END),
				progress_staged = CASE WHEN state = 'building' THEN (SELECT COUNT(*) FROM embeddings_staging) ELSE progress_staged END,
				progress_total = CASE WHEN state = 'building' THEN (SELECT COUNT(*) FROM embeddings) ELSE progress_total END
			WHERE state = 'building'
		"###)?;
    }
    Ok(())
}
