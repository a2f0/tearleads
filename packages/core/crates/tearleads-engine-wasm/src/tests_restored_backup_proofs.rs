//! Offline verification of signed `personal_root_proofs` in restored backups
//! and clearing of false saved policies / `verified_session_roots` on restore.

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::{
    PersonalRootProof, get_personal_root_proof, record_superseded_container_binding,
    upsert_personal_root_proof,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_core::keying::base64::encode_canonical_base64;

use tearleads_proto::engine::v1::{GetOrganizationRootRequest, GetOrganizationRootResponse};

use super::{
    BOB, BOBS_ORG, BOBS_ROOT, BackupFile, CLUB, CLUB_ROOT, NOW, ORG_ID, ROOT_ID, SHARED, USER_ID,
    ask_root, build_container_fixture, device_with_root, empty_new_device, folders, hold_club,
    hold_root, root_without_a_session, sign_in, store_root_proof,
};
use crate::commands_session_root::get_organization_root_core;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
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

    // 1. Tampered ML-DSA-87 signature in event_json.
    assert_eq!(
        restore_and_ask(&|src| {
            let mut tampered = valid.clone();
            let mut ev: Value = serde_json::from_str(&tampered.event_json).unwrap();
            ev["signature"] = json!("AAAA");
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

    // 6. Proof signed by an enrolled device signer id (`device:<uuid>:<hash>`).
    let device_actor = LiveActor::new(
        77,
        ORG_ID,
        USER_ID,
        &format!(
            "device:11111111-1111-4111-8111-111111111111:{}",
            "a".repeat(64)
        ),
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

/// Making and restoring a backup wipes both false saved policies and false
/// `verified_session_roots` bindings (even when previously written locally).
#[test]
fn making_and_restoring_a_backup_clears_false_policies_and_false_roots() {
    let (host, _, actor) = device_with_root(Some(SHARED));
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

    BackupFile::of(&host).restore_onto(&host);
    let storage = &mut HostStoragePort::new(&host);
    assert_eq!(
        get_current_principal_policy_bundle(storage, "group", "grp-false").unwrap(),
        None,
        "false saved policy must be cleared on restore"
    );
    let remaining_roots = storage
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "verified_session_roots""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap()
        .rows;
    assert!(
        remaining_roots.is_empty(),
        "false verified_session_roots must be cleared on restore: {remaining_roots:?}"
    );
    // Genuine signed proof for ROOT_ID still identifies the personal root offline.
    assert_eq!(root_without_a_session(&host).as_deref(), Some(ROOT_ID));
    assert_eq!(ask_root(&host, CLUB, None).root_container_id, None);
}
