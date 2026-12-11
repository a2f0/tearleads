#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, RngPort};
use tearleads_client::repos::containers::get_container;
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
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, seed_folder_id};
use super::roster::{MemberRegistrar, RegisteredSeedMember};
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::tests_idempotency::child_projection_from_create;
use super::tests_metadata_guards::{NoRoster, build_meta_doc_projection};
use super::tests_online_resume::{
    doc_create_ack, handle_attachment_upload_http, handle_document_sync_ack, pack_online_source,
};

struct RecoveryServer {
    projections: BTreeMap<String, Value>,
    doc_projections: BTreeMap<String, Value>,
    stored_sync_updates: BTreeMap<String, Vec<Value>>,
    force_409_containers: bool,
    sync_writes: usize,
    sync_pulls: usize,
}

fn handle_recovery_sync(req: &HttpRequest, st: &mut RecoveryServer) -> HttpResponse {
    let doc_id = req
        .url
        .split("/documents/")
        .nth(1)
        .unwrap()
        .strip_suffix("/sync")
        .unwrap()
        .to_owned();
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    let outgoing = body["outgoingUpdates"].as_array().unwrap();
    if outgoing.is_empty() {
        st.sync_pulls += 1;
        let updates = st
            .stored_sync_updates
            .get(&doc_id)
            .cloned()
            .unwrap_or_default();
        let count = updates.len();
        let through_id = updates
            .last()
            .and_then(|u| u.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        return status_resp(
            200,
            &json!({
                "documentId": doc_id,
                "commitLsn": "0/16B3749",
                "commitLsnMode": "tracked",
                "acceptedOutgoingUpdateIds": [],
                "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false,
                    "nextCursor": Value::Null,
                    "throughUpdateCount": count,
                    "throughUpdateId": through_id,
                },
                "updates": updates,
            }),
        );
    }
    st.sync_writes += 1;
    let stored_entry = st.stored_sync_updates.entry(doc_id.clone()).or_default();
    for u in outgoing {
        stored_entry.push(json!({
            "id": u["id"],
            "documentId": doc_id,
            "accessEpoch": 1,
            "authorFingerprint": u["writeHeader"]["writerKeyFingerprint"],
            "dependencyVersionVector": u["dependencyVersionVector"],
            "partialStartVersionVector": u["partialStartVersionVector"],
            "partialEndVersionVector": u["partialEndVersionVector"],
            "plaintextHash": u["plaintextHash"],
            "encryptedData": u["encryptedData"],
            "writeHeader": u["writeHeader"],
            "createdAt": "2026-04-01T00:00:00.000Z",
        }));
    }
    handle_document_sync_ack(req)
}

fn handle_recovery_http(req: &HttpRequest, srv: &RefCell<RecoveryServer>) -> HttpResponse {
    let mut st = srv.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        return encode_container_query_response(&[st.projections.get(cid).unwrap()]);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        return encode_document_query_response(st.doc_projections.get(did).unwrap());
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let cid = ctr_req["event"]["objectId"].as_str().unwrap().to_owned();
        if st.force_409_containers && st.projections.contains_key(&cid) {
            return status_resp(
                409,
                &json!({ "code": "conflict", "error": "container already exists" }),
            );
        }
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let parent_proj = st.projections.get(&parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        let (meta_id, meta_proj) =
            build_meta_doc_projection(&body["metadataDocument"], &child_proj);
        st.projections.insert(cid, child_proj);
        st.doc_projections.insert(meta_id, meta_proj);
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_recovery_sync(req, &mut st);
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    handle_attachment_upload_http(req)
}

fn folder_only_source(folder_name: &str) -> super::spec::MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "folders": [{ "name": folder_name }]
    })
    .to_string();
    pack_online_source(seed_json)
}

#[test]
fn fresh_db_409_recovers_remote_metadata_without_overwriting_and_persists_locally() {
    let dir = TempTestDir::new("seed-online-409-meta-recovery");
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(131);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);

    let srv = RefCell::new(RecoveryServer {
        projections: BTreeMap::from([("ctr-root".to_owned(), root.writer_projection.clone())]),
        doc_projections: BTreeMap::new(),
        stored_sync_updates: BTreeMap::new(),
        force_409_containers: false,
        sync_writes: 0,
        sync_pulls: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_recovery_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let caller_keys = alice.caller_keys();
    let user_targets = BTreeMap::from([("user-alice".to_owned(), alice.target.clone())]);
    let empty_groups = BTreeMap::new();
    let signers = signer_keys_for(&[&alice]);
    let signing_key = [51_u8; 32];
    let mut src1 = folder_only_source("SharedDocs");
    let mut run_online = |db: &mut dyn tearleads_client::ports::StoragePort,
                          blobs: &mut MemoryBlobStore| {
        seed_continuity_online(
            db,
            blobs,
            &mut sync_client,
            &crypto,
            &mut rng,
            &clock,
            &mut src1,
            &mut held,
            SeedContinuityOnlineInput {
                organization_id: "org-1",
                root_id: "ctr-root",
                root_projection: root.writer_projection.clone(),
                signing_private_key: &signing_key,
                epoch1_user_encryption_secret_key: None,
                reference_date: Some("2026-04-01"),
                mutation_ctx: make_ctx(
                    &alice,
                    &caller_keys,
                    &user_targets,
                    &empty_groups,
                    &signers,
                ),
                container_projections: BTreeMap::new(),
                known_keks: BTreeMap::new(),
                existing_grants: Vec::new(),
            },
            NoRoster::None,
        )
        .unwrap()
    };

    // Device 1 creates Contacts + SharedDocs and commits their metadata updates to the server.
    let mut db1 = open_chacha_db(&dir, "dev1.db", 133);
    let mut blobs1 = MemoryBlobStore::new();
    seed_container(&mut db1, "ctr-root", "org-1", None, true);
    let r1 = run_online(&mut db1, &mut blobs1);
    assert_eq!(srv.borrow().sync_writes, 2);

    // Device 2 starts with a fresh DB and hits 409 on both Contacts and SharedDocs.
    // It must pull & verify remote metadata, persist local containers rows, and make ZERO writes.
    srv.borrow_mut().force_409_containers = true;
    srv.borrow_mut().sync_writes = 0;
    srv.borrow_mut().sync_pulls = 0;
    let mut db2 = open_chacha_db(&dir, "dev2.db", 137);
    let mut blobs2 = MemoryBlobStore::new();
    seed_container(&mut db2, "ctr-root", "org-1", None, true);

    let r2 = run_online(&mut db2, &mut blobs2);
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
    let _ = run_online(&mut db2, &mut blobs2);
    assert_eq!(srv.borrow().sync_pulls, 2);
    assert_eq!(srv.borrow().sync_writes, 0);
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
            encapsulation_public_key: actor.target.public_key,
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
    let envs = wrap_principal_secret_for_members(rng, &sk, std::slice::from_ref(owner_enc_target))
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
