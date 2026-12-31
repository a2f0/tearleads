//! Offline verification and restore-merge behavior of signed
//! `personal_root_proofs` alongside shared-organization `verified_session_roots`.

use serde_json::{Value, json};
use tearleads_client::repos::containers::{
    PersonalRootProof, get_personal_root_proof, record_superseded_container_binding,
    upsert_personal_root_proof, upsert_verified_session_root,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use super::{
    BOB, BOBS_ORG, BOBS_ROOT, BackupFile, CLUB, CLUB_ROOT, NOW, ORG_ID, ROOT_ID, SHARED, ask_root,
    build_container_fixture, device_with_root, empty_new_device, folders, hold_club, hold_root,
    offline_local_root, root_without_a_session, selected_root, sign_in, start_authed_engine,
    store_root_proof, verified_root,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::NativeCallbackHost;

fn read_proof(host: &NativeCallbackHost) -> Option<PersonalRootProof> {
    get_personal_root_proof(&mut HostStoragePort::new(host), ORG_ID, ROOT_ID).unwrap()
}

fn restore_to_fresh_offline_root(src: &NativeCallbackHost, actor: &LiveActor) -> Option<String> {
    let fresh = empty_new_device();
    BackupFile::of(src).restore_onto(&fresh);
    offline_local_root(&fresh, actor)
}

/// A backup carrying the user's ML-DSA-87-signed root creation statement lets a
/// brand-new offline device verify its own personal root before its first sign-in.
#[test]
fn a_new_device_verifies_its_personal_root_offline_from_a_signed_backup_proof() {
    let (honest, _, actor) = device_with_root(None);
    sign_in(&honest, &actor);
    assert!(
        read_proof(&honest).is_some(),
        "verify_organization_root must persist the root-signed creation proof"
    );

    let fresh = empty_new_device();
    BackupFile::of(&honest).restore_onto(&fresh);
    let bob = LiveActor::new(78, BOBS_ORG, BOB, "device-bob");

    assert_eq!(offline_local_root(&fresh, &actor).as_deref(), Some(ROOT_ID));
    assert_eq!(
        offline_local_root(&fresh, &bob),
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

    let restore_and_ask = |mutate: &dyn Fn(&NativeCallbackHost)| -> Option<String> {
        let (src, _, _) = device_with_root(Some(ROOT_ID));
        mutate(&src);
        restore_to_fresh_offline_root(&src, &actor)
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
    assert_eq!(offline_local_root(&clean, &actor).as_deref(), Some(ROOT_ID));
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
        read_proof(&host),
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
        read_proof(&host),
        Some(valid),
        "tampered file proof must not overwrite a device's own SelfPin-verified proof"
    );
}
