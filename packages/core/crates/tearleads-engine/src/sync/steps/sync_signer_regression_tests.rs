//! Regression tests for Findings #2 & #3 (#4527):
//! - Removal of bare `device_id` signer fallback bypassing `state_hash`.
//! - API ↔ Rust parity for root-signed document updates using non-`device:` IDs.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};

use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::sync::tests::sync_device_chain_tests::build_device_chain_fixture;
use crate::test_support::{TestRng, read_from_the_start};

use super::vouching_regression_tests::{lane_for_alice, make_doc_fixture, make_signed_update};
use crate::sync::attachments::{parse_signer_identity_from_json, resolve_identity_pk};
use crate::sync::deletions::purge_claim::find_purge_signer_pk;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::documents::document_write::verify_update_write_header;
use crate::sync::hex_lower;
use crate::sync::keys::content_key_signer_fixture::{ORG, SIGNED_AT};
use crate::sync::mutations::projection_verify::resolve_signer_pk;
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;
use crate::sync::runner::executor_peer_collect::collect_missing_update_signer_users;
use crate::sync::{SyncError, WriterKeyMap};

#[test]
fn device_signer_lookup_rejects_mismatched_state_hash_across_all_verifiers() {
    let fx = build_device_chain_fixture();
    let alice = UserActor::new(&mut TestRng(0x45), ORG, "alice", "root");
    let mut exec = lane_for_alice(&alice);
    let device = &fx.link1["addedDeviceKeys"][0];
    let dev_id = device["deviceId"].as_str().unwrap();
    let dev_pk = decode_canonical_base64(device["signingPublicKey"].as_str().unwrap()).unwrap();
    let dev_fp = hex_lower(&sha256_bytes(&dev_pk));
    let chain = UserDeviceChain {
        user_id: fx.user_id.to_owned(),
        root_signing_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_sign_pk)),
        root_recovery_key_fingerprint: hex_lower(&sha256_bytes(&fx.root_rec_pk)),
        head_version: 1.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: "b".repeat(64),
        head_state_hash: Some(fx.hash1.clone()),
        devices: vec![ChainDevice {
            device_id: dev_id.to_owned(),
            signing_key_fingerprint: dev_fp.clone(),
            encapsulation_key_fingerprint: "d".repeat(64),
            added_at: SIGNED_AT.to_owned(),
            active: true,
            signing_public_key: HeldSigningKey::Bytes(dev_pk),
        }],
        key_epoch_fingerprints: vec!["b".repeat(64)],
    };
    exec.register_synced_user_chain(&fx.root_sign_pk, &read_from_the_start(chain, &[]))
        .unwrap();

    let good_did = device_signer_name(dev_id, &fx.hash1).unwrap();
    let wrong_hash = "9".repeat(64);
    assert_ne!(wrong_hash, fx.hash1);
    let forged_did = device_signer_name(dev_id, &wrong_hash).unwrap();
    let signers = exec.signer_public_keys();
    let check = |did: &str| {
        let obj = json!({
            "signerUserId": fx.user_id,
            "signerDeviceId": did,
            "signerKeyFingerprint": dev_fp,
        });
        (
            resolve_signer_pk(
                crate::sync::mutations::projection_verify::parse::SignedArtifactWire::from_wire(
                    &obj,
                ),
                signers,
            )
            .is_ok(),
            parse_signer_identity_from_json(
                &obj,
                ("signerUserId", "signerDeviceId", "signerKeyFingerprint"),
            )
            .and_then(|identity| resolve_identity_pk(&identity, signers))
            .is_ok(),
            find_purge_signer_pk(signers, fx.user_id, did, &dev_fp).is_some(),
        )
    };
    assert_eq!(check(&good_did), (true, true, true));
    assert_eq!(check(&forged_did), (false, false, false));
    assert_eq!(check(dev_id), (false, false, false));
}

#[test]
fn root_update_write_header_and_collector_accept_non_device_writer_device_id() {
    let (alice, doc_proj) = make_doc_fixture(None);
    let root_fp = alice.author.signer_key_fingerprint();
    let mut signers = WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(&alice.author.signer_user_id, "root", &root_fp),
        alice.author.signer_public_key.clone(),
    );

    let (legacy_wire, _) = make_signed_update(&doc_proj, &alice, "test-device", 301, "legacy root");
    let empty_bundles = crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(&[]);
    assert_eq!(
        collect_missing_update_signer_users(
            std::slice::from_ref(&legacy_wire),
            empty_bundles,
            &signers,
        ),
        Vec::<String>::new(),
        "root-key update with non-device writerDeviceId must not be reported missing"
    );
    let auths = build_document_write_authorizations_for_updates(
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&doc_proj),
        crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(&[]),
        std::slice::from_ref(&legacy_wire),
        &StringMap::new(),
    )
    .unwrap();
    verify_update_write_header(&legacy_wire, ORG, &signers, &auths).unwrap();
    let mut changed = legacy_wire.clone();
    changed.write_header["signedAt"] = json!("2001-01-01T00:00:00.000Z");
    let refused = verify_update_write_header(&changed, ORG, &signers, &auths).unwrap_err();
    assert!(matches!(refused, SyncError::Keying(_)), "{refused:?}");

    let bogus_dev =
        device_signer_name("11111111-1111-4111-8111-111111111111", &"a".repeat(64)).unwrap();
    let (bogus_wire, _) = make_signed_update(&doc_proj, &alice, &bogus_dev, 302, "spoofed device");
    assert_eq!(
        collect_missing_update_signer_users(
            std::slice::from_ref(&bogus_wire),
            empty_bundles,
            &signers,
        ),
        vec![alice.author.signer_user_id.clone()],
        "device:<uuid>:<hash> signer must not be satisfied by the root key"
    );
    let auths_bogus = build_document_write_authorizations_for_updates(
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&doc_proj),
        crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(&[]),
        std::slice::from_ref(&bogus_wire),
        &StringMap::new(),
    )
    .unwrap();
    assert!(
        verify_update_write_header(&bogus_wire, ORG, &signers, &auths_bogus).is_err(),
        "device:<uuid>:<hash> writerDeviceId must not fall back to the root key"
    );
}

#[test]
fn a_root_key_held_by_its_fingerprint_signs_a_purge_for_the_root_only() {
    let (alice, _) = make_doc_fixture(None);
    let user = alice.author.signer_user_id.as_str();
    let root_fp = alice.author.signer_key_fingerprint();
    let held_as = format!("signing-key:{root_fp}");
    let mut signers = WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(user, &held_as, &root_fp),
        alice.author.signer_public_key.clone(),
    );
    let device =
        device_signer_name("11111111-1111-4111-8111-111111111111", &"a".repeat(64)).unwrap();
    for (signer, is_found) in [(held_as.as_str(), true), ("root", true), (&device, false)] {
        let key = find_purge_signer_pk(&signers, user, signer, &root_fp);
        assert_eq!(key.is_some(), is_found, "{signer}");
    }
}
