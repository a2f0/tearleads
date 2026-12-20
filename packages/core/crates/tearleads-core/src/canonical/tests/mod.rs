mod domain;
mod double;
mod json;
mod json_refusals;
mod names;
mod ordering;

use super::*;
use crate::encode_lower_hex;
use crate::verification::KeyingVerificationCode;

/// The rows of a vector file: its tab-separated columns with `%xx` bytes
/// decoded, comment lines left out.
fn vector_rows(file: &str) -> Vec<Vec<String>> {
    file.lines()
        .filter(|line| !line.starts_with('#'))
        .map(|line| line.split('\t').map(percent_decode).collect())
        .collect()
}

fn percent_decode(column: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = column.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let (hex, tail) = tail.split_at(2);
            bytes.push(u8::from_str_radix(core::str::from_utf8(hex).unwrap(), 16).unwrap());
            rest = tail;
        } else {
            bytes.push(byte);
            rest = tail;
        }
    }
    String::from_utf8(bytes).unwrap()
}

/// The refusal `text` gets, which must be `invalid_shape`.
fn refusal_message(text: &str) -> String {
    let refusal = canonicalize_json(text).expect_err(text);
    assert_eq!(refusal.code, KeyingVerificationCode::InvalidShape, "{text}");
    refusal.message
}

#[test]
fn canonical_envelope_hash_separates_domains_and_versions() {
    let a = canonical_envelope_hash("tearleads.envelope", 1, b"hello").unwrap();
    assert_eq!(
        encode_lower_hex(&a),
        "1a795630a2278a362a7e9cce2ef47fa0888709c418bd0aa6380249382e1b1662"
    );
    let b = canonical_envelope_hash("tearleads.envelope", 2, b"hello").unwrap();
    let c = canonical_envelope_hash("tearleads.other", 1, b"hello").unwrap();
    assert_ne!(a, b);
    assert_ne!(a, c);
    assert_ne!(b, c);
}

#[test]
fn canonical_envelope_hash_rejects_empty_domain_and_zero_version() {
    let err = canonical_envelope_hash("", 1, b"hello").unwrap_err();
    assert_eq!(
        err,
        CoreError::InvalidArgument("canonical envelope domain must not be empty".to_owned())
    );
    let err_ver = canonical_envelope_hash("tearleads.envelope", 0, b"hello").unwrap_err();
    assert_eq!(
        err_ver,
        CoreError::InvalidArgument("canonical envelope version must be at least 1".to_owned())
    );
}
