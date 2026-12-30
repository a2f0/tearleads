#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{get_document, get_document_projection};
use tearleads_client::repos::history::{get_history_checkpoint, list_history_tail_updates};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;

use crate::admin::policy_mutations::wrap_principal_secret_for_members;
use crate::admin::policy_types::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, PrincipalHeadRef,
    PrincipalProjectionEntry,
};
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::hex_lower;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, SYNC_REFUSALS_NAMESPACE,
    derive_seed_local_id, derive_stable_document_id, seed_folder_id, seed_local_id,
};
use super::document_builder::{
    SeedDocumentBuildInput, build_seeded_document_create_plan, build_seeded_loro_document,
};
use super::documents::SeedDocument;
use super::ordered_json::OrderedFields;
use super::refusals::{SeedSyncRefusalsRemoteInput, seed_sync_refusals_owner_remote};
use super::roster::{MemberRegistrar, RegisteredSeedMember};
use super::spec::{MemoryAssetSource, load_continuity_assets};
use super::tests_doc_recovery::{
    DocRecoveryServer, handle_doc_recovery_http, push_served_updates, run_recovery_online,
};
use super::tests_metadata_guards::build_meta_doc_projection;
use super::tests_online_resume::pack_online_source;
use super::tests_refusals::seed_owner_trash_container;

fn folder_only_source(folder_name: &str) -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "folders": [{ "name": folder_name }]
    })
    .to_string();
    pack_online_source(seed_json)
}

#[test]
fn fresh_db_409_recovers_remote_metadata_without_overwriting_and_persists_locally() {
    let dir = TempTestDir::new("seed-online-409-meta-recovery");
    let mut rng = TestRng(131);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let srv = RefCell::new(DocRecoveryServer {
        projections: BTreeMap::from([("ctr-root".to_owned(), root.writer_projection.clone())]),
        doc_projections: BTreeMap::new(),
        stored_updates: BTreeMap::new(),
        force_409_existing: false,
        fail_first_stage: false,
        doc_posts: 0,
        sync_writes: 0,
        sync_pulls: 0,
        blob_stages: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_doc_recovery_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let signing_key = [51_u8; 32];
    let mut src = folder_only_source("SharedDocs");

    // Device 1 creates Contacts + SharedDocs and commits their metadata updates to the server.
    let mut db1 = open_chacha_db(&dir, "dev1.db", 133);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let r1 = run_recovery_online(
        &mut db1,
        &mut blobs1,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut src,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(srv.borrow().sync_writes, 2);

    // Device 2 starts with a fresh DB and hits 409 on both Contacts and SharedDocs.
    srv.borrow_mut().force_409_existing = true;
    srv.borrow_mut().sync_writes = 0;
    srv.borrow_mut().sync_pulls = 0;
    let mut db2 = open_chacha_db(&dir, "dev2.db", 137);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let r2 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut src,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r2.folders_existing, 1);
    assert_eq!(srv.borrow().sync_pulls, 2);
    assert_eq!(srv.borrow().sync_writes, 0);
    let folder_id = seed_folder_id(&signing_key, "ctr-root", "SharedDocs").unwrap();
    assert_eq!(
        get_container(&mut db2, &folder_id)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some("SharedDocs")
    );
    let contacts = get_container(&mut db2, &r1.contacts_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        contacts.display_name.as_deref(),
        Some(CONTACTS_CONTAINER_NAME)
    );
    assert_eq!(contacts.icon.as_deref(), Some(CONTACTS_CONTAINER_ICON));

    // Device 2 rerun performs ZERO pulls and ZERO writes because rows are now persisted locally.
    let _ = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut src,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(srv.borrow().sync_pulls, 2);
    assert_eq!(srv.borrow().sync_writes, 0);
}

fn preload_tampered_file_server(
    rng: &mut TestRng,
    alice: &UserActor,
    root_proj: &Value,
    signing_key: &[u8; 32],
    file_local: &str,
) -> DocRecoveryServer {
    let crypto = PureRustBulkCrypto;
    let file_doc_id = derive_stable_document_id(file_local);
    let mut tampered_fields = OrderedFields::new();
    tampered_fields.insert("title".to_owned(), "Tampered Receipt".to_owned());
    let tampered_spec = SeedDocument {
        id: None,
        key: "file/0".to_owned(),
        kind: "pdf".to_owned(),
        text: None,
        fields: Some(tampered_fields),
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    };
    let tampered_built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id: file_local,
        document: &tampered_spec,
        attachments: &[],
        seed_tag: None,
        signing_private_key: signing_key,
        writer_user_id: &alice.author.signer_user_id,
        timestamp_iso: "2026-04-01T00:00:00.000Z",
        runtime_peer_seed: None,
        strict_validation: true,
    })
    .unwrap();
    let tampered_plan = build_seeded_document_create_plan(
        &crypto,
        rng,
        root_proj,
        &file_doc_id,
        &tampered_built,
        &alice.author,
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();
    let (stored_id, tampered_proj) = build_meta_doc_projection(&tampered_plan.request, root_proj);
    let mut stored_updates = BTreeMap::new();
    push_served_updates(
        &mut stored_updates,
        &stored_id,
        tampered_plan.request["initialSync"]["outgoingUpdates"]
            .as_array()
            .unwrap(),
    );
    DocRecoveryServer {
        projections: BTreeMap::from([("ctr-root".to_owned(), root_proj.clone())]),
        doc_projections: BTreeMap::from([(stored_id, tampered_proj)]),
        stored_updates,
        force_409_existing: true,
        fail_first_stage: false,
        doc_posts: 0,
        sync_writes: 0,
        sync_pulls: 0,
        blob_stages: 0,
    }
}

#[test]
fn online_409_rejects_tampered_remote_doc_and_rolls_back_history() {
    let dir = TempTestDir::new("seed-online-409-tampered");
    let mut db = open_chacha_db(&dir, "tampered.db", 161);
    let mut blobs = MemoryBlobStore::new();
    let mut rng = TestRng(163);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);
    let signing_key = [63_u8; 32];

    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Expected Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }]
    })
    .to_string();
    let mut source = pack_online_source(seed_json);
    let assets = load_continuity_assets(&mut source).unwrap();
    let file_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "file/0").unwrap();
    let srv = RefCell::new(preload_tampered_file_server(
        &mut rng,
        &alice,
        &root.writer_projection,
        &signing_key,
        &file_local,
    ));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_doc_recovery_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let err = run_recovery_online(
        &mut db,
        &mut blobs,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap_err();
    assert!(matches!(err, SeedError::VerificationFailed(_)));
    assert_eq!(srv.borrow().blob_stages, 0);
    assert!(
        get_document(&mut db, "documents", &file_local)
            .unwrap()
            .is_none()
    );
    assert!(
        get_history_checkpoint(&mut db, "documents", &file_local)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_history_tail_updates(&mut db, "documents", &file_local)
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn remote_refusal_note_409_recovers_verified_notes_on_fresh_db() {
    let dir = TempTestDir::new("seed-refusal-409-recovery");
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(171);
    let clock = FixedClock(1_775_001_600_000);
    let owner = UserActor::new(&mut rng, "org-owner", "user-owner", "dev-owner");
    let root = make_root_plan(&mut rng, "org-owner", "ctr-root", &owner);
    let trash = make_root_plan(&mut rng, "org-owner", "ctr-trash", &owner);
    let signing_key = [67_u8; 32];

    let srv = RefCell::new(DocRecoveryServer {
        projections: BTreeMap::from([
            ("ctr-root".to_owned(), root.writer_projection.clone()),
            ("ctr-trash".to_owned(), trash.writer_projection.clone()),
        ]),
        doc_projections: BTreeMap::new(),
        stored_updates: BTreeMap::new(),
        force_409_existing: false,
        fail_first_stage: false,
        doc_posts: 0,
        sync_writes: 0,
        sync_pulls: 0,
        blob_stages: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_doc_recovery_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let owner_keys = owner.caller_keys();
    let owner_targets = StringMap::from([("user-owner".to_owned(), owner.target.clone())]);
    let empty_groups = StringMap::new();
    let owner_signers = signer_keys_for(&[&owner]);
    let mut run_owner = |db: &mut dyn StoragePort| {
        seed_sync_refusals_owner_remote(
            db,
            &mut client,
            &crypto,
            &mut rng,
            &mut held,
            SeedSyncRefusalsRemoteInput {
                organization_id: "org-owner",
                root_id: "ctr-root",
                root_projection: root.writer_projection.clone(),
                trash_projection: trash.writer_projection.clone(),
                signing_private_key: &signing_key,
                guide_text: None,
                mutation_ctx: make_ctx(
                    &owner,
                    &owner_keys,
                    &owner_targets,
                    &empty_groups,
                    &owner_signers,
                ),
                known_keks: StringMap::new(),
            },
        )
        .unwrap()
    };

    let mut db1 = open_chacha_db(&dir, "owner1.db", 173);
    seed_owner_trash_container(&mut db1);
    let first = run_owner(&mut db1);

    srv.borrow_mut().force_409_existing = true;
    let mut db2 = open_chacha_db(&dir, "owner2.db", 175);
    seed_owner_trash_container(&mut db2);
    let recovered = run_owner(&mut db2);
    assert_eq!(recovered, first);

    let guide_local =
        derive_seed_local_id(&signing_key, SYNC_REFUSALS_NAMESPACE, "ctr-root/note/guide").unwrap();
    assert!(
        get_history_checkpoint(&mut db2, "documents", &guide_local)
            .unwrap()
            .is_some()
    );
    assert!(
        get_document_projection(&mut db2, &guide_local)
            .unwrap()
            .is_some()
    );
}

pub(super) struct FakeRegistrar {
    pub(super) rng: TestRng,
    pub(super) calls: Vec<String>,
}

impl MemberRegistrar for FakeRegistrar {
    fn register_member(&mut self, recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        let idx = self.calls.len() + 1;
        self.calls.push(recovery_key.to_owned());
        let actor = UserActor::new(
            &mut self.rng,
            &format!("org-member-{idx}"),
            &format!("user-member-{idx}"),
            &format!("dev-member-{idx}"),
        );
        Ok(RegisteredSeedMember {
            created: true,
            user_id: actor.author.signer_user_id,
            organization_id: actor.author.organization_id,
            device_id: actor.author.signer_device_id,
            signing_public_key: actor.author.signer_public_key,
            encapsulation_public_key: actor.target.public_key.clone(),
            user_encryption_public_key: actor.target.public_key,
            user_device_state_hash: actor.target.user_device_state_hash,
            user_key_epoch: u64::from(actor.target.user_key_epoch),
        })
    }
}

pub(super) fn make_policy_snapshot(
    rng: &mut TestRng,
    principal_type: &str,
    principal_id: &str,
    payload_json: &str,
    owner_proj: &PrincipalProjectionEntry,
    owner_enc_target: &MemberEncryptionTarget,
) -> CurrentPrincipalPolicySnapshot {
    let mut seed = [0_u8; 64];
    rng.fill_bytes(&mut seed).unwrap();
    let (pk, sk) = ml_kem1024_keygen(&seed).unwrap();
    let envs = wrap_principal_secret_for_members(
        rng,
        &sk,
        std::slice::from_ref(owner_proj),
        std::slice::from_ref(owner_enc_target),
        &RecipientCheckpoints::none(),
    )
    .unwrap();
    CurrentPrincipalPolicySnapshot {
        head: PrincipalHeadRef {
            principal_type: principal_type.to_owned(),
            principal_id: principal_id.to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: hex_lower(&sha256_bytes(format!("{principal_id}-v1").as_bytes())),
            key_fingerprint: hex_lower(&sha256_bytes(&pk)),
        },
        encapsulation_public_key: encode_canonical_base64(&pk),
        payload_ciphertext: encode_canonical_base64(payload_json.as_bytes()),
        projection: vec![owner_proj.clone()],
        grants: Vec::new(),
        member_envelopes: envs,
    }
}
