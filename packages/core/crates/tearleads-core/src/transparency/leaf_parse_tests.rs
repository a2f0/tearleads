//! Negative parser and stateless attachment-slot validation tests for
//! untrusted `v1` transparency leaf frames and `root_identity_pop` JSON.

use super::kat_tests::{hex64, kat_slot_id_hash};
use super::lineage_tests::{assert_refused, slot_leaf};
use super::*;
use crate::keying::{KeyingVerificationCode, canonical_text};
use crate::pqc::ml_dsa87_keygen;

fn valid_pop_leaf() -> TransparencyLeaf {
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "user-1".to_owned(),
        root_signing_key_fingerprint: hex64('1'),
        root_recovery_key_fingerprint: hex64('2'),
        identity_bundle_fingerprint: hex64('3'),
        statement_hash: hex64('4'),
    })
}

fn valid_dek_leaf() -> TransparencyLeaf {
    TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: "doc-1".to_owned(),
        organization_id: "org-1".to_owned(),
        content_key_epoch: 1,
        prev_hash: None,
        bundle_hash: hex64('1'),
        link_set_manifest_hash: hex64('2'),
        content_key_commitment: hex64('3'),
    })
}

#[test]
fn leaf_frame_and_payload_parsers_reject_untrusted_malformed_inputs() {
    let pop_frame = valid_pop_leaf().canonical_frame_bytes().unwrap();
    let pop_frame_str = std::str::from_utf8(&pop_frame).unwrap();
    let pop_payload = canonical_text(valid_pop_leaf().draft()).unwrap();
    let dek_payload = canonical_text(valid_dek_leaf().draft()).unwrap();

    // Wrong frame domain.
    let bad_domain = pop_frame_str.replace(
        "tearleads.keying.transparency-leaf",
        "tearleads.keying.wrong-domain",
    );
    assert_refused(
        parse_transparency_leaf_frame(bad_domain.as_bytes()),
        KeyingVerificationCode::InvalidDomain,
    );

    // Extra key on outer frame.
    let extra_frame_key = pop_frame_str.replacen('{', r#"{"extra":1,"#, 1);
    assert_refused(
        parse_transparency_leaf_frame(extra_frame_key.as_bytes()),
        KeyingVerificationCode::InvalidShape,
    );

    // Wrong version (`version != 1`) and unknown `leafKind`.
    let bad_version = pop_payload.replace(r#""version":1"#, r#""version":2"#);
    assert_refused(
        parse_transparency_leaf(&bad_version),
        KeyingVerificationCode::InvalidDomain,
    );
    let bad_kind =
        pop_payload.replace(r#""leafKind":"root_identity_pop""#, r#""leafKind":"bogus""#);
    assert_refused(
        parse_transparency_leaf(&bad_kind),
        KeyingVerificationCode::InvalidDomain,
    );

    // Missing key and extra key on leaf payload.
    let missing_key = pop_payload.replace(&format!(r#","statementHash":"{}""#, hex64('4')), "");
    assert_refused(
        parse_transparency_leaf(&missing_key),
        KeyingVerificationCode::InvalidShape,
    );
    let extra_key = pop_payload.replacen('{', r#"{"unexpected":true,"#, 1);
    assert_refused(
        parse_transparency_leaf(&extra_key),
        KeyingVerificationCode::InvalidShape,
    );

    // Non-null `prevHash` on immutable `root_identity_pop`.
    let non_null_prev = pop_payload.replace(
        r#""prevHash":null"#,
        &format!(r#""prevHash":"{}""#, hex64('9')),
    );
    assert_refused(
        parse_transparency_leaf(&non_null_prev),
        KeyingVerificationCode::InvalidShape,
    );

    // Zero, fractional, and above-2^53-1 counters all fail parsing.
    for bad_counter in ["0", "1.5", "9007199254740992"] {
        let mutated = dek_payload.replace(
            r#""contentKeyEpoch":1"#,
            &format!(r#""contentKeyEpoch":{bad_counter}"#),
        );
        assert_refused(
            parse_transparency_leaf(&mutated),
            KeyingVerificationCode::InvalidShape,
        );
    }
}

#[test]
fn verify_root_identity_pop_rejects_missing_and_extra_json_keys() {
    let (sign_public, sign_secret) = ml_dsa87_keygen(&[0x31u8; 32]).unwrap();
    let rec_pk = vec![0x32u8; 1568];
    let domain = "https://tearleads.com";
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        "user-1",
        domain,
        &sign_public,
        &rec_pk,
        "2026-12-28T20:00:00.000Z",
    )
    .unwrap();
    let signed = sign_root_identity_pop(unsigned, &sign_secret, &[], true).unwrap();
    let json = signed.to_canonical_json().unwrap();

    let extra_key = json.replacen('{', r#"{"extra":1,"#, 1);
    assert_refused(
        verify_root_identity_pop(&extra_key, &sign_public, &rec_pk, domain, Some("user-1")),
        KeyingVerificationCode::InvalidShape,
    );
    let missing_key = json.replace(r#","signedAt":"2026-12-28T20:00:00.000Z""#, "");
    assert_refused(
        verify_root_identity_pop(&missing_key, &sign_public, &rec_pk, domain, Some("user-1")),
        KeyingVerificationCode::InvalidShape,
    );
}

#[test]
fn stateless_slot_validation_blocks_invalid_detach_and_initial_bind_shapes() {
    use TransparencyAttachmentEventType::{Bind, Detach};
    let slot = kat_slot_id_hash();

    // `attachment.detach` with null `prevHash`.
    assert_refused(
        slot_leaf(&slot, "blob-1", "bind-1", None, Detach, None, '1').validate(),
        KeyingVerificationCode::InvalidShape,
    );
    // `attachment.detach` with non-null `previousBindingId`.
    assert_refused(
        slot_leaf(
            &slot,
            "blob-1",
            "bind-1",
            Some("bind-0"),
            Detach,
            Some('1'),
            '2',
        )
        .validate(),
        KeyingVerificationCode::InvalidShape,
    );
    // Initial `attachment.bind` (`prevHash == null`) with non-null `previousBindingId`.
    assert_refused(
        slot_leaf(&slot, "blob-1", "bind-1", Some("bind-0"), Bind, None, '1').validate(),
        KeyingVerificationCode::InvalidShape,
    );
    // Self-referential `previousBindingId == bindingId`.
    assert_refused(
        slot_leaf(
            &slot,
            "blob-1",
            "bind-1",
            Some("bind-1"),
            Bind,
            Some('1'),
            '2',
        )
        .validate(),
        KeyingVerificationCode::InvalidShape,
    );
}
