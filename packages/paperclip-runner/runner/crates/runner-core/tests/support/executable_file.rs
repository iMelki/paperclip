//! Puts an executable in place without this process ever holding it open for
//! writing. These test binaries run many threads, and a thread that spawns a
//! process hands every open descriptor to it until that process calls `exec`.
//! A file that is still open for writing anywhere cannot be executed
//! (`ETXTBSY`), so a copy made in this process sometimes failed to start.

use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Stdio};

/// Copies a program to `target`, for its owner alone to run.
#[allow(dead_code)]
pub fn copy_executable(source: impl AsRef<Path>, target: impl AsRef<Path>) {
    let target = target.as_ref();
    let status = Command::new("cp")
        .arg(source.as_ref())
        .arg(target)
        .status()
        .unwrap();
    assert!(status.success(), "cp failed: {status}");
    fs::set_permissions(target, fs::Permissions::from_mode(0o700)).unwrap();
}

/// Writes a script to `target`, for its owner alone to run.
#[allow(dead_code)]
pub fn write_executable(target: impl AsRef<Path>, contents: impl AsRef<[u8]>) {
    let target = target.as_ref();
    let mut child = Command::new("/bin/sh")
        .args(["-c", "cat > \"$0\""])
        .arg(target)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(contents.as_ref())
        .unwrap();
    let status = child.wait().unwrap();
    assert!(status.success(), "writing the script failed: {status}");
    fs::set_permissions(target, fs::Permissions::from_mode(0o700)).unwrap();
}
