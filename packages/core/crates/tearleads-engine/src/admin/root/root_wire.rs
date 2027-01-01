//! The form that an answer of `/root` has to have.

use serde_json::{Map, Value};

use super::wire::{
    opt_non_empty_str, opt_str, opt_u64, req_array, req_bool, req_i64, req_non_empty_str, req_obj,
    req_str, req_u64,
};
use crate::sync::{SyncError, is_sha256_hex};

/// The form of a JSON value.
pub(super) enum Shape {
    /// An object with at least these fields. Errors call it by the name.
    Object(&'static str, &'static [(&'static str, Field)]),
    /// What has both forms.
    Both(&'static Self, &'static Self),
    /// Whatever the function accepts.
    Read(fn(&Value) -> Result<(), SyncError>),
}

/// What a field holds. One that is `Opt…` can also be null or absent.
pub(super) enum Field {
    Text,
    OptText,
    /// Text that is not empty.
    Name,
    OptName,
    /// A SHA-256 digest in hexadecimal digits.
    Digest,
    OptDigest,
    /// One of the words. Errors say what it is.
    Word(&'static str, &'static [&'static str]),
    #[cfg(feature = "billing")]
    OptWord(&'static str, &'static [&'static str]),
    /// A list of texts that are not empty.
    Names,
    /// A list of some of the words. Errors say what each one is.
    #[cfg(feature = "billing")]
    Words(&'static str, &'static [&'static str]),
    Flag,
    /// A whole number that is not negative.
    Count,
    OptCount,
    Integer,
    #[cfg(feature = "billing")]
    OptInteger,
    /// An object whose fields are all numbers.
    Numbers,
    One(&'static Shape),
    OptOne(&'static Shape),
    List(&'static Shape),
}

impl Shape {
    /// Refuses a value of another form.
    pub(super) fn check(&self, value: &Value) -> Result<(), SyncError> {
        match self {
            Self::Object(name, fields) => {
                let object = req_obj(value, name)?;
                fields
                    .iter()
                    .try_for_each(|(key, field)| field.check(object, key, name))
            }
            Self::Both(one, other) => {
                one.check(value)?;
                other.check(value)
            }
            Self::Read(read) => read(value),
        }
    }
}

impl Field {
    fn check(&self, object: &Map<String, Value>, key: &str, name: &str) -> Result<(), SyncError> {
        match self {
            Self::Text => req_str(object, key, name).map(drop),
            Self::OptText => opt_str(object, key, name).map(drop),
            Self::Name => req_non_empty_str(object, key, name).map(drop),
            Self::OptName => opt_non_empty_str(object, key, name).map(drop),
            Self::Digest => check_digest(&req_non_empty_str(object, key, name)?, key, name),
            Self::OptDigest => opt_non_empty_str(object, key, name)?
                .map_or(Ok(()), |digest| check_digest(&digest, key, name)),
            Self::Word(what, words) => check_word(&req_str(object, key, name)?, what, words),
            #[cfg(feature = "billing")]
            Self::OptWord(what, words) => {
                opt_str(object, key, name)?.map_or(Ok(()), |word| check_word(&word, what, words))
            }
            Self::Names => check_texts(
                req_array(object, key, name)?,
                |text| !text.is_empty(),
                || format!("{key} must contain non-empty strings"),
            ),
            #[cfg(feature = "billing")]
            Self::Words(what, words) => check_texts(
                req_array(object, key, name)?,
                |text| words.contains(&text),
                || format!("invalid {what}"),
            ),
            Self::Flag => req_bool(object, key, name).map(drop),
            Self::Count => req_u64(object, key, name).map(drop),
            Self::OptCount => opt_u64(object, key, name).map(drop),
            Self::Integer => req_i64(object, key, name).map(drop),
            #[cfg(feature = "billing")]
            Self::OptInteger => super::wire::opt_i64(object, key, name).map(drop),
            Self::Numbers => check_numbers(nested(object, key, name)?, key, name),
            Self::One(shape) => shape.check(nested(object, key, name)?),
            Self::OptOne(shape) => match object.get(key) {
                None | Some(Value::Null) => Ok(()),
                Some(value) => shape.check(value),
            },
            Self::List(shape) => req_array(object, key, name)?
                .iter()
                .try_for_each(|item| shape.check(item)),
        }
    }
}

fn nested<'a>(
    object: &'a Map<String, Value>,
    key: &str,
    name: &str,
) -> Result<&'a Value, SyncError> {
    object
        .get(key)
        .ok_or_else(|| SyncError::Protocol(format!("{name} missing {key}")))
}

fn check_digest(digest: &str, key: &str, name: &str) -> Result<(), SyncError> {
    if is_sha256_hex(digest) {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!("{name}.{key} must be 64-hex")))
    }
}

fn check_word(word: &str, what: &str, words: &[&str]) -> Result<(), SyncError> {
    if words.contains(&word) {
        Ok(())
    } else {
        Err(SyncError::Protocol(format!("invalid {what} '{word}'")))
    }
}

fn check_texts(
    items: &[Value],
    accepts: impl Fn(&str) -> bool,
    refusal: impl FnOnce() -> String,
) -> Result<(), SyncError> {
    if items.iter().all(|item| item.as_str().is_some_and(&accepts)) {
        Ok(())
    } else {
        Err(SyncError::Protocol(refusal()))
    }
}

fn check_numbers(value: &Value, key: &str, name: &str) -> Result<(), SyncError> {
    let numbers = req_obj(value, &format!("{name}.{key}"))?;
    match numbers.iter().find(|(_, number)| !number.is_number()) {
        None => Ok(()),
        Some((field, _)) => Err(SyncError::Protocol(format!(
            "{key}.{field} must be a finite number"
        ))),
    }
}
