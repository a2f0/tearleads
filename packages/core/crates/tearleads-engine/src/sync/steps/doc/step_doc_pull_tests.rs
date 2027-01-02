//! What each way to read a document asks the server for, and what follows when older folder
//! keys cannot be read.
#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::documents::upsert_document;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::{DrainPullPagesStep, PullPhase};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::sync::SyncError;
use crate::sync::document_sync_wire::{DocumentPullFrontier, parse_document_sync_response};
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::step_http::SyncStepProgress;
use crate::sync::steps::doc::step_doc_fixtures::{
    adopt_seed, empty_db, held_document, lane_in, with_step_deps,
};
use crate::sync::steps::doc::step_doc_pull_dek::DekRecoveryState;
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;
use crate::sync::trust::device_keys::EpochSecretMap;
use crate::test_support::SyncPage;

const KIND: &str = "documents";

/// A document that names no folder whose keys could open it.
fn projection(document_id: &str) -> Value {
    json!({
        "documentId": document_id,
        "organizationId": "org-1",
        "documentManifest": { "manifestHash": "m-1" },
        "contentKeyBundle": {
            "contentKeyEpoch": 1,
            "contentKeyCommitment": "c".repeat(64),
            "linkSetManifestHash": "m-1",
            "targetHash": "t-1",
            "targets": [],
        },
    })
}

fn read_of_doc_1() -> DrainPullPagesStep {
    DrainPullPagesStep::pull_all(KIND, "loc-1", "doc-1", projection("doc-1"))
}

fn first_request(
    step: &mut DrainPullPagesStep,
    lane: &mut DefaultSyncLaneExecutor,
    db: &mut NativeSqliteConnection,
) -> Result<HttpRequest, SyncError> {
    with_step_deps(lane, db, |deps| {
        match step.step(deps, None, &mut StringSet::new())? {
            SyncStepProgress::NeedHttp(request) => Ok(request),
            SyncStepProgress::Done(done) => panic!("nothing was asked: {done}"),
        }
    })
}

fn json_of(request: &HttpRequest) -> Value {
    serde_json::from_slice(&request.body).unwrap()
}

#[test]
fn a_recovery_asks_from_before_the_changes_that_were_refused() {
    let (mut db, mut lane) = (empty_db(), lane_in("org-1", KIND));
    let doc = create_document_with_peer_id(7).unwrap();
    doc.get_text("text").insert(0, "Milk").unwrap();
    doc.commit();
    let before = encode_version_vector(&doc);
    doc.get_text("text").insert(4, " and eggs").unwrap();
    doc.commit();
    adopt_seed(&mut db, KIND, ("loc-1", "doc-1"), &doc);

    for (mut step, asked_from) in [
        (read_of_doc_1(), encode_version_vector(&doc)),
        (read_of_doc_1().recovering(vec![before.clone()]), before),
    ] {
        let request = first_request(&mut step, &mut lane, &mut db).unwrap();
        assert_eq!(json_of(&request)["localVersionVector"], json!(asked_from));
    }
}

#[test]
fn a_batch_asks_for_the_other_documents_too() {
    let (mut db, mut lane) = (empty_db(), lane_in("org-1", KIND));
    for (local_id, document_id) in [("loc-1", "doc-1"), ("loc-2", "doc-2")] {
        let _ = upsert_document(&mut db, &held_document(KIND, local_id, document_id)).unwrap();
    }
    lane.insert_prefetched_doc_projection("doc-2".to_owned(), projection("doc-2"));

    let alone = first_request(&mut read_of_doc_1(), &mut lane, &mut db).unwrap();
    assert!(alone.url.ends_with("/documents/doc-1/sync"));

    let others = vec![(KIND.to_owned(), "loc-2".to_owned(), "doc-2".to_owned())];
    let mut step = read_of_doc_1().with_batch(others);
    let together = first_request(&mut step, &mut lane, &mut db).unwrap();
    assert!(together.url.ends_with("/documents/pulls/query"));
    let items = json_of(&together)["items"].clone();
    assert_eq!(items[0]["documentId"], "doc-1");
    assert_eq!(items[1]["documentId"], "doc-2");
}

#[test]
fn a_read_asks_for_the_version_of_the_server_only_when_told_to() {
    let (mut db, mut lane) = (empty_db(), lane_in("org-1", KIND));
    for (mut step, asked) in [
        (read_of_doc_1(), Value::Null),
        (read_of_doc_1().with_committed_frontier(), json!(true)),
    ] {
        let request = first_request(&mut step, &mut lane, &mut db).unwrap();
        assert_eq!(json_of(&request)["includeCommittedFrontier"], asked);
    }
}

fn frontier() -> DocumentPullFrontier {
    DocumentPullFrontier {
        document_id: "doc-1".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "m-1".to_owned(),
        expected_target_hash: "t-1".to_owned(),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    }
}

/// A read that goes on from the answer to a push. That is its first page.
fn read_after_push() -> DrainPullPagesStep {
    let response = parse_document_sync_response(&SyncPage::of("doc-1").json(), "doc-1", 1).unwrap();
    read_of_doc_1().after_response(frontier(), Some("upd-9".to_owned()), response)
}

#[test]
fn the_answer_to_a_push_is_the_first_page_and_keeps_the_place_that_was_sent() {
    let PullPhase::PreparePage(page) = read_after_push().phase else {
        panic!("the page is there already");
    };
    assert!(page.is_first_page);
    assert_eq!(page.page_count, 0);
    assert_eq!(page.sent_cursor.as_deref(), Some("upd-9"));
}

/// A read at the point where the older keys of the document's folders are needed. They cannot
/// be read.
fn read_without_folder_keys(current_dek: Option<[u8; 32]>) -> DrainPullPagesStep {
    let mut step = read_after_push();
    let PullPhase::PreparePage(page) = step.phase else {
        panic!("the page is there already");
    };
    step.phase = PullPhase::HydrateKeks {
        state: Box::new(DekRecoveryState {
            page: *page,
            current_epoch: 1,
            current_comm: "c".repeat(64),
            current_dek: current_dek.map(Zeroizing::new),
            by_epoch: EpochSecretMap::new(),
            hydrated_kek_logs: false,
            kek_log_err: None,
        }),
        sub: Box::new(HydrateContainerKeksStep::new(
            projection("doc-1"),
            true,
            true,
        )),
    };
    step
}

#[test]
fn without_the_current_key_the_folder_key_failure_is_the_answer() {
    let (mut db, mut lane) = (empty_db(), lane_in("org-1", KIND));
    let refusal = first_request(&mut read_without_folder_keys(None), &mut lane, &mut db);
    let refusal = refusal.unwrap_err().to_string();
    assert!(refusal.contains("authorizingContainerPaths"), "{refusal}");
}

/// The document's own log may still open the older updates. Should that fail too, the first
/// failure is told along with it.
#[test]
fn with_the_current_key_the_log_of_the_document_is_read_anyway() {
    let (mut db, mut lane) = (empty_db(), lane_in("org-1", KIND));
    let mut step = read_without_folder_keys(Some([7; 32]));
    let request = first_request(&mut step, &mut lane, &mut db).unwrap();
    assert!(request.url.contains("/documents/doc-1/dek-log"));
    let PullPhase::FetchDekLog { state, .. } = step.phase else {
        panic!("the log is awaited");
    };
    assert!(state.hydrated_kek_logs);
    assert!(state.kek_log_err.is_some());
}
