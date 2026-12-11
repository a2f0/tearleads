//! Bounded stdin readers, terminal echo guard, and sanitized human output
//! formatters shared across `tearleads-cli`.

use std::fmt::Write as _;
use std::io::Read;

use zeroize::Zeroizing;

use crate::error::CliError;

/// Maximum single-line secret size accepted from stdin (`read_secret`, 4 KiB).
pub(crate) const MAX_SECRET_BYTES: usize = 4096;

/// Reads all UTF-8 bytes from `reader` up to `max_bytes` (refusing larger inputs
/// before allocating unbounded memory).
pub(crate) fn read_bounded_utf8<R: Read>(reader: R, max_bytes: usize) -> Result<String, CliError> {
    let cap = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut raw = Vec::new();
    let _ = reader.take(cap.saturating_add(1)).read_to_end(&mut raw)?;
    if raw.len() > max_bytes {
        return Err(CliError::Runtime(format!(
            "stdin input exceeds maximum supported size ({max_bytes} bytes)"
        )));
    }
    String::from_utf8(raw)
        .map_err(|err| CliError::Runtime(format!("stdin input is not valid UTF-8: {err}")))
}

/// Reads a single secret line from `reader` directly into a pre-allocated
/// [`Zeroizing`] byte buffer up to `max_bytes` without intermediate `BufReader`
/// buffering or heap reallocation copies.
pub(crate) fn read_bounded_secret<R: Read>(
    mut reader: R,
    max_bytes: usize,
) -> Result<Zeroizing<String>, CliError> {
    let mut buf = Zeroizing::new(Vec::with_capacity(max_bytes.min(512)));
    let mut byte = [0_u8; 1];
    let mut saw_any = false;
    loop {
        match reader.read(&mut byte) {
            Ok(0) => break,
            Ok(_) => {
                saw_any = true;
                if byte[0] == b'\n' {
                    break;
                }
                if buf.len() >= max_bytes {
                    return Err(CliError::Runtime(format!(
                        "secret input exceeds maximum supported size ({max_bytes} bytes)"
                    )));
                }
                buf.push(byte[0]);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return Err(CliError::Io(err)),
        }
    }
    if !saw_any {
        return Err(CliError::Runtime(
            "unexpected end of input while reading secret".to_owned(),
        ));
    }
    if buf.last() == Some(&b'\r') {
        let _ = buf.pop();
    }
    let text = String::from_utf8(std::mem::take(&mut *buf))
        .map_err(|_| CliError::Runtime("secret input is not valid UTF-8".to_owned()))?;
    Ok(Zeroizing::new(text))
}

/// Formats any [`CliError`] for terminal stderr output by escaping control
/// characters and Unicode bidirectional overrides from untrusted sources
/// (such as API error messages or archive manifest fields).
#[must_use]
pub(crate) fn format_cli_error(err: &CliError) -> String {
    printable(&err.to_string())
}

/// Short 12-character fingerprint prefix for concise human output (always safe
/// on arbitrary UTF-8 strings, including untrusted archive metadata).
#[must_use]
pub(crate) fn short_fingerprint(fp: &str) -> String {
    fp.chars().take(12).collect()
}

/// Escapes terminal control characters and Unicode bidirectional overrides
/// (`\p{Cc}`, U+200E–U+200F, U+202A–U+202E, U+2066–U+2069) as `\u{xxxx}`,
/// matching `packages/cli/src/printable.ts`.
#[must_use]
pub(crate) fn printable(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let is_bidi = matches!(
            ch,
            '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        );
        if ch.is_control() || is_bidi {
            let code = u32::from(ch);
            let _ = write!(out, "\\u{{{code:04x}}}");
        } else {
            out.push(ch);
        }
    }
    out
}

/// Formats a byte count in human-readable IEC units (`bytes`, `KiB`, `MiB`, `GiB`)
/// using pure integer rounding (zero floating-point precision loss).
#[must_use]
pub(crate) fn format_bytes(bytes: u64) -> String {
    const KIB: u128 = 1024;
    const MIB: u128 = 1024 * 1024;
    const GIB: u128 = 1024 * 1024 * 1024;
    if bytes < 1024 {
        return if bytes == 1 {
            "1 byte".to_owned()
        } else {
            format!("{bytes} bytes")
        };
    }
    let n = u128::from(bytes);
    let (denom, unit) = if n < MIB {
        (KIB, "KiB")
    } else if n < GIB {
        (MIB, "MiB")
    } else {
        (GIB, "GiB")
    };
    let tenths = (n * 10 + denom / 2) / denom;
    let whole = tenths / 10;
    let frac = tenths % 10;
    format!("{whole}.{frac} {unit}")
}

/// Safe RAII Unix terminal echo guard over `rustix::termios` (zero `unsafe`,
/// zero subprocess spawning) restoring the original `Termios` on drop.
///
/// Note: because this crate enforces `unsafe_code = "forbid"` and `panic = "abort"`,
/// interrupting an interactive secret prompt with `SIGINT`/`SIGTERM` bypasses `Drop`;
/// run `stty sane` (or `stty echo`) if a terminal is left with echo disabled.
#[cfg(unix)]
#[derive(Debug)]
pub(crate) struct EchoOffGuard {
    original: Option<rustix::termios::Termios>,
}

#[cfg(unix)]
impl EchoOffGuard {
    /// Disables `ECHO` on stdin if attached to a TTY, returning a guard that
    /// restores the original terminal mode when dropped.
    #[must_use]
    pub(crate) fn disable_stdin() -> Self {
        use rustix::termios::{LocalModes, OptionalActions, tcgetattr, tcsetattr};
        let stdin = std::io::stdin();
        let Ok(original) = tcgetattr(&stdin) else {
            return Self { original: None };
        };
        let mut muted = original.clone();
        muted.local_modes.remove(LocalModes::ECHO);
        if tcsetattr(&stdin, OptionalActions::Now, &muted).is_err() {
            return Self { original: None };
        }
        Self {
            original: Some(original),
        }
    }
}

#[cfg(unix)]
impl Drop for EchoOffGuard {
    fn drop(&mut self) {
        if let Some(ref original) = self.original {
            use rustix::termios::{OptionalActions, tcsetattr};
            let stdin = std::io::stdin();
            let _ = tcsetattr(&stdin, OptionalActions::Now, original);
        }
    }
}
