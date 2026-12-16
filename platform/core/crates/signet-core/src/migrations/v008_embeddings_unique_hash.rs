use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if !super::helpers::has_table(db, "embeddings")? {
        return Ok(());
    }
    db.execute_batch(
        r###"
		DELETE FROM embeddings
		WHERE rowid NOT IN (
			SELECT MIN(rowid) FROM embeddings
			GROUP BY content_hash
		)
	"###,
    )?;
    db.execute_batch(r###"DROP INDEX IF EXISTS idx_embeddings_hash"###)?;
    db.execute_batch(
        r###"
		CREATE UNIQUE INDEX IF NOT EXISTS idx_embeddings_content_hash_unique
			ON embeddings(content_hash)
	"###,
    )?;

    Ok(())
}
