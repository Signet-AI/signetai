use signet_core::Error;
use signet_core_sqlite::{dispatch, instance::Instance};
use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub struct SignetCoreHandle {
    _private: [u8; 0],
}

type Shared = Arc<Mutex<Option<Instance>>>;
static HANDLES: OnceLock<Mutex<HashMap<usize, Shared>>> = OnceLock::new();
static NEXT: AtomicUsize = AtomicUsize::new(1);
fn handles() -> &'static Mutex<HashMap<usize, Shared>> {
    HANDLES.get_or_init(|| Mutex::new(HashMap::new()))
}
fn register(instance: Instance) -> Result<*mut SignetCoreHandle, Error> {
    let mut id = NEXT.load(Ordering::Relaxed);
    loop {
        let next = id
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("Core handle limit exceeded".into()))?;
        match NEXT.compare_exchange_weak(id, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(current) => id = current,
        }
    }
    handles()
        .lock()
        .map_err(|_| Error::Invalid("Core registry is poisoned".into()))?
        .insert(id, Arc::new(Mutex::new(Some(instance))));
    Ok(std::ptr::without_provenance_mut(id))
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
) -> *mut SignetCoreHandle {
    if out.is_null() {
        return std::ptr::null_mut();
    }
    let opened = catch_unwind(AssertUnwindSafe(|| {
        let request = unsafe { input(request, len) }?;
        let instance = dispatch::open(request)?;
        let epoch = instance.epoch;
        let handle = register(instance)?;
        Ok((handle, dispatch::encode(Ok(epoch))))
    }))
    .unwrap_or_else(|_| Err(Error::Invalid("Core panicked".into())));
    match opened {
        Ok((handle, bytes)) => {
            unsafe { *out = SignetCoreBuffer::new(bytes) };
            handle
        }
        Err(error) => {
            unsafe { *out = SignetCoreBuffer::new(dispatch::encode::<()>(Err(error))) };
            std::ptr::null_mut()
        }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn signet_core_call(
    handle: *mut SignetCoreHandle,
    request: *const u8,
    len: usize,
    out: *mut SignetCoreBuffer,
) -> i32 {
    if out.is_null() {
        return -1;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        let shared = handles()
            .lock()
            .map_err(|_| Error::Invalid("Core registry is poisoned".into()))?
            .get(&(handle as usize))
            .cloned()
            .ok_or_else(|| Error::Invalid("Core handle has closed".into()))?;
        let request = unsafe { input(request, len) }?;
        let mut instance = shared
            .lock()
            .map_err(|_| Error::Invalid("Core handle is poisoned".into()))?;
        let instance = instance
            .as_mut()
            .ok_or_else(|| Error::Invalid("Core handle has closed".into()))?;
        Ok(dispatch::call(instance, request))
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
pub unsafe extern "C" fn signet_core_close(handle: *mut SignetCoreHandle) {
    if let Ok(mut registry) = handles().lock()
        && let Some(shared) = registry.remove(&(handle as usize))
    {
        drop(registry);
        if let Ok(mut instance) = shared.lock() {
            instance.take();
        }
    }
}
