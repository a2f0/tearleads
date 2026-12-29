//! ML-DSA-87 `root_identity_pop` signing, verification, and cross-domain
//! tamper tests for `#3771` Gate 2.

use super::kat_tests::hex64;
use super::lineage_tests::assert_refused;
use super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::identity::{IdentityKeyPairs, derive_identity_key_pairs};
use crate::keying::KeyingVerificationCode;

#[test]
fn root_identity_pop_frames_and_statement_hash_match_independent_kat() {
    let unsigned = UnsignedRootIdentityPop {
        user_id: "user-kat-1".to_owned(),
        identity_trust_domain: "tearleads.test".to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        signed_at: "2026-12-28T00:00:00.000Z".to_owned(),
    };
    assert_eq!(
        encode_lower_hex(&unsigned.statement_hash().unwrap()),
        "071e699bd0916d8d7571be83d996c7fcd6f4cd62b6b1d33d29de6bd7c7e32542"
    );
    assert_eq!(
        encode_lower_hex(&sha256_bytes(&unsigned.signing_bytes().unwrap())),
        "de67f461b49d319653c786a888267009490cf2c21ffc6e8498e3f317e68b9f0b"
    );
}

fn make_signed_pop(keys: &IdentityKeyPairs) -> (UnsignedRootIdentityPop, String) {
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        "user-kat-1",
        "tearleads.test",
        &keys.signing_public_key,
        &keys.encapsulation_public_key,
        "2026-12-28T00:00:00.000Z",
    )
    .unwrap();
    let signed =
        sign_root_identity_pop(unsigned.clone(), &keys.signing_secret_key, &[], true).unwrap();
    (unsigned, signed.to_canonical_json().unwrap())
}

#[test]
fn root_identity_pop_signs_verifies_and_converts_to_transparency_leaf() {
    let keys = derive_identity_key_pairs(&[0x42; 32]).unwrap();
    let (_, json) = make_signed_pop(&keys);
    let verified = verify_root_identity_pop(
        &json,
        &keys.signing_public_key,
        &keys.encapsulation_public_key,
        "tearleads.test",
        Some("user-kat-1"),
    )
    .unwrap();
    let leaf = verified.to_transparency_leaf();
    assert_eq!(leaf.object_key(), "user:user-kat-1");
    assert_eq!(leaf.organization_id(), None);
    assert!(leaf.leaf_hash().is_ok());
}

#[test]
fn root_identity_pop_rejects_tampering_wrong_bundle_and_cross_domain_replay() {
    use KeyingVerificationCode::{
        HashMismatch, InvalidDomain, InvalidShape, ObjectMismatch, SignatureMismatch,
        SignerMismatch,
    };

    let keys = derive_identity_key_pairs(&[0x42; 32]).unwrap();
    let other = derive_identity_key_pairs(&[0x99; 32]).unwrap();
    let (mut wrong_bundle, json) = make_signed_pop(&keys);
    wrong_bundle.identity_bundle_fingerprint = hex64('f');
    let wrong_bundle_json =
        sign_root_identity_pop(wrong_bundle, &keys.signing_secret_key, &[], true)
            .unwrap()
            .to_canonical_json()
            .unwrap();

    let tampered_time = json.replace("2026-12-28T00:00:00.000Z", "2026-12-28T00:00:01.000Z");
    let bad_time = json.replace("2026-12-28T00:00:00.000Z", "2026-12-28T00:00:00Z");
    let zero_version = json.replace("\"version\":1", "\"version\":0");

    let check = |payload: &str,
                 sign_pk: &[u8],
                 rec_pk: &[u8],
                 domain: &str,
                 user: Option<&str>,
                 code: KeyingVerificationCode| {
        assert_refused(
            verify_root_identity_pop(payload, sign_pk, rec_pk, domain, user),
            code,
        );
    };
    let s = keys.signing_public_key.as_slice();
    let r = keys.encapsulation_public_key.as_slice();
    let u = Some("user-kat-1");
    check(
        &json,
        s,
        r,
        "tearleads.test",
        Some("user-other"),
        ObjectMismatch,
    );
    check(&json, s, r, "other.deployment.test", u, ObjectMismatch);
    check(
        &json,
        &other.signing_public_key,
        r,
        "tearleads.test",
        u,
        SignerMismatch,
    );
    check(
        &json,
        s,
        &other.encapsulation_public_key,
        "tearleads.test",
        u,
        ObjectMismatch,
    );
    check(&wrong_bundle_json, s, r, "tearleads.test", u, HashMismatch);
    check(&tampered_time, s, r, "tearleads.test", u, SignatureMismatch);
    check(&bad_time, s, r, "tearleads.test", u, InvalidShape);
    check(&zero_version, s, r, "tearleads.test", u, InvalidDomain);
    check(&json, &s[..32], r, "tearleads.test", u, InvalidShape);
    check(&json, s, &r[..32], "tearleads.test", u, InvalidShape);

    assert_refused(
        UnsignedRootIdentityPop::from_root_keys(
            "user-kat-1",
            "tearleads.test",
            &s[..32],
            r,
            "2026-12-28T00:00:00.000Z",
        ),
        InvalidShape,
    );
    assert_refused(
        UnsignedRootIdentityPop::from_root_keys(
            "user-kat-1",
            "tearleads.test",
            s,
            &r[..32],
            "2026-12-28T00:00:00.000Z",
        ),
        InvalidShape,
    );
}
