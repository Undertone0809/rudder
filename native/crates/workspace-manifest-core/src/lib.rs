//! Rebuildable workspace manifests backed by cross-platform file notifications.

use notify::Event;
#[cfg(target_os = "linux")]
use notify::EventKind;
#[cfg(not(target_os = "linux"))]
use notify::RecommendedWatcher;
#[cfg(target_os = "linux")]
use notify::event::ModifyKind;
#[cfg(test)]
use notify::{Config, PollWatcher};
#[cfg(any(not(target_os = "linux"), test))]
use notify::{RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
#[cfg(windows)]
use std::mem::size_of;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(unix)]
use std::os::unix::io::{AsRawFd, FromRawFd};
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf};
#[cfg(target_os = "linux")]
use std::sync::mpsc::Sender;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
#[cfg(test)]
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MANIFEST_PROTOCOL_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ManifestLimits {
    pub max_entries: u64,
    pub max_path_bytes: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ManifestState {
    Building,
    Ready,
    Dirty,
    Overflow,
    Unavailable,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub path: String,
    pub kind: EntryKind,
    pub byte_size: u64,
    pub modified_millis: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceManifest {
    pub protocol_version: u32,
    pub state: ManifestState,
    pub root_path: PathBuf,
    pub generated_at_millis: u64,
    pub entries: Vec<ManifestEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManifestSummary {
    pub entry_count: usize,
    pub manifest_path: PathBuf,
    pub state: ManifestState,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryListResult {
    pub directory_path: String,
    pub entries: Vec<DirectoryListEntry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileReadLimits {
    pub max_bytes: u64,
    pub max_path_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReadResult {
    pub file_path: String,
    pub byte_size: u64,
    pub modified_millis: u64,
    pub content: String,
}

pub struct OpenedWorkspaceFile {
    pub file: File,
    pub byte_size: u64,
    pub canonical_relative_path: PathBuf,
}

#[derive(Debug)]
pub struct ManifestError {
    code: &'static str,
    accepted: bool,
    fallback_allowed: bool,
    source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

#[derive(Debug)]
struct CanonicalNonfilePath(PathBuf);

impl std::fmt::Display for CanonicalNonfilePath {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("workspace target is not a regular file")
    }
}

impl std::error::Error for CanonicalNonfilePath {}

impl ManifestError {
    fn safe(code: &'static str) -> Self {
        Self {
            code,
            accepted: false,
            fallback_allowed: true,
            source: None,
        }
    }

    fn safe_source(
        code: &'static str,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self {
            code,
            accepted: false,
            fallback_allowed: true,
            source: Some(Box::new(source)),
        }
    }

    fn fail_closed(code: &'static str) -> Self {
        Self {
            code,
            accepted: false,
            fallback_allowed: false,
            source: None,
        }
    }

    fn fail_closed_source(
        code: &'static str,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self {
            code,
            accepted: false,
            fallback_allowed: false,
            source: Some(Box::new(source)),
        }
    }

    #[cfg(any(windows, test))]
    fn containment_unproven(source: impl std::error::Error + Send + Sync + 'static) -> Self {
        Self::fail_closed_source("workspace_file_containment_unproven", source)
    }

    #[cfg(any(unix, windows, test))]
    fn file_identity_unavailable(source: impl std::error::Error + Send + Sync + 'static) -> Self {
        Self::fail_closed_source("workspace_file_identity_unavailable", source)
    }

    fn accepted_source(
        code: &'static str,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self {
            code,
            accepted: true,
            fallback_allowed: false,
            source: Some(Box::new(source)),
        }
    }

    pub fn code(&self) -> &'static str {
        self.code
    }

    /// The canonical in-workspace name of a target that is not a regular file.
    pub fn canonical_nonfile_path(&self) -> Option<&Path> {
        self.source
            .as_deref()?
            .downcast_ref::<CanonicalNonfilePath>()
            .map(|source| source.0.as_path())
    }

    pub fn accepted_operation(&self) -> bool {
        self.accepted
    }

    pub fn fallback_allowed(&self) -> bool {
        self.fallback_allowed
    }

    pub fn fallback_safe(&self) -> bool {
        self.fallback_allowed
    }
}

impl std::fmt::Display for ManifestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code)
    }
}

impl std::error::Error for ManifestError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_ref()
            .map(|error| error.as_ref() as &(dyn std::error::Error + 'static))
    }
}

fn validate_limits(limits: ManifestLimits) -> Result<(), ManifestError> {
    if limits.max_entries == 0 || limits.max_path_bytes == 0 {
        return Err(ManifestError::safe("invalid_limit"));
    }
    Ok(())
}

fn portable_path(relative: &Path) -> Result<String, ManifestError> {
    let mut values = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(value) => {
                let value = value
                    .to_str()
                    .ok_or_else(|| ManifestError::safe("non_utf8_workspace_path"))?;
                if value.contains('\0') || value.contains('\\') {
                    return Err(ManifestError::safe("unsafe_workspace_path"));
                }
                values.push(value);
            }
            _ => return Err(ManifestError::safe("unsafe_workspace_path")),
        }
    }
    Ok(values.join("/"))
}

fn modified_millis(metadata: &fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileSnapshot {
    is_file: bool,
    len: u64,
    modified_millis: u64,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    identity: WindowsFileIdentity,
}

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WindowsFileIdentity {
    volume_serial_number: u64,
    file_id: [u8; 16],
}

#[cfg(windows)]
fn windows_file_identity(file: &File) -> Result<WindowsFileIdentity, ManifestError> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx,
    };

    let mut info = FILE_ID_INFO::default();
    let result = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if result == 0 {
        return Err(ManifestError::file_identity_unavailable(
            io::Error::last_os_error(),
        ));
    }
    Ok(WindowsFileIdentity {
        volume_serial_number: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    })
}

fn file_snapshot(file: &File) -> Result<FileSnapshot, ManifestError> {
    let metadata = file.metadata().map_err(|error| {
        #[cfg(windows)]
        {
            ManifestError::file_identity_unavailable(error)
        }
        #[cfg(not(windows))]
        {
            ManifestError::safe_source("workspace_metadata_failed", error)
        }
    })?;
    Ok(FileSnapshot {
        is_file: metadata.is_file(),
        len: metadata.len(),
        modified_millis: modified_millis(&metadata),
        #[cfg(unix)]
        dev: metadata.dev(),
        #[cfg(unix)]
        ino: metadata.ino(),
        #[cfg(unix)]
        ctime: metadata.ctime(),
        #[cfg(unix)]
        ctime_nsec: metadata.ctime_nsec(),
        #[cfg(windows)]
        identity: windows_file_identity(file)?,
    })
}

fn same_file_snapshot(left: &FileSnapshot, right: &FileSnapshot) -> bool {
    if left.is_file != right.is_file
        || left.len != right.len
        || left.modified_millis != right.modified_millis
    {
        return false;
    }
    #[cfg(unix)]
    if left.dev != right.dev
        || left.ino != right.ino
        || left.ctime != right.ctime
        || left.ctime_nsec != right.ctime_nsec
    {
        return false;
    }
    #[cfg(windows)]
    if left.identity != right.identity {
        return false;
    }
    true
}

#[cfg(windows)]
fn open_target_file(_root_handle: &File, _canonical_root: &Path, path: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

    OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(unix)]
fn open_target_file(
    root_handle: &File,
    canonical_root: &Path,
    canonical_target: &Path,
) -> io::Result<File> {
    let relative = canonical_target.strip_prefix(canonical_root).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "workspace target is outside the canonical root",
        )
    })?;
    let mut components = relative.components().peekable();
    let mut directory_handle: Option<File> = None;
    let mut directory_fd = root_handle.as_raw_fd();

    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "workspace target is not a normal relative path",
            ));
        };
        let name = CString::new(name.as_bytes()).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "workspace target contains a NUL byte",
            )
        })?;
        let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW;
        if components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
        } else {
            // The final entry may have become a FIFO since the metadata check.
            flags |= libc::O_NONBLOCK;
        }
        let fd = unsafe { libc::openat(directory_fd, name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let handle = unsafe { File::from_raw_fd(fd) };
        if components.peek().is_none() {
            return Ok(handle);
        }
        directory_fd = handle.as_raw_fd();
        directory_handle = Some(handle);
    }

    let _ = directory_handle;
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "workspace target is empty",
    ))
}

#[cfg(windows)]
fn final_path_by_handle(file: &File) -> io::Result<PathBuf> {
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW,
    };

    let mut buffer = vec![0_u16; 512];
    loop {
        let length = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED,
            )
        };
        if length == 0 {
            return Err(io::Error::last_os_error());
        }
        let length = length as usize;
        if length < buffer.len() {
            buffer.truncate(length);
            return String::from_utf16(&buffer)
                .map(PathBuf::from)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid final path"));
        }
        if length >= 32 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "final path exceeds Windows path limit",
            ));
        }
        buffer.resize(length + 1, 0);
    }
}

#[cfg(windows)]
fn normalized_windows_path(path: &Path) -> String {
    let mut value = path.to_string_lossy().replace('/', "\\");
    if let Some(stripped) = value.strip_prefix(r"\\?\") {
        value = stripped.to_owned();
        if let Some(unc) = value.strip_prefix(r"UNC\") {
            value = format!(r"\\{unc}");
        }
    }
    value.trim_end_matches('\\').to_lowercase()
}

fn open_root_directory(path: &Path) -> io::Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        };

        OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(path)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RootIdentity {
    is_directory: bool,
    is_symlink: bool,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    identity: WindowsFileIdentity,
}

#[cfg(unix)]
fn root_identity_from_handle(handle: &File) -> Result<RootIdentity, ManifestError> {
    let metadata = handle
        .metadata()
        .map_err(ManifestError::file_identity_unavailable)?;
    Ok(RootIdentity {
        is_directory: metadata.is_dir(),
        is_symlink: metadata.file_type().is_symlink(),
        dev: metadata.dev(),
        ino: metadata.ino(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
    })
}

#[cfg(windows)]
fn root_identity_from_handle(handle: &File) -> Result<RootIdentity, ManifestError> {
    let metadata = handle
        .metadata()
        .map_err(ManifestError::file_identity_unavailable)?;
    Ok(RootIdentity {
        is_directory: metadata.is_dir(),
        is_symlink: metadata.file_type().is_symlink(),
        identity: windows_file_identity(handle)?,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct RootPathIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    is_directory: bool,
    #[cfg(windows)]
    is_symlink: bool,
}

#[cfg(unix)]
fn root_path_identity(metadata: &fs::Metadata) -> Result<RootPathIdentity, ManifestError> {
    Ok(RootPathIdentity {
        dev: metadata.dev(),
        ino: metadata.ino(),
        ctime: metadata.ctime(),
        ctime_nsec: metadata.ctime_nsec(),
    })
}

#[cfg(windows)]
fn root_path_identity(metadata: &fs::Metadata) -> Result<RootPathIdentity, ManifestError> {
    Ok(RootPathIdentity {
        is_directory: metadata.is_dir(),
        is_symlink: metadata.file_type().is_symlink(),
    })
}

fn ensure_root_identity(
    root: &Path,
    expected_path: &RootPathIdentity,
    _expected_handle: &RootIdentity,
) -> Result<(), ManifestError> {
    #[cfg(unix)]
    {
        let metadata = fs::symlink_metadata(root)
            .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(ManifestError::fail_closed("workspace_file_changed"));
        }
        let actual = root_path_identity(&metadata)
            .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
        if actual != *expected_path {
            return Err(ManifestError::fail_closed("workspace_file_changed"));
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        let _ = expected_path;
        let metadata = fs::symlink_metadata(root)
            .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(ManifestError::fail_closed("workspace_file_changed"));
        }
        let handle = open_root_directory(root)
            .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
        let actual = root_identity_from_handle(&handle)
            .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
        if actual != *_expected_handle {
            return Err(ManifestError::fail_closed("workspace_file_changed"));
        }
        Ok(())
    }
}

fn ensure_root_handle_identity(
    root_handle: &File,
    expected: &RootIdentity,
) -> Result<(), ManifestError> {
    let metadata = root_handle
        .metadata()
        .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ManifestError::fail_closed("workspace_file_changed"));
    }
    let actual = root_identity_from_handle(root_handle)
        .map_err(|_| ManifestError::fail_closed("workspace_file_changed"))?;
    if actual != *expected {
        return Err(ManifestError::fail_closed("workspace_file_changed"));
    }
    Ok(())
}

fn ensure_root_state(
    root: &Path,
    root_handle: &File,
    expected_path: &RootPathIdentity,
    expected_handle: &RootIdentity,
) -> Result<(), ManifestError> {
    ensure_root_identity(root, expected_path, expected_handle)?;
    ensure_root_handle_identity(root_handle, expected_handle)
}

#[cfg(windows)]
fn ensure_handle_path_within_root(
    opened_path: &Path,
    root_path: &Path,
) -> Result<(), ManifestError> {
    let root = normalized_windows_path(root_path);
    let opened = normalized_windows_path(opened_path);
    if opened == root || opened.starts_with(&format!("{root}\\")) {
        Ok(())
    } else {
        Err(ManifestError::fail_closed("workspace_path_escape"))
    }
}

#[cfg(windows)]
fn ensure_opened_file_within_root(
    file: &File,
    root_handle: &File,
    _canonical_root: &Path,
) -> Result<(), ManifestError> {
    let opened_path = final_path_by_handle(file).map_err(ManifestError::containment_unproven)?;
    let root_path =
        final_path_by_handle(root_handle).map_err(ManifestError::containment_unproven)?;
    ensure_handle_path_within_root(&opened_path, &root_path)
}

#[cfg(not(windows))]
fn ensure_opened_file_within_root(
    _file: &File,
    _root_handle: &File,
    _canonical_root: &Path,
) -> Result<(), ManifestError> {
    Ok(())
}

pub fn list_directory(
    root: &Path,
    requested_path: &Path,
    limits: ManifestLimits,
) -> Result<DirectoryListResult, ManifestError> {
    validate_limits(limits)?;
    if requested_path.is_absolute()
        || requested_path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(ManifestError::safe("unsafe_workspace_path"));
    }

    let root_metadata = fs::symlink_metadata(root)
        .map_err(|error| ManifestError::safe_source("workspace_root_unavailable", error))?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(ManifestError::fail_closed("workspace_not_directory"));
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|error| ManifestError::safe_source("workspace_root_unavailable", error))?;
    let requested_target = root.join(requested_path);
    let canonical_target = fs::canonicalize(&requested_target).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ManifestError::safe_source("workspace_directory_not_found", error)
        } else {
            ManifestError::safe_source("workspace_read_failed", error)
        }
    })?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(ManifestError::safe("workspace_path_escape"));
    }
    if !canonical_target.is_dir() {
        return Err(ManifestError::safe("workspace_directory_not_found"));
    }

    let directory_path = portable_path(requested_path)?;
    if directory_path.len() as u64 > limits.max_path_bytes {
        return Err(ManifestError::safe("manifest_path_limit"));
    }
    let mut entries = Vec::new();
    let mut path_bytes = directory_path.len() as u64;
    let children = fs::read_dir(&canonical_target)
        .map_err(|error| ManifestError::safe_source("workspace_read_failed", error))?;
    for child in children {
        let child =
            child.map_err(|error| ManifestError::safe_source("workspace_read_failed", error))?;
        let name = child
            .file_name()
            .into_string()
            .map_err(|_| ManifestError::safe("non_utf8_workspace_path"))?;
        if name.contains('\0') {
            return Err(ManifestError::safe("unsafe_workspace_path"));
        }
        let entry_path = if directory_path.is_empty() {
            name.clone()
        } else {
            format!("{directory_path}/{name}")
        };
        path_bytes = path_bytes
            .checked_add(entry_path.len() as u64)
            .ok_or_else(|| ManifestError::safe("manifest_path_limit"))?;
        if path_bytes > limits.max_path_bytes {
            return Err(ManifestError::safe("manifest_path_limit"));
        }
        if entries.len() as u64 >= limits.max_entries {
            return Err(ManifestError::safe("manifest_entry_limit"));
        }
        let metadata = fs::symlink_metadata(child.path())
            .map_err(|error| ManifestError::safe_source("workspace_metadata_failed", error))?;
        entries.push(DirectoryListEntry {
            name,
            path: entry_path,
            is_directory: metadata.is_dir() && !metadata.file_type().is_symlink(),
        });
    }
    let stable_target = fs::canonicalize(&canonical_target)
        .map_err(|error| ManifestError::safe_source("workspace_read_failed", error))?;
    if stable_target != canonical_target || !stable_target.starts_with(&canonical_root) {
        return Err(ManifestError::safe("workspace_path_escape"));
    }
    entries.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(DirectoryListResult {
        directory_path,
        entries,
    })
}

fn validate_file_path(requested_path: &Path) -> Result<String, ManifestError> {
    if requested_path.is_absolute()
        || requested_path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(ManifestError::fail_closed("unsafe_workspace_path"));
    }

    let file_path = portable_path(requested_path)?;
    if file_path.is_empty() {
        return Err(ManifestError::fail_closed("unsafe_workspace_path"));
    }
    Ok(file_path)
}

struct CheckedWorkspaceFile {
    file: File,
    opened_snapshot: FileSnapshot,
    root_handle: File,
    expected_root_path_identity: RootPathIdentity,
    expected_root_identity: RootIdentity,
    canonical_root: PathBuf,
    requested_target: PathBuf,
    stable_target: PathBuf,
}

fn open_checked_file(
    root: &Path,
    requested_path: &Path,
    max_bytes: Option<u64>,
) -> Result<CheckedWorkspaceFile, ManifestError> {
    let root_metadata = fs::symlink_metadata(root)
        .map_err(|error| ManifestError::safe_source("workspace_root_unavailable", error))?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(ManifestError::fail_closed("workspace_not_directory"));
    }
    let expected_root_path_identity = root_path_identity(&root_metadata)?;
    let root_handle = open_root_directory(root).map_err(|error| {
        if error.kind() == io::ErrorKind::TooManyLinks {
            ManifestError::fail_closed("workspace_file_changed")
        } else {
            ManifestError::safe_source("workspace_root_unavailable", error)
        }
    })?;
    let expected_root_identity = root_identity_from_handle(&root_handle)?;
    ensure_root_handle_identity(&root_handle, &expected_root_identity)?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|error| ManifestError::safe_source("workspace_root_unavailable", error))?;
    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;
    let requested_target = root.join(requested_path);
    let canonical_target = fs::canonicalize(&requested_target).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ManifestError::fail_closed_source("workspace_file_not_found", error)
        } else {
            ManifestError::safe_source("workspace_file_read_failed", error)
        }
    })?;
    let canonical_relative_path = canonical_target
        .strip_prefix(&canonical_root)
        .map_err(|_| ManifestError::fail_closed("workspace_path_escape"))?;
    let metadata = fs::metadata(&canonical_target).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ManifestError::fail_closed_source("workspace_file_not_found", error)
        } else {
            ManifestError::safe_source("workspace_metadata_failed", error)
        }
    })?;
    if !metadata.is_file() {
        return Err(ManifestError::fail_closed_source(
            "workspace_not_file",
            CanonicalNonfilePath(canonical_relative_path.to_path_buf()),
        ));
    }
    if max_bytes.is_some_and(|limit| metadata.len() > limit) {
        return Err(ManifestError::fail_closed("workspace_file_size_limit"));
    }

    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;

    // Read the canonical target so a final symlink cannot redirect the open.
    // Re-resolve the requested path before and after reading to reject changes
    // in symlink or parent-directory ownership while the handle is active.
    let file = open_target_file(&root_handle, &canonical_root, &canonical_target);
    let file = file.map_err(|error| {
        if matches!(
            error.kind(),
            io::ErrorKind::InvalidInput | io::ErrorKind::TooManyLinks
        ) {
            ManifestError::fail_closed("workspace_path_escape")
        } else {
            ManifestError::safe_source("workspace_file_read_failed", error)
        }
    })?;
    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;
    ensure_opened_file_within_root(&file, &root_handle, &canonical_root)?;
    let opened_snapshot = file_snapshot(&file)?;
    if !opened_snapshot.is_file
        || metadata.len() != opened_snapshot.len
        || modified_millis(&metadata) != opened_snapshot.modified_millis
    {
        return Err(ManifestError::fail_closed("workspace_file_changed"));
    }

    let stable_target = fs::canonicalize(&requested_target).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ManifestError::fail_closed("workspace_file_changed")
        } else {
            ManifestError::safe_source("workspace_file_read_failed", error)
        }
    })?;
    if !stable_target.starts_with(&canonical_root) {
        return Err(ManifestError::fail_closed("workspace_path_escape"));
    }
    let stable_file =
        open_target_file(&root_handle, &canonical_root, &stable_target).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                ManifestError::fail_closed("workspace_file_changed")
            } else if matches!(
                error.kind(),
                io::ErrorKind::InvalidInput | io::ErrorKind::TooManyLinks
            ) {
                ManifestError::fail_closed("workspace_path_escape")
            } else {
                ManifestError::safe_source("workspace_file_read_failed", error)
            }
        })?;
    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;
    ensure_opened_file_within_root(&stable_file, &root_handle, &canonical_root)?;
    let stable_snapshot = file_snapshot(&stable_file)?;
    if !same_file_snapshot(&stable_snapshot, &opened_snapshot) {
        return Err(ManifestError::fail_closed("workspace_file_changed"));
    }

    Ok(CheckedWorkspaceFile {
        file,
        opened_snapshot,
        root_handle,
        expected_root_path_identity,
        expected_root_identity,
        canonical_root,
        requested_target,
        stable_target,
    })
}

/// Open a confined regular file without buffering it. Bound each read or range
/// to the returned size, which is the observed size of the checked handle.
pub fn open_file_for_streaming(
    root: &Path,
    requested_path: &Path,
) -> Result<OpenedWorkspaceFile, ManifestError> {
    validate_file_path(requested_path)?;
    // Inspect the root directory entry even if the input ends in a separator or ".".
    let root = root.components().as_path();
    let checked = open_checked_file(root, requested_path, None)?;
    let relative = checked
        .stable_target
        .strip_prefix(&checked.canonical_root)
        .map_err(|_| ManifestError::fail_closed("workspace_path_escape"))?;
    Ok(OpenedWorkspaceFile {
        file: checked.file,
        byte_size: checked.opened_snapshot.len,
        canonical_relative_path: relative.to_path_buf(),
    })
}

pub fn read_file(
    root: &Path,
    requested_path: &Path,
    limits: FileReadLimits,
) -> Result<FileReadResult, ManifestError> {
    if limits.max_bytes == 0 || limits.max_path_bytes == 0 {
        return Err(ManifestError::fail_closed("invalid_limit"));
    }
    let file_path = validate_file_path(requested_path)?;
    if file_path.len() as u64 > limits.max_path_bytes {
        return Err(ManifestError::fail_closed("manifest_path_limit"));
    }
    let root = root.components().as_path();
    let CheckedWorkspaceFile {
        file,
        opened_snapshot,
        root_handle,
        expected_root_path_identity,
        expected_root_identity,
        canonical_root,
        requested_target,
        ..
    } = open_checked_file(root, requested_path, Some(limits.max_bytes))?;

    #[cfg(test)]
    run_read_file_before_read_hook(&requested_target);

    let mut bytes = Vec::new();
    (&file)
        .take(limits.max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| ManifestError::safe_source("workspace_file_read_failed", error))?;
    if bytes.len() as u64 > limits.max_bytes {
        return Err(ManifestError::fail_closed("workspace_file_size_limit"));
    }

    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;
    let stable_snapshot = file_snapshot(&file)?;
    let final_target = fs::canonicalize(&requested_target).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ManifestError::fail_closed("workspace_file_changed")
        } else {
            ManifestError::safe_source("workspace_file_read_failed", error)
        }
    })?;
    if !final_target.starts_with(&canonical_root) {
        return Err(ManifestError::fail_closed("workspace_path_escape"));
    }
    let final_file =
        open_target_file(&root_handle, &canonical_root, &final_target).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                ManifestError::fail_closed("workspace_file_changed")
            } else if matches!(
                error.kind(),
                io::ErrorKind::InvalidInput | io::ErrorKind::TooManyLinks
            ) {
                ManifestError::fail_closed("workspace_path_escape")
            } else {
                ManifestError::safe_source("workspace_file_read_failed", error)
            }
        })?;
    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;
    ensure_opened_file_within_root(&final_file, &root_handle, &canonical_root)?;
    let final_snapshot = file_snapshot(&final_file)?;
    if !stable_snapshot.is_file
        || !same_file_snapshot(&stable_snapshot, &opened_snapshot)
        || !same_file_snapshot(&final_snapshot, &opened_snapshot)
    {
        return Err(ManifestError::fail_closed("workspace_file_changed"));
    }
    ensure_root_state(
        root,
        &root_handle,
        &expected_root_path_identity,
        &expected_root_identity,
    )?;

    let content = String::from_utf8(bytes)
        .map_err(|_| ManifestError::fail_closed("non_utf8_workspace_file"))?;
    Ok(FileReadResult {
        file_path,
        byte_size: opened_snapshot.len,
        modified_millis: opened_snapshot.modified_millis,
        content,
    })
}

#[cfg(test)]
struct ReadFileBeforeReadHook {
    target: PathBuf,
    action: Box<dyn FnOnce(&Path) + Send + 'static>,
}

#[cfg(test)]
static READ_FILE_BEFORE_READ_HOOK: OnceLock<Mutex<Option<ReadFileBeforeReadHook>>> =
    OnceLock::new();

#[cfg(test)]
static READ_FILE_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

#[cfg(test)]
fn read_file_test_lock() -> &'static Mutex<()> {
    READ_FILE_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

#[cfg(test)]
fn read_file_before_read_hook_slot() -> &'static Mutex<Option<ReadFileBeforeReadHook>> {
    READ_FILE_BEFORE_READ_HOOK.get_or_init(|| Mutex::new(None))
}

#[cfg(test)]
struct ReadFileBeforeReadHookGuard {
    _lock: MutexGuard<'static, ()>,
}

#[cfg(test)]
fn install_read_file_before_read_hook(
    target: PathBuf,
    action: impl FnOnce(&Path) + Send + 'static,
) -> ReadFileBeforeReadHookGuard {
    let lock = read_file_test_lock()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut hook = read_file_before_read_hook_slot()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    assert!(
        hook.replace(ReadFileBeforeReadHook {
            target,
            action: Box::new(action),
        })
        .is_none(),
        "read_file test hook already installed"
    );
    ReadFileBeforeReadHookGuard { _lock: lock }
}

#[cfg(test)]
impl Drop for ReadFileBeforeReadHookGuard {
    fn drop(&mut self) {
        let _ = read_file_before_read_hook_slot()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }
}

#[cfg(test)]
fn run_read_file_before_read_hook(requested_target: &Path) {
    let action = {
        let mut hook = read_file_before_read_hook_slot()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let matches = hook
            .as_ref()
            .is_some_and(|hook| hook.target == requested_target);
        if matches {
            hook.take().map(|hook| hook.action)
        } else {
            None
        }
    };
    if let Some(action) = action {
        action(requested_target);
    }
}

fn collect_entries(
    root: &Path,
    output: &Path,
    limits: ManifestLimits,
) -> Result<Vec<ManifestEntry>, ManifestError> {
    let mut entries = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    let mut path_bytes = 0_u64;
    while let Some(directory) = pending.pop() {
        // A rebuild can race with a rename/delete storm. A directory that was
        // observed in one event may be gone by the time its children are read;
        // skip that stale branch and let the next quiet generation converge.
        let mut children = match fs::read_dir(&directory) {
            Ok(entries) => {
                let mut children = Vec::new();
                for entry in entries {
                    match entry {
                        Ok(entry) => children.push(entry),
                        Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                        Err(error) => {
                            return Err(ManifestError::safe_source("workspace_read_failed", error));
                        }
                    }
                }
                children
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound && directory != root => continue,
            Err(error) => return Err(ManifestError::safe_source("workspace_read_failed", error)),
        };
        children.sort_by_key(|entry| entry.file_name());
        for child in children {
            let path = child.path();
            if path == output || is_manifest_temp(&path, output) {
                continue;
            }
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => {
                    return Err(ManifestError::safe_source(
                        "workspace_metadata_failed",
                        error,
                    ));
                }
            };
            let relative = path
                .strip_prefix(root)
                .map_err(|_| ManifestError::safe("workspace_path_escape"))?;
            let portable = portable_path(relative)?;
            path_bytes = path_bytes
                .checked_add(portable.len() as u64)
                .ok_or_else(|| ManifestError::safe("manifest_path_limit"))?;
            if path_bytes > limits.max_path_bytes {
                return Err(ManifestError::safe("manifest_path_limit"));
            }
            if entries.len() as u64 >= limits.max_entries {
                return Err(ManifestError::safe("manifest_entry_limit"));
            }
            let kind = if metadata.file_type().is_symlink() {
                EntryKind::Symlink
            } else if metadata.is_dir() {
                EntryKind::Directory
            } else if metadata.is_file() {
                EntryKind::File
            } else {
                continue;
            };
            entries.push(ManifestEntry {
                path: portable,
                kind,
                byte_size: if metadata.is_file() {
                    metadata.len()
                } else {
                    0
                },
                modified_millis: modified_millis(&metadata),
            });
            if metadata.is_dir() {
                pending.push(path);
            }
        }
    }
    entries.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(entries)
}

fn is_manifest_temp(path: &Path, output: &Path) -> bool {
    let Some(parent) = output.parent() else {
        return false;
    };
    let Some(output_name) = output.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    path.parent() == Some(parent)
        && path
            .file_name()
            .and_then(|value| value.to_str())
            .is_some_and(|name| name.starts_with(&format!(".{output_name}.")))
}

fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        File::open(path)?.sync_all()
    }
    #[cfg(windows)]
    {
        let _ = path;
        Ok(())
    }
}

#[cfg(unix)]
fn atomic_replace(source: &Path, destination: &Path) -> io::Result<()> {
    fs::rename(source, destination)
}

#[cfg(windows)]
fn atomic_replace(source: &Path, destination: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };
    let source = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    // SAFETY: both inputs are owned, NUL-terminated UTF-16 buffers that remain
    // alive for the duration of the Windows call.
    let result = unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn build_manifest(
    root: &Path,
    output: &Path,
    limits: ManifestLimits,
) -> Result<ManifestSummary, ManifestError> {
    validate_limits(limits)?;
    let metadata = fs::symlink_metadata(root)
        .map_err(|error| ManifestError::safe_source("workspace_metadata_failed", error))?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(ManifestError::safe("workspace_not_directory"));
    }
    let parent = output
        .parent()
        .ok_or_else(|| ManifestError::safe("manifest_parent_missing"))?;
    if !parent.is_dir() {
        return Err(ManifestError::safe("manifest_parent_unavailable"));
    }
    let entries = collect_entries(root, output, limits)?;
    let generated_at_millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64;
    let manifest = WorkspaceManifest {
        protocol_version: MANIFEST_PROTOCOL_VERSION,
        state: ManifestState::Ready,
        root_path: root.to_path_buf(),
        generated_at_millis,
        entries,
    };
    let output_name = output
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| ManifestError::safe("manifest_name_invalid"))?;
    let temp = parent.join(format!(
        ".{output_name}.{}-{generated_at_millis}.tmp",
        std::process::id()
    ));
    let result = (|| -> Result<(), ManifestError> {
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)
            .map_err(|error| ManifestError::accepted_source("manifest_create_failed", error))?;
        let mut writer = BufWriter::new(file);
        serde_json::to_writer(&mut writer, &manifest)
            .map_err(|error| ManifestError::accepted_source("manifest_serialize_failed", error))?;
        writer
            .write_all(b"\n")
            .map_err(|error| ManifestError::accepted_source("manifest_write_failed", error))?;
        writer
            .flush()
            .map_err(|error| ManifestError::accepted_source("manifest_write_failed", error))?;
        writer
            .get_ref()
            .sync_all()
            .map_err(|error| ManifestError::accepted_source("manifest_sync_failed", error))?;
        atomic_replace(&temp, output)
            .map_err(|error| ManifestError::accepted_source("manifest_publish_failed", error))?;
        sync_directory(parent)
            .map_err(|error| ManifestError::accepted_source("manifest_sync_failed", error))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result?;
    Ok(ManifestSummary {
        entry_count: manifest.entries.len(),
        manifest_path: output.to_path_buf(),
        state: ManifestState::Ready,
    })
}

enum WatchSignal {
    Event(Event),
    Error,
}

#[cfg(target_os = "linux")]
struct BoundedPollWatcher {
    stop_sender: Option<Sender<()>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

#[cfg(target_os = "linux")]
impl BoundedPollWatcher {
    fn new(
        root: &Path,
        output: &Path,
        limits: ManifestLimits,
        event_sender: Sender<WatchSignal>,
    ) -> Result<Self, ManifestError> {
        let mut previous = collect_entries(root, output, limits)?;
        let (stop_sender, stop_receiver) = mpsc::channel();
        let root = root.to_path_buf();
        let output = output.to_path_buf();
        let handle = std::thread::spawn(move || {
            loop {
                match stop_receiver.recv_timeout(Duration::from_millis(250)) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {}
                }
                let current = match collect_entries(&root, &output, limits) {
                    Ok(entries) => entries,
                    Err(_) => {
                        let _ = event_sender.send(WatchSignal::Error);
                        break;
                    }
                };
                if current != previous {
                    previous = current;
                    let event =
                        Event::new(EventKind::Modify(ModifyKind::Any)).add_path(root.clone());
                    if event_sender.send(WatchSignal::Event(event)).is_err() {
                        break;
                    }
                }
            }
        });
        Ok(Self {
            stop_sender: Some(stop_sender),
            handle: Some(handle),
        })
    }
}

#[cfg(target_os = "linux")]
impl Drop for BoundedPollWatcher {
    fn drop(&mut self) {
        if let Some(stop_sender) = self.stop_sender.take() {
            let _ = stop_sender.send(());
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct EventBatch {
    dirty: bool,
    overflow: bool,
    disconnected: bool,
    stopped: bool,
}

fn relevant_event(event: &Event, output: &Path) -> bool {
    event
        .paths
        .iter()
        .any(|path| path != output && !is_manifest_temp(path, output))
}

fn collect_until_quiet(
    receiver: &Receiver<WatchSignal>,
    output: &Path,
    debounce: Duration,
    stop: Option<&Receiver<()>>,
) -> EventBatch {
    collect_until_quiet_with_hook(receiver, output, debounce, stop, None)
}

fn collect_until_quiet_with_hook(
    receiver: &Receiver<WatchSignal>,
    output: &Path,
    debounce: Duration,
    stop: Option<&Receiver<()>>,
    mut before_wait: Option<&mut dyn FnMut()>,
) -> EventBatch {
    let mut batch = EventBatch::default();
    let mut deadline = std::time::Instant::now() + debounce;
    let mut stop_requested = false;
    loop {
        if !stop_requested && let Some(stop) = stop {
            match stop.try_recv() {
                Ok(()) | Err(TryRecvError::Disconnected) => stop_requested = true,
                Err(TryRecvError::Empty) => {}
            }
        }
        let wait = deadline.saturating_duration_since(std::time::Instant::now());
        if wait.is_zero() {
            batch.stopped = stop_requested;
            return batch;
        }
        if let Some(before_wait) = before_wait.as_deref_mut() {
            before_wait();
        }
        match receiver.recv_timeout(wait.min(Duration::from_millis(50))) {
            Ok(WatchSignal::Event(event)) => {
                if relevant_event(&event, output) {
                    batch.dirty = true;
                    if !stop_requested {
                        deadline = std::time::Instant::now() + debounce;
                    }
                }
            }
            Ok(WatchSignal::Error) => {
                batch.dirty = true;
                batch.overflow = true;
                if !stop_requested {
                    deadline = std::time::Instant::now() + debounce;
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if !stop_requested && let Some(stop) = stop {
                    match stop.try_recv() {
                        Ok(()) | Err(TryRecvError::Disconnected) => stop_requested = true,
                        Err(TryRecvError::Empty) => {}
                    }
                }
                batch.stopped = stop_requested;
                return batch;
            }
            Err(RecvTimeoutError::Disconnected) => {
                batch.disconnected = true;
                return batch;
            }
        }
    }
}

fn watch_disconnected() -> ManifestError {
    ManifestError::accepted_source(
        "watch_unavailable",
        io::Error::new(io::ErrorKind::BrokenPipe, "watch event channel closed"),
    )
}

fn rebuild_after_events<F>(
    overflow: bool,
    root: &Path,
    output: &Path,
    limits: ManifestLimits,
    summary: &mut ManifestSummary,
    emit: &mut F,
) -> Result<(), ManifestError>
where
    F: FnMut(ManifestState, Option<&ManifestSummary>),
{
    if overflow {
        emit(ManifestState::Overflow, Some(summary));
    }
    emit(ManifestState::Building, Some(summary));
    *summary = build_manifest(root, output, limits).map_err(|error| ManifestError {
        code: error.code,
        accepted: true,
        fallback_allowed: false,
        source: error.source,
    })?;
    emit(ManifestState::Ready, Some(summary));
    Ok(())
}

/// Watch a workspace until `stop` receives a value or is disconnected.
///
/// The manifest is rebuilt after a debounce window. Events arriving during a
/// rebuild remain queued and immediately dirty the new generation.
pub fn watch_workspace<F>(
    root: &Path,
    output: &Path,
    limits: ManifestLimits,
    debounce: Duration,
    stop: Receiver<()>,
    emit: F,
) -> Result<(), ManifestError>
where
    F: FnMut(ManifestState, Option<&ManifestSummary>),
{
    watch_workspace_inner(root, output, limits, debounce, stop, emit, || {})
}

fn watch_workspace_inner<F, H>(
    root: &Path,
    output: &Path,
    limits: ManifestLimits,
    debounce: Duration,
    stop: Receiver<()>,
    mut emit: F,
    after_initial_build: H,
) -> Result<(), ManifestError>
where
    F: FnMut(ManifestState, Option<&ManifestSummary>),
    H: FnOnce(),
{
    validate_limits(limits)?;
    if debounce.is_zero() || debounce > Duration::from_secs(60) {
        return Err(ManifestError::safe("invalid_debounce"));
    }
    let canonical_root = fs::canonicalize(root)
        .map_err(|error| ManifestError::safe_source("watch_unavailable", error))?;
    let output_parent = output
        .parent()
        .ok_or_else(|| ManifestError::safe("manifest_parent_missing"))?;
    let canonical_output_parent = fs::canonicalize(output_parent)
        .map_err(|error| ManifestError::safe_source("manifest_parent_unavailable", error))?;
    if canonical_output_parent.starts_with(&canonical_root) {
        return Err(ManifestError::safe("watch_output_inside_workspace"));
    }
    let (event_sender, event_receiver) = mpsc::channel();
    #[cfg(target_os = "linux")]
    let _watcher = BoundedPollWatcher::new(root, output, limits, event_sender.clone())?;
    #[cfg(not(target_os = "linux"))]
    let native_sender = event_sender.clone();
    #[cfg(not(target_os = "linux"))]
    let mut watcher: RecommendedWatcher = notify::recommended_watcher(move |result| {
        let signal = match result {
            Ok(event) => WatchSignal::Event(event),
            Err(_) => WatchSignal::Error,
        };
        let _ = native_sender.send(signal);
    })
    .map_err(|error| ManifestError::safe_source("watch_unavailable", error))?;
    #[cfg(not(target_os = "linux"))]
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|error| ManifestError::safe_source("watch_unavailable", error))?;

    emit(ManifestState::Building, None);
    let mut summary = build_manifest(root, output, limits)?;
    after_initial_build();
    let stopped_during_initial_scan = loop {
        let batch = collect_until_quiet(&event_receiver, output, debounce, Some(&stop));
        if batch.disconnected {
            emit(ManifestState::Unavailable, Some(&summary));
            return Err(watch_disconnected());
        }
        if batch.dirty || batch.stopped {
            if batch.overflow {
                emit(ManifestState::Overflow, Some(&summary));
            }
            summary = build_manifest(root, output, limits).map_err(|error| ManifestError {
                code: error.code,
                accepted: true,
                fallback_allowed: false,
                source: error.source,
            })?;
        }
        if batch.stopped || !batch.dirty {
            break batch.stopped;
        }
    };
    emit(ManifestState::Ready, Some(&summary));
    if stopped_during_initial_scan {
        return Ok(());
    }
    loop {
        match stop.try_recv() {
            Ok(()) | Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
            Err(mpsc::TryRecvError::Empty) => {}
        }
        match event_receiver.recv_timeout(Duration::from_millis(50)) {
            Ok(WatchSignal::Event(event)) if relevant_event(&event, output) => {
                emit(ManifestState::Dirty, Some(&summary));
                let batch = collect_until_quiet(&event_receiver, output, debounce, Some(&stop));
                if batch.disconnected {
                    emit(ManifestState::Unavailable, Some(&summary));
                    return Err(watch_disconnected());
                }
                if batch.stopped {
                    rebuild_after_events(
                        batch.overflow,
                        root,
                        output,
                        limits,
                        &mut summary,
                        &mut emit,
                    )?;
                    return Ok(());
                }
                rebuild_after_events(
                    batch.overflow,
                    root,
                    output,
                    limits,
                    &mut summary,
                    &mut emit,
                )?;
            }
            Ok(WatchSignal::Event(_)) => {}
            Ok(WatchSignal::Error) => {
                let batch = collect_until_quiet(&event_receiver, output, debounce, Some(&stop));
                if batch.disconnected {
                    emit(ManifestState::Unavailable, Some(&summary));
                    return Err(watch_disconnected());
                }
                if batch.stopped {
                    rebuild_after_events(true, root, output, limits, &mut summary, &mut emit)?;
                    return Ok(());
                }
                rebuild_after_events(true, root, output, limits, &mut summary, &mut emit)?;
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                emit(ManifestState::Unavailable, Some(&summary));
                return Err(watch_disconnected());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    use std::process::Command;
    use std::sync::{Arc, Mutex};
    use std::thread;
    use tempfile::tempdir;

    fn limits() -> ManifestLimits {
        ManifestLimits {
            max_entries: 10_000,
            max_path_bytes: 1024 * 1024,
        }
    }

    fn file_limits() -> FileReadLimits {
        FileReadLimits {
            max_bytes: 1024,
            max_path_bytes: 1024 * 1024,
        }
    }

    #[test]
    fn keeps_fallback_policy_independent_from_operation_acceptance() {
        let recoverable = ManifestError::safe_source(
            "workspace_file_read_failed",
            io::Error::other("recoverable I/O"),
        );
        assert!(!recoverable.accepted_operation());
        assert!(recoverable.fallback_allowed());
        assert!(recoverable.fallback_safe());

        for error in [
            ManifestError::containment_unproven(io::Error::other("containment unavailable")),
            ManifestError::file_identity_unavailable(io::Error::other("identity unavailable")),
        ] {
            assert!(!error.accepted_operation());
            assert!(!error.fallback_allowed());
            assert!(!error.fallback_safe());
        }

        let accepted = ManifestError::accepted_source(
            "manifest_publish_failed",
            io::Error::other("publish failed"),
        );
        assert!(accepted.accepted_operation());
        assert!(!accepted.fallback_allowed());
        assert!(!accepted.fallback_safe());
    }

    #[test]
    fn lists_one_directory_with_stable_portable_paths() {
        let root = tempdir().unwrap();
        fs::create_dir(root.path().join("projects")).unwrap();
        fs::create_dir(root.path().join("projects/zeta")).unwrap();
        fs::write(root.path().join("projects/alpha.md"), b"alpha").unwrap();

        let result = list_directory(root.path(), Path::new("projects"), limits()).unwrap();

        assert_eq!(result.directory_path, "projects");
        assert_eq!(
            result.entries,
            vec![
                DirectoryListEntry {
                    name: "alpha.md".into(),
                    path: "projects/alpha.md".into(),
                    is_directory: false,
                },
                DirectoryListEntry {
                    name: "zeta".into(),
                    path: "projects/zeta".into(),
                    is_directory: true,
                },
            ]
        );
    }

    #[test]
    fn reads_bounded_utf8_files_and_rejects_invalid_requests() {
        let root = tempdir().unwrap();
        fs::create_dir(root.path().join("docs")).unwrap();
        fs::write(root.path().join("docs/readme.md"), "Aé🙂Z").unwrap();
        fs::write(root.path().join("docs/é.md"), "accented path").unwrap();
        fs::write(root.path().join("docs/binary.md"), [0, 159, 146, 150]).unwrap();

        let result = read_file(root.path(), Path::new("docs/readme.md"), file_limits()).unwrap();
        assert_eq!(result.file_path, "docs/readme.md");
        assert_eq!(result.byte_size, 8);
        assert_eq!(result.content, "Aé🙂Z");

        assert_eq!(
            read_file(
                root.path(),
                Path::new("docs/é.md"),
                FileReadLimits {
                    max_bytes: 1024,
                    max_path_bytes: 8,
                },
            )
            .unwrap_err()
            .code(),
            "manifest_path_limit"
        );

        assert_eq!(
            read_file(
                root.path(),
                Path::new("docs/readme.md"),
                FileReadLimits {
                    max_bytes: 4,
                    max_path_bytes: 1024,
                },
            )
            .unwrap_err()
            .code(),
            "workspace_file_size_limit"
        );
        assert_eq!(
            read_file(root.path(), Path::new("docs"), file_limits())
                .unwrap_err()
                .code(),
            "workspace_not_file"
        );
        assert_eq!(
            read_file(root.path(), Path::new("../outside"), file_limits())
                .unwrap_err()
                .code(),
            "unsafe_workspace_path"
        );
        assert_eq!(
            read_file(root.path(), Path::new("docs/binary.md"), file_limits())
                .unwrap_err()
                .code(),
            "non_utf8_workspace_file"
        );
    }

    #[test]
    fn opens_binary_files_with_a_seekable_handle_and_relative_path() {
        use std::io::{Seek, SeekFrom};

        let root = tempdir().unwrap();
        let path = Path::new("media/clip.bin");
        fs::create_dir(root.path().join("media")).unwrap();
        fs::write(root.path().join(path), [0, 159, 146, 150]).unwrap();

        let mut opened = open_file_for_streaming(root.path(), path).unwrap();
        assert_eq!(opened.byte_size, 4);
        assert_eq!(opened.canonical_relative_path, path);
        opened.file.seek(SeekFrom::Start(1)).unwrap();
        let mut bytes = Vec::new();
        opened.file.take(2).read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, [159, 146]);

        let error = open_file_for_streaming(root.path(), Path::new("media"))
            .err()
            .unwrap();
        assert_eq!(error.code(), "workspace_not_file");
        assert_eq!(error.canonical_nonfile_path(), Some(Path::new("media")));
    }

    #[cfg(unix)]
    #[test]
    fn streaming_resolves_contained_aliases_and_rejects_symlink_roots_and_escapes() {
        use std::os::unix::fs::symlink;

        let parent = tempdir().unwrap();
        let root = parent.path().join("workspace");
        let root_alias = parent.path().join("root-alias");
        fs::create_dir_all(root.join("media")).unwrap();
        fs::write(root.join("media/clip.bin"), b"media").unwrap();
        fs::write(parent.path().join("outside.bin"), b"outside").unwrap();
        symlink("media/clip.bin", root.join("clip.alias")).unwrap();
        symlink("media", root.join("directory.alias")).unwrap();
        symlink("../outside.bin", root.join("outside.alias")).unwrap();
        symlink(&root, &root_alias).unwrap();

        let opened = open_file_for_streaming(&root, Path::new("clip.alias")).unwrap();
        assert_eq!(opened.byte_size, 5);
        assert_eq!(opened.canonical_relative_path, Path::new("media/clip.bin"));
        let flags = unsafe { libc::fcntl(opened.file.as_raw_fd(), libc::F_GETFL) };
        assert!(flags >= 0);
        assert_ne!(flags & libc::O_NONBLOCK, 0);
        let error = open_file_for_streaming(&root, Path::new("directory.alias"))
            .err()
            .unwrap();
        assert_eq!(error.code(), "workspace_not_file");
        assert_eq!(error.canonical_nonfile_path(), Some(Path::new("media")));
        let error = open_file_for_streaming(&root, Path::new("outside.alias"))
            .err()
            .unwrap();
        assert_eq!(error.code(), "workspace_path_escape");
        assert!(error.canonical_nonfile_path().is_none());
        for alias in [&root_alias, &root_alias.join(".")] {
            let error = open_file_for_streaming(alias, Path::new("clip.alias"))
                .err()
                .unwrap();
            assert_eq!(error.code(), "workspace_not_directory");
        }
    }

    #[test]
    fn enforces_read_path_limit_in_utf8_bytes() {
        let root = tempdir().unwrap();
        let ascii_path = Path::new("ascii.txt");
        let multibyte_path = Path::new("é");
        fs::write(root.path().join(ascii_path), b"ascii").unwrap();
        fs::write(root.path().join(multibyte_path), b"accented").unwrap();

        let ascii = ascii_path.to_str().unwrap();
        assert_eq!(
            read_file(
                root.path(),
                ascii_path,
                FileReadLimits {
                    max_bytes: 1024,
                    max_path_bytes: ascii.len() as u64,
                },
            )
            .unwrap()
            .content,
            "ascii"
        );

        let multibyte = multibyte_path.to_str().unwrap();
        assert_eq!(multibyte.chars().count(), 1);
        assert!(multibyte.len() > multibyte.chars().count());
        assert_eq!(
            read_file(
                root.path(),
                multibyte_path,
                FileReadLimits {
                    max_bytes: 1024,
                    max_path_bytes: multibyte.chars().count() as u64,
                },
            )
            .unwrap_err()
            .code(),
            "manifest_path_limit"
        );
    }

    #[cfg(windows)]
    fn copy_windows_last_write_time(source: &Path, destination: &Path) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::Storage::FileSystem::{GetFileTime, SetFileTime};

        let source = OpenOptions::new().read(true).open(source).unwrap();
        let destination = OpenOptions::new()
            .read(true)
            .write(true)
            .open(destination)
            .unwrap();
        let mut last_write = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let result = unsafe {
            GetFileTime(
                source.as_raw_handle(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut last_write,
            )
        };
        assert_ne!(result, 0, "GetFileTime failed");
        let result = unsafe {
            SetFileTime(
                destination.as_raw_handle(),
                std::ptr::null(),
                std::ptr::null(),
                &last_write,
            )
        };
        assert_ne!(result, 0, "SetFileTime failed");
    }

    #[test]
    fn rejects_same_size_replacement_after_open_and_snapshot() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let target = root.join("mutable.txt");
        let replacement = root.join("replacement.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&target, b"before").unwrap();
        assert_eq!(b"before".len(), b"after!".len());

        let original_path = target.clone();
        let replacement_path = replacement.clone();
        let _hook = install_read_file_before_read_hook(target.clone(), move |_| {
            fs::write(&replacement_path, b"after!").unwrap();
            #[cfg(windows)]
            copy_windows_last_write_time(&original_path, &replacement_path);
            #[cfg(windows)]
            fs::remove_file(&original_path).unwrap();
            fs::rename(&replacement_path, &original_path).unwrap();
        });

        let error = read_file(&root, Path::new("mutable.txt"), file_limits()).unwrap_err();

        assert_eq!(error.code(), "workspace_file_changed");
        assert!(!error.fallback_safe());
        assert_eq!(fs::read(&target).unwrap(), b"after!");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_workspace_root_replacement_with_a_reparse_point() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let moved_root = outer.path().join("moved-workspace");
        let target = root.join("mutable.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&target, b"before").unwrap();

        let original_root = root.clone();
        let replacement_root = moved_root.clone();
        let _hook = install_read_file_before_read_hook(target.clone(), move |_| {
            fs::rename(&original_root, &replacement_root).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&replacement_root, &original_root).unwrap();
            #[cfg(windows)]
            {
                let result = Command::new("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        original_root.to_str().unwrap(),
                        replacement_root.to_str().unwrap(),
                    ])
                    .output()
                    .unwrap();
                assert!(
                    result.status.success(),
                    "mklink /J failed: {}{}",
                    String::from_utf8_lossy(&result.stdout),
                    String::from_utf8_lossy(&result.stderr)
                );
            }
        });

        let error = read_file(&root, Path::new("mutable.txt"), file_limits()).unwrap_err();

        assert_eq!(error.code(), "workspace_file_changed");
        assert!(!error.fallback_safe());
    }

    #[cfg(windows)]
    #[test]
    fn keeps_workspace_root_pinned_while_reading() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let moved_root = outer.path().join("moved-workspace");
        let target = root.join("mutable.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&target, b"before").unwrap();

        let original_root = root.clone();
        let replacement_root = moved_root.clone();
        let _hook = install_read_file_before_read_hook(target.clone(), move |_| {
            assert!(
                fs::rename(&original_root, &replacement_root).is_err(),
                "the open root handle must prevent replacement"
            );
        });

        let result = read_file(&root, Path::new("mutable.txt"), file_limits()).unwrap();

        assert_eq!(result.content, "before");
        assert!(root.is_dir());
        assert!(!moved_root.exists());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_workspace_root_replacement_with_a_new_directory() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let moved_root = outer.path().join("moved-workspace");
        let target = root.join("mutable.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&target, b"before").unwrap();

        let original_root = root.clone();
        let replacement_root = moved_root.clone();
        let _hook = install_read_file_before_read_hook(target.clone(), move |_| {
            fs::rename(&original_root, &replacement_root).unwrap();
            fs::create_dir(&original_root).unwrap();
            fs::write(original_root.join("mutable.txt"), b"replacement").unwrap();
        });

        let error = read_file(&root, Path::new("mutable.txt"), file_limits()).unwrap_err();

        assert_eq!(error.code(), "workspace_file_changed");
        assert!(!error.fallback_safe());
    }

    #[cfg(unix)]
    #[test]
    fn opens_workspace_target_from_the_root_handle_after_path_replacement() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let moved_root = outer.path().join("moved-workspace");
        let target = root.join("mutable.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&target, b"before").unwrap();

        let canonical_root = fs::canonicalize(&root).unwrap();
        let canonical_target = fs::canonicalize(&target).unwrap();
        let root_handle = open_root_directory(&root).unwrap();

        fs::rename(&root, &moved_root).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("mutable.txt"), b"replacement").unwrap();

        let mut file = open_target_file(&root_handle, &canonical_root, &canonical_target).unwrap();
        let mut content = String::new();
        file.read_to_string(&mut content).unwrap();

        assert_eq!(content, "before");
    }

    #[cfg(windows)]
    #[test]
    fn classifies_windows_handle_containment_mismatch_as_fail_closed() {
        assert!(
            ensure_handle_path_within_root(
                Path::new(r"C:\workspace\docs\readme.md"),
                Path::new(r"C:\workspace"),
            )
            .is_ok()
        );

        let error = ensure_handle_path_within_root(
            Path::new(r"C:\outside\secret.md"),
            Path::new(r"C:\workspace"),
        )
        .unwrap_err();

        assert_eq!(error.code(), "workspace_path_escape");
        assert!(!error.fallback_allowed());
        assert!(!error.fallback_safe());
    }

    #[cfg(windows)]
    #[test]
    fn distinguishes_equal_size_equal_timestamp_files_by_windows_identity() {
        use windows_sys::Win32::Foundation::FILETIME;
        use windows_sys::Win32::Storage::FileSystem::SetFileTime;

        let root = tempdir().unwrap();
        let original_path = root.path().join("target.txt");
        let replacement_path = root.path().join("replacement.txt");
        fs::write(&original_path, b"original").unwrap();
        fs::write(&replacement_path, b"replaced").unwrap();
        let original = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&original_path)
            .unwrap();
        let replacement = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&replacement_path)
            .unwrap();
        let timestamp = FILETIME {
            dwLowDateTime: 0x1234_5678,
            dwHighDateTime: 0x01dc_0000,
        };
        for file in [&original, &replacement] {
            let result = unsafe {
                SetFileTime(
                    file.as_raw_handle(),
                    std::ptr::null(),
                    std::ptr::null(),
                    &timestamp,
                )
            };
            assert_ne!(result, 0);
        }

        let original_snapshot = file_snapshot(&original).unwrap();
        let replacement_snapshot = file_snapshot(&replacement).unwrap();
        assert_eq!(original_snapshot.len, replacement_snapshot.len);
        assert_eq!(
            original_snapshot.modified_millis,
            replacement_snapshot.modified_millis
        );
        assert_ne!(original_snapshot.identity, replacement_snapshot.identity);
        assert!(!same_file_snapshot(
            &original_snapshot,
            &replacement_snapshot
        ));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_file_symlinks_that_escape_the_canonical_root() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let outside = outer.path().join("outside.txt");
        fs::create_dir(&root).unwrap();
        fs::write(&outside, b"outside").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("escape.txt")).unwrap();

        assert_eq!(
            read_file(&root, Path::new("escape.txt"), file_limits())
                .unwrap_err()
                .code(),
            "workspace_path_escape"
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_windows_junctions_that_escape_the_canonical_root() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let outside = outer.path().join("outside");
        let junction = root.join("escape");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.txt"), b"outside").unwrap();
        let result = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                junction.to_str().unwrap(),
                outside.to_str().unwrap(),
            ])
            .output()
            .expect("failed to invoke cmd /C mklink /J");
        assert!(
            result.status.success(),
            "mklink /J failed: {}{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(junction.is_dir(), "junction fixture was not created");

        let error = read_file(&root, Path::new("escape/secret.txt"), file_limits()).unwrap_err();

        assert_eq!(error.code(), "workspace_path_escape");
        assert!(!error.fallback_safe());
    }

    #[test]
    fn rejects_unsafe_missing_and_oversized_directory_requests() {
        let root = tempdir().unwrap();
        fs::write(root.path().join("one"), b"one").unwrap();
        fs::write(root.path().join("two"), b"two").unwrap();

        assert_eq!(
            list_directory(root.path(), Path::new("../outside"), limits())
                .unwrap_err()
                .code(),
            "unsafe_workspace_path"
        );
        assert_eq!(
            list_directory(root.path(), Path::new("missing"), limits())
                .unwrap_err()
                .code(),
            "workspace_directory_not_found"
        );
        assert_eq!(
            list_directory(
                root.path(),
                Path::new(""),
                ManifestLimits {
                    max_entries: 1,
                    max_path_bytes: 1024,
                },
            )
            .unwrap_err()
            .code(),
            "manifest_entry_limit"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_directory_symlinks_that_escape_the_canonical_root() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        let outside = outer.path().join("outside");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret"), b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, root.join("leak")).unwrap();

        let error = list_directory(&root, Path::new("leak"), limits()).unwrap_err();

        assert_eq!(error.code(), "workspace_path_escape");
        assert!(error.fallback_safe());
    }

    #[test]
    fn builds_stable_rebuildable_manifest_without_following_symlinks() {
        let outer = tempdir().unwrap();
        let root = outer.path().join("workspace");
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("b")).unwrap();
        fs::write(root.join("b/file"), b"body").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(outer.path(), root.join("outside-link")).unwrap();
        let output = root.join(".manifest.json");
        let first = build_manifest(&root, &output, limits()).unwrap();
        let parsed: WorkspaceManifest =
            serde_json::from_slice(&fs::read(&output).unwrap()).unwrap();
        assert_eq!(first.entry_count, parsed.entries.len());
        assert_eq!(parsed.state, ManifestState::Ready);
        assert!(
            parsed
                .entries
                .windows(2)
                .all(|pair| pair[0].path < pair[1].path)
        );
        assert!(
            !parsed
                .entries
                .iter()
                .any(|entry| entry.path == ".manifest.json")
        );
        #[cfg(unix)]
        assert_eq!(
            parsed
                .entries
                .iter()
                .find(|entry| entry.path == "outside-link")
                .unwrap()
                .kind,
            EntryKind::Symlink
        );
        let second = build_manifest(&root, &output, limits()).unwrap();
        assert_eq!(first.entry_count, second.entry_count);
    }

    #[test]
    fn enforces_entry_and_path_limits_before_publication() {
        let root = tempdir().unwrap();
        fs::write(root.path().join("file"), b"x").unwrap();
        let output = root.path().join("manifest.json");
        let error = build_manifest(
            root.path(),
            &output,
            ManifestLimits {
                max_entries: 1,
                max_path_bytes: 1,
            },
        )
        .unwrap_err();
        assert_eq!(error.code(), "manifest_path_limit");
        assert!(error.fallback_safe());
        assert!(!output.exists());
    }

    #[test]
    fn watches_create_delete_rename_storm_and_restarts_from_disk() {
        let outer = tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let output = outer.path().join("manifest.json");
        let root_path = workspace.clone();
        let output_path = output.clone();
        let (stop_sender, stop_receiver) = mpsc::channel();
        let states = Arc::new(Mutex::new(Vec::new()));
        let thread_states = Arc::clone(&states);
        let handle = thread::spawn(move || {
            watch_workspace(
                &root_path,
                &output_path,
                limits(),
                Duration::from_millis(50),
                stop_receiver,
                |state, _| thread_states.lock().unwrap().push(state),
            )
            .unwrap();
        });
        for _ in 0..100 {
            if states.lock().unwrap().contains(&ManifestState::Ready) {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        // Arm the event loop with a single mutation before the high-volume
        // storm. Ready means the first manifest was published, not that the
        // watcher thread has necessarily reached its steady-state receive.
        let arm = workspace.join("watcher-arm");
        let builds_before_arm = states
            .lock()
            .unwrap()
            .iter()
            .filter(|state| **state == ManifestState::Building)
            .count();
        fs::write(&arm, b"arm").unwrap();
        let mut dirty_observed = false;
        for _ in 0..150 {
            if states.lock().unwrap().contains(&ManifestState::Dirty) {
                dirty_observed = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(dirty_observed, "watcher did not observe arm mutation");
        let mut arm_rebuilt = false;
        for _ in 0..150 {
            let captured = states.lock().unwrap();
            if captured.last() == Some(&ManifestState::Ready)
                && captured
                    .iter()
                    .filter(|state| **state == ManifestState::Building)
                    .count()
                    > builds_before_arm
            {
                arm_rebuilt = true;
                break;
            }
            drop(captured);
            thread::sleep(Duration::from_millis(20));
        }
        assert!(arm_rebuilt, "watcher did not rebuild after arm mutation");
        let builds_before_cleanup = states
            .lock()
            .unwrap()
            .iter()
            .filter(|state| **state == ManifestState::Building)
            .count();
        fs::remove_file(arm).unwrap();
        let mut arm_cleanup_rebuilt = false;
        for _ in 0..150 {
            let captured = states.lock().unwrap();
            if captured.last() == Some(&ManifestState::Ready)
                && captured
                    .iter()
                    .filter(|state| **state == ManifestState::Building)
                    .count()
                    > builds_before_cleanup
            {
                arm_cleanup_rebuilt = true;
                break;
            }
            drop(captured);
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            arm_cleanup_rebuilt,
            "watcher did not rebuild after arm cleanup"
        );
        for index in 0..40 {
            let first = workspace.join(format!("file-{index}"));
            let second = workspace.join(format!("renamed-{index}"));
            fs::write(&first, index.to_string()).unwrap();
            fs::rename(&first, &second).unwrap();
            if index % 2 == 0 {
                fs::remove_file(second).unwrap();
            }
        }
        for _ in 0..150 {
            if states
                .lock()
                .unwrap()
                .windows(2)
                .any(|pair| pair == [ManifestState::Building, ManifestState::Ready])
                && states.lock().unwrap().contains(&ManifestState::Dirty)
            {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        stop_sender.send(()).unwrap();
        handle.join().unwrap();
        let captured = states.lock().unwrap();
        assert!(captured.contains(&ManifestState::Dirty), "{captured:?}");
        assert_eq!(captured.last(), Some(&ManifestState::Ready));
        drop(captured);

        let rebuilt = build_manifest(&workspace, &output, limits()).unwrap();
        let parsed: WorkspaceManifest = serde_json::from_slice(&fs::read(output).unwrap()).unwrap();
        assert_eq!(rebuilt.entry_count, parsed.entries.len());
        assert_eq!(
            parsed
                .entries
                .iter()
                .filter(|entry| entry.kind == EntryKind::File)
                .count(),
            20
        );
    }

    #[test]
    fn poll_watcher_observes_a_new_file() {
        let outer = tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let (event_sender, event_receiver) = mpsc::channel();
        let mut watcher = PollWatcher::new(
            move |result: notify::Result<Event>| {
                event_sender.send(result.is_ok()).unwrap();
            },
            Config::default().with_poll_interval(Duration::from_millis(50)),
        )
        .unwrap();
        watcher.watch(&workspace, RecursiveMode::Recursive).unwrap();
        fs::write(workspace.join("created"), b"created").unwrap();
        assert!(event_receiver.recv_timeout(Duration::from_secs(3)).unwrap());
    }

    #[test]
    fn overflow_state_forces_a_rebuild_before_returning_ready() {
        let root = tempdir().unwrap();
        fs::write(root.path().join("before"), b"before").unwrap();
        let output = root.path().join("manifest.json");
        let mut summary = build_manifest(root.path(), &output, limits()).unwrap();
        fs::remove_file(root.path().join("before")).unwrap();
        fs::write(root.path().join("after"), b"after").unwrap();
        let mut states = Vec::new();
        rebuild_after_events(
            true,
            root.path(),
            &output,
            limits(),
            &mut summary,
            &mut |state, _| states.push(state),
        )
        .unwrap();
        assert_eq!(
            states,
            [
                ManifestState::Overflow,
                ManifestState::Building,
                ManifestState::Ready
            ]
        );
        let parsed: WorkspaceManifest = serde_json::from_slice(&fs::read(output).unwrap()).unwrap();
        assert!(parsed.entries.iter().any(|entry| entry.path == "after"));
        assert!(!parsed.entries.iter().any(|entry| entry.path == "before"));
    }

    #[test]
    fn unavailable_watch_root_is_safe_for_live_traversal_fallback() {
        let root = tempdir().unwrap();
        let missing = root.path().join("missing");
        let output = root.path().join("manifest.json");
        let (_stop_sender, stop_receiver) = mpsc::channel();
        let error = watch_workspace(
            &missing,
            &output,
            limits(),
            Duration::from_millis(10),
            stop_receiver,
            |_, _| {},
        )
        .unwrap_err();
        assert_eq!(error.code(), "watch_unavailable");
        assert!(error.fallback_safe());
        assert!(!output.exists());
    }

    #[test]
    fn initial_scan_fence_rebuilds_queued_mutation_before_first_ready() {
        let outer = tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join("before"), b"before").unwrap();
        let output = outer.path().join("manifest.json");
        let late = workspace.join("late");
        let (stop_sender, stop_receiver) = mpsc::channel();
        let mut states = Vec::new();
        watch_workspace_inner(
            &workspace,
            &output,
            limits(),
            Duration::from_millis(75),
            stop_receiver,
            |state, _| states.push(state),
            move || {
                fs::write(late, b"late").unwrap();
                stop_sender.send(()).unwrap();
            },
        )
        .unwrap();
        assert_eq!(states, [ManifestState::Building, ManifestState::Ready]);
        let parsed: WorkspaceManifest = serde_json::from_slice(&fs::read(output).unwrap()).unwrap();
        assert!(parsed.entries.iter().any(|entry| entry.path == "late"));
    }

    #[test]
    fn rebuilds_consumed_mutation_before_stop_returns() {
        let outer = tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join("before"), b"before").unwrap();
        let output = outer.path().join("manifest.json");
        let late = workspace.join("late");
        let (stop_sender, stop_receiver) = mpsc::channel();
        let (ready_sender, ready_receiver) = mpsc::channel();
        let states = Arc::new(Mutex::new(Vec::new()));
        let states_for_emit = Arc::clone(&states);
        let output_for_thread = output.clone();
        let handle = thread::spawn(move || {
            watch_workspace(
                &workspace,
                &output_for_thread,
                limits(),
                Duration::from_millis(75),
                stop_receiver,
                move |state, _| {
                    states_for_emit.lock().unwrap().push(state);
                    if state == ManifestState::Ready {
                        let _ = ready_sender.send(());
                    }
                    if state == ManifestState::Dirty {
                        let _ = stop_sender.send(());
                    }
                },
            )
            .unwrap();
        });
        ready_receiver.recv_timeout(Duration::from_secs(3)).unwrap();
        fs::write(&late, b"late").unwrap();
        handle.join().unwrap();

        let parsed: WorkspaceManifest = serde_json::from_slice(&fs::read(output).unwrap()).unwrap();
        assert!(parsed.entries.iter().any(|entry| entry.path == "late"));
        let captured = states.lock().unwrap();
        assert!(captured.contains(&ManifestState::Dirty), "{captured:?}");
        assert_eq!(captured.last(), Some(&ManifestState::Ready));
    }

    #[test]
    fn observes_stop_arriving_during_debounce_wait() {
        let (_event_sender, event_receiver) = mpsc::channel();
        let (stop_sender, stop_receiver) = mpsc::channel();
        let mut send_stop = || stop_sender.send(()).unwrap();

        let batch = collect_until_quiet_with_hook(
            &event_receiver,
            Path::new("manifest.json"),
            Duration::from_millis(100),
            Some(&stop_receiver),
            Some(&mut send_stop),
        );

        assert!(batch.stopped);
        assert!(!batch.dirty);
    }
}
