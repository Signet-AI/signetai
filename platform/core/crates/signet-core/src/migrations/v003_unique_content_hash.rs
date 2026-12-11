use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    super::helpers::add_column(db, "memories", "why", "TEXT")?;
    super::helpers::add_column(db, "memories", "project", "TEXT")?;
    db.execute_batch(r###"DROP INDEX IF EXISTS idx_memories_content_hash"###)?;
    db.execute_batch(
        r###"
		UPDATE memories
		SET content_hash = NULL
		WHERE content_hash IS NOT NULL
		  AND is_deleted = 0
		  AND id NOT IN (
			SELECT id FROM (
				SELECT id, ROW_NUMBER() OVER (
					PARTITION BY content_hash
					ORDER BY created_at DESC, rowid DESC
				) AS rn
				FROM memories
				WHERE content_hash IS NOT NULL
				  AND is_deleted = 0
			) ranked
			WHERE rn = 1
		  )
	"###,
    )?;
    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_content_hash_unique
			ON memories(content_hash)
			WHERE content_hash IS NOT NULL AND is_deleted = 0
	"###,
    )?;

    Ok(())
}
