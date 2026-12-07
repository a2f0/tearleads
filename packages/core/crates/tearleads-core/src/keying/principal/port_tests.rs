//! What the principal state port answers where its TypeScript had no answer
//! of its own.
//!
//! The TypeScript read `.length` of whatever a field held and carried any
//! value into what it hashed, so a field of the wrong type either threw the
//! engine's `TypeError` or was accepted. The port reads a field as the type
//! it is declared to be. No vector records those cases; these tests pin them.

use tearleads_proto::v1 as proto;

use super::super::*;
use crate::keying::{JsValue, KeyingRefusal, KeyingResult, read_artifact};

/// Runs `verify` on the value `json` is, with `notes` for what it cannot say.
pub(super) fn read_noted<T>(
    json: &str,
    notes: Vec<proto::JsValueNote>,
    verify: impl for<'t> FnOnce(JsValue<'t>) -> KeyingResult<T>,
) -> KeyingResult<T> {
    let artifact = proto::ArtifactJson {
        json: json.to_owned(),
        notes,
    };
    read_artifact(Some(&artifact), "value", verify).unwrap()
}

pub(super) fn read<T>(
    json: &str,
    verify: impl for<'t> FnOnce(JsValue<'t>) -> KeyingResult<T>,
) -> KeyingResult<T> {
    read_noted(json, Vec::new(), verify)
}

pub(super) fn note(path: &[&str], kind: proto::JsValueKind, utf16: &[u16]) -> proto::JsValueNote {
    proto::JsValueNote {
        path: path.iter().map(|segment| (*segment).to_owned()).collect(),
        kind: kind.into(),
        utf16: utf16.iter().flat_map(|unit| unit.to_be_bytes()).collect(),
    }
}

pub(super) fn plain_error(message: &str) -> KeyingRefusal {
    KeyingRefusal::error(message)
}

/// A principal state every check accepts, with `replacement` in place of the
/// text `field` (a whole `"key":value` property) when one is given.
fn state(field: &str, replacement: &str) -> String {
    // 1568 bytes of 0x07, and their SHA-256.
    let key = format!("{}Bwc=", "BwcH".repeat(522));
    let accepted = format!(
        r#"{{"principalType":"group","principalId":"group-1","version":7,"prevStateHash":null,"keyEpoch":2,"encapsulationPublicKey":"{key}","keyFingerprint":"68d3e3e79eb4fe0284e6850a7d9580908b4ced5ef8b2cb05d47d84712a8c5e1e","membershipMode":"projection","membershipRoot":"m","memberEnvelopesRoot":"e","projectionRoot":"p","grantRoot":"g","payloadCiphertextHash":"c","memberCount":2,"grantCount":1,"externalAuthority":null,"signedAt":"2026-04-07T12:00:00.000Z","signerDeviceId":"root","signerUserId":"user-1","signerUserKeyFingerprint":"f"}}"#
    );
    if field.is_empty() {
        return accepted;
    }
    assert!(accepted.contains(field), "{field} is not in the state");
    accepted.replace(field, replacement)
}

fn normalize_refusal(json: &str) -> KeyingRefusal {
    read(json, |value| PrincipalState::normalize(value).map(|_| ())).unwrap_err()
}

#[test]
fn an_accepted_state_is_framed_in_the_order_it_is_signed() {
    let frame = read(&state("", ""), |value| {
        PrincipalState::normalize(value).map(|state| state.frame())
    })
    .unwrap();
    let frame = String::from_utf8(frame).unwrap();
    assert!(frame.starts_with(
        r#"{"domain":"tearleads.principal-state","principalType":"group","principalId":"group-1","version":7,"prevStateHash":null,"keyEpoch":2,"encapsulationPublicKey":"BwcH"#
    ));
    assert!(frame.ends_with(
        r#""memberCount":2,"grantCount":1,"externalAuthority":null,"signedAt":"2026-04-07T12:00:00.000Z","signerDeviceId":"root","signerUserId":"user-1","signerUserKeyFingerprint":"f"}"#
    ));
}

#[test]
fn a_state_field_of_another_type_is_refused_as_its_missing_value_is() {
    for (field, replacement, message) in [
        (
            r#""principalId":"group-1""#,
            r#""principalId":7"#,
            "Principal state principalId cannot be empty",
        ),
        (
            r#""principalId":"group-1","#,
            "",
            "Principal state principalId cannot be empty",
        ),
        (
            r#""keyFingerprint":"68d3e3e79eb4fe0284e6850a7d9580908b4ced5ef8b2cb05d47d84712a8c5e1e""#,
            r#""keyFingerprint":null"#,
            "Principal state keyFingerprint cannot be empty",
        ),
        (
            r#""signerUserId":"user-1""#,
            r#""signerUserId":["user-1"]"#,
            "Principal state signerUserId cannot be empty",
        ),
        (
            r#""principalType":"group""#,
            r#""principalType":1"#,
            "Principal state principalType must be a string",
        ),
        (
            r#""principalType":"group","#,
            "",
            "Principal state principalType must be a string",
        ),
        (
            r#""prevStateHash":null"#,
            r#""prevStateHash":0"#,
            "Principal state prevStateHash must be a string or null",
        ),
        (
            r#""externalAuthority":null"#,
            r#""externalAuthority":7"#,
            "Principal state externalAuthority is invalid",
        ),
        (
            r#""externalAuthority":null,"#,
            "",
            "Principal state externalAuthority is invalid",
        ),
        (
            r#""externalAuthority":null"#,
            r#""externalAuthority":{"principalType":"group","principalId":7,"version":1,"keyEpoch":1,"stateHash":"s","keyFingerprint":"f"}"#,
            "Principal state externalAuthority is invalid",
        ),
    ] {
        assert_eq!(
            normalize_refusal(&state(field, replacement)),
            plain_error(message),
            "{replacement}"
        );
    }
    for not_a_state in ["null", "7", "[]", r#""state""#] {
        assert_eq!(
            normalize_refusal(not_a_state),
            plain_error("Principal state version must be a positive safe integer")
        );
    }
}

#[test]
fn a_state_no_json_text_can_say_is_refused() {
    let lone_surrogate = [u16::from(b'a'), 0xd800];
    for (field, message) in [
        (
            "principalId",
            "Principal state principalId must be a well-formed string",
        ),
        (
            "principalType",
            "Principal state principalType must be a well-formed string",
        ),
        (
            "prevStateHash",
            "Principal state prevStateHash must be a well-formed string",
        ),
        (
            "membershipRoot",
            "Principal state membershipRoot must be a well-formed string",
        ),
    ] {
        let json = state(r#""prevStateHash":null"#, r#""prevStateHash":"a�""#)
            .replace(r#""principalId":"group-1""#, r#""principalId":"a�""#)
            .replace(r#""principalType":"group""#, r#""principalType":"a�""#)
            .replace(r#""membershipRoot":"m""#, r#""membershipRoot":"a�""#);
        let notes = vec![note(
            &[field],
            proto::JsValueKind::IllFormedString,
            &lone_surrogate,
        )];
        let refusal = read_noted(&json, notes, |value| {
            PrincipalState::normalize(value).map(|_| ())
        });
        assert_eq!(refusal.unwrap_err(), plain_error(message));
    }
    for count in ["memberCount", "grantCount"] {
        let json = state(
            r#""memberCount":2,"grantCount":1"#,
            r#""memberCount":0,"grantCount":0"#,
        );
        let notes = vec![note(&[count], proto::JsValueKind::NegativeZero, &[])];
        let refusal = read_noted(&json, notes, |value| {
            PrincipalState::normalize(value).map(|_| ())
        });
        assert_eq!(
            refusal.unwrap_err(),
            plain_error(&format!(
                "Principal state {count} must be a non-negative integer"
            ))
        );
    }
}
