use crate::storage::sqlite_error;
use signet_core::{
    Error, Result,
    maintenance_contract::{StorageSnapshotRequest, StorageSnapshotResponse},
};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

pub fn snapshot(
    storage: &mut crate::Sqlite,
    request: &StorageSnapshotRequest,
) -> Result<StorageSnapshotResponse> {
    request.principal.require_workspace()?;
    request.budget.validate()?;
    storage.require_live_owner()?;
    time::OffsetDateTime::parse(&request.now, &time::format_description::well_known::Rfc3339)
        .map_err(|e| Error::Invalid(e.to_string()))?;
    if !storage.db.is_autocommit() {
        return Err(Error::Invalid(
            "Snapshot cannot run inside a transaction".into(),
        ));
    }
    let path = Path::new(&request.destination);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        || request.destination.starts_with("//")
        || request.destination.starts_with("\\\\")
    {
        return Err(Error::Invalid(
            "Snapshot destination must be an absolute local path without traversal".into(),
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| Error::Invalid("Snapshot parent required".into()))?
        .canonicalize()
        .map_err(|e| Error::Invalid(e.to_string()))?;
    let destination = parent.join(
        path.file_name()
            .ok_or_else(|| Error::Invalid("Snapshot filename required".into()))?,
    );
    let page_count: u32 = storage
        .db
        .query_row("PRAGMA page_count", [], |r| r.get(0))
        .map_err(sqlite_error)?;
    let page_size: u32 = storage
        .db
        .query_row("PRAGMA page_size", [], |r| r.get(0))
        .map_err(sqlite_error)?;
    let logical_bytes = u64::from(page_count).saturating_mul(u64::from(page_size));
    if logical_bytes > request.budget.max_bytes {
        return Err(Error::LimitExceeded("Snapshot exceeds byte budget".into()));
    }
    let (database_bytes, wal_bytes) = match storage.db.path() {
        Some(source) if !source.is_empty() => (
            file_bytes(Path::new(source))?,
            file_bytes(Path::new(&format!("{source}-wal")))?,
        ),
        _ => (logical_bytes, 0),
    };
    let required_bytes = logical_bytes
        .max(database_bytes)
        .saturating_add(wal_bytes)
        .saturating_add(16 * 1024 * 1024);
    if required_bytes > request.free_bytes {
        return Err(Error::LimitExceeded(
            "Snapshot free-space admission failed".into(),
        ));
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    storage.require_live_owner()?;
    let file = options
        .open(&destination)
        .map_err(|e| Error::Invalid(e.to_string()))?;
    drop(file);
    let started = Instant::now();
    let deadline = Duration::from_millis(request.budget.deadline_ms);
    let max_work = request.budget.max_work_units;
    let result = (|| {
        let destination_db = rusqlite::Connection::open(&destination).map_err(sqlite_error)?;
        let backup = unsafe {
            rusqlite::ffi::sqlite3_backup_init(
                destination_db.handle(),
                c"main".as_ptr(),
                storage.db.handle(),
                c"main".as_ptr(),
            )
        };
        if backup.is_null() {
            return Err(Error::Invalid(
                "Snapshot backup initialization failed".into(),
            ));
        }
        let copy = (|| {
            let mut work = 0u64;
            loop {
                storage.require_live_owner()?;
                if started.elapsed() >= deadline {
                    return Err(Error::Deadline);
                }
                work = work.saturating_add(1);
                if work > max_work {
                    return Err(Error::LimitExceeded("Snapshot work budget exceeded".into()));
                }
                let code = unsafe { rusqlite::ffi::sqlite3_backup_step(backup, 64) };
                match code {
                    rusqlite::ffi::SQLITE_DONE => return Ok(()),
                    rusqlite::ffi::SQLITE_OK => (),
                    code => {
                        return Err(sqlite_error(rusqlite::Error::SqliteFailure(
                            rusqlite::ffi::Error::new(code),
                            None,
                        )));
                    }
                }
            }
        })();
        let finished = unsafe { rusqlite::ffi::sqlite3_backup_finish(backup) };
        copy?;
        storage.require_live_owner()?;
        if finished != rusqlite::ffi::SQLITE_OK {
            return Err(sqlite_error(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(finished),
                None,
            )));
        }
        destination_db
            .execute_batch("PRAGMA journal_mode=DELETE")
            .map_err(sqlite_error)?;
        drop(destination_db);
        if started.elapsed() >= deadline {
            return Err(Error::Deadline);
        }
        let mut verify = crate::Sqlite::open(
            destination
                .to_str()
                .ok_or_else(|| Error::Invalid("Snapshot path must be UTF-8".into()))?,
            true,
            false,
            false,
            false,
        )?;
        let mut verification_budget = request.budget.clone();
        verification_budget.deadline_ms = request
            .budget
            .deadline_ms
            .saturating_sub(u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX));
        if verification_budget.deadline_ms == 0 {
            return Err(Error::Deadline);
        }
        verify.inherit_owner_fence(storage);
        let guarded = verify.begin_guarded_maintenance()?;
        let checked = signet_core::Connection::integrity_check(
            &mut verify,
            &signet_core::maintenance_contract::IntegrityCheckMode::Quick,
            None,
            &verification_budget,
        );
        let checked = verify.end_guarded_maintenance(guarded, checked)?;
        storage.require_live_owner()?;
        if !checked.ok {
            return Err(Error::Invalid("Snapshot verification failed".into()));
        }
        let has_migrations: bool = verify.db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations')", [], |r| r.get(0)).map_err(sqlite_error)?;
        let schema_version = if has_migrations {
            verify
                .db
                .query_row(
                    "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
                    [],
                    |r| r.get(0),
                )
                .map_err(sqlite_error)?
        } else {
            0
        };
        if std::fs::metadata(&destination)
            .map_err(|e| Error::Invalid(e.to_string()))?
            .len()
            > request.budget.max_bytes
        {
            return Err(Error::LimitExceeded("Snapshot exceeds byte budget".into()));
        }
        if started.elapsed() >= deadline {
            return Err(Error::Deadline);
        }
        storage.require_live_owner()?;
        Ok(StorageSnapshotResponse {
            snapshot_path: destination.to_string_lossy().into_owned(),
            schema_version,
            complete: true,
        })
    })();
    if let Err(ref primary) = result {
        remove_artifact(&destination).map_err(|cleanup| {
            Error::Invalid(format!(
                "Snapshot failed: {primary}; artifact cleanup failed: {cleanup}"
            ))
        })?;
    }
    result.map_err(|error| match error {
        Error::Sqlite { code, .. } if code & 255 == rusqlite::ffi::SQLITE_INTERRUPT => {
            if started.elapsed() >= deadline {
                Error::Deadline
            } else {
                Error::LimitExceeded("Snapshot work budget exceeded".into())
            }
        }
        error => error,
    })
}

fn file_bytes(path: &Path) -> Result<u64> {
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(metadata.len()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(error) => Err(Error::Invalid(error.to_string())),
    }
}

pub(crate) fn remove_artifact(path: &Path) -> Result<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut name = path.as_os_str().to_os_string();
        name.push(suffix);
        match std::fs::remove_file(name) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(error) => return Err(Error::Invalid(error.to_string())),
        }
    }
    Ok(())
}
