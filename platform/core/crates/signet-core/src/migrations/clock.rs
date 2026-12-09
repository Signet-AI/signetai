use std::cell::RefCell;

use crate::{Error, Result};

thread_local! {
    static MIGRATION_NOW: RefCell<Option<String>> = const { RefCell::new(None) };
}

struct MigrationTime {
    previous: Option<String>,
}

impl Drop for MigrationTime {
    fn drop(&mut self) {
        MIGRATION_NOW.with(|clock| clock.replace(self.previous.take()));
    }
}

pub fn with_migration_now<T>(now: &str, operation: impl FnOnce() -> Result<T>) -> Result<T> {
    let previous = MIGRATION_NOW.with(|clock| clock.replace(Some(now.to_owned())));
    let _time = MigrationTime { previous };
    operation()
}

pub fn migration_now() -> Result<String> {
    MIGRATION_NOW
        .with(|clock| clock.borrow().clone())
        .ok_or_else(|| Error::Invalid("migration time required".into()))
}
