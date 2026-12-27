//! Local-SQLite pinned descendant recitation test split out of `wave8b_more_tests`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpResponse};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::verified_manifests::{
    VerifiedAccessManifestBundle, write_verified_manifest_bundles,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client, status_resp};
use crate::test_support::{FixedClock, TestRng};

use super::SyncError;
use super::document_sync_types::WriterKeyIdentity;
use super::mutations::{ContainerMutationContext, recite_held_pinned_descendants};
use super::projections_citations::{
    complete_served_access_manifest_bundle, compute_access_manifest_bundle_digest,
};
use super::recite_test_fixtures::recite_ack_for;
use super::step_machine_attach_security_tests::SEC_ENV;
use super::step_machine_repair_fixture::{TestActor, build_stale_ancestor_doc_fixture};

const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const UID: &str = "44444444-5555-4666-8777-888888888888";
const DID: &str = "55555555-6666-4777-8888-999999999999";
const DOC_ID: &str = "33333333-4444-4555-8666-777777777777";

fn seed_wave8b_recite_tree() -> (
    TestActor,
    TestRng,
    NativeSqliteConnection,
    StringMap<Value>,
    super::WriterKeyMap,
) {
    let actor = TestActor::new(96, ORG_ID, UID, DID);
    let mut rng = TestRng(0x96);
    let (_, leaf_batch, _) =
        build_stale_ancestor_doc_fixture(&mut rng, &actor, ORG_ID, DOC_ID, false);
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();

    let path_hashes = leaf_batch["results"][0]["projection"]["path"]
        .as_array()
        .unwrap();
    let bundles_obj = leaf_batch["bundles"].as_object().unwrap();
    let mut prev_cid: Option<String> = None;
    let mut manifest_rows = Vec::new();
    let mut full_by_cid = StringMap::new();
    for h_val in path_hashes {
        let mh = h_val.as_str().unwrap().to_owned();
        let bundle = &bundles_obj[&mh];
        let cid = bundle["manifest"]["objectId"].as_str().unwrap().to_owned();
        let _ = full_by_cid.insert(
            cid.clone(),
            complete_served_access_manifest_bundle(bundle).unwrap(),
        );
        let epoch = bundle["manifest"]["epoch"].as_i64().unwrap();
        upsert_container(
            &mut db,
            &ContainerRecord {
                id: cid.clone(),
                organization_id: ORG_ID.to_owned(),
                parent_id: prev_cid.clone(),
                metadata_document_id: Some(format!("meta-{cid}")),
                system_slot: None,
                display_name: None,
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: prev_cid.is_none(),
                local_created_at: SEC_ENV.now_iso.to_owned(),
                local_updated_at: SEC_ENV.now_iso.to_owned(),
                server_created_at: Some(SEC_ENV.now_iso.to_owned()),
                server_updated_at: Some(SEC_ENV.now_iso.to_owned()),
            },
        )
        .unwrap();
        let _ = advance_access_manifest_checkpoint(
            &mut db,
            &AccessManifestCheckpoint {
                object_kind: "container".to_owned(),
                organization_id: ORG_ID.to_owned(),
                object_id: cid.clone(),
                epoch,
                manifest_hash: mh.clone(),
                updated_at: SEC_ENV.now_iso.to_owned(),
            },
        )
        .unwrap();
        let digest = compute_access_manifest_bundle_digest(bundle).unwrap();
        manifest_rows.push(VerifiedAccessManifestBundle {
            manifest_hash: mh,
            organization_id: ORG_ID.to_owned(),
            object_kind: "container".to_owned(),
            object_id: cid.clone(),
            epoch,
            bundle_json: serde_json::to_string(bundle).unwrap(),
            bundle_digest: digest,
            verified_at: SEC_ENV.now_iso.to_owned(),
        });
        prev_cid = Some(cid);
    }
    write_verified_manifest_bundles(&mut db, &manifest_rows, SEC_ENV.now_iso).unwrap();
    let mut signers = super::WriterKeyMap::new();
    let _ = signers.insert(
        WriterKeyIdentity::new(UID, DID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    );
    (actor, rng, db, full_by_cid, signers)
}

fn run_wave8b_recite<F: FnMut(&tearleads_client::ports::HttpRequest) -> HttpResponse>(
    actor: &TestActor,
    rng: &mut TestRng,
    db: &mut NativeSqliteConnection,
    signers: &super::WriterKeyMap,
    http: &mut DynamicMockHttp<F>,
) -> Result<Vec<String>, SyncError> {
    let clock = FixedClock(1_775_044_800_000);
    let mut client = authed_mock_client(http, &clock);
    let (user_targets, group_policies) = (StringMap::new(), StringMap::new());
    let ctx = ContainerMutationContext {
        author: &actor.author,
        caller_keys: &actor.caller_keys,
        user_targets: &user_targets,
        user_chain_histories: None,
        group_policies: &group_policies,
        unread_groups: None,
        signer_public_keys: signers,
        now_iso: SEC_ENV.now_iso,
    };
    recite_held_pinned_descendants(db, &mut client, rng, ORG_ID, &["ctr-root".to_owned()], &ctx)
}

#[test]
fn recite_held_pinned_descendants_recites_from_local_sqlite_without_projection_fetch() {
    let (actor, mut rng, mut db, full_by_cid, signers) = seed_wave8b_recite_tree();
    let mut http = DynamicMockHttp::new(|req| {
        assert!(
            !req.url.contains("writer-projections"),
            "recite_held_pinned_descendants must NOT fetch writer projections: {}",
            req.url
        );
        assert!(req.url.ends_with("/recite"), "unexpected URL {}", req.url);
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = req
            .url
            .split("/containers/")
            .nth(1)
            .unwrap()
            .trim_end_matches("/recite");
        let prev_b = full_by_cid.get(cid).unwrap();
        let resp = recite_ack_for(&body, prev_b, SEC_ENV.now_iso, false);
        HttpResponse {
            status: 200,
            headers: vec![HttpHeader {
                name: "content-type".to_owned(),
                value: "application/json".to_owned(),
            }],
            body: serde_json::to_vec(&resp).unwrap(),
        }
    });
    let recited = run_wave8b_recite(&actor, &mut rng, &mut db, &signers, &mut http).unwrap();
    assert!(!recited.is_empty(), "expected pinned descendants to recite");
    assert!(recited.contains(&"ctr-mid".to_owned()));
    assert!(recited.contains(&"ctr-leaf-direct".to_owned()));
}

#[test]
fn recite_held_pinned_descendants_stops_pass_on_402_408_429() {
    for (status, code) in [
        (402, "payment_required"),
        (408, "request_timeout"),
        (429, "rate_limited"),
    ] {
        let (actor, mut rng, mut db, _, signers) = seed_wave8b_recite_tree();
        let mut http = DynamicMockHttp::new(|req| {
            assert!(
                req.url.ends_with("/containers/ctr-mid/recite"),
                "status {status} must stop before later descendants: {}",
                req.url
            );
            status_resp(status, &json!({ "error": "stop", "code": code }))
        });
        let err = run_wave8b_recite(&actor, &mut rng, &mut db, &signers, &mut http).unwrap_err();
        let expected_err = match &err {
            SyncError::HttpStatus(h) => h.status == status,
            #[cfg(feature = "billing")]
            SyncError::PaymentRequired(_) => status == 402,
            _ => false,
        };
        assert!(expected_err, "expected HTTP {status}, got {err:?}");
        assert_eq!(
            http.requests.len(),
            1,
            "must not send follow-up recite on {status}"
        );
    }
}
