#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse};

use crate::admin::http::AdminHttpClient;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext};
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::tests_online::{
    build_mini_online_source, doc_create_ack, handle_attachment_upload_http,
};

struct UnusedRegistrar;

impl MemberRegistrar for UnusedRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        unreachable!("roster not enabled in partial-upload resume test")
    }
}

type UnusedAdminClient<'a> =
    AdminHttpClient<'a, DynamicMockHttp<fn(&HttpRequest) -> HttpResponse>, FixedClock>;
type NoRoster<'a> = Option<(
    &'a mut UnusedAdminClient<'a>,
    &'a mut UnusedRegistrar,
    &'a mut RosterProvisioningContext<'a>,
)>;

fn build_partial_failure_http<'a>(
    fail_first_stage: &'a RefCell<bool>,
    doc_posts: &'a RefCell<usize>,
) -> impl HttpPort + 'a {
    DynamicMockHttp::new(move |req: &HttpRequest| {
        if req.url.ends_with("/containers/with-metadata-document") {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let ctr_req = &body["container"];
            let parent_id = ctr_req["body"]["parentContainerId"].as_str();
            let sys_slot = body.get("systemSlot").and_then(Value::as_str);
            let ctr_ack = ack_from_mutation_request(ctr_req, None, None, parent_id, sys_slot);
            return status_resp(
                201,
                &json!({
                    "container": ctr_ack,
                    "metadataDocument": doc_create_ack(&body["metadataDocument"]),
                }),
            );
        }
        if req.url.ends_with("/documents") {
            *doc_posts.borrow_mut() += 1;
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            return status_resp(201, &doc_create_ack(&body));
        }
        if req.url.ends_with("/blobs/stages/multipart") && *fail_first_stage.borrow() {
            *fail_first_stage.borrow_mut() = false;
            return status_resp(
                503,
                &json!({ "code": "temporary", "error": "transient stage failure" }),
            );
        }
        handle_attachment_upload_http(req)
    })
}

#[test]
fn online_seeding_retries_vacant_attachments_after_partial_upload_failure() {
    let dir = TempTestDir::new("seed-online-resume-att");
    let mut db = open_chacha_db(&dir, "resume.db", 91);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(93);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let fail_first_stage = RefCell::new(true);
    let doc_posts = RefCell::new(0_usize);
    let mut http = build_partial_failure_http(&fail_first_stage, &doc_posts);
    let mut sync_client = authed_mock_client(&mut http, &clock);
    let caller_keys = alice.caller_keys();
    let mut user_targets = BTreeMap::new();
    user_targets.insert("user-alice".to_owned(), alice.target.clone());
    let empty_groups = BTreeMap::new();
    let signers = signer_keys_for(&[&alice]);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();
    let mut initial_projs = BTreeMap::new();
    initial_projs.insert("ctr-root".to_owned(), root.writer_projection.clone());

    let err = seed_continuity_online(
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
            signing_private_key: &[33_u8; 32],
            epoch1_user_encryption_secret_key: Some(&[34_u8; 32]),
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(&alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: initial_projs.clone(),
            known_keks: BTreeMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
    .unwrap_err();
    assert!(matches!(err, SeedError::Sync(_)));
    assert_eq!(*doc_posts.borrow(), 3);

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
            root_projection: root.writer_projection,
            signing_private_key: &[33_u8; 32],
            epoch1_user_encryption_secret_key: Some(&[34_u8; 32]),
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(&alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: initial_projs,
            known_keks: BTreeMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
    .unwrap();
    assert_eq!(report.documents_skipped_existing, 3);
    assert_eq!(report.documents_created, 1);
    assert_eq!(report.attachments_uploaded, 1);
    assert_eq!(*doc_posts.borrow(), 4);
}
