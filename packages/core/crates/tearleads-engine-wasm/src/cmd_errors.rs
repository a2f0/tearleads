//! Out-of-line error mapping helpers for WASM command handlers.
//!
//! Delegating to one non-generic `fmt_err(&dyn Display)` avoids inlining
//! `Display::to_string` allocation and tuple construction across ~170 command
//! call sites in the release WASM binary.

use core::fmt::Display;

use tearleads_client::ports::PortError;

#[inline(never)]
pub(crate) fn err_msg(tag: &'static str, msg: &str) -> (&'static str, String) {
    (tag, msg.to_owned())
}

#[inline(never)]
fn fmt_err(tag: &'static str, err: &dyn Display) -> (&'static str, String) {
    (tag, err.to_string())
}

pub(crate) fn repo_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("repo_error", &err)
}

pub(crate) fn sync_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("sync_error", &err)
}

pub(crate) fn crdt_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("crdt_error", &err)
}

pub(crate) fn blob_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("blob_error", &err)
}

pub(crate) fn rng_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("rng_error", &err)
}

pub(crate) fn backup_err<E: Display>(err: E) -> (&'static str, String) {
    fmt_err("backup_error", &err)
}

/// Types a request the host could not complete. A response the host received but
/// rejected (over its size limit) fails the same way on every retry, so it is
/// not a transport failure.
pub(crate) const fn host_http_error(message: String, response_rejected: bool) -> PortError {
    if response_rejected {
        PortError::Io(message)
    } else {
        PortError::Network(message)
    }
}
