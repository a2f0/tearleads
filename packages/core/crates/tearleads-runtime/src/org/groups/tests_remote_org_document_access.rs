//! End-to-end `WasmSyncRuntime` stepped-read integration tests for
//! `remoteContainerMutation` (`operation: "readDocumentAccess"`).

use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_proto::engine::v1 as pb;

use super::folder_access::{
    assert_aborts_on_org_pause, assert_aborts_on_session_change,
    assert_preparation_retries_and_renews_token, assert_read_requires_live_sync,
    assert_unavailable_and_http_refusal,
};
use super::*;
use crate::containers::tests_remote_purge_fixtures::sign_document_in;
use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;
use crate::test_host::{
    deliver_http_json_proto, find_proto_http, last_remote_workflow_result,
    parse_workflow_data_json, read_document_access_proto,
};

const DOC_ID: &str = "99999999-9999-4999-8999-999999999999";

fn signed_document_for(shared: &Shared) -> Value {
    let alice = live_actor(&shared.groups.fx.alice, ORG_ID);
    let mut rng = HostRng::new(&shared.groups.host);
    let root =
        build_container_fixture_impl(&mut rng, ORG_ID, CONTAINER_ID, None, None, &alice, None);
    sign_document_in(&mut rng, ORG_ID, DOC_ID, (CONTAINER_ID, &root), &[], &alice)
}

fn seed_doc_link(shared: &Shared) {
    let mut storage = HostStoragePort::new(&shared.groups.host);
    replace_document_container_links(
        &mut storage,
        DOC_ID,
        &[CONTAINER_ID],
        "2026-06-01T00:00:00.000Z",
    )
    .unwrap();
}

impl Shared {
    fn ask_document(&mut self) -> pb::SyncStatus {
        let Groups { host, state, .. } = &mut self.groups;
        read_document_access_proto(host, state, DOC_ID)
    }

    fn read_document(
        &mut self,
        doc_response: &Value,
        attachments_response: &Value,
    ) -> pb::SyncStatus {
        let mut next = self.ask_document();
        for _ in 0..14 {
            next = self.groups.serve_policies_proto(&self.server, next).0;
            if next.active_http_request_ids.is_empty() {
                return next;
            }
            let (id, _, url, _) = find_proto_http(&next).unwrap();
            let Groups { host, state, .. } = &mut self.groups;
            let body = if url.ends_with("/documents/writer-projections/query") {
                doc_response
            } else if url.ends_with(&format!("/documents/{DOC_ID}/attachments")) {
                attachments_response
            } else {
                panic!("unexpected URL during readDocumentAccess: {url}");
            };
            next = deliver_http_json_proto(host, state, id, 200, body);
        }
        panic!("readDocumentAccess did not terminate: {next:?}");
    }
}

#[test]
fn verified_document_access_is_shown_through_runtime() {
    let mut shared = Shared::new();
    let doc = signed_document_for(&shared);
    let settled = shared.read_document(&doc, &json!({ "attachments": [] }));
    let read = last_remote_workflow_result(&settled);
    assert!(read.ok, "{read:?}");
    assert_eq!(read.operation, "readDocumentAccess");
    let data = parse_workflow_data_json(read);
    assert_eq!(data["status"], "read");
    assert_eq!(data["contentKeyEpoch"], 1);
    assert_eq!(data["activeAttachmentBindings"], json!([]));
    assert_eq!(
        data["authorizingContainerPaths"].as_array().unwrap()[0]["containerId"],
        CONTAINER_ID
    );
    assert_eq!(shared.incidents(), []);
}

#[test]
fn a_tampered_document_projection_is_refused_and_recorded() {
    let mut shared = Shared::new();
    let mut doc = signed_document_for(&shared);
    let doc_hash = doc["results"][0]["projection"]["documentManifest"]
        .as_str()
        .unwrap()
        .to_owned();
    doc["bundles"][&doc_hash]["state"]["linkedContainerIds"] = json!(["ctr-tampered"]);
    let settled = shared.read_document(&doc, &json!({ "attachments": [] }));
    let read = last_remote_workflow_result(&settled);
    assert!(!read.ok, "{read:?}");
    assert_eq!(read.data_json, None, "{read:?}");
    assert_eq!(
        shared.incidents(),
        [("document.sync".to_owned(), Some(DOC_ID.to_owned()))],
        "{read:?}"
    );
}

#[test]
fn a_document_that_the_server_does_not_hand_out_is_told_from_a_failure() {
    let mut shared = Shared::new();
    assert_unavailable_and_http_refusal(
        &mut shared,
        Shared::ask_document,
        "documentId",
        DOC_ID,
        "document_unavailable",
    );
}

#[test]
fn a_document_that_the_server_still_prepares_is_asked_for_again() {
    let mut shared = Shared::new();
    let _ = assert_preparation_retries_and_renews_token(&mut shared, Shared::ask_document);
}

#[test]
fn a_document_read_never_answers_another_users_session_and_stops_on_pause() {
    let mut shared = Shared::new();
    seed_doc_link(&shared);
    let doc = signed_document_for(&shared);
    let asked = shared.ask_document();
    assert_aborts_on_session_change(&mut shared, &asked, &doc);

    // Verify mid-flight org pause aborts with org_sync_paused.
    let mut shared = Shared::new();
    seed_doc_link(&shared);
    let doc = signed_document_for(&shared);
    let asked = shared.ask_document();
    assert_aborts_on_org_pause(&mut shared, &asked, &doc);
}

#[test]
fn a_document_read_needs_live_sync() {
    assert_read_requires_live_sync(&crate::test_host::read_access_req(true, DOC_ID));
}
