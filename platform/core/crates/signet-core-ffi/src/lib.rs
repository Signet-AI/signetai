use signet_core::Error;
use signet_core_sqlite::{dispatch, instance::Instance};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Mutex;

pub struct Handle {
    instance: Mutex<Instance>,
}

#[repr(C)]
pub struct SignetCoreBuffer {
    pub data: *mut u8,
    pub len: usize,
}

impl SignetCoreBuffer {
    fn new(bytes: Vec<u8>) -> Self {
        let bytes = bytes.into_boxed_slice();
        let len = bytes.len();
        Self {
            data: Box::into_raw(bytes).cast::<u8>(),
            len,
        }
    }
}

unsafe fn input<'a>(data: *const u8, len: usize) -> Result<&'a [u8], Error> {
    if len > 16 * 1024 * 1024 || (data.is_null() && len != 0) {
        return Err(Error::Invalid("Invalid core request buffer".into()));
    }
    if len == 0 {
        return Ok(&[]);
    }
    Ok(unsafe { std::slice::from_raw_parts(data, len) })
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signet_core_open(
    request: *const u8,
    len: usize,
    out: *mut SignetCoreBuffer,
) -> *mut Handle {
    if out.is_null() {
        return std::ptr::null_mut();
    }
    let opened = catch_unwind(AssertUnwindSafe(|| {
        let request = unsafe { input(request, len) }?;
        dispatch::open(request)
    }))
    .unwrap_or_else(|_| Err(Error::Invalid("Core panicked".into())));
    match opened {
        Ok(mut instance) => {
            unsafe { *out = SignetCoreBuffer::new(dispatch::encode(instance.status())) };
            Box::into_raw(Box::new(Handle {
                instance: Mutex::new(instance),
            }))
        }
        Err(error) => {
            unsafe { *out = SignetCoreBuffer::new(dispatch::encode::<()>(Err(error))) };
            std::ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signet_core_call(
    handle: *mut Handle,
    request: *const u8,
    len: usize,
    out: *mut SignetCoreBuffer,
) -> i32 {
    if out.is_null() {
        return -1;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let handle = unsafe { handle.as_ref() }
            .ok_or_else(|| Error::Invalid("Core handle is null".into()))?;
        let request = unsafe { input(request, len) }?;
        let mut instance = handle
            .instance
            .lock()
            .map_err(|_| Error::Invalid("Core handle is poisoned".into()))?;
        Ok(dispatch::call(&mut instance, request))
    }))
    .unwrap_or_else(|_| Err(Error::Invalid("Core panicked".into())));
    let (bytes, code) = match result {
        Ok(bytes) => (bytes, 0),
        Err(error) => (dispatch::encode::<()>(Err(error)), -1),
    };
    unsafe { *out = SignetCoreBuffer::new(bytes) };
    code
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signet_core_buffer_free(buffer: SignetCoreBuffer) {
    if !buffer.data.is_null() {
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(buffer.data, buffer.len)) });
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signet_core_close(handle: *mut Handle) {
    if !handle.is_null() {
        drop(unsafe { Box::from_raw(handle) });
    }
}
