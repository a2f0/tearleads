//! Offline verification, backfill, and restore-merge behavior of signed
//! `personal_root_proofs` alongside shared-organization `verified_session_roots`.

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{
    PersonalRootProof, get_personal_root_proof, record_superseded_container_binding,
    upsert_personal_root_proof, upsert_verified_session_root,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::projections_wire::compute_access_manifest_bundle_digest;
use tearleads_proto::engine::v1::{GetOrganizationRootRequest, GetOrganizationRootResponse};

use super::{
    BOB, BOBS_ORG, BOBS_ROOT, BackupFile, CLUB, CLUB_ROOT, NOW, ORG_ID, ROOT_ID, SHARED, USER_ID,
    ask_root, build_container_fixture, device_with_root, empty_new_device, folders, hold_club,
    hold_root, projection_batch, replay_answer, root_without_a_session, selected_root, sign_in,
    start_authed_engine, store_root_proof, verified_root,
};
use crate::commands_session_root::get_organization_root_core;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_foreign_doc_create::install_credentials_with_extra_signer;
use crate::tests_live_sync_fixtures::LiveActor;

const ORIGIN: &str = "https://api.example";

fn ask_root_with_key(
    host: &NativeCallbackHost,
    organization_id: &str,
    owner: Option<&str>,
    root_signing_public_key: Option<&str>,
) -> GetOrganizationRootResponse {
    get_organization_root_core(
        host,
        &GetOrganizationRootRequest {
            identity_trust_domain: ORIGIN.to_owned(),
            organization_id: organization_id.to_owned(),
            owner_user_id: owner.map(str::to_owned),
            root_signing_public_key: root_signing_public_key.map(str::to_owned),
        },
    )
    .unwrap()
}

/// A backup carrying the user's ML-DSA-87-signed root creation statement lets a
/// brand-new offline device verify its own personal root before its first sign-in.
#[test]
fn a_new_device_verifies_its_personal_root_offline_from_a_signed_backup_proof() {
    let (honest, _, actor) = device_with_root(None);
    sign_in(&honest, &actor);
    assert!(
        get_personal_root_proof(&mut HostStoragePort::new(&honest), ORG_ID, ROOT_ID)
            .unwrap()
            .is_some(),
        "verify_organization_root must persist the root-signed creation proof"
    );

    let fresh = empty_new_device();
    BackupFile::of(&honest).restore_onto(&fresh);

    let own_pk = encode_canonical_base64(&actor.author.signer_public_key);
    let bob = LiveActor::new(78, BOBS_ORG, BOB, "device-bob");
    let bob_pk = encode_canonical_base64(&bob.author.signer_public_key);

    assert_eq!(
        ask_root_with_key(&fresh, "", None, Some(&own_pk))
            .local_root_container_id
            .as_deref(),
        Some(ROOT_ID)
    );
    assert_eq!(
        ask_root_with_key(&fresh, "", None, Some(&bob_pk)).local_root_container_id,
        None,
        "a different identity's root key must never accept the backup's root"
    );
    assert_eq!(
        root_without_a_session(&fresh),
        None,
        "without a local root key or SelfPin, the proof stays unverified"
    );
}

fn proof_from_fixture(
    organization_id: &str,
    container_id: &str,
    signer: &LiveActor,
    bundle: &Value,
) -> PersonalRootProof {
    PersonalRootProof {
        organization_id: organization_id.to_owned(),
        container_id: container_id.to_owned(),
        signer_user_id: signer.author.signer_user_id.clone(),
        signer_key_fingerprint: signer.signer_fp.clone(),
        event_json: serde_json::to_string(&bundle["event"]["event"]).unwrap(),
        body_json: serde_json::to_string(&bundle["event"]["body"]).unwrap(),
        updated_at: NOW.to_owned(),
    }
}

/// Every forged, tampered, foreign, child, shared-org, device-signed, or
/// superseded personal-root proof in a backup must be refused offline.
#[test]
fn a_forged_or_invalid_personal_root_proof_in_a_backup_is_refused() {
    let (honest, _, actor) = device_with_root(Some(ROOT_ID));
    let valid = store_root_proof(&honest, ORG_ID, ROOT_ID, &actor);
    let own_pk = encode_canonical_base64(&actor.author.signer_public_key);

    let restore_and_ask = |mutate: &dyn Fn(&NativeCallbackHost)| -> Option<String> {
        let (src, _, _) = device_with_root(Some(ROOT_ID));
        mutate(&src);
        let fresh = empty_new_device();
        BackupFile::of(&src).restore_onto(&fresh);
        ask_root_with_key(&fresh, "", None, Some(&own_pk)).local_root_container_id
    };

    // 1. Tampered ML-DSA-87 signature in event_json (valid canonical length,
    // one byte flipped so only cryptographic verification rejects it).
    assert_eq!(
        restore_and_ask(&|src| {
            let mut tampered = valid.clone();
            let mut ev: Value = serde_json::from_str(&tampered.event_json).unwrap();
            let mut sig = decode_canonical_base64(ev["signature"].as_str().unwrap()).unwrap();
            sig[0] ^= 0x01;
            ev["signature"] = json!(encode_canonical_base64(&sig));
            tampered.event_json = serde_json::to_string(&ev).unwrap();
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &tampered).unwrap();
        }),
        None
    );

    // 2. Tampered body_json (bodyHash mismatch).
    assert_eq!(
        restore_and_ask(&|src| {
            let mut tampered = valid.clone();
            let mut body: Value = serde_json::from_str(&tampered.body_json).unwrap();
            body["metadataDocumentId"] = json!("tampered-meta");
            tampered.body_json = serde_json::to_string(&body).unwrap();
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &tampered).unwrap();
        }),
        None
    );

    // 3. Proof signed by Bob's key (wrong signer).
    let bob = LiveActor::new(78, BOBS_ORG, BOB, "device-bob");
    assert_eq!(
        restore_and_ask(&|src| {
            hold_root(src, BOBS_ORG, BOBS_ROOT, BOB);
            let _ = store_root_proof(src, BOBS_ORG, BOBS_ROOT, &bob);
        }),
        None
    );

    // 4. Proof for a shared club root (non-personal organizationId).
    assert_eq!(
        restore_and_ask(&|src| {
            hold_club(src);
            let fixture = build_container_fixture(&mut HostRng::new(src), CLUB, CLUB_ROOT, &actor);
            let proof = proof_from_fixture(CLUB, CLUB_ROOT, &actor, &fixture.bundle);
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &proof).unwrap();
        }),
        None
    );

    // 5. Proof for a child/shared folder (parentContainerId != null).
    assert_eq!(
        restore_and_ask(&|src| {
            let [_, shared] = folders(src, &actor);
            let proof = proof_from_fixture(ORG_ID, SHARED, &actor, &shared.bundle);
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &proof).unwrap();
        }),
        None
    );

    // 6. Proof signed by an enrolled device signer id (`device:<uuid>:<hash>`)
    // using the exact same root keypair as `actor`, so only signerDeviceId fails.
    let mut device_actor = actor.clone();
    device_actor.author.signer_device_id = format!(
        "device:11111111-1111-4111-8111-111111111111:{}",
        "a".repeat(64)
    );
    assert_eq!(
        restore_and_ask(&|src| {
            let fixture =
                build_container_fixture(&mut HostRng::new(src), ORG_ID, ROOT_ID, &device_actor);
            let proof = proof_from_fixture(ORG_ID, ROOT_ID, &device_actor, &fixture.bundle);
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &proof).unwrap();
        }),
        None
    );

    // 7. Superseded personal root (billing-purge replacement fence).
    assert_eq!(
        restore_and_ask(&|src| {
            upsert_personal_root_proof(&mut HostStoragePort::new(src), &valid).unwrap();
            record_superseded_container_binding(
                &mut HostStoragePort::new(src),
                ROOT_ID,
                ORG_ID,
                NOW,
            )
            .unwrap();
        }),
        None
    );
}

/// Restoring a backup clears false saved policies while preserving this
/// device's own shared-organization `FirstVerified` root pins (so a dishonest
/// server cannot swap a shared org's root after a restore), and exporting then
/// restoring onto a clean device drops both false policies and false roots.
#[test]
fn restoring_a_backup_clears_false_policies_and_preserves_shared_roots() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    hold_club(&host);
    {
        let storage = &mut HostStoragePort::new(&host);
        let false_bundle = PrincipalPolicyBundle {
            principal_type: "group".to_owned(),
            principal_id: "grp-false".to_owned(),
            state_hash: "f".repeat(64),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: "{}".to_owned(),
            current_payload_json: "{}".to_owned(),
            current_projection_json: "[]".to_owned(),
            current_grants_json: "[]".to_owned(),
            current_member_envelopes_json: "[]".to_owned(),
            previous_states_json: "[]".to_owned(),
            updated_at: NOW.to_owned(),
        };
        let _ = save_current_principal_policy_bundle(storage, &false_bundle, 1, None, None, &[])
            .unwrap();
    }
    let _ = store_root_proof(&host, ORG_ID, ROOT_ID, &actor);

    // Same-device restore: clears false policies, preserves CLUB's FirstVerified root,
    // and ignores a forged verified_session_roots row in the backup file.
    let (forger, _, _) = device_with_root(None);
    let forged_club_root = "40000000-0000-4000-8000-0000000000fa";
    upsert_verified_session_root(
        &mut HostStoragePort::new(&forger),
        &verified_root(CLUB, forged_club_root, BOB),
    )
    .unwrap();
    BackupFile::of(&host)
        .with(&forger, "verified_session_roots")
        .restore_onto(&host);
    {
        let storage = &mut HostStoragePort::new(&host);
        assert_eq!(
            get_current_principal_policy_bundle(storage, "group", "grp-false").unwrap(),
            None,
            "false saved policy must be cleared on restore"
        );
    }
    assert_eq!(
        ask_root(&host, CLUB, None).root_container_id.as_deref(),
        Some(CLUB_ROOT),
        "shared organization FirstVerified root pin must survive restore"
    );
    let state = start_authed_engine(&host, &actor, true);
    assert_eq!(
        selected_root(&host, &state),
        None,
        "a different shared-org root is not re-selected while CLUB_ROOT is pinned"
    );

    // Clean-device restore of an exported backup carries neither saved policies
    // nor cached verified_session_roots, while the signed personal root proof works offline.
    let clean = empty_new_device();
    BackupFile::of(&host).restore_onto(&clean);
    let own_pk = encode_canonical_base64(&actor.author.signer_public_key);
    assert_eq!(
        get_current_principal_policy_bundle(
            &mut HostStoragePort::new(&clean),
            "group",
            "grp-false"
        )
        .unwrap(),
        None
    );
    assert_eq!(ask_root(&clean, CLUB, None).root_container_id, None);
    assert_eq!(
        ask_root_with_key(&clean, "", None, Some(&own_pk))
            .local_root_container_id
            .as_deref(),
        Some(ROOT_ID)
    );
}

/// Restoring an older proof-less backup or a tampered backup onto a device that
/// already holds a verified `personal_root_proofs` row preserves the device's own proof.
#[test]
fn restoring_an_older_or_tampered_backup_preserves_existing_valid_root_proof() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let valid = store_root_proof(&host, ORG_ID, ROOT_ID, &actor);

    // 1. Older backup without any personal_root_proofs rows.
    let (older, _, _) = device_with_root(None);
    BackupFile::of(&older).restore_onto(&host);
    assert_eq!(
        get_personal_root_proof(&mut HostStoragePort::new(&host), ORG_ID, ROOT_ID).unwrap(),
        Some(valid.clone()),
        "older proof-less backup must not erase an existing valid proof"
    );

    // 2. Backup carrying a tampered proof for the same (ORG_ID, ROOT_ID).
    let (tampered_src, _, _) = device_with_root(None);
    let mut bad = valid.clone();
    bad.event_json = r#"{"tampered":true}"#.to_owned();
    upsert_personal_root_proof(&mut HostStoragePort::new(&tampered_src), &bad).unwrap();
    BackupFile::of(&tampered_src).restore_onto(&host);
    assert_eq!(
        get_personal_root_proof(&mut HostStoragePort::new(&host), ORG_ID, ROOT_ID).unwrap(),
        Some(valid),
        "tampered file proof must not overwrite a device's own SelfPin-verified proof"
    );
}

/// An upgraded install that already recorded `verified_session_roots` without
/// `personal_root_proofs` backfills the proof (from stored manifests with zero
/// network, or via one background root verification) so later backups restore offline.
#[test]
fn an_upgraded_install_backfills_its_personal_root_proof_and_restores_offline() {
    // Path 1: Online backfill (no stored manifests -> one VerifyOrganizationRoot read).
    let (upgraded, _, actor) = device_with_root(Some(ROOT_ID));
    assert_eq!(
        get_personal_root_proof(&mut HostStoragePort::new(&upgraded), ORG_ID, ROOT_ID).unwrap(),
        None
    );
    let mut state = start_authed_engine(&upgraded, &actor, true);
    assert_eq!(
        selected_root(&upgraded, &state),
        Some((ROOT_ID.to_owned(), true)),
        "upgraded install with no proof or stored manifests must schedule one backfill"
    );
    let [root, _] = folders(&upgraded, &actor);
    let _ = replay_answer(
        &upgraded,
        &mut state,
        200,
        &projection_batch(ORG_ID, &[&root]),
    );
    assert!(
        get_personal_root_proof(&mut HostStoragePort::new(&upgraded), ORG_ID, ROOT_ID)
            .unwrap()
            .is_some(),
        "backfill verification must persist personal_root_proofs"
    );
    assert_eq!(
        selected_root(&upgraded, &state),
        None,
        "proof backfill runs at most once"
    );
    let fresh = empty_new_device();
    BackupFile::of(&upgraded).restore_onto(&fresh);
    let own_pk = encode_canonical_base64(&actor.author.signer_public_key);
    assert_eq!(
        ask_root_with_key(&fresh, "", None, Some(&own_pk))
            .local_root_container_id
            .as_deref(),
        Some(ROOT_ID)
    );

    // Path 2: Local-only backfill from stored verified_access_manifest_bundles (zero HTTP).
    let (local_upgrade, _, actor2) = device_with_root(Some(ROOT_ID));
    let [root2, _] = folders(&local_upgrade, &actor2);
    let head_hash = root2.bundle["manifestHash"].as_str().unwrap().to_owned();
    let digest = compute_access_manifest_bundle_digest(&root2.bundle).unwrap();
    {
        let storage = &mut HostStoragePort::new(&local_upgrade);
        let _ = advance_access_manifest_checkpoint(
            storage,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: ORG_ID.to_owned(),
                object_id: ROOT_ID.to_owned(),
                epoch: 1,
                manifest_hash: head_hash.clone(),
                updated_at: NOW.to_owned(),
            },
        )
        .unwrap();
        write_verified_manifest_bundles(
            storage,
            &[VerifiedAccessManifestBundle {
                organization_id: ORG_ID.to_owned(),
                object_kind: "container".to_owned(),
                object_id: ROOT_ID.to_owned(),
                epoch: 1,
                manifest_hash: head_hash,
                bundle_digest: digest,
                bundle_json: serde_json::to_string(&root2.bundle).unwrap(),
                verified_at: NOW.to_owned(),
            }],
            NOW,
        )
        .unwrap();
    }
    let state2 = start_authed_engine(&local_upgrade, &actor2, true);
    assert_eq!(
        selected_root(&local_upgrade, &state2),
        None,
        "local manifest backfill needs zero network requests"
    );
    assert!(
        get_personal_root_proof(&mut HostStoragePort::new(&local_upgrade), ORG_ID, ROOT_ID)
            .unwrap()
            .is_some()
    );
    let fresh2 = empty_new_device();
    BackupFile::of(&local_upgrade).restore_onto(&fresh2);
    let own_pk2 = encode_canonical_base64(&actor2.author.signer_public_key);
    assert_eq!(
        ask_root_with_key(&fresh2, "", None, Some(&own_pk2))
            .local_root_container_id
            .as_deref(),
        Some(ROOT_ID)
    );
}

/// Covers transient backfill HTTP 500 backoff, device-key-signed personal root
/// non-looping, and unavailable backfill not poisoning `rejected_reconcile_targets`.
#[test]
fn backfill_handles_http_500_cooldown_device_signed_root_and_unavailable() {
    // 1. HTTP 500 backs off without failing the lane, then retries after cooldown.
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let mut state = start_authed_engine(&host, &actor, true);
    let res = replay_answer(&host, &mut state, 500, &json!({ "error": "down" }));
    assert_eq!(res["lastLaneErrors"], json!({}), "500 must not fail lane");
    assert_eq!(selected_root(&host, &state), None, "in retry cooldown");
    host.advance_ms(60_000);
    assert_eq!(
        selected_root(&host, &state),
        Some((ROOT_ID.to_owned(), true)),
        "retries once cooldown ends"
    );

    // 2. Device-key-signed personal root verifies cleanly, writes no proof, and does not loop.
    let (dev_host, mut state2, actor2) = device_with_root(Some(ROOT_ID));
    let mut dev_signer = LiveActor::new(77, ORG_ID, USER_ID, "device-other");
    dev_signer.target = actor2.target.clone();
    install_credentials_with_extra_signer(&dev_host, &mut state2, &actor2, &dev_signer);
    let dev_root =
        build_container_fixture(&mut HostRng::new(&dev_host), ORG_ID, ROOT_ID, &dev_signer);
    let reply = replay_answer(
        &dev_host,
        &mut state2,
        200,
        &projection_batch(ORG_ID, &[&dev_root]),
    );
    assert_eq!(reply["lastLaneErrors"], json!({}));
    assert_eq!(
        get_personal_root_proof(&mut HostStoragePort::new(&dev_host), ORG_ID, ROOT_ID).unwrap(),
        None
    );
    assert_eq!(selected_root(&dev_host, &state2), None, "must not loop");

    // 3. Unavailable backfill (404) settles backfill without blocking select_fold.
    let (unavail_host, _, actor3) = device_with_root(Some(ROOT_ID));
    let mut state3 = start_authed_engine(&unavail_host, &actor3, true);
    let _ = replay_answer(
        &unavail_host,
        &mut state3,
        404,
        &json!({ "error": "missing" }),
    );
    assert!(
        state3
            .sync
            .as_ref()
            .unwrap()
            .rejected_reconcile_targets
            .is_empty(),
        "unavailable backfill must not poison rejected_reconcile_targets"
    );
    assert_eq!(selected_root(&unavail_host, &state3), None);
}
