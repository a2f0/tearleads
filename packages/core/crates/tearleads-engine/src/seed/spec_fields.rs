//! Reads the fields of Continuity's `seed.json`.

use super::SeedError;
use super::ordered_json::OrderedJson;
use super::spec::SeedFolderAccess;

pub(super) fn text(value: &OrderedJson, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(OrderedJson::as_str)
        .map(str::to_owned)
}

pub(super) fn text_or_empty(value: &OrderedJson, key: &str) -> String {
    text(value, key).unwrap_or_default()
}

/// The text at `key`, or `missing` as the reason to refuse the spec.
pub(super) fn required_text(
    value: &OrderedJson,
    key: &str,
    missing: &str,
) -> Result<String, SeedError> {
    text(value, key).ok_or_else(|| SeedError::InvalidSpec(missing.to_owned()))
}

/// The texts in the list at `key`. Anything else in it is left out.
pub(super) fn texts(value: &OrderedJson, key: &str) -> Vec<String> {
    let items = value.get(key).and_then(OrderedJson::as_array);
    items
        .unwrap_or_default()
        .iter()
        .filter_map(OrderedJson::as_str)
        .map(str::to_owned)
        .collect()
}

/// The whole number at `key`, if `N` can hold it.
pub(super) fn number<N: TryFrom<i64>>(value: &OrderedJson, key: &str) -> Option<N> {
    value
        .get(key)
        .and_then(OrderedJson::as_exact_i64)
        .and_then(|n| N::try_from(n).ok())
}

pub(super) fn is_true(value: &OrderedJson, key: &str) -> bool {
    value.get(key).and_then(OrderedJson::as_bool) == Some(true)
}

/// Decodes every item of the list at `key`. Without a list there, it has no items.
pub(super) fn list<T>(
    value: &OrderedJson,
    key: &str,
    decode: fn(&OrderedJson) -> Result<T, SeedError>,
) -> Result<Vec<T>, SeedError> {
    let items = value.get(key).and_then(OrderedJson::as_array);
    items.unwrap_or_default().iter().map(decode).collect()
}

/// The value at `key` decoded, if there is one.
pub(super) fn optional<T>(
    value: &OrderedJson,
    key: &str,
    decode: fn(&OrderedJson) -> Result<T, SeedError>,
) -> Result<Option<T>, SeedError> {
    value.get(key).map(decode).transpose()
}

/// The access a folder is shared with, or `invalid` as the reason to refuse the spec.
pub(super) fn folder_access(
    value: &OrderedJson,
    invalid: &str,
) -> Result<SeedFolderAccess, SeedError> {
    match value.get("access").and_then(OrderedJson::as_str) {
        Some("read") => Ok(SeedFolderAccess::Read),
        Some("write") => Ok(SeedFolderAccess::Write),
        _ => Err(SeedError::InvalidSpec(invalid.to_owned())),
    }
}
