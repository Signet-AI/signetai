use crate::{Connection, Result};
pub(super) fn up(db: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    db.execute_batch(
        r###"
		UPDATE entities
		SET canonical_name = REPLACE(REPLACE(REPLACE(
			LOWER(TRIM(name)),
			'  ', ' '), '  ', ' '), '  ', ' ')
		WHERE canonical_name IS NULL
	"###,
    )?;

    Ok(())
}
