use super::{add_column, has_table};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    if has_table(conn, "dreaming_evidence_consumption")? {
        add_column(
            conn,
            "dreaming_evidence_consumption",
            "cursor_basis",
            r###"TEXT NOT NULL DEFAULT 'delivery' CHECK (cursor_basis IN ('delivery', 'review'))"###,
        )?;
        add_column(
            conn,
            "dreaming_evidence_consumption",
            "stalled_passes",
            r###"INTEGER NOT NULL DEFAULT 0 CHECK (stalled_passes >= 0)"###,
        )?;
    }
    Ok(())
}
