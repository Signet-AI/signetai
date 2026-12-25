use crate::storage::MaintenanceScope;
use rusqlite::ffi;
use std::ffi::{c_int, c_void};
use std::ptr::NonNull;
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

#[derive(Clone, Copy)]
struct FencedFile {
    file: *mut ffi::sqlite3_file,
    methods: *mut FencedMethods,
}

pub(crate) struct ReadFence {
    db: *mut ffi::sqlite3,
    installed: [Option<FencedFile>; 2],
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

fn current(db: *mut ffi::sqlite3, pointer: c_int) -> Option<NonNull<ffi::sqlite3_file>> {
    let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
    let code = unsafe {
        ffi::sqlite3_file_control(
            db,
            c"main".as_ptr(),
            pointer,
            std::ptr::from_mut(&mut file).cast(),
        )
    };
    if code != ffi::SQLITE_OK {
        return None;
    }
    NonNull::new(file)
}

impl ReadFence {
    pub(crate) fn install(db: *mut ffi::sqlite3, scopes: &[Arc<MaintenanceScope>]) -> Self {
        let installed = POINTERS.map(|pointer| {
            let file = current(db, pointer)?.as_ptr();
            let original = unsafe { (*file).pMethods };
            if original.is_null() {
                return None;
            }
            let mut fenced = unsafe { *original };
            fenced.xRead = Some(read);
            let methods = Box::into_raw(Box::new(FencedMethods {
                methods: fenced,
                original,
                scopes: scopes.to_vec(),
            }));
            unsafe { (*file).pMethods = methods.cast() };
            Some(FencedFile { file, methods })
        });
        Self { db, installed }
    }
}

impl Drop for ReadFence {
    fn drop(&mut self) {
        for (pointer, fenced) in POINTERS.into_iter().zip(self.installed) {
            let Some(FencedFile { file, methods }) = fenced else {
                continue;
            };
            if current(self.db, pointer).map(NonNull::as_ptr) != Some(file) {
                continue;
            }
            unsafe {
                if std::ptr::addr_eq((*file).pMethods, methods) {
                    (*file).pMethods = (*methods).original;
                }
                drop(Box::from_raw(methods));
            }
        }
    }
}
