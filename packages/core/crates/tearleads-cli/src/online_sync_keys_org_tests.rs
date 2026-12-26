//! Per-organization observed identity isolation tests for [`crate::online_sync_keys`]
//! and [`crate::online_sync_orgs`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::org_identity_pins::get_org_observed_identity_pin;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, build_add_group_member_policy,
};
use tearleads_engine::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, PrincipalHeadRef, PrincipalMemberEnvelope,
    PrincipalProjectionEntry, PrincipalSigner,
};
use tearleads_engine::sync::{SyncError, hex_lower};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::targets::TargetName;

use crate::cmd_seed_roster::load_roster_recipient_checkpoints;
use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_keys_tests::{
    D1_ID, NOW_ISO, PEER_UID, ScriptedHttp, TEST_ORIGIN, build_three_step_chain,
    make_authed_client, peer_routes,
};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::online_sync_orgs_tests::sign_policy_bundle_for_org;

const ORG_EVIL: &str = "org-evil";
const ORG_GOOD: &str = "org-good";

#[test]
fn resolve_signer_key_isolates_org_observed_identities_across_orgs() {
    let fx_evil = build_three_step_chain(0x51);
    let fx_good = build_three_step_chain(0x61);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx_good.root_fp,
        1_775_520_000_000,
    )
    .unwrap();
    let mut session = CliSyncSession::empty_for_test();
    let clock = NativeClock;

    // 1. Server serves a false identity for `PEER_UID` while resolving inside `org-evil`.
    let mut http_evil = ScriptedHttp::ok_routes(peer_routes(&fx_evil));
    {
        let mut client = make_authed_client(&mut http_evil, &clock);
        assert_eq!(
            session
                .resolve_signer_key(
                    store.db_mut(),
                    &mut client,
                    ORG_EVIL,
                    PEER_UID,
                    &fx_evil.signer(D1_ID, 0),
                    &fx_evil.d1_fp,
                    NOW_ISO,
                )
                .unwrap(),
            fx_evil.d1_pk
        );
    }

    // 2. Resolving the real identity for `PEER_UID` inside `org-good` in the SAME session
    //    and store must succeed and remain unaffected by `org-evil`'s false observed pin.
    let mut http_good = ScriptedHttp::ok_routes(peer_routes(&fx_good));
    {
        let mut client = make_authed_client(&mut http_good, &clock);
        assert_eq!(
            session
                .resolve_signer_key(
                    store.db_mut(),
                    &mut client,
                    ORG_GOOD,
                    PEER_UID,
                    &fx_good.signer(D1_ID, 0),
                    &fx_good.d1_fp,
                    NOW_ISO,
                )
                .unwrap(),
            fx_good.d1_pk
        );
        // Cross-org signers must not bleed into the other organization's scope.
        let evil_in_good = session.resolve_signer_key(
            store.db_mut(),
            &mut client,
            ORG_GOOD,
            PEER_UID,
            &fx_evil.signer(D1_ID, 0),
            &fx_evil.d1_fp,
            NOW_ISO,
        );
        assert!(matches!(
            evil_in_good,
            Err(CliError::Sync(SyncError::Crypto(_)))
        ));
    }

    // Neither org observation promotes into global `trusted_user_identity_pins`.
    assert!(
        get_trusted_user_identity_pin(store.db_mut(), TEST_ORIGIN, PEER_UID)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_org_observed_identity_pin(store.db_mut(), TEST_ORIGIN, ORG_EVIL, PEER_UID)
            .unwrap()
            .unwrap()
            .signing_key_fingerprint,
        fx_evil.root_fp
    );
    assert_eq!(
        get_org_observed_identity_pin(store.db_mut(), TEST_ORIGIN, ORG_GOOD, PEER_UID)
            .unwrap()
            .unwrap()
            .signing_key_fingerprint,
        fx_good.root_fp
    );
}

#[test]
fn sync_principal_and_unwrap_isolates_org_observed_identities_across_orgs() {
    let fx_evil = build_three_step_chain(0x71);
    let fx_good = build_three_step_chain(0x81);
    let (evil_kem, _) = ml_kem1024_keygen(&[0x91; 64]).unwrap();
    let (good_kem, _) = ml_kem1024_keygen(&[0x92; 64]).unwrap();
    let (evil_bundle, _, evil_hash) = sign_policy_bundle_for_org(
        ORG_EVIL,
        1,
        None,
        &fx_evil.signer(D1_ID, 0),
        (&fx_evil.d1_pk, &fx_evil.d1_sk),
        &evil_kem,
        None,
    );
    let (good_bundle, _, good_hash) = sign_policy_bundle_for_org(
        ORG_GOOD,
        1,
        None,
        &fx_good.signer(D1_ID, 0),
        (&fx_good.d1_pk, &fx_good.d1_sk),
        &good_kem,
        None,
    );

    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx_good.root_fp,
        1_775_520_000_000,
    )
    .unwrap();
    let mut session = CliSyncSession::empty_for_test();
    let clock = NativeClock;

    // 1. Sync `org-evil` whose policy is signed by the false identity for `PEER_UID`.
    let mut evil_routes = peer_routes(&fx_evil);
    let _ = evil_routes.insert(
        format!("/principals/organization/{ORG_EVIL}/policy"),
        evil_bundle,
    );
    let mut http_evil = ScriptedHttp::ok_routes(evil_routes);
    {
        let mut client = make_authed_client(&mut http_evil, &clock);
        sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_EVIL,
            "organization",
            ORG_EVIL,
            NOW_ISO,
        )
        .expect("org-evil policy sync should establish org-scoped observed pin");
    }

    // 2. Sync `org-good` in the SAME CLI session with the honest identity for `PEER_UID`.
    let mut good_routes = peer_routes(&fx_good);
    let _ = good_routes.insert(
        format!("/principals/organization/{ORG_GOOD}/policy"),
        good_bundle,
    );
    let mut http_good = ScriptedHttp::ok_routes(good_routes);
    {
        let mut client = make_authed_client(&mut http_good, &clock);
        sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_GOOD,
            "organization",
            ORG_GOOD,
            NOW_ISO,
        )
        .expect("org-good policy sync must not be blocked by org-evil's false identity");
    }

    // 3. A policy for `org-evil` forged with `org-good`'s signer key must still be refused.
    let (forged_evil_v2, _, _) = sign_policy_bundle_for_org(
        ORG_EVIL,
        2,
        None,
        &fx_good.signer(D1_ID, 0),
        (&fx_good.d1_pk, &fx_good.d1_sk),
        &evil_kem,
        None,
    );
    let mut http_forged = ScriptedHttp::ok_routes(BTreeMap::from([
        (
            format!("/principals/organization/{ORG_EVIL}/policy"),
            forged_evil_v2,
        ),
        (
            format!("/auth/device-states/{PEER_UID}"),
            fx_evil.device_states_resp.clone(),
        ),
    ]));
    {
        let mut client = make_authed_client(&mut http_forged, &clock);
        let err = sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_EVIL,
            "organization",
            ORG_EVIL,
            NOW_ISO,
        )
        .expect_err("org-good signer must not validate inside org-evil");
        assert!(matches!(err, CliError::Sync(_)));
    }

    let evil_pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_EVIL)
        .unwrap()
        .unwrap()
        .pin;
    let good_pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_GOOD)
        .unwrap()
        .unwrap()
        .pin;
    assert!(
        matches!(evil_pin, PrincipalPolicyPin::Pinned { version: 1, state_hash: ref sh, .. } if sh == &evil_hash)
    );
    assert!(
        matches!(good_pin, PrincipalPolicyPin::Pinned { version: 1, state_hash: ref sh, .. } if sh == &good_hash)
    );
}

#[test]
fn add_group_member_rotates_group_with_org_observed_outdated_member() {
    let fx_member = build_three_step_chain(0xa1);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx_member.root_fp,
        1_775_520_000_000,
    )
    .unwrap();
    let mut session = CliSyncSession::empty_for_test();
    let clock = NativeClock;
    let mut http = ScriptedHttp::ok_routes(peer_routes(&fx_member));
    {
        let mut client = make_authed_client(&mut http, &clock);
        session
            .ensure_user_chain_resolved(store.db_mut(), &mut client, ORG_GOOD, PEER_UID, NOW_ISO)
            .unwrap();
    }
    assert!(
        get_trusted_user_identity_pin(store.db_mut(), TEST_ORIGIN, PEER_UID)
            .unwrap()
            .is_none(),
        "existing member must be pinned only in organization_observed_identity_pins"
    );

    let existing_target = session
        .member_encryption_targets(ORG_GOOD)
        .remove(PEER_UID)
        .expect("resolved org-observed member target");
    assert_eq!(existing_target.user_key_epoch, 2);

    let (signer_pub, signer_priv) = ml_dsa87_keygen(&[0xb1; 32]).unwrap();
    let (group_kem_pk, _) = ml_kem1024_keygen(&[0xb2; 64]).unwrap();
    let (carol_sig_pk, _) = ml_dsa87_keygen(&[0xb3; 32]).unwrap();
    let (carol_enc_pk, _) = ml_kem1024_keygen(&[0xb4; 64]).unwrap();
    let member_root_enc = decode_canonical_base64(
        fx_member.identity_resp["encapsulationPublicKey"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let member_bundle_fp = user_identity_bundle_fingerprint(
        TEST_ORIGIN,
        PEER_UID,
        &fx_member.root_pk,
        &member_root_enc,
    );
    let carol_uid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let carol_sig_fp = hex_lower(&sha256_bytes(&carol_sig_pk));
    let carol_enc_fp = hex_lower(&sha256_bytes(&carol_enc_pk));
    let carol_bundle_fp =
        user_identity_bundle_fingerprint(TEST_ORIGIN, carol_uid, &carol_sig_pk, &carol_enc_pk);
    let carol_state_hash = "d".repeat(64);
    let _ = tearleads_client::repos::identity_pins::upsert_trusted_user_identity_pin(
        store.db_mut(),
        &tearleads_client::repos::identity_pins::TrustedUserIdentityPin {
            identity_trust_domain: TEST_ORIGIN.to_owned(),
            user_id: carol_uid.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&carol_sig_pk),
            signing_key_fingerprint: carol_sig_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&carol_enc_pk),
            encapsulation_key_fingerprint: carol_enc_fp.clone(),
            first_seen_at: NOW_ISO.to_owned(),
            provenance: tearleads_client::repos::identity_pins::IdentityPinProvenance::SelfPin,
        },
    )
    .unwrap();
    let _ = tearleads_client::repos::identity_pins::advance_user_device_chain_checkpoint(
        store.db_mut(),
        &tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint {
            identity_trust_domain: TEST_ORIGIN.to_owned(),
            user_id: carol_uid.to_owned(),
            root_signing_key_fingerprint: carol_sig_fp,
            root_recovery_key_fingerprint: carol_enc_fp,
            version: 1,
            state_hash: carol_state_hash.clone(),
            updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    let current = CurrentPrincipalPolicySnapshot {
        head: PrincipalHeadRef {
            principal_type: "group".to_owned(),
            principal_id: "grp-1".to_owned(),
            version: 1,
            state_hash: "1".repeat(64),
            key_epoch: 1,
            key_fingerprint: hex_lower(&sha256_bytes(&group_kem_pk)),
        },
        encapsulation_public_key: encode_canonical_base64(&group_kem_pk),
        payload_ciphertext: "group-meta".to_owned(),
        projection: vec![PrincipalProjectionEntry {
            user_id: PEER_UID.to_owned(),
            role: "member".to_owned(),
            identity_bundle_fingerprint: member_bundle_fp,
        }],
        grants: Vec::new(),
        // Outdated epoch-1 envelope forces `build_rotated_group_policy` -> `check_member`.
        member_envelopes: vec![PrincipalMemberEnvelope {
            user_id: PEER_UID.to_owned(),
            user_key_epoch: 1,
            user_device_state_hash: fx_member.hashes[0].clone(),
            member_key_fingerprint: "e".repeat(64),
            kem_cipher_text: encode_canonical_base64(&[0x01_u8; 1568]),
            wrapped_key: encode_canonical_base64(&[0x02_u8; 3184]),
        }],
    };
    let carol_entry = PrincipalProjectionEntry {
        user_id: carol_uid.to_owned(),
        role: "member".to_owned(),
        identity_bundle_fingerprint: carol_bundle_fp,
    };
    let carol_target = tearleads_engine::admin::policy_types::MemberEncryptionTarget {
        user_id: carol_uid.to_owned(),
        user_device_state_hash: carol_state_hash,
        user_key_epoch: 1,
        public_key: carol_enc_pk,
    };
    let ext_auth = PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: "admins-1".to_owned(),
        version: 1,
        state_hash: "2".repeat(64),
        key_epoch: 1,
        key_fingerprint: "3".repeat(64),
    };
    let input = AddGroupMemberInput {
        context: GroupPolicyUpdateContext {
            current: &current,
            external_authority: Some(&ext_auth),
            signed_at: NOW_ISO,
            container_mutations: None,
        },
        target_member: &carol_entry,
        target_encryption: &carol_target,
        current_member_targets: std::slice::from_ref(&existing_target),
        signer_encryption_secret_key: None,
    };

    let signer_device = format!("signing-key:{}", hex_lower(&sha256_bytes(&signer_pub)));
    let checkpoints_good = load_roster_recipient_checkpoints(store.db_mut(), ORG_GOOD).unwrap();
    let signer_good = PrincipalSigner {
        user_id: "00000000-0000-4000-8000-000000000000",
        device_id: &signer_device,
        signing_public_key: &signer_pub,
        signing_secret_key: &signer_priv,
        checkpoints: checkpoints_good,
    };
    let mut rng = NativeRng;
    let rotated = build_add_group_member_policy(&mut rng, &signer_good, &input).expect(
        "org-scoped roster checkpoints must verify org-observed existing member on rotation",
    );
    assert_eq!(rotated.head.key_epoch, 2);
    assert_eq!(
        rotated.request_json["memberEnvelopes"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // Cross-org isolation: checkpoints loaded for ORG_EVIL must NOT see ORG_GOOD's observed member.
    let checkpoints_evil = load_roster_recipient_checkpoints(store.db_mut(), ORG_EVIL).unwrap();
    let signer_evil = PrincipalSigner {
        user_id: "00000000-0000-4000-8000-000000000000",
        device_id: &signer_device,
        signing_public_key: &signer_pub,
        signing_secret_key: &signer_priv,
        checkpoints: checkpoints_evil,
    };
    let err = build_add_group_member_policy(&mut rng, &signer_evil, &input)
        .expect_err("ORG_EVIL checkpoints must not see ORG_GOOD's observed member");
    assert!(err.to_string().contains("has not verified the devices of"));
}
