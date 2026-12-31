//! Unit tests for [`super::TransparencyResponseWire`] and
//! [`super::parse_response_transparency_proof`].
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use super::TransparencyResponseWire;
use crate::sync::SyncError;

#[test]
fn missing_transparency_proof_refuses_with_missing_dependency() {
    let resp = json!({ "userId": "user-1" });
    let err = TransparencyResponseWire::from_response(&resp)
        .parse_proof("auth.user_identity")
        .unwrap_err();
    match err {
        SyncError::TransparencyProofRefused(refusal) => {
            assert_eq!(
                refusal.kind,
                KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
            );
            assert!(refusal.message.contains("auth.user_identity"));
        }
        other => panic!("expected TransparencyProofRefused(MissingDependency), got {other:?}"),
    }
}

#[test]
fn non_object_transparency_proof_refuses_with_invalid_shape() {
    for raw in [
        json!({ "transparencyProof": null }),
        json!({ "transparencyProof": "not-an-object" }),
        json!({ "transparencyProof": [] }),
    ] {
        let err = TransparencyResponseWire::from_response(&raw)
            .parse_proof("auth.user_identity")
            .unwrap_err();
        match err {
            SyncError::TransparencyProofRefused(refusal) => {
                assert_eq!(
                    refusal.kind,
                    KeyingRefusalKind::Verification(KeyingVerificationCode::InvalidShape)
                );
            }
            other => panic!("expected TransparencyProofRefused(InvalidShape), got {other:?}"),
        }
    }
}

#[test]
fn malformed_transparency_proof_object_refuses_fail_closed() {
    let resp = json!({
        "transparencyProof": {
            "version": 999,
            "logs": {}
        }
    });
    let err = TransparencyResponseWire::from_response(&resp)
        .parse_proof("auth.user_identity")
        .unwrap_err();
    assert!(
        matches!(err, SyncError::TransparencyProofRefused(_)),
        "expected TransparencyProofRefused, got {err:?}"
    );
}
