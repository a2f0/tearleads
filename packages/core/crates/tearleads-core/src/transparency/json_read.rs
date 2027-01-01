//! Strict reading of the JSON objects the transparency log is made of.

use std::borrow::Cow;
use std::fmt;

use super::frame::digest_from_hex;
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use crate::canonical::{CanonicalJson, CanonicalObject};
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode};

/// The fields of one object, which a refusal names `<label>.<key>`.
pub(super) struct Fields<'a> {
    record: &'a CanonicalObject<'a>,
    label: Cow<'static, str>,
}

impl<'a> Fields<'a> {
    /// The fields of `value`, whatever keys it has.
    pub(super) fn of(
        value: &'a CanonicalJson<'a>,
        label: impl Into<Cow<'static, str>>,
    ) -> KeyingResult<Self> {
        let label = label.into();
        match value {
            CanonicalJson::Object(record) => Ok(Self { record, label }),
            _ => Err(invalid_shape(format!("{label} must be an object"))),
        }
    }

    /// The fields of `value`, which has exactly the keys of `expected`.
    pub(super) fn exact(
        value: &'a CanonicalJson<'a>,
        expected: &[&str],
        label: impl Into<Cow<'static, str>>,
    ) -> KeyingResult<Self> {
        let fields = Self::of(value, label)?;
        if fields.record.entries().len() != expected.len() || !fields.has_all(expected) {
            return Err(invalid_shape(format!(
                "{} must contain the exact required keys",
                fields.label
            )));
        }
        Ok(fields)
    }

    /// The same fields, which hold `expected` as their `version`.
    pub(super) fn at_version(self, expected: u32) -> KeyingResult<Self> {
        let expected_bits = f64::from(expected).to_bits();
        match self.get("version") {
            Some(CanonicalJson::Number(number)) if number.get().to_bits() == expected_bits => {
                Ok(self)
            }
            _ => Err(self.refusal(
                KeyingVerificationCode::InvalidDomain,
                "version",
                format_args!("must be {expected}"),
            )),
        }
    }

    /// Whether the object has every key of `keys`.
    pub(super) fn has_all(&self, keys: &[&str]) -> bool {
        keys.iter().all(|key| self.get(key).is_some())
    }

    /// Whether the object has no key besides those of `keys`.
    pub(super) fn has_only(&self, keys: &[&str]) -> bool {
        let mut entries = self.record.entries().iter();
        entries.all(|(key, _)| keys.contains(&key.as_ref()))
    }

    pub(super) fn get(&self, key: &str) -> Option<&'a CanonicalJson<'a>> {
        self.record.get(key)
    }

    /// What `key` is refused with, as `<label>.<key> <problem>`.
    pub(super) fn refusal(
        &self,
        code: KeyingVerificationCode,
        key: &str,
        problem: impl fmt::Display,
    ) -> KeyingRefusal {
        KeyingRefusal::verification(code, format!("{}.{key} {problem}", self.label))
    }

    fn bad_shape(&self, key: &str, problem: impl fmt::Display) -> KeyingRefusal {
        self.refusal(KeyingVerificationCode::InvalidShape, key, problem)
    }

    pub(super) fn required(&self, key: &str) -> KeyingResult<&'a CanonicalJson<'a>> {
        self.get(key)
            .ok_or_else(|| self.bad_shape(key, "is required"))
    }

    /// The items of an array of at most `max_len`, which `limit` names.
    pub(super) fn items(
        &self,
        key: &str,
        max_len: usize,
        limit: fmt::Arguments<'_>,
    ) -> KeyingResult<&'a [CanonicalJson<'a>]> {
        match self.get(key) {
            Some(CanonicalJson::Array(items)) if items.len() <= max_len => Ok(items),
            Some(CanonicalJson::Array(_)) => {
                Err(self.bad_shape(key, format_args!("exceeds maximum {limit}")))
            }
            _ => Err(self.bad_shape(key, "must be an array")),
        }
    }

    fn string(&self, key: &str) -> Option<&'a str> {
        match self.get(key) {
            Some(CanonicalJson::String(text)) => Some(text),
            _ => None,
        }
    }

    fn is_null(&self, key: &str) -> bool {
        matches!(self.get(key), Some(CanonicalJson::Null))
    }

    /// A string that is not empty.
    pub(super) fn text(&self, key: &str) -> KeyingResult<String> {
        self.text_or(key, "")
    }

    pub(super) fn nullable_text(&self, key: &str) -> KeyingResult<Option<String>> {
        if self.is_null(key) {
            return Ok(None);
        }
        self.text_or(key, " or null").map(Some)
    }

    fn text_or(&self, key: &str, other: &str) -> KeyingResult<String> {
        let text = self.string(key).filter(|text| !text.is_empty());
        text.map(str::to_owned)
            .ok_or_else(|| self.bad_shape(key, format_args!("must be a non-empty string{other}")))
    }

    /// A SHA-256 digest in lowercase hex.
    pub(super) fn hash(&self, key: &str) -> KeyingResult<String> {
        self.hash_or(key, "")
    }

    pub(super) fn nullable_hash(&self, key: &str) -> KeyingResult<Option<String>> {
        if self.is_null(key) {
            return Ok(None);
        }
        self.hash_or(key, " or null").map(Some)
    }

    fn hash_or(&self, key: &str, other: &str) -> KeyingResult<String> {
        let hash = self.string(key);
        let hash = hash.filter(|text| digest_from_hex(text).is_some());
        hash.map(str::to_owned).ok_or_else(|| {
            self.refusal(
                KeyingVerificationCode::HashMismatch,
                key,
                format_args!("must be a 64-character lowercase hex hash{other}"),
            )
        })
    }

    /// A list of SHA-256 digests in lowercase hex, at most `max_len` of them.
    pub(super) fn hashes(&self, key: &str, max_len: usize) -> KeyingResult<Vec<String>> {
        let items = self.items(key, max_len, format_args!("length of {max_len}"))?;
        let hashes = items.iter().map(|item| match item {
            CanonicalJson::String(text) if digest_from_hex(text).is_some() => {
                Ok(text.as_ref().to_owned())
            }
            _ => Err(self.refusal(
                KeyingVerificationCode::HashMismatch,
                key,
                "entries must be 64-character lowercase hex hashes",
            )),
        });
        hashes.collect()
    }

    /// An integer from 1 that a JSON number holds exactly.
    pub(super) fn positive(&self, key: &str) -> KeyingResult<u64> {
        self.safe_integer(key)
            .filter(|value| *value > 0)
            .ok_or_else(|| self.bad_shape(key, "must be a positive safe integer"))
    }

    /// An integer from 0 that a JSON number holds exactly.
    pub(super) fn count(&self, key: &str) -> KeyingResult<u64> {
        self.safe_integer(key)
            .ok_or_else(|| self.bad_shape(key, "must be a non-negative safe integer"))
    }

    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_precision_loss
    )]
    fn safe_integer(&self, key: &str) -> Option<u64> {
        let Some(CanonicalJson::Number(number)) = self.get(key) else {
            return None;
        };
        let raw = number.get();
        let held = raw >= 0.0 && raw.fract() == 0.0 && raw <= MAX_TRANSPARENCY_SAFE_INT as f64;
        held.then_some(raw as u64)
    }

    pub(super) fn flag(&self, key: &str) -> KeyingResult<bool> {
        match self.get(key) {
            Some(CanonicalJson::Bool(flag)) => Ok(*flag),
            _ => Err(self.bad_shape(key, "must be a boolean")),
        }
    }

    /// One of a closed set of names, which `parse` knows.
    pub(super) fn name<T>(&self, key: &str, parse: fn(&str) -> Option<T>) -> KeyingResult<T> {
        self.string(key).and_then(parse).ok_or_else(|| {
            self.refusal(KeyingVerificationCode::InvalidDomain, key, "is unsupported")
        })
    }
}

pub(super) fn invalid_shape(problem: impl Into<String>) -> KeyingRefusal {
    KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, problem)
}
