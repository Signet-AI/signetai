use crate::error::Result;

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl Value {
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Value::Integer(value) => Some(*value),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Value::Text(value) => Some(value),
            _ => None,
        }
    }
}

impl From<i64> for Value {
    fn from(value: i64) -> Self {
        Value::Integer(value)
    }
}

impl From<f64> for Value {
    fn from(value: f64) -> Self {
        Value::Real(value)
    }
}

impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Value::Text(value.to_owned())
    }
}

impl From<String> for Value {
    fn from(value: String) -> Self {
        Value::Text(value)
    }
}

impl From<Vec<u8>> for Value {
    fn from(value: Vec<u8>) -> Self {
        Value::Blob(value)
    }
}

impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(value: Option<T>) -> Self {
        value.map_or(Value::Null, Into::into)
    }
}

#[derive(Debug, Clone, Copy)]
pub enum Params<'a> {
    None,
    Positional(&'a [Value]),
    Named(&'a [(&'a str, Value)]),
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

impl Rows {
    pub fn column(&self, name: &str) -> Option<usize> {
        self.columns.iter().position(|column| column == name)
    }

    pub fn value(&self, row: usize, name: &str) -> Option<&Value> {
        let index = self.column(name)?;
        self.rows.get(row)?.get(index)
    }

    pub fn first(&self, name: &str) -> Option<&Value> {
        self.value(0, name)
    }

    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Changes {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

pub const MAINTENANCE_VM_STEPS_PER_UNIT: u64 = 100;
pub const MAINTENANCE_WORK_EXCEEDED: &str = "Maintenance work budget exceeded";
pub const INDEX_PAGE_WORK_EXCEEDED: &str = "Index page work allowance exceeded";

thread_local! {
    static INDEX_PAGE_SCOPE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn index_page_scope() -> bool {
    INDEX_PAGE_SCOPE.get()
}

pub(crate) fn with_index_page_scope<T>(run: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            INDEX_PAGE_SCOPE.set(self.0);
        }
    }
    let _restore = Restore(INDEX_PAGE_SCOPE.replace(true));
    run()
}

pub type RowVisitor<'f> = dyn FnMut(&[String], &[Value]) -> Result<bool> + 'f;
pub type TokenVisitor<'f> = dyn FnMut(&[u8], std::ops::Range<usize>) -> bool + 'f;

pub trait Tokenizer {
    fn tokenize(&mut self, text: &str, visit: &mut TokenVisitor<'_>) -> Result<()>;
}

pub trait Connection {
    fn deadline(&self, _budget: std::time::Duration) -> Result<Box<dyn Fn() -> bool>> {
        Err(crate::Error::Unsupported("cooperative deadlines".into()))
    }

    fn execute_batch(&mut self, sql: &str) -> Result<()>;

    fn execute(&mut self, sql: &str, params: Params<'_>) -> Result<Changes>;

    fn query(&mut self, sql: &str, params: Params<'_>) -> Result<Rows>;

    fn query_each(
        &mut self,
        sql: &str,
        params: Params<'_>,
        visit: &mut RowVisitor<'_>,
    ) -> Result<()>;

    fn integrity_check(
        &mut self,
        _mode: &crate::maintenance_contract::IntegrityCheckMode,
        _table: Option<&str>,
        _budget: &crate::maintenance_contract::MaintenanceBudget,
    ) -> Result<crate::maintenance_contract::IntegrityCheckResponse> {
        Err(crate::Error::Unsupported("native integrity checks".into()))
    }

    fn begin_maintenance_budget(
        &mut self,
        _budget: &crate::maintenance_contract::MaintenanceBudget,
    ) -> Result<()> {
        Err(crate::Error::Unsupported(
            "native maintenance budget".into(),
        ))
    }

    fn end_maintenance_budget(&mut self) -> Result<()> {
        Err(crate::Error::Unsupported(
            "native maintenance budget".into(),
        ))
    }

    fn transition(&mut self, sql: &str) -> Result<()> {
        self.execute_batch(sql)
    }

    fn has_maintenance_headroom(&self) -> bool {
        false
    }

    fn tokenizer(&mut self) -> Result<Box<dyn Tokenizer>> {
        Err(crate::Error::Unsupported("full-text tokenizer".into()))
    }

    fn is_autocommit(&self) -> bool;

    fn holds_write_transaction(&self) -> Option<bool> {
        None
    }

    fn read_guard(&self) -> Option<bool> {
        None
    }

    fn set_read_guard(&mut self, _active: bool) {}

    fn database_key(&self) -> Option<&str> {
        None
    }
}
