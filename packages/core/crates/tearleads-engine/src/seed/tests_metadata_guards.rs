#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};

use crate::admin::http::AdminHttpClient;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::derive_document_link_set_manifest_from_state;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::{SyncError, hex_lower};
use crate::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::calendar_resolve::seed_tracker_row;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, seed_system_container_id,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::roster::{
    GroupMetadataKey, MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext,
    decrypt_group_metadata, encrypt_group_metadata,
};
use super::runner::{
    SeedContinuityLocalInput, SeedContinuityOnlineInput, seed_continuity_local,
    seed_continuity_online,
};
use super::spec::MemoryAssetSource;
use super::tests_idempotency::child_projection_from_create;
use super::tests_online_resume::{
    build_mini_online_source, doc_create_ack, handle_attachment_upload_http,
    handle_document_sync_ack,
};

pub(super) struct UnusedRegistrar;

impl MemberRegistrar for UnusedRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        unreachable!("roster not enabled in metadata guard test")
    }
}

pub(super) type UnusedAdminClient<'a> =
    AdminHttpClient<'a, DynamicMockHttp<fn(&HttpRequest) -> HttpResponse>, FixedClock>;
pub(super) type NoRoster<'a> = Option<(
    &'a mut UnusedAdminClient<'a>,
    &'a mut UnusedRegistrar,
    &'a mut RosterProvisioningContext<'a>,
)>;

#[test]
fn group_metadata_decrypts_ts_golden_vector_and_rejects_bad_scopes_or_names() {
    // Generated live via `packages/crypto/src/organization/groupMetadata.ts::encryptGroupMetadata`.
    const TS_GOLDEN_PAYLOAD: &str = "eyJmb3JtYXQiOiJncm91cC1tZXRhZGF0YS12MSIsIm9yZ2FuaXphdGlvbklkIjoib3JnLWdvbGRlbi0xIiwiZ3JvdXBJZCI6IjExMTExMTExLTIyMjItNDMzMy04NDQ0LTU1NTU1NTU1NTU1NSIsImNvbnRhaW5lcklkIjoiY3RyLXJvb3QtMSIsImNvbnRhaW5lcktleUVwb2NoSWQiOiJlcG9jaC0xIiwiaXYiOiJ4UzZIK0x0QVZacXJzTzlqIiwiY2lwaGVydGV4dCI6Iml6UnRCVGNMbENPdmRRWmc0c0I0S2ZqenhmQVgrZEQ4bG4xVFV2Rk9GSlZKS1E9PSJ9";

    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(101);
    let key_bytes = [0x42_u8; 32];
    let key = GroupMetadataKey {
        organization_id: "org-golden-1",
        container_id: "ctr-root-1",
        container_key_epoch_id: "epoch-1",
        key_material: &key_bytes,
    };
    let group_id = "11111111-2222-4333-8444-555555555555";

    assert_eq!(
        decrypt_group_metadata(&crypto, &key, group_id, TS_GOLDEN_PAYLOAD).unwrap(),
        "Medical"
    );

    let enc = encrypt_group_metadata(&crypto, &mut rng, &key, group_id, "  Family Care  ").unwrap();
    assert!(!enc.contains("Family"));
    assert_eq!(
        decrypt_group_metadata(&crypto, &key, group_id, &enc).unwrap(),
        "Family Care"
    );

    // Wrong group ID, wrong key material, and forbidden names are rejected.
    assert!(decrypt_group_metadata(&crypto, &key, "other-group", &enc).is_err());
    let wrong_bytes = [0x99_u8; 32];
    let wrong_key = GroupMetadataKey {
        key_material: &wrong_bytes,
        ..key
    };
    assert!(decrypt_group_metadata(&crypto, &wrong_key, group_id, &enc).is_err());

    for bad_name in [
        "",
        "   ",
        "Line\nBreak",
        "Zero\u{200B}Width",
        "Bidi\u{202E}X",
    ] {
        assert!(
            matches!(
                encrypt_group_metadata(&crypto, &mut rng, &key, group_id, bad_name),
                Err(SeedError::InvalidSpec(_))
            ),
            "expected forbidden group name {bad_name:?} to fail"
        );
    }
}

struct MetaGuardServer {
    projections: BTreeMap<String, Value>,
    doc_projections: BTreeMap<String, Value>,
    fail_first_meta_sync: bool,
    synced_meta_docs: Vec<String>,
    doc_proj_queries: usize,
}

pub(super) fn build_meta_doc_projection(meta_req: &Value, child_proj: &Value) -> (String, Value) {
    let ev = &meta_req["event"];
    let body = &meta_req["body"];
    let doc_id = ev["objectId"].as_str().unwrap().to_owned();
    let ev_hash = hex_lower(&keying_domain_hash(
        KeyingHashDomain::AccessEvent,
        &parse_canonical_json(&serde_json::to_string(ev).unwrap()).unwrap(),
    ));
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": ev["organizationId"],
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": ev_hash,
        "linkedContainerIds": [body["containerId"]],
    }))
    .unwrap();
    let doc_manifest = json!({
        "event": { "body": body, "event": ev, "eventHash": ev_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let leaf = child_proj["path"].as_array().unwrap().last().unwrap();
    let targets = json!([{
        "containerId": child_proj["containerId"],
        "containerManifestHash": leaf["manifestHash"],
        "containerKeyEpochId": leaf["state"]["containerKeyEpochId"],
        "containerKeyEpoch": 1,
    }]);
    let target_hash = compute_document_content_key_target_hash(&targets).unwrap();
    let mut bundle = meta_req["contentKeyBundle"].clone();
    bundle["documentId"] = json!(doc_id);
    let proj = json!({
        "documentId": doc_id,
        "documentManifest": doc_manifest,
        "authorizingContainerPaths": [child_proj],
        "linkedContainerPublicPaths": [],
        "contentKeyBundle": bundle,
        "documentKekTargets": {
            "linkSetManifestHash": derived.manifest_hash,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        },
    });
    (doc_id, proj)
}

fn handle_meta_guard_http(req: &HttpRequest, srv: &RefCell<MetaGuardServer>) -> HttpResponse {
    let mut st = srv.borrow_mut();
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        return encode_container_query_response(&[st.projections.get(cid).unwrap()]);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        st.doc_proj_queries += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        return encode_document_query_response(st.doc_projections.get(did).unwrap());
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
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
        if st.fail_first_meta_sync {
            st.fail_first_meta_sync = false;
            return status_resp(
                503,
                &json!({ "code": "temporary", "error": "transient metadata sync failure" }),
            );
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        assert_eq!(body["outgoingUpdates"].as_array().unwrap().len(), 1);
        let doc_id = req
            .url
            .split("/documents/")
            .nth(1)
            .unwrap()
            .strip_suffix("/sync")
            .unwrap();
        st.synced_meta_docs.push(doc_id.to_owned());
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    handle_attachment_upload_http(req)
}

fn assert_committed_contacts_and_shared_folder(
    db: &mut impl tearleads_client::ports::StoragePort,
    contacts_container_id: &str,
) {
    let contacts = get_container(db, contacts_container_id).unwrap().unwrap();
    assert_eq!(
        contacts.display_name.as_deref(),
        Some(CONTACTS_CONTAINER_NAME)
    );
    assert_eq!(contacts.icon.as_deref(), Some(CONTACTS_CONTAINER_ICON));
    assert!(
        list_child_containers(db, "ctr-root")
            .unwrap()
            .iter()
            .any(|c| c.display_name.as_deref() == Some("SharedDocs"))
    );
}

#[test]
fn online_seeding_retries_failed_metadata_push_commits_names_and_rejects_db_mixing() {
    let dir = TempTestDir::new("seed-online-meta-guards");
    let mut db = open_chacha_db(&dir, "meta.db", 107);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(109);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let srv = RefCell::new(MetaGuardServer {
        projections: BTreeMap::from([("ctr-root".to_owned(), root.writer_projection.clone())]),
        doc_projections: BTreeMap::new(),
        fail_first_meta_sync: true,
        synced_meta_docs: Vec::new(),
        doc_proj_queries: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_meta_guard_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("user-alice".to_owned(), alice.target.clone())]);
    let empty_groups = StringMap::new();
    let signers = signer_keys_for(&[&alice]);
    let mut run_pass = |db: &mut dyn tearleads_client::ports::StoragePort,
                        blobs: &mut MemoryBlobStore| {
        seed_continuity_online(
            db,
            blobs,
            &mut sync_client,
            &crypto,
            &mut rng,
            &clock,
            &mut source,
            &mut held,
            SeedContinuityOnlineInput {
                organization_id: "org-1",
                root_id: "ctr-root",
                root_projection: root.writer_projection.clone(),
                signing_private_key: &[41_u8; 32],
                epoch1_user_encryption_secret_key: Some(&[42_u8; 32]),
                reference_date: Some("2026-04-01"),
                mutation_ctx: make_ctx(
                    &alice,
                    &caller_keys,
                    &user_targets,
                    &empty_groups,
                    &signers,
                ),
                container_projections: BTreeMap::new(),
                known_keks: StringMap::new(),
                existing_grants: Vec::new(),
            },
            NoRoster::None,
        )
    };

    // Run 1 creates Contacts container, queues its metadata update, then fails /sync with 503.
    let err1 = run_pass(&mut db, &mut blobs).unwrap_err();
    assert!(matches!(
        err1,
        SeedError::Sync(SyncError::HttpStatus { status: 503, .. })
    ));
    let contacts_id = seed_system_container_id(&[41_u8; 32], "ctr-root", "contacts").unwrap();
    assert!(
        get_container(&mut db, &contacts_id)
            .unwrap()
            .unwrap()
            .display_name
            .is_none()
    );
    assert_eq!(
        list_queued_history_updates(&mut db, "container-metadata", &contacts_id)
            .unwrap()
            .len(),
        1
    );

    // Run 2 retries Contacts metadata push via verified DocumentWriterProjection and finishes.
    let report = run_pass(&mut db, &mut blobs).unwrap();
    assert_eq!(srv.borrow().doc_proj_queries, 1);
    assert_eq!(srv.borrow().synced_meta_docs.len(), 2);
    assert_committed_contacts_and_shared_folder(&mut db, &report.contacts_container_id);

    // Run 3 makes zero metadata projection queries or /sync calls once names are committed.
    let _ = run_pass(&mut db, &mut blobs).unwrap();
    assert_eq!(srv.borrow().doc_proj_queries, 1);
    assert_eq!(srv.borrow().synced_meta_docs.len(), 2);
    drop(run_pass);
    assert_local_online_db_mixing_rejected(
        &dir,
        &mut rng,
        &clock,
        &mut source,
        &alice,
        &root.writer_projection,
    );
}

#[allow(clippy::too_many_arguments)]
fn assert_local_online_db_mixing_rejected(
    dir: &TempTestDir,
    rng: &mut TestRng,
    clock: &FixedClock,
    source: &mut MemoryAssetSource,
    alice: &UserActor,
    root_projection: &Value,
) {
    let crypto = PureRustBulkCrypto;
    let mut mixed_db = open_chacha_db(dir, "mixed.db", 111);
    let mut mixed_blobs = MemoryBlobStore::new();
    seed_container(&mut mixed_db, "ctr-root", "org-1", None, true);
    let _ = seed_continuity_local(
        &mut mixed_db,
        &mut mixed_blobs,
        clock,
        source,
        &SeedContinuityLocalInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            writer_user_id: "user-alice",
            signing_private_key: &[41_u8; 32],
            epoch1_user_encryption_secret_key: None,
            reference_date: Some("2026-04-01"),
            apply_member_additions: false,
        },
    )
    .unwrap();
    // Use an offline mock that panics on any HTTP call to prove the upfront
    // `metadata_document_id.is_none()` guard fires BEFORE any network query.
    let mut no_http = DynamicMockHttp::new(|req: &HttpRequest| -> HttpResponse {
        panic!(
            "local/online DB mixing must fail before any HTTP call, got {}",
            req.url
        )
    });
    let mut no_http_client = authed_mock_client(&mut no_http, clock);
    let mut mixed_held = HeldProjectionCitations::default();
    let caller_keys = alice.caller_keys();
    let mut user_targets = StringMap::new();
    user_targets.insert("user-alice".to_owned(), alice.target.clone());
    let empty_groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    let err = seed_continuity_online(
        &mut mixed_db,
        &mut mixed_blobs,
        &mut no_http_client,
        &crypto,
        rng,
        clock,
        source,
        &mut mixed_held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: root_projection.clone(),
            signing_private_key: &[41_u8; 32],
            epoch1_user_encryption_secret_key: Some(&[42_u8; 32]),
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: BTreeMap::new(),
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
    .unwrap_err();
    assert!(
        matches!(&err, SeedError::InvalidSpec(msg) if msg.contains("metadata_document_id")),
        "expected local/online DB mixing guard, got {err:?}"
    );
}

#[test]
fn tracker_row_trims_whitespace_and_ordered_json_matches_js_large_floats() {
    for raw in ["  2026-04-01T08:30:00Z  ", " 2026-04-01T08:30:00+02:00 "] {
        let mut row = OrderedFields::new();
        row.insert("measuredAt".to_owned(), raw.to_owned());
        let normalized = seed_tracker_row(&row).unwrap();
        assert_eq!(normalized.get("measuredAt"), Some("2026-04-01T08:30:00"));
    }
    assert_eq!(
        OrderedJson::Float(1.1e20).to_json_string(),
        "110000000000000000000"
    );
    assert_eq!(OrderedJson::Float(1e21).to_json_string(), "1e+21");
    assert_eq!(
        OrderedJson::Float(9_007_199_254_740_992.0).to_json_string(),
        "9007199254740992"
    );
}

#[test]
fn group_metadata_encrypt_rejects_empty_scope_fields() {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(113);
    let key_bytes = [0x11_u8; 32];
    let bad_key = GroupMetadataKey {
        organization_id: "",
        container_id: "ctr-root",
        container_key_epoch_id: "ep-1",
        key_material: &key_bytes,
    };
    assert!(matches!(
        encrypt_group_metadata(&crypto, &mut rng, &bad_key, "grp-1", "Medical"),
        Err(SeedError::InvalidSpec(_))
    ));
}
