use super::add_column;
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    add_column(conn, "entity_attributes", "occurred_start", r###"TEXT"###)?;
    add_column(conn, "entity_attributes", "occurred_end", r###"TEXT"###)?;
    add_column(conn, "entity_attributes", "valid_from", r###"TEXT"###)?;
    add_column(conn, "entity_attributes", "valid_until", r###"TEXT"###)?;
    add_column(conn, "entity_attributes", "time_precision", r###"TEXT"###)?;
    Ok(())
}
