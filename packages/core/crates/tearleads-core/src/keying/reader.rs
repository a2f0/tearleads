//! The readers every keying verifier is written with.
//!
//! Each is one reader of `keying/core/shared.ts` in `@tearleads/crypto`: it
//! accepts what that reader accepts and refuses what it refuses, with the same
//! code and the same message, checked in the same order. A `read_*` function
//! reads a property of a record, as its TypeScript does; the `*_value`
//! function beside it reads a value that is already in hand.

use core::fmt;

use super::error::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};
use super::limits::{SHA256_HEX_LENGTH, SIGNED_AT_CONTRACT};
use super::signed_at::is_canonical_signed_at;
use super::{JsRecord, JsString, JsValue};

/// How a refusal names the value it is about: `<label>.<key>`.
#[derive(Debug, Clone, Copy)]
pub struct Field<'n> {
    /// What the record is, such as `access event`.
    pub label: &'n str,
    /// The property's name.
    pub key: &'n str,
}

impl fmt::Display for Field<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}.{}", self.label, self.key)
    }
}

fn invalid_shape<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::InvalidShape, message)
}

fn hash_mismatch<T>(message: String) -> KeyingResult<T> {
    refuse(KeyingVerificationCode::HashMismatch, message)
}

/// Whether `text` is 64 lowercase hexadecimal characters.
#[must_use]
pub fn is_sha256_hex(text: &str) -> bool {
    text.len() == SHA256_HEX_LENGTH
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `assertExactKeys`: `value` as a record whose own property names are
/// exactly `expected_keys`, which are distinct.
///
/// # Errors
///
/// `invalid_shape` if `value` is not a plain object or has other keys.
pub fn assert_exact_keys<'t>(
    value: JsValue<'t>,
    expected_keys: &[&str],
    label: &str,
) -> KeyingResult<JsRecord<'t>> {
    let Some(record) = value.as_record() else {
        return invalid_shape(format!("{label} must be a plain object"));
    };
    if !record.has_exact_keys(expected_keys) {
        let mut message = format!("{label} has unexpected keys: ");
        for (index, key) in record.own_keys().into_iter().enumerate() {
            if index > 0 {
                message.push(',');
            }
            message.push_str(key);
        }
        return invalid_shape(message);
    }
    Ok(record)
}

/// What `readString` refuses: anything but a string that is not empty. A
/// reader that goes on to accept only a well-formed string checks this first
/// and is handed nothing.
fn require_string(value: JsValue<'_>, field: Field<'_>) -> KeyingResult<()> {
    if !value.is_string() || value.well_formed_str() == Some("") {
        return invalid_shape(format!("{field} must be a string"));
    }
    Ok(())
}

/// `readString` for a value in hand: a string that is not empty.
///
/// # Errors
///
/// `invalid_shape` for anything else.
pub fn string_value<'t>(value: JsValue<'t>, field: Field<'_>) -> KeyingResult<JsString<'t>> {
    match value.as_string() {
        Some(text) if !text.is_empty() => Ok(text),
        _ => invalid_shape(format!("{field} must be a string")),
    }
}

/// `readString`.
/// # Errors
/// As [`string_value`].
pub fn read_string<'t>(record: JsRecord<'t>, key: &str, label: &str) -> KeyingResult<JsString<'t>> {
    string_value(record.get(key), Field { label, key })
}

/// `readNullableString` for a value in hand: `null`, or a string that is not
/// empty.
///
/// # Errors
///
/// `invalid_shape` for anything else.
pub fn nullable_string_value<'t>(
    value: JsValue<'t>,
    field: Field<'_>,
) -> KeyingResult<Option<JsString<'t>>> {
    if value.is_null() {
        return Ok(None);
    }
    match value.as_string() {
        Some(text) if !text.is_empty() => Ok(Some(text)),
        _ => invalid_shape(format!("{field} must be null or string")),
    }
}

/// `readNullableString`.
/// # Errors
/// As [`nullable_string_value`].
pub fn read_nullable_string<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
) -> KeyingResult<Option<JsString<'t>>> {
    nullable_string_value(record.get(key), Field { label, key })
}

/// `readHashString` for a value in hand: 64 lowercase hexadecimal characters.
///
/// # Errors
///
/// `invalid_shape` unless the value is a string that is not empty, then
/// `hash_mismatch` unless it is such a hash.
pub fn hash_value<'t>(value: JsValue<'t>, field: Field<'_>) -> KeyingResult<&'t str> {
    require_string(value, field)?;
    match value.well_formed_str() {
        Some(text) if is_sha256_hex(text) => Ok(text),
        _ => hash_mismatch(format!("{field} must be a 64-character lowercase hex hash")),
    }
}

/// `readHashString`.
/// # Errors
/// As [`hash_value`].
pub fn read_hash_string<'t>(record: JsRecord<'t>, key: &str, label: &str) -> KeyingResult<&'t str> {
    hash_value(record.get(key), Field { label, key })
}

/// `readNullableHashString` for a value in hand: `null` or a hash.
///
/// # Errors
///
/// `hash_mismatch` for anything else, a value that is no string included.
pub fn nullable_hash_value<'t>(
    value: JsValue<'t>,
    field: Field<'_>,
) -> KeyingResult<Option<&'t str>> {
    if value.is_null() {
        return Ok(None);
    }
    match value.well_formed_str() {
        Some(text) if is_sha256_hex(text) => Ok(Some(text)),
        _ => hash_mismatch(format!(
            "{field} must be null or a 64-character lowercase hex hash"
        )),
    }
}

/// `readNullableHashString`.
/// # Errors
/// As [`nullable_hash_value`].
pub fn read_nullable_hash_string<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
) -> KeyingResult<Option<&'t str>> {
    nullable_hash_value(record.get(key), Field { label, key })
}

/// Whether `text`, in lowercase, is a version 4 UUID.
fn is_uuid_v4(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// `readContentRecordId` for a value in hand: a version 4 UUID in either
/// case, returned in lowercase.
///
/// Only an ASCII string lowercases to a UUID, so lowering ASCII is all of
/// `toLowerCase()` that can matter here.
///
/// # Errors
///
/// `invalid_shape` unless the value is such an id.
pub fn content_record_id_value(value: JsValue<'_>, field: Field<'_>) -> KeyingResult<String> {
    require_string(value, field)?;
    let lowered = value
        .well_formed_str()
        .filter(|text| text.is_ascii())
        .map(str::to_ascii_lowercase)
        .filter(|lowered| is_uuid_v4(lowered));
    match lowered {
        Some(id) => Ok(id),
        None => invalid_shape(format!("{field} must be a UUIDv4 content record id")),
    }
}

/// `readContentRecordId`.
///
/// # Errors
///
/// As [`content_record_id_value`].
pub fn read_content_record_id(
    record: JsRecord<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<String> {
    content_record_id_value(record.get(key), Field { label, key })
}

/// The number, if `Number.isInteger` accepts the value.
fn integer(value: JsValue<'_>) -> Option<f64> {
    value
        .as_number()
        .filter(|number| number.is_finite() && number.fract() == 0.0)
}

/// `readPositiveInteger` for a value in hand: an integer above zero. It is
/// the double the TypeScript reads, so it may exceed `2^53`.
///
/// # Errors
///
/// `invalid_shape` for anything else.
pub fn positive_integer_value(value: JsValue<'_>, field: Field<'_>) -> KeyingResult<f64> {
    match integer(value) {
        Some(number) if number > 0.0 => Ok(number),
        _ => invalid_shape(format!("{field} must be a positive integer")),
    }
}

/// `readPositiveInteger`.
///
/// # Errors
///
/// As [`positive_integer_value`].
pub fn read_positive_integer(record: JsRecord<'_>, key: &str, label: &str) -> KeyingResult<f64> {
    positive_integer_value(record.get(key), Field { label, key })
}

/// `readNonNegativeInteger` for a value in hand: an integer that is not below
/// zero. Negative zero is not below zero, so it is returned, as the
/// TypeScript returns it; a [`Draft`](super::Draft) refuses it.
///
/// # Errors
///
/// `invalid_shape` for anything else.
pub fn non_negative_integer_value(value: JsValue<'_>, field: Field<'_>) -> KeyingResult<f64> {
    match integer(value) {
        Some(number) if number >= 0.0 => Ok(number),
        _ => invalid_shape(format!("{field} must be a non-negative integer")),
    }
}

/// `readNonNegativeInteger`.
///
/// # Errors
///
/// As [`non_negative_integer_value`].
pub fn read_non_negative_integer(
    record: JsRecord<'_>,
    key: &str,
    label: &str,
) -> KeyingResult<f64> {
    non_negative_integer_value(record.get(key), Field { label, key })
}

/// `readVersion`: the record's `version` is the number 1.
///
/// # Errors
///
/// `invalid_domain` for anything else.
pub fn read_version(record: JsRecord<'_>, label: &str) -> KeyingResult<u32> {
    if record.get("version").as_number() != Some(1.0) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            format!("{label}.version must be 1"),
        );
    }
    Ok(1)
}

/// `readSignedAt` for a value in hand: a signed timestamp.
///
/// # Errors
///
/// `invalid_shape` unless the value is a string that is not empty and a
/// canonical timestamp.
pub fn signed_at_value<'t>(value: JsValue<'t>, field: Field<'_>) -> KeyingResult<&'t str> {
    require_string(value, field)?;
    match value.well_formed_str() {
        Some(text) if is_canonical_signed_at(text) => Ok(text),
        _ => invalid_shape(format!("{field} must be {SIGNED_AT_CONTRACT}")),
    }
}

/// `readSignedAt`.
///
/// # Errors
///
/// As [`signed_at_value`].
pub fn read_signed_at<'t>(record: JsRecord<'t>, key: &str, label: &str) -> KeyingResult<&'t str> {
    signed_at_value(record.get(key), Field { label, key })
}

/// `readStringArray`: an array of strings, none empty.
///
/// # Errors
/// `invalid_shape` unless `key` is an array of non-empty strings.
pub fn read_string_array<'t>(
    record: JsRecord<'t>,
    key: &str,
    label: &str,
) -> KeyingResult<Vec<JsString<'t>>> {
    let field = Field { label, key };
    let Some(items) = record.get(key).as_array() else {
        return invalid_shape(format!("{field} must be an array"));
    };
    let mut out = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        match item.as_string() {
            Some(text) if !text.is_empty() => out.push(text),
            _ => return invalid_shape(format!("{field}[{index}] must be a string")),
        }
    }
    Ok(out)
}

/// `readHashArray`: an array of hashes. `label` names the array itself.
///
/// # Errors
/// `invalid_shape` unless `value` is an array, then `hash_mismatch` on non-hashes.
pub fn read_hash_array<'t>(value: JsValue<'t>, label: &str) -> KeyingResult<Vec<&'t str>> {
    let Some(items) = value.as_array() else {
        return invalid_shape(format!("{label} must be an array"));
    };
    let mut out = Vec::with_capacity(items.len());
    for (index, item) in items.iter().enumerate() {
        match item.well_formed_str() {
            Some(text) if is_sha256_hex(text) => out.push(text),
            _ => {
                return hash_mismatch(format!(
                    "{label}[{index}] must be a 64-character lowercase hex hash"
                ));
            }
        }
    }
    Ok(out)
}

#[inline(never)]
fn duplicate_entry_error(label: &str) -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::DuplicateEntry,
        format!("{label} contains a duplicate"),
    )
}

/// `normalizeUniqueSortedStrings`: `values` in canonical order.
///
/// # Errors
/// `duplicate_entry` if two are equal.
pub fn normalize_unique_sorted_strings<'t, S: Copy + Into<JsString<'t>>>(
    mut values: Vec<S>,
    label: &str,
) -> KeyingResult<Vec<S>> {
    crate::canonical::sort_stable_by(&mut values, |left, right| {
        (*left).into().canonical_cmp((*right).into())
    });
    let repeats = values
        .windows(2)
        .any(|pair| matches!(pair, [left, right] if (*left).into() == (*right).into()));
    if repeats {
        return Err(duplicate_entry_error(label));
    }
    Ok(values)
}

/// The string a set is ordered and held unique by, as the TypeScript builds
/// one from a value's fields. It is held as UTF-16 code units, which is what
/// `compareCanonicalStrings` orders by, so a key built from a string with a
/// lone surrogate sorts and compares as it does in JavaScript.
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct SortKey(Vec<u16>);

impl SortKey {
    /// An empty key.
    #[must_use]
    pub const fn new() -> Self {
        Self(Vec::new())
    }

    #[cfg(test)]
    pub(crate) fn from_utf16(units: &[u16]) -> Self {
        Self(units.to_vec())
    }

    /// The key with `part` appended, as a template literal appends a string.
    #[must_use]
    pub fn then<'t>(mut self, part: impl Into<JsString<'t>>) -> Self {
        self.0.extend(part.into().utf16());
        self
    }

    /// Injectively encodes this UTF-16 key into a UTF-8 `String` (preserving
    /// lone surrogates) for storage in a shared [`crate::canonical::StringSet`].
    #[inline(never)]
    #[must_use]
    pub fn to_set_key(&self) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(self.0.len());
        for decoded in char::decode_utf16(self.0.iter().copied()) {
            match decoded {
                Ok('\0') => out.push_str("\0\0"),
                Ok(ch) => out.push(ch),
                Err(unpaired) => {
                    let code = unpaired.unpaired_surrogate();
                    out.push('\0');
                    out.push('u');
                    for shift in [12_u32, 8, 4, 0] {
                        let nibble = usize::from((code >> shift) & 0x0f);
                        if let Some(&hex) = HEX.get(nibble) {
                            out.push(char::from(hex));
                        }
                    }
                }
            }
        }
        out
    }
}

impl<'t, S: Into<JsString<'t>>> From<S> for SortKey {
    fn from(text: S) -> Self {
        Self::new().then(text)
    }
}

#[inline(never)]
fn sort_and_check_unique_keys(keys: &[SortKey], label: &str) -> KeyingResult<Vec<usize>> {
    let mut order: Vec<usize> = (0..keys.len()).collect();
    crate::canonical::sort_stable_by(&mut order, |&a, &b| keys.get(a).cmp(&keys.get(b)));
    if order
        .windows(2)
        .any(|w| matches!(w, [a, b] if keys.get(*a) == keys.get(*b)))
    {
        return Err(duplicate_entry_error(label));
    }
    Ok(order)
}

/// `normalizeSortedUniqueArray`: every value normalized, in canonical key order.
///
/// # Errors
/// The first refusal from `normalize`, or `duplicate_entry` on equal keys.
pub fn normalize_sorted_unique_array<'t, T>(
    values: impl IntoIterator<Item = JsValue<'t>>,
    mut normalize: impl FnMut(JsValue<'t>) -> KeyingResult<T>,
    key: impl Fn(&T) -> SortKey,
    label: &str,
) -> KeyingResult<Vec<T>> {
    let mut items = Vec::new();
    let mut keys = Vec::new();
    for value in values {
        let item = normalize(value)?;
        keys.push(key(&item));
        items.push(item);
    }
    let mut order = sort_and_check_unique_keys(&keys, label)?;
    crate::canonical::apply_permutation_swaps(items.len(), &mut order, &mut |a, b| {
        items.swap(a, b);
    });
    Ok(items)
}
