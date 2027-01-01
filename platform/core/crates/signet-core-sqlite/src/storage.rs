use crate::read_fence::ReadFence;
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{OpenFlags, Statement, StatementStatus, ToSql, ffi};
use signet_core::storage::{
    INDEX_PAGE_WORK_EXCEEDED, MAINTENANCE_VM_STEPS_PER_UNIT as WORK_UNIT_STEPS,
    MAINTENANCE_WORK_EXCEEDED, RowVisitor, index_page_scope,
};
use signet_core::{Changes, Connection, Error, Params, Result, Rows, Value};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, OnceLock, atomic::AtomicBool};
use std::time::Duration;

const NESTED_SCOPE_RESERVE: u64 = 4;

static OWNER_ORPHANED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const SQLITE_CONSTRAINT_COMMITHOOK: i32 = 531;

pub fn sqlite_error(error: rusqlite::Error) -> Error {
    let code = error.sqlite_error().map_or(1, |error| error.extended_code);
    let message = match error {
        rusqlite::Error::SqliteFailure(_, Some(message)) => message,
        rusqlite::Error::SqlInputError { msg, .. } => msg,
        error => error.to_string(),
    };
    Error::Sqlite { code, message }
}

#[derive(Clone, Default)]
struct OwnerFence {
    parent: Option<u32>,
    retired: Option<Arc<AtomicBool>>,
    path: Option<Arc<Path>>,
}

impl OwnerFence {
    fn retired(&self) -> bool {
        self.retired.as_ref().is_some_and(|flag| flag.load(Relaxed))
            || self
                .path
                .as_ref()
                .is_some_and(|path| path.try_exists().unwrap_or(true))
    }

    fn check(&self) -> Result<()> {
        if self.parent.is_some_and(orphaned_from) {
            return Err(Error::OwnerOrphaned);
        }
        if self.retired() {
            return Err(Error::OwnerRetiring);
        }
        Ok(())
    }
}

fn commit_error(error: rusqlite::Error, owner: &OwnerFence) -> Error {
    let error = sqlite_error(error);
    if matches!(
        error,
        Error::Sqlite {
            code: SQLITE_CONSTRAINT_COMMITHOOK,
            ..
        }
    ) {
        return owner.check().err().unwrap_or(error);
    }
    error
}

fn finish_rows(rows: &mut rusqlite::Rows<'_>, owner: &OwnerFence) -> Result<()> {
    while rows
        .next()
        .map_err(|error| commit_error(error, owner))?
        .is_some()
    {}
    Ok(())
}

struct Parameter<'a>(&'a Value);

impl ToSql for Parameter<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(match self.0 {
            Value::Null => ValueRef::Null,
            Value::Integer(value) => ValueRef::Integer(*value),
            Value::Real(value) => ValueRef::Real(*value),
            Value::Text(value) => ValueRef::Text(value.as_bytes()),
            Value::Blob(value) => ValueRef::Blob(value),
        }))
    }
}

pub fn bind(statement: &mut Statement<'_>, params: Params<'_>) -> Result<()> {
    statement.clear_bindings();
    match params {
        Params::None => (),
        Params::Positional(values) => {
            if values.len() > statement.parameter_count() {
                return Err(Error::Sqlite {
                    code: rusqlite::ffi::SQLITE_RANGE,
                    message: format!(
                        "SQLite query expected {} values, received {}",
                        statement.parameter_count(),
                        values.len()
                    ),
                });
            }
            for (i, value) in values.iter().enumerate() {
                statement
                    .raw_bind_parameter(i + 1, Parameter(value))
                    .map_err(sqlite_error)?;
            }
        }
        Params::Named(values) => {
            for (name, value) in values {
                let index = statement
                    .parameter_index(name)
                    .map_err(sqlite_error)?
                    .ok_or_else(|| Error::Invalid(format!("Unknown named parameter {name}")))?;
                statement
                    .raw_bind_parameter(index, Parameter(value))
                    .map_err(sqlite_error)?;
            }
        }
    }
    Ok(())
}

pub fn value(value: ValueRef<'_>) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(value) => Value::Integer(value),
        ValueRef::Real(value) => Value::Real(value),
        ValueRef::Text(value) => Value::Text(String::from_utf8_lossy(value).into_owned()),
        ValueRef::Blob(value) => Value::Blob(value.to_vec()),
    })
}

pub(crate) struct MaintenanceScope {
    started: std::time::Instant,
    fenced: bool,
    budget: signet_core::maintenance_contract::MaintenanceBudget,
    work: std::sync::atomic::AtomicU64,
    page_limit: Option<&'static str>,
    parent: Option<u32>,
}

const PARENT_CHECK_INTERVAL: u64 = 256;

fn parent_process() -> Option<u32> {
    #[cfg(unix)]
    {
        Some(std::os::unix::process::parent_id())
    }
    #[cfg(not(unix))]
    {
        None
    }
}

pub fn owner_orphaned() -> bool {
    OWNER_ORPHANED.load(std::sync::atomic::Ordering::SeqCst)
}

fn orphaned_from(expected: u32) -> bool {
    if parent_process() == Some(expected) {
        return false;
    }
    OWNER_ORPHANED.store(true, std::sync::atomic::Ordering::SeqCst);
    true
}

impl MaintenanceScope {
    pub(crate) fn expired(&self) -> bool {
        self.started.elapsed().as_millis() >= u128::from(self.budget.deadline_ms)
    }

    fn check(&self) -> Result<()> {
        if self.expired() {
            return Err(Error::Deadline);
        }
        let work = self.work.load(Relaxed);
        if work.is_multiple_of(PARENT_CHECK_INTERVAL)
            && let Some(parent) = self.parent
            && orphaned_from(parent)
        {
            return Err(Error::OwnerOrphaned);
        }
        if work > self.budget.max_work_units {
            return Err(Error::LimitExceeded(
                self.page_limit.unwrap_or(MAINTENANCE_WORK_EXCEEDED).into(),
            ));
        }
        Ok(())
    }
}

fn admit(fence: Option<&ReadFence>, statement: &Statement<'_>) -> Result<()> {
    if fence.is_some() && !statement.readonly() {
        return Err(Error::Invalid(
            "Write statement refused inside a fenced maintenance read".into(),
        ));
    }
    Ok(())
}

fn with_progress_hook<F: FnMut() -> bool, T>(
    connection: &mut signet_core::compartment_cache::CompartmentConnection<Sqlite>,
    steps: i32,
    callback: &mut F,
    run: impl FnOnce(&mut dyn Connection) -> Result<T>,
) -> Result<T> {
    use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
    use std::sync::atomic::AtomicPtr;

    let slot = Arc::new(AtomicPtr::new(std::ptr::from_mut(callback).cast::<()>()));
    let registered = slot.clone();
    connection
        .inner()
        .db
        .progress_handler(
            steps,
            Some(move || {
                let callback = registered.load(Relaxed).cast::<F>();
                !callback.is_null() && unsafe { (&mut *callback)() }
            }),
        )
        .map_err(sqlite_error)?;
    let result = catch_unwind(AssertUnwindSafe(|| run(connection)));
    slot.store(std::ptr::null_mut(), Relaxed);
    let restored = connection.inner().install_progress_handler();
    match result {
        Ok(result) => result.and_then(|value| restored.map(|()| value)),
        Err(panic) => resume_unwind(panic),
    }
}

pub struct Sqlite {
    cursors: HashMap<u64, Cursor>,
    retained: HashMap<u64, Statement<'static>>,
    next_statement: u64,
    budgets: Vec<std::sync::Arc<MaintenanceScope>>,
    owner: OwnerFence,
    guarding_maintenance: bool,
    fence: Option<ReadFence>,
    pub(crate) db: Box<rusqlite::Connection>,
    _lock: Option<File>,
    read_guard: bool,
}

unsafe impl Send for Sqlite {}

impl Sqlite {
    pub(crate) fn bind_maintenance_to_parent(
        &mut self,
        expected: u32,
        retirement_path: Option<PathBuf>,
    ) -> Result<()> {
        self.owner.path = retirement_path.map(Arc::from);
        if parent_process().is_some() {
            if orphaned_from(expected) {
                return Err(Error::OwnerOrphaned);
            }
            self.owner.parent = Some(expected);
        }
        self.owner.check()?;
        self.install_commit_guard(false)
    }

    fn install_commit_guard(&mut self, retire: bool) -> Result<()> {
        if let Some(flag) = &self.owner.retired {
            if retire {
                flag.store(true, Relaxed);
            }
            return Ok(());
        }
        let flag = Arc::new(AtomicBool::new(retire));
        let mut owner = self.owner.clone();
        owner.retired = Some(flag.clone());
        let handle = unsafe { self.db.handle() }.expose_provenance();
        self.db
            .commit_hook(Some(move || {
                let db = std::ptr::with_exposed_provenance_mut(handle);
                unsafe {
                    if ffi::sqlite3_txn_state(db, c"main".as_ptr()) == ffi::SQLITE_TXN_WRITE {
                        return owner.check().is_err();
                    }
                    for index in 2.. {
                        let schema = ffi::sqlite3_db_name(db, index);
                        if schema.is_null() {
                            break;
                        }
                        if ffi::sqlite3_txn_state(db, schema) == ffi::SQLITE_TXN_WRITE {
                            return owner.check().is_err();
                        }
                    }
                }
                false
            }))
            .map_err(sqlite_error)?;
        self.owner.retired = Some(flag);
        Ok(())
    }

    pub(crate) fn retire_writes(&mut self) -> Result<()> {
        self.install_commit_guard(true)
    }

    pub(crate) fn writes_retired(&self) -> bool {
        self.owner.retired()
    }

    pub(crate) fn require_live_owner(&self) -> Result<()> {
        self.owner.check()
    }

    pub(crate) fn owner_check(&self) -> impl Fn() -> Result<()> + use<> {
        let owner = self.owner.clone();
        move || owner.check()
    }

    pub(crate) fn inherit_owner_fence(&mut self, owner: &Self) {
        self.owner = owner.owner.clone();
    }

    pub(crate) fn begin_guarded_maintenance(&mut self) -> Result<bool> {
        self.require_live_owner()?;
        if self.guarding_maintenance || (self.owner.retired.is_none()) {
            return Ok(false);
        }
        self.guarding_maintenance = true;
        if let Err(error) = self.install_progress_handler() {
            self.guarding_maintenance = false;
            return Err(error);
        }
        Ok(true)
    }

    pub(crate) fn end_guarded_maintenance<T>(
        &mut self,
        started: bool,
        result: Result<T>,
    ) -> Result<T> {
        if !started {
            return result;
        }
        self.guarding_maintenance = false;
        let reset = self.install_progress_handler();
        match result {
            Err(Error::Sqlite { code, .. }) if code & 255 == ffi::SQLITE_INTERRUPT => {
                self.require_live_owner()?;
                result
            }
            Err(_) => result,
            Ok(value) => reset.map(|()| value),
        }
    }

    pub(crate) fn with_maintenance_budget<R>(
        &mut self,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
        f: impl FnOnce(&mut Self) -> Result<R>,
    ) -> Result<R> {
        self.begin_maintenance_budget(budget)?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(self)));
        let cleanup = self.end_maintenance_budget();
        match result {
            Ok(result) => {
                cleanup?;
                result
            }
            Err(panic) => std::panic::resume_unwind(panic),
        }
    }

    fn begin_budget(
        &mut self,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
        fenced: bool,
    ) -> Result<()> {
        budget.validate_check(&signet_core::maintenance_contract::IntegrityCheckMode::Full)?;
        let started = std::time::Instant::now();
        if fenced
            && unsafe { rusqlite::ffi::sqlite3_txn_state(self.db.handle(), c"main".as_ptr()) }
                == rusqlite::ffi::SQLITE_TXN_NONE
        {
            self.read_header_within(budget.deadline_ms)?;
        }
        let mut admitted = budget.clone();
        let page_limit = if index_page_scope() {
            for parent in &self.budgets {
                parent.check()?;
                let remaining = parent
                    .budget
                    .max_work_units
                    .saturating_sub(parent.work.load(Relaxed));
                admitted.max_work_units = admitted
                    .max_work_units
                    .min(remaining.saturating_sub(NESTED_SCOPE_RESERVE));
            }
            if admitted.max_work_units == 0 {
                return Err(Error::LimitExceeded(MAINTENANCE_WORK_EXCEEDED.into()));
            }
            Some(if admitted.max_work_units < budget.max_work_units {
                MAINTENANCE_WORK_EXCEEDED
            } else {
                INDEX_PAGE_WORK_EXCEEDED
            })
        } else {
            None
        };
        let scope = std::sync::Arc::new(MaintenanceScope {
            started,
            fenced,
            budget: admitted,
            work: std::sync::atomic::AtomicU64::new(0),
            page_limit,
            parent: self.owner.parent,
        });
        self.budgets.push(scope);
        if let Err(error) = self.install_progress_handler() {
            self.budgets.pop();
            return Err(error);
        }
        self.fence_reads();
        Ok(())
    }

    fn remaining(&self) -> Option<Duration> {
        self.budgets
            .iter()
            .map(|scope| {
                Duration::from_millis(scope.budget.deadline_ms)
                    .saturating_sub(scope.started.elapsed())
            })
            .min()
    }

    fn read_header_within(&mut self, deadline_ms: u64) -> Result<()> {
        let deadline = Duration::from_millis(deadline_ms);
        self.waiting_at_most(
            self.remaining().map_or(deadline, |left| left.min(deadline)),
            |conn| {
                conn.db
                    .query_row("PRAGMA schema_version", [], |_| Ok(()))
                    .map_err(sqlite_error)
            },
        )
    }

    fn waiting_at_most<T>(
        &mut self,
        limit: Duration,
        run: impl FnOnce(&mut Self) -> Result<T>,
    ) -> Result<T> {
        if limit.is_zero() {
            return Err(Error::Deadline);
        }
        let configured = self
            .db
            .query_row("PRAGMA busy_timeout", [], |row| row.get::<_, u32>(0))
            .map_err(sqlite_error)?;
        let configured = Duration::from_millis(configured.into());
        self.db
            .busy_timeout(configured.min(limit))
            .map_err(sqlite_error)?;
        let result = run(self);
        self.db.busy_timeout(configured).map_err(sqlite_error)?;
        match result {
            Err(Error::Sqlite { code, .. })
                if limit < configured && code & 0xff == rusqlite::ffi::SQLITE_BUSY =>
            {
                Err(Error::Deadline)
            }
            result => result,
        }
    }

    pub fn begin_job_budget(
        &mut self,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
    ) -> Result<()> {
        self.begin_budget(budget, false)
    }

    fn fence_reads(&mut self) {
        self.fence = None;
        if self.budgets.last().is_some_and(|scope| scope.fenced) {
            self.fence = Some(ReadFence::install(
                unsafe { self.db.handle() },
                &self.budgets,
            ));
        }
    }

    pub fn open(
        path: &str,
        readonly: bool,
        external_lock: bool,
        create: bool,
        require_workspace_lock: bool,
    ) -> Result<Self> {
        Self::open_with_owner_io(
            path,
            readonly,
            external_lock,
            create,
            require_workspace_lock,
            false,
        )
    }

    pub(crate) fn open_with_owner_io(
        path: &str,
        readonly: bool,
        external_lock: bool,
        create: bool,
        require_workspace_lock: bool,
        owner_io: bool,
    ) -> Result<Self> {
        static VEC: OnceLock<i32> = OnceLock::new();
        let rc = *VEC.get_or_init(|| unsafe {
            rusqlite::ffi::sqlite3_auto_extension(Some(std::mem::transmute::<
                unsafe extern "C" fn(),
                unsafe extern "C" fn(
                    *mut rusqlite::ffi::sqlite3,
                    *mut *mut std::ffi::c_char,
                    *const rusqlite::ffi::sqlite3_api_routines,
                ) -> i32,
            >(sqlite_vec::sqlite3_vec_init)))
        });
        if rc != 0 {
            return Err(Error::Sqlite {
                code: rc,
                message: "sqlite-vec registration failed".into(),
            });
        }
        let resolved;
        let path = if path == ":memory:" {
            path
        } else {
            let mut source = Path::new(path).to_path_buf();
            for depth in 0..=40 {
                match std::fs::symlink_metadata(&source) {
                    Ok(metadata) if metadata.file_type().is_symlink() => {
                        if depth == 40 {
                            return Err(Error::WorkspaceLock("symlink depth exceeded".into()));
                        }
                        let target = std::fs::read_link(&source)
                            .map_err(|error| Error::WorkspaceLock(error.to_string()))?;
                        source = if target.is_absolute() {
                            target
                        } else {
                            source
                                .parent()
                                .unwrap_or_else(|| Path::new("."))
                                .join(target)
                        };
                    }
                    Ok(_) => break,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                    Err(error) => return Err(Error::WorkspaceLock(error.to_string())),
                }
            }
            let canonical = match source.canonicalize() {
                Ok(path) => path,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let parent = source
                        .parent()
                        .filter(|path| !path.as_os_str().is_empty())
                        .unwrap_or_else(|| Path::new("."));
                    let parent = parent
                        .canonicalize()
                        .map_err(|error| Error::WorkspaceLock(error.to_string()))?;
                    parent.join(
                        source
                            .file_name()
                            .ok_or_else(|| Error::Invalid("Invalid database path".into()))?,
                    )
                }
                Err(error) => return Err(Error::WorkspaceLock(error.to_string())),
            };
            let canonical = canonical
                .to_str()
                .ok_or_else(|| Error::Invalid("Database path must be UTF-8".into()))?;
            resolved = if cfg!(windows) {
                match canonical.strip_prefix(r"\\?\") {
                    Some(rest) if rest.starts_with(r"UNC\") => format!(r"\\{}", &rest[4..]),
                    Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_owned(),
                    _ => canonical.to_owned(),
                }
            } else {
                canonical.to_owned()
            };
            &resolved
        };
        #[cfg(unix)]
        if (!readonly || require_workspace_lock) && !external_lock {
            use std::os::unix::fs::MetadataExt;
            if std::fs::metadata(path).is_ok_and(|metadata| metadata.nlink() > 1) {
                return Err(Error::WorkspaceLock(
                    "Hard-linked workspace databases are unsupported".into(),
                ));
            }
        }
        let lock = if (readonly && !require_workspace_lock) || external_lock || path == ":memory:" {
            None
        } else {
            let mut lock_path = Path::new(path).as_os_str().to_os_string();
            lock_path.push(".core.lock");
            let open_lock = |create| {
                let mut options = OpenOptions::new();
                options
                    .read(true)
                    .write(!readonly || create)
                    .create(create)
                    .truncate(false);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                options.open(&lock_path)
            };
            let file = match open_lock(!readonly) {
                Err(error) if readonly && error.kind() == std::io::ErrorKind::NotFound => {
                    open_lock(true)
                }
                result => result,
            }
            .map_err(|error| {
                if readonly
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::PermissionDenied
                            | std::io::ErrorKind::ReadOnlyFilesystem
                    )
                {
                    Error::WorkspaceLock(format!(
                        "workspace is read-only: cannot take the workspace lock: {error}"
                    ))
                } else {
                    Error::WorkspaceLock(error.to_string())
                }
            })?;
            file.try_lock()
                .map_err(|error| Error::WorkspaceLock(error.to_string()))?;
            Some(file)
        };
        let flags = if readonly {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | if create {
                    OpenFlags::SQLITE_OPEN_CREATE
                } else {
                    OpenFlags::empty()
                }
        } | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let db = if owner_io {
            crate::maintenance_io::open(path, flags)?
        } else {
            rusqlite::Connection::open_with_flags(path, flags).map_err(sqlite_error)?
        };
        db.set_prepared_statement_cache_capacity(256);
        Ok(Self {
            cursors: HashMap::new(),
            retained: HashMap::new(),
            next_statement: 0,
            budgets: Vec::new(),
            owner: OwnerFence::default(),
            guarding_maintenance: false,
            fence: None,
            db: Box::new(db),
            _lock: lock,
            read_guard: false,
        })
    }

    pub fn verify_migration_snapshot(
        path: &str,
        verifier: &signet_core::maintenance_contract::MigrationVerifier,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
    ) -> Result<signet_core::maintenance_contract::IntegrityCheckResponse> {
        let mut conn = Self::open(path, false, true, false, false)?;
        conn.db
            .set_db_config(
                rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
                true,
            )
            .map_err(sqlite_error)?;
        conn.db
            .pragma_update(None, "query_only", true)
            .map_err(sqlite_error)?;
        conn.register_search_functions()?;
        signet_core::executor::run_read(&mut conn, |tx| {
            signet_core::integrity_ops::migration_verify_scan(tx, verifier, budget)
        })
    }

    pub(crate) fn check_migration_compatibility(&mut self) -> Result<()> {
        let option = rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE;
        let previous = self.db.db_config(option).map_err(sqlite_error)?;
        self.db.set_db_config(option, true).map_err(sqlite_error)?;
        match signet_core::migrations::runner::check_compatibility(self) {
            Err(Error::Sqlite { code, .. })
                if matches!(
                    code & 0xff,
                    rusqlite::ffi::SQLITE_CORRUPT | rusqlite::ffi::SQLITE_NOTADB
                ) => {}
            result => {
                result?;
            }
        }
        self.db
            .set_db_config(option, previous)
            .map_err(sqlite_error)?;
        Ok(())
    }

    pub fn register_search_functions(&self) -> Result<()> {
        crate::phrase_counts::register(unsafe { self.db.handle() })
    }

    pub fn cursor(&mut self, sql: &str, params: Params<'_>) -> Result<u64> {
        let statement = self.db.prepare(sql).map_err(sqlite_error)?;
        if !statement.readonly() {
            return Err(Error::Invalid(
                "Streaming cursors require a read-only statement".into(),
            ));
        }
        let statement =
            unsafe { std::mem::transmute::<Statement<'_>, Statement<'static>>(statement) };
        let mut statement = Box::new(statement);
        bind(&mut statement, params)?;
        let rows = statement.raw_query();
        let rows =
            unsafe { std::mem::transmute::<rusqlite::Rows<'_>, rusqlite::Rows<'static>>(rows) };
        self.next_statement = self
            .next_statement
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("Statement limit exceeded".into()))?;
        self.cursors.insert(
            self.next_statement,
            Cursor {
                rows,
                _statement: statement,
            },
        );
        Ok(self.next_statement)
    }

    pub fn cursor_next<R>(
        &mut self,
        id: u64,
        visit: impl FnOnce(Option<RowView<'_>>) -> Result<R>,
    ) -> Result<R> {
        let cursor = self
            .cursors
            .get_mut(&id)
            .ok_or_else(|| Error::Invalid("Cursor has closed".into()))?;
        let row = cursor
            .rows
            .next()
            .map_err(sqlite_error)?
            .map(|row| RowView { row });
        visit(row)
    }
    pub fn cursor_close(&mut self, id: u64) {
        self.cursors.remove(&id);
    }

    pub fn retain(&mut self, sql: &str) -> Result<u64> {
        let statement = self.db.prepare(sql).map_err(sqlite_error)?;
        let statement =
            unsafe { std::mem::transmute::<Statement<'_>, Statement<'static>>(statement) };
        self.next_statement = self
            .next_statement
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("Statement limit exceeded".into()))?;
        self.retained.insert(self.next_statement, statement);
        Ok(self.next_statement)
    }

    pub fn retained_metadata(&self, id: u64) -> Result<(bool, Vec<Option<String>>, Vec<String>)> {
        let statement = self
            .retained
            .get(&id)
            .ok_or_else(|| Error::Invalid("Statement has finalized".into()))?;
        Ok((
            statement.readonly(),
            (1..=statement.parameter_count())
                .map(|i| statement.parameter_name(i).map(str::to_owned))
                .collect(),
            statement
                .column_names()
                .into_iter()
                .map(str::to_owned)
                .collect(),
        ))
    }

    pub fn finalize(&mut self, id: u64) {
        self.retained.remove(&id);
    }

    pub fn retained_execute(&mut self, id: u64, params: Params<'_>) -> Result<Changes> {
        let statement = self
            .retained
            .get_mut(&id)
            .ok_or_else(|| Error::Invalid("Statement has finalized".into()))?;
        admit(self.fence.as_ref(), statement)?;
        bind(statement, params)?;
        let before = self.db.total_changes();
        let mut rows = statement.raw_query();
        finish_rows(&mut rows, &self.owner)?;
        Ok(Changes {
            changes: if self.db.total_changes() == before {
                0
            } else {
                self.db.changes()
            },
            last_insert_rowid: self.db.last_insert_rowid(),
        })
    }

    pub fn retained_each(
        &mut self,
        id: u64,
        params: Params<'_>,
        mut visit: impl FnMut(RowView<'_>) -> Result<bool>,
    ) -> Result<()> {
        let statement = self
            .retained
            .get_mut(&id)
            .ok_or_else(|| Error::Invalid("Statement has finalized".into()))?;
        admit(self.fence.as_ref(), statement)?;
        bind(statement, params)?;
        let readonly = statement.readonly();
        let mut rows = statement.raw_query();
        while let Some(row) = rows
            .next()
            .map_err(|error| commit_error(error, &self.owner))?
        {
            if !visit(RowView { row })? {
                if !readonly {
                    finish_rows(&mut rows, &self.owner)?;
                }
                break;
            }
        }
        Ok(())
    }

    pub fn statement_prefix(&mut self, source: &std::ffi::CString, offset: usize) -> Result<usize> {
        let pointer = unsafe { source.as_ptr().add(offset) };
        let mut statement = std::ptr::null_mut();
        let mut tail = std::ptr::null();
        let code = unsafe {
            rusqlite::ffi::sqlite3_prepare_v3(
                self.db.handle(),
                pointer,
                i32::try_from(source.as_bytes_with_nul().len() - offset)
                    .map_err(|_| Error::Invalid("SQL script exceeds byte limit".into()))?,
                0,
                &mut statement,
                &mut tail,
            )
        };
        let length = if tail.is_null() {
            0
        } else {
            (unsafe { tail.offset_from(pointer) }) as usize
        };
        if !statement.is_null() {
            unsafe { rusqlite::ffi::sqlite3_finalize(statement) };
        }
        if code != rusqlite::ffi::SQLITE_OK {
            return Err(sqlite_error(unsafe {
                rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(code),
                    Some(
                        std::ffi::CStr::from_ptr(rusqlite::ffi::sqlite3_errmsg(self.db.handle()))
                            .to_string_lossy()
                            .into_owned(),
                    ),
                )
            }));
        }
        Ok(if statement.is_null() { 0 } else { length })
    }

    pub(crate) fn with_migration_progress<T>(
        connection: &mut signet_core::compartment_cache::CompartmentConnection<Self>,
        mut report: impl FnMut(),
        run: impl FnOnce(&mut dyn Connection) -> Result<T>,
    ) -> Result<T> {
        let (steps, mut maintenance) = connection.inner().maintenance_progress();
        let mut last = std::time::Instant::now();
        let mut callback = || {
            if maintenance() {
                return true;
            }
            if last.elapsed() >= Duration::from_secs(1) {
                last = std::time::Instant::now();
                report();
            }
            false
        };
        with_progress_hook(connection, steps, &mut callback, run)
    }

    fn maintenance_progress(&self) -> (i32, impl FnMut() -> bool + use<>) {
        let scopes = self.budgets.clone();
        let guarded = self.guarding_maintenance;
        let owner = self.owner.clone();
        let steps = if scopes.is_empty() {
            WORK_UNIT_STEPS * PARENT_CHECK_INTERVAL
        } else {
            WORK_UNIT_STEPS
        };
        let mut ticks: u64 = 0;
        (steps as i32, move || {
            let mut interrupted = false;
            for scope in &scopes {
                scope.work.fetch_add(1, Relaxed);
                interrupted |= scope.check().is_err();
            }
            if guarded && (scopes.is_empty() || ticks.is_multiple_of(PARENT_CHECK_INTERVAL)) {
                interrupted |= owner.check().is_err();
            }
            ticks = ticks.wrapping_add(1);
            interrupted
        })
    }

    fn install_progress_handler(&self) -> Result<()> {
        if self.budgets.is_empty() && !self.guarding_maintenance {
            return self
                .db
                .progress_handler(0, None::<fn() -> bool>)
                .map_err(sqlite_error);
        }
        let (steps, callback) = self.maintenance_progress();
        self.db
            .progress_handler(steps, Some(callback))
            .map_err(sqlite_error)
    }

    pub fn sqlite_version() -> &'static str {
        rusqlite::version()
    }
}

impl Connection for Sqlite {
    fn deadline(&self, budget: std::time::Duration) -> Result<Box<dyn Fn() -> bool>> {
        let start = std::time::Instant::now();
        Ok(Box::new(move || start.elapsed() >= budget))
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()> {
        if self.fence.is_none() {
            return self
                .db
                .execute_batch(sql)
                .map_err(|error| commit_error(error, &self.owner));
        }
        use rusqlite::fallible_iterator::FallibleIterator;
        let mut batch = rusqlite::Batch::new(&self.db, sql);
        while let Some(mut statement) = batch.next().map_err(sqlite_error)? {
            admit(self.fence.as_ref(), &statement)?;
            finish_rows(&mut statement.raw_query(), &self.owner)?;
        }
        Ok(())
    }

    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes> {
        let mut statement = self.db.prepare_cached(sql).map_err(sqlite_error)?;
        admit(self.fence.as_ref(), &statement)?;
        bind(&mut statement, params)?;
        let before = self.db.total_changes();
        let mut rows = statement.raw_query();
        finish_rows(&mut rows, &self.owner)?;
        Ok(Changes {
            changes: if self.db.total_changes() == before {
                0
            } else {
                self.db.changes()
            },
            last_insert_rowid: self.db.last_insert_rowid(),
        })
    }

    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows> {
        let mut result = Rows::default();
        self.query_each(sql, params, &mut |columns, row| {
            if result.columns.is_empty() {
                result.columns = columns.to_vec();
            }
            result.rows.push(row.to_vec());
            Ok(true)
        })?;
        if result.columns.is_empty() {
            result.columns = self
                .db
                .prepare_cached(sql)
                .map_err(sqlite_error)?
                .column_names()
                .into_iter()
                .map(str::to_owned)
                .collect();
        }
        Ok(result)
    }

    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()> {
        let mut statement = self.db.prepare_cached(sql).map_err(sqlite_error)?;
        admit(self.fence.as_ref(), &statement)?;
        bind(&mut statement, params)?;
        let columns: Vec<String> = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect();
        let exact_limit = self.budgets.last().and_then(|scope| {
            scope.page_limit.map(|reason| {
                (
                    scope.budget.max_work_units.saturating_mul(WORK_UNIT_STEPS),
                    reason,
                )
            })
        });
        if exact_limit.is_some() {
            statement.reset_status(StatementStatus::VmStep);
        }
        let readonly = statement.readonly();
        let mut rows = statement.raw_query();
        while let Some(row) = rows
            .next()
            .map_err(|error| commit_error(error, &self.owner))?
        {
            let mut row_bytes = 0_u64;
            let values = (0..columns.len())
                .map(|i| {
                    let cell = row.get_ref(i).map_err(sqlite_error)?;
                    row_bytes = row_bytes.saturating_add(match cell {
                        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => bytes.len() as u64,
                        _ => 0,
                    });
                    if self
                        .budgets
                        .iter()
                        .any(|scope| row_bytes > scope.budget.max_bytes)
                    {
                        return Err(Error::LimitExceeded(
                            "Query row exceeds maintenance byte budget".into(),
                        ));
                    }
                    value(cell)
                })
                .collect::<Result<Vec<_>>>()?;
            if !visit(&columns, &values)? {
                if !readonly {
                    finish_rows(&mut rows, &self.owner)?;
                }
                break;
            }
        }
        drop(rows);
        if let Some((limit, reason)) = exact_limit
            && !u64::try_from(statement.get_status(StatementStatus::VmStep))
                .is_ok_and(|steps| steps <= limit)
        {
            return Err(Error::LimitExceeded(reason.into()));
        }
        Ok(())
    }

    fn integrity_check(
        &mut self,
        mode: &signet_core::maintenance_contract::IntegrityCheckMode,
        table: Option<&str>,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
    ) -> Result<signet_core::maintenance_contract::IntegrityCheckResponse> {
        use signet_core::maintenance_contract::{
            IntegrityCheckMode, IntegrityCheckResponse, IntegrityPhase,
        };
        budget.validate_check(mode)?;
        self.begin_budget(budget, true)?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let schema_version = self
                .query("PRAGMA schema_version", Params::None)?
                .first("schema_version")
                .and_then(Value::as_i64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| Error::Invalid("Invalid schema cookie".into()))?;
            let sql = match (mode, table) {
                (IntegrityCheckMode::Quick, None) => "PRAGMA quick_check".to_owned(),
                (IntegrityCheckMode::Full, None) => "PRAGMA integrity_check".to_owned(),
                (IntegrityCheckMode::Table, Some(table)) => {
                    let rows = self.query(
                        "SELECT name FROM sqlite_schema WHERE type='table' AND name=?",
                        Params::Positional(&[Value::from(table)]),
                    )?;
                    let name = rows
                        .first("name")
                        .and_then(Value::as_str)
                        .ok_or_else(|| Error::Invalid("Table is not in the core catalog".into()))?;
                    format!("PRAGMA integrity_check('{}')", name.replace('\'', "''"))
                }
                _ => {
                    return Err(Error::Invalid(
                        "Table is required only for a table check".into(),
                    ));
                }
            };
            {
                let mut catalog = self
                    .db
                    .prepare_cached("SELECT s.name FROM sqlite_schema s JOIN pragma_table_list p ON p.schema='main' AND p.name=s.name WHERE p.type='virtual' AND instr(lower(s.sql),'fts5')>0 AND (?1 IS NULL OR s.name=?1)")
                    .map_err(sqlite_error)?;
                let mut tables = catalog.query([table]).map_err(sqlite_error)?;
                while let Some(row) = tables.next().map_err(sqlite_error)? {
                    let name: String = row.get(0).map_err(sqlite_error)?;
                    let _refresh = self
                        .db
                        .prepare_cached(&format!(
                            "SELECT rowid FROM \"{}\" LIMIT 1",
                            name.replace('"', "\"\"")
                        ))
                        .and_then(|mut statement| statement.exists([]));
                }
            }
            let mut messages = Vec::new();
            let mut bytes = 0u64;
            self.query_each(&sql, Params::None, &mut |_, row| {
                let message = row
                    .first()
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Invalid integrity check result".into()))?;
                bytes = bytes.saturating_add(message.len() as u64);
                if messages.len() >= budget.max_rows as usize || bytes > budget.max_bytes {
                    return Err(Error::Invalid(
                        "Integrity result exceeds native budget".into(),
                    ));
                }
                messages.push(message.to_owned());
                Ok(true)
            })
            .map_err(|error| match error {
                Error::Sqlite { code, message } if !messages.is_empty() => Error::Sqlite {
                    code,
                    message: format!("{}; {message}", messages.join("; ")),
                },
                error => error,
            })?;
            if self.budgets.iter().any(|scope| scope.expired()) {
                return Err(Error::Deadline);
            }
            Ok(IntegrityCheckResponse {
                ok: messages.len() == 1 && messages[0] == "ok",
                checked: messages.len() as u64,
                messages,
                phase: IntegrityPhase::Complete,
                schema_version,
            })
        }));
        let cleanup = self.end_maintenance_budget();
        match result {
            Ok(result) => {
                cleanup?;
                result
            }
            Err(panic) => std::panic::resume_unwind(panic),
        }
    }

    fn begin_maintenance_budget(
        &mut self,
        budget: &signet_core::maintenance_contract::MaintenanceBudget,
    ) -> Result<()> {
        let writing =
            unsafe { rusqlite::ffi::sqlite3_txn_state(self.db.handle(), c"main".as_ptr()) }
                == rusqlite::ffi::SQLITE_TXN_WRITE;
        self.begin_budget(budget, !writing)
    }

    fn end_maintenance_budget(&mut self) -> Result<()> {
        let scope = self
            .budgets
            .pop()
            .ok_or_else(|| Error::Invalid("No maintenance budget to restore".into()))?;
        self.fence_reads();
        self.install_progress_handler()?;
        scope.check()
    }

    fn transition(&mut self, sql: &str) -> Result<()> {
        match self.remaining() {
            Some(left) => self.waiting_at_most(left, |conn| conn.execute_batch(sql)),
            None => self.execute_batch(sql),
        }
    }

    fn has_maintenance_headroom(&self) -> bool {
        self.budgets.last().is_none_or(|scope| {
            scope.started.elapsed().as_millis() * 2 < u128::from(scope.budget.deadline_ms)
                && scope.work.load(Relaxed).saturating_mul(2) < scope.budget.max_work_units
        })
    }

    fn tokenizer(&mut self) -> Result<Box<dyn signet_core::Tokenizer>> {
        crate::tokenizer::unicode61(unsafe { self.db.handle() })
    }

    fn is_autocommit(&self) -> bool {
        self.db.is_autocommit()
    }

    fn holds_write_transaction(&self) -> Option<bool> {
        let state = unsafe { rusqlite::ffi::sqlite3_txn_state(self.db.handle(), std::ptr::null()) };
        Some(state == rusqlite::ffi::SQLITE_TXN_WRITE)
    }

    fn read_guard(&self) -> Option<bool> {
        Some(self.read_guard)
    }

    fn set_read_guard(&mut self, active: bool) {
        self.read_guard = active;
    }

    fn database_key(&self) -> Option<&str> {
        self.db.path().filter(|path| !path.is_empty())
    }
}
pub enum Cell<'a> {
    Null,
    Integer(i64),
    Real(f64),
    Text(std::borrow::Cow<'a, str>),
    Blob(&'a [u8]),
}

pub struct RowView<'a> {
    row: &'a rusqlite::Row<'a>,
}
impl RowView<'_> {
    pub fn column_count(&self) -> usize {
        self.row.as_ref().column_count()
    }
    pub fn get(&self, column: usize) -> Result<Cell<'_>> {
        Ok(match self.row.get_ref(column).map_err(sqlite_error)? {
            ValueRef::Null => Cell::Null,
            ValueRef::Integer(value) => Cell::Integer(value),
            ValueRef::Real(value) => Cell::Real(value),
            ValueRef::Text(value) => Cell::Text(String::from_utf8_lossy(value)),
            ValueRef::Blob(value) => Cell::Blob(value),
        })
    }
}
struct Cursor {
    rows: rusqlite::Rows<'static>,
    _statement: Box<Statement<'static>>,
}
