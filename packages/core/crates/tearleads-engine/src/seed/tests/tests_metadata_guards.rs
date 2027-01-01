#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{get_container, list_child_containers};
use tearleads_client::repos::history::list_queued_history_updates;

use crate::admin::http::AdminHttpClient;
use crate::sync::SyncError;
use crate::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_document_query_response;
use crate::sync::tests::sync_container_test_helpers::build_doc_link_set_manifest_bundle;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, authed_mock_client, status_resp,
};
use crate::test_support::FixedClock;

use super::SeedError;
use super::calendar_resolve::seed_tracker_row;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, seed_system_container_id,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext};
use super::runner::{SeedContinuityLocalInput, seed_continuity_local};
use super::spec::MemoryAssetSource;
use super::tests_online_helpers::{
    OnlineSeedFixture, extract_doc_id_from_url, handle_container_query_http,
    handle_create_container_with_meta_http, run_online_seed_pass,
};
use super::tests_online_resume::{
    build_mini_online_source, doc_create_ack, handle_attachment_upload_http,
    handle_document_sync_ack,
};
use super::tests_v9_helpers::v9_owner_local_input;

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

struct MetaGuardServer {
    projections: BTreeMap<String, Value>,
    doc_projections: BTreeMap<String, Value>,
    fail_first_meta_sync: bool,
    synced_meta_docs: Vec<String>,
    doc_proj_queries: usize,
}

pub(super) fn build_meta_doc_projection(meta_req: &Value, child_proj: &Value) -> (String, Value) {
    let doc_id = meta_req["event"]["objectId"].as_str().unwrap().to_owned();
    let (_, manifest_hash, doc_manifest) = build_doc_link_set_manifest_bundle(meta_req);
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
            "linkSetManifestHash": manifest_hash,
            "documentKeyTargetHash": target_hash,
            "targets": targets,
        },
    });
    (doc_id, proj)
}

fn handle_meta_guard_http(req: &HttpRequest, srv: &RefCell<MetaGuardServer>) -> HttpResponse {
    let mut guard = srv.borrow_mut();
    let st = &mut *guard;
    if req.url.ends_with("/containers/writer-projections/query") {
        return handle_container_query_http(req, &st.projections);
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        st.doc_proj_queries += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        return encode_document_query_response(st.doc_projections.get(did).unwrap());
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        return handle_create_container_with_meta_http(
            req,
            &mut st.projections,
            Some(&mut st.doc_projections),
            None,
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
        let doc_id = extract_doc_id_from_url(&req.url, "/sync");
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
    let mut fx = OnlineSeedFixture::new("seed-online-meta-guards", 109, [41_u8; 32]);
    let (mut db, mut blobs) = fx.env.open_seeded_db("meta.db", 107);
    let srv = RefCell::new(MetaGuardServer {
        projections: BTreeMap::from([(
            "ctr-root".to_owned(),
            fx.env.root.writer_projection.clone(),
        )]),
        doc_projections: BTreeMap::new(),
        fail_first_meta_sync: true,
        synced_meta_docs: Vec::new(),
        doc_proj_queries: 0,
    });
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_meta_guard_http(req, &srv));
    let mut sync_client = authed_mock_client(&mut http, &fx.env.clock);
    let (mut source, mut held) = (
        build_mini_online_source(),
        HeldProjectionCitations::default(),
    );
    let mut run = fx
        .env
        .run(&mut sync_client, &mut fx.rng, &mut source, &mut held);

    // Run 1 creates Contacts container, queues its metadata update, then fails /sync with 503.
    let err1 = run_online_seed_pass(&mut db, &mut blobs, &mut run, BTreeMap::new()).unwrap_err();
    assert!(matches!(
        err1,
        SeedError::Sync(SyncError::HttpStatus(http)) if http.status == 503
    ));
    let contacts_id =
        seed_system_container_id(&fx.env.signing_key, "ctr-root", "contacts").unwrap();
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
    let report = run_online_seed_pass(&mut db, &mut blobs, &mut run, BTreeMap::new()).unwrap();
    assert_eq!(srv.borrow().doc_proj_queries, 1);
    assert_eq!(srv.borrow().synced_meta_docs.len(), 2);
    assert_committed_contacts_and_shared_folder(&mut db, &report.contacts_container_id);

    // Run 3 makes zero metadata projection queries or /sync calls once names are committed.
    let _ = run_online_seed_pass(&mut db, &mut blobs, &mut run, BTreeMap::new()).unwrap();
    assert_eq!(srv.borrow().doc_proj_queries, 1);
    assert_eq!(srv.borrow().synced_meta_docs.len(), 2);
    assert_local_online_db_mixing_rejected(&mut fx, &mut source);
}

fn assert_local_online_db_mixing_rejected(
    fx: &mut OnlineSeedFixture,
    source: &mut MemoryAssetSource,
) {
    let (mut mixed_db, mut mixed_blobs) = fx.env.open_seeded_db("mixed.db", 111);
    let _ = seed_continuity_local(
        &mut mixed_db,
        &mut mixed_blobs,
        &fx.env.clock,
        source,
        &SeedContinuityLocalInput {
            root_id: "ctr-root",
            writer_user_id: "user-alice",
            ..v9_owner_local_input(&fx.env.signing_key, None)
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
    let mut no_http_client = authed_mock_client(&mut no_http, &fx.env.clock);
    let mut mixed_held = HeldProjectionCitations::default();
    let mut run = fx
        .env
        .run(&mut no_http_client, &mut fx.rng, source, &mut mixed_held);
    let err = run_online_seed_pass(&mut mixed_db, &mut mixed_blobs, &mut run, BTreeMap::new())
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
