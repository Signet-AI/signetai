use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection) -> Result<()> {
    db.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS umap_cache (
			id INTEGER PRIMARY KEY,
			dimensions INTEGER NOT NULL,
			embedding_count INTEGER NOT NULL,
			payload TEXT NOT NULL,
			created_at TEXT NOT NULL
		)
	"###,
    )?;

    Ok(())
}
