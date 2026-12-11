use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "session_summaries", "source_type", "TEXT")?;
    super::helpers::add_column(db, "session_summaries", "source_ref", "TEXT")?;
    super::helpers::add_column(db, "session_summaries", "meta_json", "TEXT")?;

    db.execute_batch(
        r###"
		UPDATE session_summaries
		SET source_type = CASE
			WHEN source_type IS NOT NULL THEN source_type
			WHEN kind = 'session' THEN 'summary'
			WHEN kind IN ('arc', 'epoch') THEN 'condensation'
			ELSE kind
		END
		WHERE source_type IS NULL;

		CREATE INDEX IF NOT EXISTS idx_summaries_source_type
			ON session_summaries(source_type);
		CREATE INDEX IF NOT EXISTS idx_summaries_source_ref
			ON session_summaries(source_ref);
	"###,
    )?;

    Ok(())
}
