use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

const LOCK_FILE: &str = "daemon.lock";

pub struct StartupLock {
    _held: Vec<os::Held>,
}

pub fn acquire(directories: &[PathBuf], create: Option<&Path>) -> io::Result<Option<StartupLock>> {
    let mut seen = BTreeSet::new();
    let mut held = Vec::new();
    let others = directories
        .iter()
        .map(PathBuf::as_path)
        .filter(|directory| Some(*directory) != create);
    for directory in create.into_iter().chain(others) {
        let locked = lock_directory(directory, create == Some(directory), &mut seen, &mut held)
            .map_err(|error| {
                io::Error::new(error.kind(), format!("{}: {error}", directory.display()))
            })?;
        if !locked {
            return Ok(None);
        }
    }
    Ok(Some(StartupLock { _held: held }))
}

fn lock_directory(
    directory: &Path,
    create: bool,
    seen: &mut BTreeSet<PathBuf>,
    held: &mut Vec<os::Held>,
) -> io::Result<bool> {
    if create {
        fs::create_dir_all(directory)?;
    }
    let Some(directory) = os::locate(directory)? else {
        return Ok(!create);
    };
    if !seen.insert(directory.clone()) {
        return Ok(true);
    }
    let Some(lock) = os::lock_directory(&directory)? else {
        return Ok(false);
    };
    held.push(lock);
    let Some(file) = open_lock_file(&directory.join(LOCK_FILE), create)? else {
        return Ok(true);
    };
    let Some(lock) = os::lock_file(file)? else {
        return Ok(false);
    };
    held.push(lock);
    Ok(true)
}

fn open_lock_file(path: &Path, create: bool) -> io::Result<Option<File>> {
    let mut options = OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(create)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options
        .open(path)
        .or_else(|error| File::open(path).map_err(|_| error))
    {
        Ok(file) => Ok(Some(file)),
        Err(error) if !create && missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

fn missing(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

fn canonical(path: &Path) -> io::Result<Option<PathBuf>> {
    match fs::canonicalize(path) {
        Ok(path) => Ok(Some(path)),
        Err(error) if missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(not(windows))]
mod os {
    use super::{File, Path, PathBuf, canonical, io};
    use std::fs::TryLockError;

    pub type Held = File;

    pub fn locate(directory: &Path) -> io::Result<Option<PathBuf>> {
        Ok(canonical(directory)?.filter(|path| path.is_dir()))
    }

    pub fn lock_directory(directory: &Path) -> io::Result<Option<Held>> {
        lock_file(File::open(directory)?)
    }

    pub fn lock_file(file: File) -> io::Result<Option<Held>> {
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }
}

#[cfg(windows)]
mod os {
    use super::{File, Path, PathBuf, canonical, io};
    use sha2::{Digest, Sha256};
    use std::ffi::{CString, c_char, c_void};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_ABANDONED: u32 = 0x80;
    const WAIT_TIMEOUT: u32 = 0x102;

    #[repr(C)]
    #[derive(Default)]
    struct FileInformation {
        attributes: u32,
        times: [u32; 6],
        volume: u32,
        size: [u32; 2],
        links: u32,
        index_high: u32,
        index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateMutexA(attributes: *const c_void, owned: i32, name: *const c_char) -> RawHandle;
        fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
        fn ReleaseMutex(handle: RawHandle) -> i32;
        fn GetFileInformationByHandle(file: RawHandle, information: *mut FileInformation) -> i32;
    }

    pub struct Held(OwnedHandle);

    impl Drop for Held {
        fn drop(&mut self) {
            unsafe { ReleaseMutex(self.0.as_raw_handle()) };
        }
    }

    pub fn locate(directory: &Path) -> io::Result<Option<PathBuf>> {
        if let Some(path) = canonical(directory)? {
            return Ok(Some(path));
        }
        let (Some(parent), Some(name)) = (directory.parent(), directory.file_name()) else {
            return Ok(None);
        };
        Ok(canonical(parent)?.map(|parent| parent.join(name)))
    }

    pub fn lock_directory(directory: &Path) -> io::Result<Option<Held>> {
        let path = directory.to_string_lossy();
        let path = match (path.strip_prefix(r"\\?\UNC\"), path.strip_prefix(r"\\?\")) {
            (Some(share), _) => format!(r"\\{share}"),
            (None, Some(local)) => local.to_owned(),
            (None, None) => path.into_owned(),
        };
        lock_name(&format!("directory:{}", path.to_lowercase()))
    }

    pub fn lock_file(file: File) -> io::Result<Option<Held>> {
        let mut information = FileInformation::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let index = u64::from(information.index_high) << 32 | u64::from(information.index_low);
        lock_name(&format!("file:{}:{index}", information.volume))
    }

    fn lock_name(key: &str) -> io::Result<Option<Held>> {
        let name = CString::new(format!(
            r"Global\SignetDaemon-{:x}",
            Sha256::digest(key.as_bytes())
        ))?;
        let handle = unsafe { CreateMutexA(std::ptr::null(), 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        match unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Some(Held(handle))),
            WAIT_TIMEOUT => Ok(None),
            _ => Err(io::Error::last_os_error()),
        }
    }
}
