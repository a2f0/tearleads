//! Readers for the required fields of a JSON value. In a refusal, `label` says what
//! the value is.

use serde_json::{Map, Value};

use crate::sync::SyncError;

#[inline(never)]
fn missing(label: &str, field: &str) -> SyncError {
    SyncError::Protocol(format!("{label} missing {field}"))
}

/// A string that is not empty.
#[inline(never)]
pub(in crate::sync) fn req_str<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    match val.get(field).and_then(Value::as_str) {
        Some(text) if !text.is_empty() => Ok(text),
        _ => Err(missing(label, field)),
    }
}

/// Any value, also `null`.
#[inline(never)]
pub(in crate::sync) fn req_value<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a Value, SyncError> {
    val.get(field).ok_or_else(|| missing(label, field))
}

#[inline(never)]
pub(in crate::sync) fn req_array<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a Vec<Value>, SyncError> {
    let array = val.get(field).and_then(Value::as_array);
    array.ok_or_else(|| missing(label, field))
}

#[inline(never)]
pub(in crate::sync) fn req_object<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a Map<String, Value>, SyncError> {
    let object = val.get(field).and_then(Value::as_object);
    object.ok_or_else(|| missing(label, field))
}

/// A whole number that fits `T`.
pub(in crate::sync) fn req_number<T: TryFrom<u64>>(
    val: &Value,
    field: &str,
    label: &str,
) -> Result<T, SyncError> {
    let number = val.get(field).and_then(Value::as_u64);
    let number = number.ok_or_else(|| missing(label, field))?;
    T::try_from(number).map_err(|_| SyncError::Protocol(format!("{label} {field} is too large")))
}

/// A list of strings that are not empty.
#[inline(never)]
pub(in crate::sync) fn req_strings<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<Vec<&'a str>, SyncError> {
    let strings = req_array(val, field, label)?.iter().map(Value::as_str);
    strings
        .map(|text| text.filter(|text| !text.is_empty()))
        .collect::<Option<_>>()
        .ok_or_else(|| SyncError::Protocol(format!("{label} {field} must be non-empty strings")))
}

/// A string, if there is one.
#[inline(never)]
pub(in crate::sync) fn opt_string(val: &Value, field: &str) -> Option<String> {
    Some(val.get(field)?.as_str()?.to_owned())
}

/// An epoch: a whole number from 1 to the largest `u32`.
#[inline(never)]
pub(in crate::sync) fn req_epoch(val: &Value, field: &str, label: &str) -> Result<u32, SyncError> {
    let epoch = val.get(field).and_then(Value::as_u64).filter(|&e| e >= 1);
    let epoch =
        epoch.ok_or_else(|| SyncError::Protocol(format!("{label} missing positive {field}")))?;
    u32::try_from(epoch).map_err(|_| SyncError::Protocol(format!("{label} {field} exceeds u32")))
}

#[cfg(test)]
#[path = "fields_parse_tests.rs"]
mod tests;
