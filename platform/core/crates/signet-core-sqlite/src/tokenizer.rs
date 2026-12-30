use std::ffi::{c_char, c_int, c_void};
use std::ops::Range;

use rusqlite::ffi;
use signet_core::{Error, Result, TokenVisitor, Tokenizer};

const MAX_TOKEN_BYTES: usize = 32_768;

struct Fts5Tokenizer {
    functions: ffi::fts5_tokenizer,
    instance: *mut ffi::Fts5Tokenizer,
}

fn failed(code: c_int) -> Error {
    Error::Sqlite {
        code,
        message: "FTS5 call failed".into(),
    }
}

pub(crate) fn check(code: c_int) -> Result<()> {
    if code == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(failed(code))
    }
}

pub(crate) unsafe fn fts5_api(db: *mut ffi::sqlite3) -> Result<*mut ffi::fts5_api> {
    let mut api: *mut ffi::fts5_api = std::ptr::null_mut();
    let mut statement = std::ptr::null_mut();
    unsafe {
        check(ffi::sqlite3_prepare_v2(
            db,
            c"SELECT fts5(?1)".as_ptr(),
            -1,
            &raw mut statement,
            std::ptr::null_mut(),
        ))?;
        ffi::sqlite3_bind_pointer(
            statement,
            1,
            (&raw mut api).cast(),
            c"fts5_api_ptr".as_ptr(),
            None,
        );
        ffi::sqlite3_step(statement);
        check(ffi::sqlite3_finalize(statement))?;
    }
    if api.is_null() {
        return Err(failed(ffi::SQLITE_ERROR));
    }
    Ok(api)
}

pub(crate) fn unicode61(db: *mut ffi::sqlite3) -> Result<Box<dyn Tokenizer>> {
    unsafe {
        let api = fts5_api(db)?;
        let mut functions = ffi::fts5_tokenizer {
            xCreate: None,
            xDelete: None,
            xTokenize: None,
        };
        let mut data = std::ptr::null_mut();
        let find = (*api)
            .xFindTokenizer
            .ok_or_else(|| failed(ffi::SQLITE_ERROR))?;
        check(find(
            api,
            c"unicode61".as_ptr(),
            &raw mut data,
            &raw mut functions,
        ))?;
        let create = functions.xCreate.ok_or_else(|| failed(ffi::SQLITE_ERROR))?;
        let mut instance = std::ptr::null_mut();
        check(create(data, std::ptr::null_mut(), 0, &raw mut instance))?;
        Ok(Box::new(Fts5Tokenizer {
            functions,
            instance,
        }))
    }
}

struct Visit<'a, 'f> {
    visit: &'a mut TokenVisitor<'f>,
}

unsafe extern "C" fn token(
    context: *mut c_void,
    _flags: c_int,
    text: *const c_char,
    length: c_int,
    start: c_int,
    end: c_int,
) -> c_int {
    let (context, bytes) = unsafe {
        (
            &mut *context.cast::<Visit<'_, '_>>(),
            std::slice::from_raw_parts(text.cast::<u8>(), length as usize),
        )
    };
    let range: Range<usize> = start as usize..end as usize;
    if (context.visit)(&bytes[..bytes.len().min(MAX_TOKEN_BYTES)], range) {
        ffi::SQLITE_OK
    } else {
        ffi::SQLITE_DONE
    }
}

impl Tokenizer for Fts5Tokenizer {
    fn tokenize(&mut self, text: &str, visit: &mut TokenVisitor<'_>) -> Result<()> {
        let length =
            c_int::try_from(text.len()).map_err(|_| Error::Invalid("text_too_long".into()))?;
        let tokenize = self
            .functions
            .xTokenize
            .ok_or_else(|| failed(ffi::SQLITE_ERROR))?;
        let mut context = Visit { visit };
        check(unsafe {
            tokenize(
                self.instance,
                (&raw mut context).cast(),
                ffi::FTS5_TOKENIZE_DOCUMENT,
                text.as_ptr().cast(),
                length,
                Some(token),
            )
        })
    }
}

impl Drop for Fts5Tokenizer {
    fn drop(&mut self) {
        if let Some(delete) = self.functions.xDelete {
            unsafe { delete(self.instance) };
        }
    }
}
