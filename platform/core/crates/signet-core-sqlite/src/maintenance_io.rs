use rusqlite::{OpenFlags, ffi::*};
use signet_core::{Error, Result};
use std::cell::RefCell;
use std::ffi::{c_int, c_void};
use std::ptr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicPtr, Ordering::Relaxed};

type OwnerCheck = Box<dyn Fn() -> Result<()>>;

#[derive(Default)]
struct Fence {
    check: Option<OwnerCheck>,
    interrupted: Option<Error>,
}

thread_local! {
    static FENCE: RefCell<Fence> = RefCell::new(Fence::default());
}

pub(crate) fn run<T>(check: OwnerCheck, work: impl FnOnce() -> Result<T>) -> Result<T> {
    struct Restore(Option<Fence>);
    impl Drop for Restore {
        fn drop(&mut self) {
            if let Some(previous) = self.0.take() {
                FENCE.with(|state| state.replace(previous));
            }
        }
    }
    let previous = FENCE.with(|state| {
        state.replace(Fence {
            check: Some(check),
            interrupted: None,
        })
    });
    let restore = Restore(Some(previous));
    let result = work();
    let interrupted = FENCE.with(|state| state.borrow_mut().interrupted.take());
    drop(restore);
    match (result, interrupted) {
        (Err(Error::Sqlite { code, .. }), Some(error)) if code & 255 == SQLITE_IOERR => Err(error),
        (result, _) => result,
    }
}

fn refuse_write() -> bool {
    FENCE
        .try_with(|state| {
            let mut state = state.borrow_mut();
            let Some(Err(error)) = state.check.as_ref().map(|check| check()) else {
                return false;
            };
            state.check = None;
            state.interrupted = Some(error);
            true
        })
        .unwrap_or(false)
}

static DEFAULT_VFS: AtomicPtr<sqlite3_vfs> = AtomicPtr::new(ptr::null_mut());

pub(crate) fn open(path: &str, flags: OpenFlags) -> Result<rusqlite::Connection> {
    static REGISTERED: OnceLock<c_int> = OnceLock::new();
    let code = *REGISTERED.get_or_init(|| unsafe {
        let original = sqlite3_vfs_find(ptr::null());
        if original.is_null() {
            return SQLITE_CANTOPEN;
        }
        DEFAULT_VFS.store(original, Relaxed);
        let vfs = Box::into_raw(Box::new(sqlite3_vfs {
            pNext: ptr::null_mut(),
            zName: c"signet-owner".as_ptr(),
            szOsFile: methods_offset(original) as c_int
                + size_of::<*mut OwnerFileMethods>() as c_int,
            xOpen: Some(open_file),
            ..*original
        }));
        let code = sqlite3_vfs_register(vfs, 0);
        if code != SQLITE_OK {
            drop(Box::from_raw(vfs));
        }
        code
    });
    if code != SQLITE_OK {
        return Err(Error::Sqlite {
            code,
            message: "DB owner VFS registration failed".into(),
        });
    }
    rusqlite::Connection::open_with_flags_and_vfs(path, flags, "signet-owner")
        .map_err(crate::storage::sqlite_error)
}

#[repr(C)]
struct OwnerFileMethods {
    methods: sqlite3_io_methods,
    original: *const sqlite3_io_methods,
}

unsafe fn methods_offset(vfs: *const sqlite3_vfs) -> usize {
    unsafe { (*vfs).szOsFile as usize }.next_multiple_of(align_of::<*mut OwnerFileMethods>())
}

unsafe fn owner_methods(file: *mut sqlite3_file) -> *mut *mut OwnerFileMethods {
    unsafe {
        file.byte_add(methods_offset(DEFAULT_VFS.load(Relaxed)))
            .cast()
    }
}

unsafe extern "C" fn open_file(
    _: *mut sqlite3_vfs,
    name: sqlite3_filename,
    file: *mut sqlite3_file,
    flags: c_int,
    output_flags: *mut c_int,
) -> c_int {
    let vfs = DEFAULT_VFS.load(Relaxed);
    unsafe {
        let Some(open) = (*vfs).xOpen else {
            return SQLITE_CANTOPEN;
        };
        let code = open(vfs, name, file, flags, output_flags);
        let original = (*file).pMethods;
        if code == SQLITE_OK
            && !original.is_null()
            && flags & (SQLITE_OPEN_MAIN_DB | SQLITE_OPEN_WAL) != 0
        {
            let methods = Box::into_raw(Box::new(OwnerFileMethods {
                methods: sqlite3_io_methods {
                    xClose: Some(close_file),
                    xWrite: Some(write_file),
                    xFileControl: Some(file_control),
                    ..*original
                },
                original,
            }));
            owner_methods(file).write(methods);
            (*file).pMethods = methods.cast();
        }
        code
    }
}

unsafe extern "C" fn close_file(file: *mut sqlite3_file) -> c_int {
    unsafe {
        let methods = Box::from_raw(owner_methods(file).read());
        (*file).pMethods = methods.original;
        (*methods.original)
            .xClose
            .map_or(SQLITE_IOERR_CLOSE, |close| close(file))
    }
}

unsafe extern "C" fn write_file(
    file: *mut sqlite3_file,
    data: *const c_void,
    len: c_int,
    offset: sqlite3_int64,
) -> c_int {
    if refuse_write() {
        return SQLITE_IOERR_WRITE;
    }
    unsafe {
        let original = (*owner_methods(file).read()).original;
        (*original)
            .xWrite
            .map_or(SQLITE_IOERR_WRITE, |write| write(file, data, len, offset))
    }
}

unsafe extern "C" fn file_control(file: *mut sqlite3_file, op: c_int, arg: *mut c_void) -> c_int {
    if matches!(op, SQLITE_FCNTL_OVERWRITE | SQLITE_FCNTL_SYNC) && refuse_write() {
        return SQLITE_IOERR_WRITE;
    }
    unsafe {
        let original = (*owner_methods(file).read()).original;
        (*original)
            .xFileControl
            .map_or(SQLITE_NOTFOUND, |control| control(file, op, arg))
    }
}
