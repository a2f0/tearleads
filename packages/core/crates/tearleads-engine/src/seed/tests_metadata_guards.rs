#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{get_container, list_child_containers};

use crate::admin::http::AdminHttpClient;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::calendar_resolve::seed_tracker_row;
use super::deterministic::{CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, seed_digest_bytes};
use super::ordered_json::OrderedFields;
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
    doc_create_ack, handle_attachment_upload_http, handle_document_sync_ack,
};

pub(super) fn build_mini_online_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 8,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }
        ],
        "notes": [{ "text": "Welcome Note" }],
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }],
        "groups": [{ "name": "Family", "members": ["rosa"] }],
        "folders": [{
            "name": "SharedDocs",
            "grants": [{ "group": "Family", "access": "write" }],
            "notes": [{ "text": "Shared folder note" }]
        }]
    })
    .to_string();
    pack_online_source(seed_json)
}

pub(super) fn pack_online_source(seed_json: String) -> MemoryAssetSource {
    let pdf = b"%PDF-1.7-SEED-RECEIPT".to_vec();
    let expectations = r#"{"schemaVersion":1}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_bytes(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_bytes(expectations.as_bytes()) },
            { "path": "tearleads/receipt.pdf", "bytes": pdf.len(), "sha256": seed_digest_bytes(&pdf) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/receipt.pdf", pdf);
    src
}

struct UnusedRegistrar;

impl MemberRegistrar for UnusedRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        unreachable!("roster not enabled in metadata guard test")
    }
}

type UnusedAdminClient<'a> =
    AdminHttpClient<'a, DynamicMockHttp<fn(&HttpRequest) -> HttpResponse>, FixedClock>;
type NoRoster<'a> = Option<(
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

fn handle_meta_guard_http(
    req: &HttpRequest,
    projections: &RefCell<BTreeMap<String, Value>>,
    synced_meta_docs: &RefCell<Vec<String>>,
) -> HttpResponse {
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        let projs = projections.borrow();
        return encode_container_query_response(&[projs.get(cid).unwrap()]);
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
        let parent_proj = projections.borrow().get(&parent_id).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        projections.borrow_mut().insert(cid, child_proj);
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        let doc_id = req
            .url
            .split("/documents/")
            .nth(1)
            .unwrap()
            .strip_suffix("/sync")
            .unwrap();
        synced_meta_docs.borrow_mut().push(doc_id.to_owned());
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    handle_attachment_upload_http(req)
}

#[test]
fn online_seeding_commits_folder_and_contacts_metadata_and_rejects_local_db_mixing() {
    let dir = TempTestDir::new("seed-online-meta-guards");
    let mut db = open_chacha_db(&dir, "meta.db", 107);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(109);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), root.writer_projection.clone());
    let projections = RefCell::new(initial_projs);
    let synced_meta_docs: RefCell<Vec<String>> = RefCell::new(Vec::new());
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_meta_guard_http(req, &projections, &synced_meta_docs)
    });
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();
    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("user-alice".to_owned(), alice.target.clone());
    let empty_groups = BTreeMap::new();
    let signers = signer_keys_for(&[&alice]);

    let report = seed_continuity_online(
        &mut db,
        &mut blobs,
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
            epoch1_user_encryption_secret_key: None,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(&alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: BTreeMap::new(),
            known_keks: BTreeMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
    .unwrap();

    assert_eq!(synced_meta_docs.borrow().len(), 2);
    let contacts = get_container(&mut db, &report.contacts_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        contacts.display_name.as_deref(),
        Some(CONTACTS_CONTAINER_NAME)
    );
    assert_eq!(contacts.icon.as_deref(), Some(CONTACTS_CONTAINER_ICON));
    assert!(
        list_child_containers(&mut db, "ctr-root")
            .unwrap()
            .iter()
            .any(|c| c.display_name.as_deref() == Some("SharedDocs"))
    );
    assert_local_online_db_mixing_rejected(
        &dir,
        &mut sync_client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
    );
}

#[allow(clippy::too_many_arguments)]
fn assert_local_online_db_mixing_rejected<H: tearleads_client::ports::HttpPort>(
    dir: &TempTestDir,
    sync_client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    clock: &FixedClock,
    source: &mut MemoryAssetSource,
    held: &mut HeldProjectionCitations,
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
    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("user-alice".to_owned(), alice.target.clone());
    let empty_groups = BTreeMap::new();
    let signers = signer_keys_for(&[alice]);
    let err = seed_continuity_online(
        &mut mixed_db,
        &mut mixed_blobs,
        sync_client,
        &crypto,
        rng,
        clock,
        source,
        held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: root_projection.clone(),
            signing_private_key: &[41_u8; 32],
            epoch1_user_encryption_secret_key: None,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: BTreeMap::new(),
            known_keks: BTreeMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
    .unwrap_err();
    assert!(matches!(err, SeedError::InvalidSpec(_)));
}

#[test]
fn tracker_row_trims_wall_clock_whitespace() {
    let mut row = OrderedFields::new();
    row.insert("measuredAt".to_owned(), "  2026-04-01T08:30:00Z".to_owned());
    let normalized = seed_tracker_row(&row).unwrap();
    assert_eq!(normalized.get("measuredAt"), Some("2026-04-01T08:30:00"));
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
