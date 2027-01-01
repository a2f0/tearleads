//! Readers that the parsers of `/root` responses share.

use serde_json::{Map, Value};

use super::wire::{map_json_array, opt_str, req_array, req_obj, req_str};
use crate::sync::SyncError;

/// A nested value. The refusal names its `owner`.
pub(super) fn req_value<'a>(
    obj: &'a Map<String, Value>,
    key: &str,
    owner: &str,
) -> Result<&'a Value, SyncError> {
    obj.get(key)
        .ok_or_else(|| SyncError::Protocol(format!("{owner} missing {key}")))
}

/// Parses a nested value, unless it is absent or null.
pub(super) fn opt_value<T>(
    obj: &Map<String, Value>,
    key: &str,
    parse: fn(&Value) -> Result<T, SyncError>,
) -> Result<Option<T>, SyncError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => parse(value).map(Some),
    }
}

/// A string from a fixed list. The refusal calls it `what`.
pub(super) fn req_word(
    obj: &Map<String, Value>,
    key: &str,
    ctx: &str,
    words: &[&str],
    what: &str,
) -> Result<String, SyncError> {
    let word = req_str(obj, key, ctx)?;
    if words.contains(&word.as_str()) {
        Ok(word)
    } else {
        Err(SyncError::Protocol(format!("invalid {what} '{word}'")))
    }
}

/// Strings that `accepts` must all pass.
pub(super) fn read_strings(
    items: &[Value],
    accepts: fn(&str) -> bool,
    refusal: &'static str,
) -> Result<Vec<String>, SyncError> {
    let mut strings = Vec::with_capacity(items.len());
    for item in items {
        let text = item
            .as_str()
            .filter(|text| accepts(text))
            .ok_or_else(|| SyncError::protocol(refusal))?;
        strings.push(text.to_owned());
    }
    Ok(strings)
}

/// One page of a list, and the cursor of the page after it.
pub(super) fn parse_page<T>(
    value: &Value,
    ctx: &str,
    key: &str,
    parse: fn(&Value) -> Result<T, SyncError>,
) -> Result<(Vec<T>, Option<String>), SyncError> {
    let root = req_obj(value, ctx)?;
    let items = map_json_array(req_array(root, key, ctx)?, parse)?;
    Ok((items, opt_str(root, "nextCursor", ctx)?))
}
