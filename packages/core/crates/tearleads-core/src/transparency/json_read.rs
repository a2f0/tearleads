//! Strict canonical-JSON field readers shared by transparency leaf and
//! `root_identity_pop` parsers.

use super::frame::digest_from_hex;
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use crate::canonical::{CanonicalJson, CanonicalObject};
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

pub(super) fn expect_exact_object<'a>(
    value: &'a CanonicalJson<'a>,
    expected_keys: &[&str],
    label: &str,
) -> KeyingResult<&'a CanonicalObject<'a>> {
    let CanonicalJson::Object(record) = value else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be an object"),
        );
    };
    if record.entries().len() != expected_keys.len()
        || !expected_keys.iter().all(|key| record.get(key).is_some())
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must contain the exact required keys"),
        );
    }
    Ok(record)
}

pub(super) fn read_required_field<'a>(
    record: &'a CanonicalObject<'a>,
    key: &str,
    label: &str,
) -> KeyingResult<&'a CanonicalJson<'a>> {
    let Some(value) = record.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} is required"),
        );
    };
    Ok(value)
}

#[derive(Clone, Copy)]
pub(super) enum ArrayCapError {
    Static(&'static str),
    ExceedsMaxLength,
}

pub(super) fn read_bounded_array<'a>(
    record: &'a CanonicalObject<'a>,
    key: &str,
    max_len: usize,
    label: &str,
    cap_error: ArrayCapError,
) -> KeyingResult<&'a [CanonicalJson<'a>]> {
    let Some(CanonicalJson::Array(items)) = record.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be an array"),
        );
    };
    if items.len() > max_len {
        return match cap_error {
            ArrayCapError::Static(msg) => refuse(KeyingVerificationCode::InvalidShape, msg),
            ArrayCapError::ExceedsMaxLength => refuse(
                KeyingVerificationCode::InvalidShape,
                format!("{label}.{key} exceeds maximum length of {max_len}"),
            ),
        };
    }
    Ok(items)
}

fn read_matching_string(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
    predicate: fn(&str) -> bool,
    code: KeyingVerificationCode,
    expected: &'static str,
) -> KeyingResult<String> {
    match record.get(key) {
        Some(CanonicalJson::String(text)) if predicate(text) => Ok(text.as_ref().to_owned()),
        _ => refuse(code, format!("{label}.{key} {expected}")),
    }
}

fn read_nullable_matching_string(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
    predicate: fn(&str) -> bool,
    code: KeyingVerificationCode,
    expected: &'static str,
) -> KeyingResult<Option<String>> {
    if matches!(record.get(key), Some(CanonicalJson::Null)) {
        return Ok(None);
    }
    read_matching_string(record, key, label, predicate, code, expected).map(Some)
}

pub(super) fn read_string(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<String> {
    read_matching_string(
        record,
        key,
        label,
        |text| !text.is_empty(),
        KeyingVerificationCode::InvalidShape,
        "must be a non-empty string",
    )
}

pub(super) fn read_nullable_string(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<Option<String>> {
    read_nullable_matching_string(
        record,
        key,
        label,
        |text| !text.is_empty(),
        KeyingVerificationCode::InvalidShape,
        "must be a non-empty string or null",
    )
}

pub(super) fn read_hash(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<String> {
    read_matching_string(
        record,
        key,
        label,
        |text| digest_from_hex(text).is_some(),
        KeyingVerificationCode::HashMismatch,
        "must be a 64-character lowercase hex hash",
    )
}

pub(super) fn read_nullable_hash(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<Option<String>> {
    read_nullable_matching_string(
        record,
        key,
        label,
        |text| digest_from_hex(text).is_some(),
        KeyingVerificationCode::HashMismatch,
        "must be a 64-character lowercase hex hash or null",
    )
}

#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
pub(super) fn read_safe_u64(
    record: &CanonicalObject<'_>,
    key: &str,
    min_value: u64,
    label: &str,
) -> KeyingResult<u64> {
    let kind_desc = if min_value == 0 {
        "non-negative"
    } else {
        "positive"
    };
    let Some(CanonicalJson::Number(number)) = record.get(key) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a {kind_desc} safe integer"),
        );
    };
    let raw = number.get();
    if !raw.is_finite()
        || raw < min_value as f64
        || raw.fract() != 0.0
        || raw > MAX_TRANSPARENCY_SAFE_INT as f64
    {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a {kind_desc} safe integer"),
        );
    }
    Ok(raw as u64)
}

pub(super) fn read_positive_u64(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<u64> {
    read_safe_u64(record, key, 1, label)
}

pub(super) fn read_non_negative_u64(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<u64> {
    read_safe_u64(record, key, 0, label)
}

pub(super) fn check_version(
    record: &CanonicalObject<'_>,
    expected: u32,
    label: &str,
) -> KeyingResult<()> {
    let matches = matches!(
        record.get("version"),
        Some(CanonicalJson::Number(number))
            if number.get().to_bits() == f64::from(expected).to_bits()
    );
    if !matches {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            format!("{label}.version must be {expected}"),
        );
    }
    Ok(())
}

pub(super) fn read_str_field<'a>(record: &'a CanonicalObject<'a>, key: &str) -> &'a str {
    match record.get(key) {
        Some(CanonicalJson::String(text)) => text.as_ref(),
        _ => "",
    }
}
