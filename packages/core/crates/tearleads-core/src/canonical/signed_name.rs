//! Names a signer chooses freely.

use crate::verification::KeyingVerificationError;

/// Checks a name its signer chooses freely, such as the device it signed on.
///
/// A signed record is stored as it was signed, and a store refuses a string it
/// cannot hold: Postgres takes no `U+0000` in `text` or `jsonb`. So a name
/// that verifies is one every store keeps: non-empty, at most `max_length`
/// UTF-16 code units, and free of control characters (general category `Cc`).
/// A `str` is always well-formed Unicode, which a name must be too.
///
/// `label` names the field in the refusal message.
///
/// # Errors
///
/// Returns an `invalid_shape` refusal for an empty name, one longer than
/// `max_length`, or one holding a control character.
pub fn check_signed_name(
    name: &str,
    max_length: usize,
    label: &str,
) -> Result<(), KeyingVerificationError> {
    if name.is_empty() {
        return Err(KeyingVerificationError::invalid_shape(format!(
            "{label} must be a string"
        )));
    }
    // A string has at most as many UTF-16 code units as UTF-8 bytes, and
    // looking for the unit past the limit never reads far beyond it.
    if name.len() > max_length && name.encode_utf16().nth(max_length).is_some() {
        return Err(KeyingVerificationError::invalid_shape(format!(
            "{label} may be at most {max_length} characters"
        )));
    }
    if name.chars().any(char::is_control) {
        return Err(KeyingVerificationError::invalid_shape(format!(
            "{label} may not hold a control character"
        )));
    }
    Ok(())
}
