use crate::storage::MaintenanceScope;
use rusqlite::ffi;
use std::ffi::{c_int, c_void};
use std::sync::Arc;

const POINTERS: [c_int; 2] = [
    ffi::SQLITE_FCNTL_FILE_POINTER,
    ffi::SQLITE_FCNTL_JOURNAL_POINTER,
];

#[repr(C)]
struct FencedMethods {
    methods: ffi::sqlite3_io_methods,
    original: *const ffi::sqlite3_io_methods,
    scopes: Vec<Arc<MaintenanceScope>>,
}

pub(crate) struct ReadFence {
    db: *mut ffi::sqlite3,
    installed: [Option<*mut FencedMethods>; 2],
}

unsafe extern "C" fn read(
    file: *mut ffi::sqlite3_file,
    buffer: *mut c_void,
    amount: c_int,
    offset: ffi::sqlite3_int64,
) -> c_int {
    let fence = unsafe { &*(*file).pMethods.cast::<FencedMethods>() };
    if fence.scopes.iter().any(|scope| scope.expired()) {
        return ffi::SQLITE_INTERRUPT;
    }
    match unsafe { (*fence.original).xRead } {
        Some(original) => unsafe { original(file, buffer, amount, offset) },
        None => ffi::SQLITE_IOERR_READ,
    }
}

fn file(db: *mut ffi::sqlite3, pointer: c_int) -> Option<*mut ffi::sqlite3_file> {
    let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
    let code = unsafe {
        ffi::sqlite3_file_control(
            db,
            c"main".as_ptr(),
            pointer,
            std::ptr::from_mut(&mut file).cast(),
        )
    };
    (code == ffi::SQLITE_OK && !file.is_null() && !unsafe { (*file).pMethods }.is_null())
        .then_some(file)
}

impl ReadFence {
    pub(crate) fn install(db: *mut ffi::sqlite3, scopes: &[Arc<MaintenanceScope>]) -> Self {
        let installed = POINTERS.map(|pointer| {
            let file = file(db, pointer)?;
            let original = unsafe { (*file).pMethods };
            let mut methods = unsafe { *original };
            methods.xRead = Some(read);
            let fenced = Box::into_raw(Box::new(FencedMethods {
                methods,
                original,
                scopes: scopes.to_vec(),
            }));
            unsafe { (*file).pMethods = fenced.cast() };
            Some(fenced)
        });
        Self { db, installed }
    }
}

impl Drop for ReadFence {
    fn drop(&mut self) {
        for (pointer, fenced) in POINTERS.into_iter().zip(self.installed) {
            let Some(fenced) = fenced else { continue };
            if let Some(file) = file(self.db, pointer)
                && std::ptr::addr_eq(unsafe { (*file).pMethods }, fenced)
            {
                unsafe { (*file).pMethods = (*fenced).original };
            }
            drop(unsafe { Box::from_raw(fenced) });
        }
    }
}
