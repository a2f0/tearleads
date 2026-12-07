//! Names a signer chooses freely, read from a record.
//!
//! These are the readers of `keying/core/signedName.ts` in
//! `@tearleads/crypto`. The rule a name is held to is
//! [`check_signed_name`](crate::canonical::check_signed_name).

use super::JsRecord;
use super::error::{KeyingResult, KeyingVerificationCode, refuse};
use super::limits::{MAX_ACCESS_EVENT_NAME_LENGTH, MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH};
use super::reader::{Field, string_value};
use crate::canonical::check_signed_name;

/// `readSignedName`: a string that is not empty, at most `max_length` UTF-16
/// code units, well-formed, and free of control characters.
///
/// # Errors
///
/// `invalid_shape`, for the first of those the name fails, in that order.
pub fn read_signed_name<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
    max_length: usize,
) -> KeyingResult<&'t str> {
    let field = Field { label, key };
    let name = string_value(record.get(key), field)?;
    if name.utf16_len() > max_length {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{field} may be at most {max_length} characters"),
        );
    }
    if !name.is_well_formed() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{field} must be well-formed Unicode"),
        );
    }
    check_signed_name(name.as_str(), max_length, &field.to_string())?;
    Ok(name.as_str())
}

/// `readWriterDeviceId`: the device a write header's writer signed on.
///
/// # Errors
///
/// As [`read_signed_name`].
pub fn read_writer_device_id(record: JsRecord<'_>) -> KeyingResult<&str> {
    read_signed_name(
        record,
        "writerDeviceId",
        "write header",
        MAX_WRITE_HEADER_WRITER_DEVICE_ID_LENGTH,
    )
}

/// `readAccessEventName`: an access event's `eventId` or `signerDeviceId`.
///
/// # Errors
///
/// As [`read_signed_name`].
pub fn read_access_event_name<'t>(record: JsRecord<'t>, key: &str) -> KeyingResult<&'t str> {
    read_signed_name(record, key, "access event", MAX_ACCESS_EVENT_NAME_LENGTH)
}

/// `readBundleSignerDeviceId`: the device that signed a document content-key
/// bundle.
///
/// # Errors
///
/// As [`read_signed_name`].
pub fn read_bundle_signer_device_id(record: JsRecord<'_>) -> KeyingResult<&str> {
    read_signed_name(
        record,
        "signerDeviceId",
        "document content-key bundle",
        MAX_ACCESS_EVENT_NAME_LENGTH,
    )
}
