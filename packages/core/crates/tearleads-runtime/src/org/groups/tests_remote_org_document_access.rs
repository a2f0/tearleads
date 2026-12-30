//! End-to-end `WasmSyncRuntime` stepped-read integration tests for
//! `remoteContainerMutation` (`operation: "readDocumentAccess"`).

use tearleads_client::repos::documents::replace_document_container_links;

use super::folder_access::{
    assert_preparation_retries_and_renews_token, assert_read_requires_live_sync,
};
use super::*;
use crate::containers::tests_remote_purge_fixtures::sign_document_in;
use crate::documents::tests_child_projection_fixtures::build_container_fixture_impl;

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
    fn ask_document(&mut self) -> Value {
        let read = json!({ "operation": "readDocumentAccess", "documentId": DOC_ID });
        let Groups { host, state, .. } = &mut self.groups;
        call_ok(host, state, "remoteContainerMutation", &read)
    }

    fn read_document(&mut self, doc_response: &Value, attachments_response: &Value) -> Value {
        let mut next = self.ask_document();
        for _ in 0..14 {
            next = self.groups.serve_policies(&self.server, next).0;
            if next["activeHttpRequestIds"] == json!([]) {
                return next["lastWorkflowResult"].clone();
            }
            let (id, _, url, _) = first_http(&next);
            let Groups { host, state, .. } = &mut self.groups;
            let body = if url.ends_with("/documents/writer-projections/query") {
                doc_response
            } else if url.ends_with(&format!("/documents/{DOC_ID}/attachments")) {
                attachments_response
            } else {
                panic!("unexpected URL during readDocumentAccess: {url}");
            };
            next = deliver_json(host, state, id, 200, body);
        }
        panic!("readDocumentAccess did not terminate: {next}");
    }
}

#[test]
fn verified_document_access_is_shown_through_runtime() {
    let mut shared = Shared::new();
    let doc = signed_document_for(&shared);
    let read = shared.read_document(&doc, &json!({ "attachments": [] }));
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["operation"], "readDocumentAccess");
    let data = &read["data"];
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
    let read = shared.read_document(&doc, &json!({ "attachments": [] }));
    assert_eq!(read["ok"], false, "{read}");
    assert!(read.get("data").is_none(), "{read}");
    assert_eq!(
        shared.incidents(),
        [("document.sync".to_owned(), Some(DOC_ID.to_owned()))],
        "{read}"
    );
}

#[test]
fn a_document_that_the_server_does_not_hand_out_is_told_from_a_failure() {
    let mut shared = Shared::new();
    for status in [403, 404] {
        let asked = shared.ask_document();
        let answer = json!({
            "bundles": {},
            "omittedBundles": [],
            "policyEvidenceByOrganization": {},
            "results": [{
                "documentId": DOC_ID,
                "failure": { "status": status, "code": "document_unavailable", "error": "no" },
            }],
        });
        let (id, ..) = first_http(&asked);
        let Groups { host, state, .. } = &mut shared.groups;
        let read = &deliver_json(host, state, id, 200, &answer)["lastWorkflowResult"];
        assert_eq!(read["ok"], true, "{read}");
        assert_eq!(read["data"], json!({ "status": "unavailable" }));

        let (id, ..) = first_http(&shared.ask_document());
        let Groups { host, state, .. } = &mut shared.groups;
        let read = &deliver_json(
            host,
            state,
            id,
            status,
            &json!({ "error": "no", "code": "forbidden" }),
        )["lastWorkflowResult"];
        assert_eq!(read["ok"], false, "{read}");
        assert_eq!(read["status"], status);
    }
    assert_eq!(shared.incidents(), []);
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
    let engine = &mut shared.groups.state.sync.as_mut().unwrap().engine;
    let mut other = engine.session().unwrap().clone();
    other.user_id = BOB_ID.to_owned();
    engine.replace_session_snapshot(Some(other));
    let (id, ..) = first_http(&asked);
    let Groups { host, state, .. } = &mut shared.groups;
    let read = &deliver_json(host, state, id, 200, &doc)["lastWorkflowResult"];
    assert_eq!(read["ok"], false, "{read}");
    assert!(read["error"].as_str().unwrap().contains("user changed"));

    // Verify mid-flight org pause aborts with org_sync_paused.
    let mut shared = Shared::new();
    seed_doc_link(&shared);
    let doc = signed_document_for(&shared);
    let asked = shared.ask_document();
    let _ = call_ok(
        &shared.groups.host,
        &mut shared.groups.state,
        "setOrgSyncPause",
        &json!({ "organizationId": ORG_ID, "paused": true }),
    );
    let (id, ..) = first_http(&asked);
    let Groups { host, state, .. } = &mut shared.groups;
    let read = &deliver_json(host, state, id, 200, &doc)["lastWorkflowResult"];
    assert_eq!(read["ok"], false, "{read}");
    assert_eq!(read["errorCode"], "org_sync_paused", "{read}");
}

#[test]
fn a_document_read_needs_live_sync() {
    assert_read_requires_live_sync(&json!({
        "operation": "readDocumentAccess",
        "documentId": DOC_ID,
    }));
}
