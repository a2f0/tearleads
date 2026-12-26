//! Same-executor and backup/restore cross-organization identity isolation tests
//! (`#4060` line 224).

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::{
    get_effective_user_identity_pin, get_org_observed_identity_pin,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use super::*;
use crate::backup::prepared_file::PreparedFile;
use crate::sync::executor_trust::fetch_and_verify_container_projection;
use crate::sync::held_people_fixtures::{Person, shared_by};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_projection_checkpoints::accept_container_projection;
use crate::sync::step_recipient_refresh_fixtures::CLOCK;
use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client, signer_keys_for};

const ORG_EVIL: &str = "org-evil";
const EVIL_FOLDER: &str = "ctr-evil";

fn alice_in_org(alice: &UserActor, org_id: &str) -> UserActor {
    let mut author = alice.author.clone();
    author.organization_id = org_id.to_owned();
    UserActor {
        author,
        target: alice.target.clone(),
        kem_sk: alice.kem_sk.clone(),
    }
}

fn accept_genesis(here: &mut Here, alice: &UserActor, folder: &Value) {
    let (signers, none) = (signer_keys_for(&[alice]), StringMap::new());
    accept_container_projection(
        &mut here.org.storage,
        folder,
        &alice.author,
        &signers,
        &none,
        SIGNED_AT,
    )
    .unwrap();
}

fn read_folder_as(
    here: &mut Here,
    container_id: &str,
    folder: &Value,
    person: &Person,
) -> Result<Value, SyncError> {
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        person
            .introduce(request)
            .unwrap_or_else(|| encode_container_query_response(&[folder]))
    });
    fetch_and_verify_container_projection(
        &mut here.lane,
        &mut here.org.storage,
        &mut authed_mock_client(&mut http, &CLOCK),
        &mut HeldProjectionCitations::default(),
        container_id,
        SIGNED_AT,
    )
}

fn link_pin_of(person: &Person) -> TrustedUserIdentityPin {
    TrustedUserIdentityPin {
        identity_trust_domain: ORIGIN.to_owned(),
        user_id: person.id().to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&person.who.root_sign_pk),
        signing_key_fingerprint: hex_lower(&sha256_bytes(&person.who.root_sign_pk)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&person.who.root_rec_pk),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&person.who.root_rec_pk)),
        provenance: IdentityPinProvenance::Link,
        first_seen_at: SIGNED_AT.to_owned(),
    }
}

fn org_pin_fp(here: &mut Here, org_id: &str, user_id: &str) -> Option<String> {
    get_org_observed_identity_pin(&mut here.org.storage, ORIGIN, org_id, user_id)
        .unwrap()
        .map(|p| p.signing_key_fingerprint)
}

fn verify_rekey_in_org(
    here: &mut Here,
    alice: &UserActor,
    folder_id: &str,
    person: &Person,
) -> Value {
    let shared = shared_by(alice, folder_id, &person.actor);
    accept_genesis(here, alice, &shared);
    let rekeyed = rekeyed_by(&person.actor, &shared, [alice, &person.actor]);
    read_folder_as(here, folder_id, &rekeyed, person).unwrap();
    rekeyed
}

/// In ONE live `DefaultSyncLaneExecutor` session:
/// 1. Reading a shared folder in `ORG_EVIL` pins Fake Dana only in `ORG_EVIL` and
///    registers Fake Dana's signers only under `exec.org_user_trust[ORG_EVIL]`.
/// 2. A dishonest server trying to forge a folder update in `ORG` signed by Fake Dana's
///    key (while Fake Dana IS live in `ORG_EVIL`) MUST be refused.
/// 3. Honest folder updates and key repairs in `ORG` with Real Dana SUCCEED in the same
///    live executor without Fake Dana ever getting a folder key.
/// 4. Upgrading Real Dana to a global `Link` pin purges both SQLite org-observed pins
///    and live `ORG_EVIL` signers, immediately refusing subsequent `ORG_EVIL` updates
///    signed by Fake Dana.
#[test]
fn same_live_executor_isolates_org_evil_and_org_good_and_blocks_cross_org_forgery() {
    let [real_dana_good, fake_dana_good] = two_danas(ORG);
    let [_, fake_dana_evil] = two_danas(ORG_EVIL);
    let dana_id = real_dana_good.id().to_owned();

    let mut here = Here::new();
    let alice_evil = alice_in_org(&here.alice, ORG_EVIL);

    // 1. Alice verifies a rekey by Fake Dana in ORG_EVIL.
    let evil_rekeyed = verify_rekey_in_org(&mut here, &alice_evil, EVIL_FOLDER, &fake_dana_evil);
    let good_shared = here.folder_shared_with(&real_dana_good.actor);
    here.has_verified(&good_shared);
    assert_eq!(
        org_pin_fp(&mut here, ORG_EVIL, &dana_id),
        Some(root_key_of(&fake_dana_evil.who))
    );
    assert!(
        get_trusted_user_identity_pin(&mut here.org.storage, ORIGIN, &dana_id)
            .unwrap()
            .is_none(),
        "org-evil observed pin must stay out of global trusted_user_identity_pins"
    );
    assert!(
        here.lane
            .signers_for_org(Some(ORG_EVIL))
            .iter()
            .any(|(id, _)| id.writer_user_id == dana_id)
    );
    assert!(
        !here
            .lane
            .signers_for_org(Some(ORG))
            .iter()
            .any(|(id, _)| id.writer_user_id == dana_id),
        "ORG_EVIL signers must never leak into ORG"
    );

    // 2. Attack: dishonest server tries to rekey ORG's folder with Fake Dana's key
    //    while Fake Dana is live in ORG_EVIL on the SAME executor.
    let good_forged = rekeyed_by(
        &fake_dana_good.actor,
        &good_shared,
        [&here.alice, &fake_dana_good.actor],
    );
    let forged_err = read_folder_as(&mut here, "ctr-folder", &good_forged, &fake_dana_good);
    assert_refused(
        "cross-org forgery",
        forged_err.map(drop),
        KeyingVerificationCode::HashMismatch,
    );
    assert_eq!(org_pin_fp(&mut here, ORG, &dana_id), None);

    // 3. Honest work in ORG succeeds in the SAME live executor and wraps only to Real Dana.
    let good_rekeyed = rekeyed_by(
        &real_dana_good.actor,
        &good_shared,
        [&here.alice, &real_dana_good.actor],
    );
    read_folder_as(&mut here, "ctr-folder", &good_rekeyed, &real_dana_good).unwrap();
    assert_eq!(
        org_pin_fp(&mut here, ORG, &dana_id),
        Some(root_key_of(&real_dana_good.who))
    );
    assert_eq!(
        org_pin_fp(&mut here, ORG_EVIL, &dana_id),
        Some(root_key_of(&fake_dana_evil.who))
    );

    assert_ne!(real_dana_good.who.hash1, fake_dana_evil.who.hash1);
    let needs_key = shared_with(&real_dana_good.who, &here.alice).needs_key;
    let repaired = here.repair(&needs_key, |req| real_dana_good.introduce(req), stop);
    assert_eq!(repaired.writes.len(), 1, "{:?}", repaired.result);
    assert_eq!(opened(&repaired.writes, &real_dana_good.who.ep1_secret), 1);
    let rekey_json = repaired.writes[0].body.as_ref().unwrap().to_string();
    assert!(rekey_json.contains(&real_dana_good.who.hash1));
    assert!(!rekey_json.contains(&fake_dana_evil.who.hash1));

    // 4. Checked identity link purges both SQLite org-observed rows and live org-evil trust
    //    (including any aliased user id that bound Real Dana's root key in ORG_EVIL).
    let link = link_pin_of(&real_dana_good);
    here.lane
        .register_org_trusted_signer_key(
            ORG_EVIL,
            crate::sync::document_sync_wire::WriterKeyIdentity {
                writer_user_id: "impostor-alias".to_owned(),
                writer_device_id: "root".to_owned(),
                writer_key_fingerprint: link.signing_key_fingerprint.clone(),
            },
            real_dana_good.who.root_sign_pk.clone(),
        )
        .unwrap();
    upsert_trusted_user_identity_pin(&mut here.org.storage, &link).unwrap();
    here.lane
        .clear_superseded_observed_user(&dana_id, &link.signing_key_fingerprint);
    assert_eq!(org_pin_fp(&mut here, ORG_EVIL, &dana_id), None);
    assert_eq!(org_pin_fp(&mut here, ORG, &dana_id), None);
    assert!(
        !here
            .lane
            .signers_for_org(Some(ORG_EVIL))
            .iter()
            .any(|(id, _)| id.writer_user_id == dana_id || id.writer_user_id == "impostor-alias")
    );

    let evil_next = rekeyed_by(
        &fake_dana_evil.actor,
        &evil_rekeyed,
        [&alice_evil, &fake_dana_evil.actor],
    );
    let refused_after_link = read_folder_as(&mut here, EVIL_FOLDER, &evil_next, &fake_dana_evil);
    assert!(
        matches!(refused_after_link, Err(SyncError::Keying(_))),
        "fake dana in ORG_EVIL must be refused once Real Dana's Link pin exists: {refused_after_link:?}"
    );
}

/// End-to-end backup & restore:
/// - Distinct org-observed pins coexist across restore.
/// - Restoring an old backup containing `ORG_EVIL` Fake Dana onto a device with Real Dana's
///   global `Link` pin succeeds and drops the superseded `ORG_EVIL` row.
/// - Same-org pin disagreement and malicious global-`observed` backup rows are refused.
#[test]
fn backup_restore_isolates_org_observed_pins_and_honors_link_supersession() {
    let [real_dana, fake_dana_good] = two_danas(ORG);
    let [_, fake_dana_evil] = two_danas(ORG_EVIL);
    let dana_id = real_dana.id().to_owned();

    // Device A observed Fake Dana in ORG_EVIL.
    let mut device_a = Here::new();
    let alice_evil = alice_in_org(&device_a.alice, ORG_EVIL);
    let _ = verify_rekey_in_org(&mut device_a, &alice_evil, EVIL_FOLDER, &fake_dana_evil);
    let backup_with_evil = PreparedFile::of(&mut device_a.org.storage);

    // Device B observed Real Dana in ORG.
    let mut device_b = Here::new();
    let alice_good = alice_in_org(&device_b.alice, ORG);
    let _ = verify_rekey_in_org(&mut device_b, &alice_good, "ctr-folder", &real_dana);

    // 1. Distinct orgs coexist cleanly on restore.
    backup_with_evil
        .restore_onto(&mut device_b.org.storage)
        .unwrap();
    assert_eq!(
        get_effective_user_identity_pin(&mut device_b.org.storage, ORIGIN, Some(ORG), &dana_id)
            .unwrap()
            .map(|p| p.signing_key_fingerprint),
        Some(root_key_of(&real_dana.who))
    );
    assert_eq!(
        get_effective_user_identity_pin(
            &mut device_b.org.storage,
            ORIGIN,
            Some(ORG_EVIL),
            &dana_id
        )
        .unwrap()
        .map(|p| p.signing_key_fingerprint),
        Some(root_key_of(&fake_dana_evil.who))
    );

    // 2. Malicious backup carrying a global `observed` row for Fake Dana is refused
    //    when restoring onto a device with Real Dana in ORG.
    let mut malicious = Here::new();
    pin_fixture_root_identity(&mut malicious.org.storage, &fake_dana_good.who);
    let malicious_backup = PreparedFile::of(&mut malicious.org.storage);
    let err = malicious_backup
        .restore_onto(&mut device_b.org.storage)
        .unwrap_err();
    assert!(
        err.to_string()
            .contains("Backup conflicts with a trusted identity pin"),
        "{err}"
    );

    // 3. After Device B checks Real Dana's Link, restoring the old backup with ORG_EVIL
    //    succeeds and drops the stale ORG_EVIL row.
    upsert_trusted_user_identity_pin(&mut device_b.org.storage, &link_pin_of(&real_dana)).unwrap();
    backup_with_evil
        .restore_onto(&mut device_b.org.storage)
        .unwrap();
    assert!(
        get_org_observed_identity_pin(&mut device_b.org.storage, ORIGIN, ORG_EVIL, &dana_id)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_trusted_user_identity_pin(&mut device_b.org.storage, ORIGIN, &dana_id)
            .unwrap()
            .map(|p| (p.signing_key_fingerprint, p.provenance)),
        Some((root_key_of(&real_dana.who), IdentityPinProvenance::Link))
    );
}

/// Blocker regression: a dishonest server injecting `"documentManifest"` naming
/// `ORG_EVIL` onto an `ORG` container projection MUST NOT trick signer selection
/// or known-organization checks into verifying the `ORG` folder with `ORG_EVIL`'s
/// false signer.
#[test]
fn injected_document_manifest_on_container_cannot_select_evil_org_signers() {
    let [real_dana_good, fake_dana_good] = two_danas(ORG);
    let [_, fake_dana_evil] = two_danas(ORG_EVIL);
    let dana_id = real_dana_good.id().to_owned();

    let mut here = Here::new();
    let alice_evil = alice_in_org(&here.alice, ORG_EVIL);

    // Pin Fake Dana in ORG_EVIL so Fake Dana's signers live in exec.org_user_trust[ORG_EVIL].
    let _ = verify_rekey_in_org(&mut here, &alice_evil, EVIL_FOLDER, &fake_dana_evil);
    let good_shared = here.folder_shared_with(&real_dana_good.actor);
    here.has_verified(&good_shared);

    // Server forges an ORG container rekey signed by Fake Dana and injects a decoy
    // `documentManifest` pointing at ORG_EVIL to try to steer signer lookup to ORG_EVIL.
    let mut forged = rekeyed_by(
        &fake_dana_good.actor,
        &good_shared,
        [&here.alice, &fake_dana_good.actor],
    );
    forged.as_object_mut().unwrap().insert(
        "documentManifest".to_owned(),
        json!({
            "state": {
                "documentId": "doc-decoy",
                "organizationId": ORG_EVIL,
            }
        }),
    );

    assert_eq!(
        crate::sync::executor::container_projection_org_id(&forged),
        Some(ORG),
        "container_projection_org_id must ignore injected documentManifest"
    );

    let err = read_folder_as(&mut here, "ctr-folder", &forged, &fake_dana_good);
    assert_refused(
        "injected documentManifest cross-org forgery",
        err.map(drop),
        KeyingVerificationCode::HashMismatch,
    );
    assert_eq!(
        org_pin_fp(&mut here, ORG, &dana_id),
        None,
        "ORG must never pin Fake Dana via an injected documentManifest"
    );
}
