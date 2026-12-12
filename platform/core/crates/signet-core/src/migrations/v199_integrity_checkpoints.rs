use crate::{Connection, Error, Result};

pub fn up(_conn: &mut dyn Connection, _ctx: &super::Context) -> Result<()> {
    Err(Error::Unsupported(
        "migration 199 integrity checkpoint adoption".into(),
    ))
}
