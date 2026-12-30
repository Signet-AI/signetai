use std::ffi::c_int;

use rusqlite::ffi;
use signet_core::Result;

use crate::tokenizer::{check, fts5_api};

fn count(
    api: &ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
) -> std::result::Result<Vec<u8>, c_int> {
    let (Some(phrases), Some(instances), Some(instance)) =
        (api.xPhraseCount, api.xInstCount, api.xInst)
    else {
        return Err(ffi::SQLITE_ERROR);
    };
    let phrases = usize::try_from(unsafe { phrases(fts) }).unwrap_or(0);
    let mut counts = vec![0_u32; phrases];
    let mut total = 0;
    let code = unsafe { instances(fts, &raw mut total) };
    if code != ffi::SQLITE_OK {
        return Err(code);
    }
    for index in 0..total {
        let (mut phrase, mut column, mut offset) = (0, 0, 0);
        let code = unsafe {
            instance(
                fts,
                index,
                &raw mut phrase,
                &raw mut column,
                &raw mut offset,
            )
        };
        if code != ffi::SQLITE_OK {
            return Err(code);
        }
        if let Some(count) = usize::try_from(phrase)
            .ok()
            .and_then(|phrase| counts.get_mut(phrase))
        {
            *count += 1;
        }
    }
    Ok(counts.into_iter().flat_map(u32::to_le_bytes).collect())
}

unsafe extern "C" fn phrase_counts(
    api: *const ffi::Fts5ExtensionApi,
    fts: *mut ffi::Fts5Context,
    context: *mut ffi::sqlite3_context,
    _arguments: c_int,
    _values: *mut *mut ffi::sqlite3_value,
) {
    unsafe {
        match count(&*api, fts) {
            Ok(counts) => ffi::sqlite3_result_blob(
                context,
                counts.as_ptr().cast(),
                c_int::try_from(counts.len()).unwrap_or(0),
                ffi::SQLITE_TRANSIENT(),
            ),
            Err(code) => ffi::sqlite3_result_error_code(context, code),
        }
    }
}

pub(crate) fn register(db: *mut ffi::sqlite3) -> Result<()> {
    unsafe {
        let api = fts5_api(db)?;
        let Some(create) = (*api).xCreateFunction else {
            return check(ffi::SQLITE_ERROR);
        };
        check(create(
            api,
            c"phrase_counts".as_ptr(),
            std::ptr::null_mut(),
            Some(phrase_counts),
            None,
        ))
    }
}
