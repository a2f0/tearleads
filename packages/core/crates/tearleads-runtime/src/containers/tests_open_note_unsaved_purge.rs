//! Regression tests proving unsaved text in an open note session (after a
//! failed save or `stageOnly` edit) is preserved into Recovery when another
//! device purges the note, while clean open notes still tear down cleanly and
//! invalid proofs leave dirty sessions untouched.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, list_attachment_blob_projections,
    upsert_attachment_blob_projection,
};
use tearleads_client::repos::checkpoints::{
    get_access_manifest_checkpoint, get_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection, list_document_container_links,
};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_engine::sync::mutations::{AccessEventSignInput, sign_access_event};
use tearleads_engine::sync::projections_wire::{
    DecodedDocumentProjectionItem, HeldProjectionCitations,
    decode_document_writer_projections_batch,
};
use tearleads_proto::engine::v1::{
    DocumentSessionCommitMode, DocumentSessionSnapshot, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncRequestDocumentSyncRequest,
    SyncRequestDocumentSyncResponse, SyncStepRequest, SyncStepResponse, host_effect,
};

use crate::containers::tests_remote_purge_placement::not_found;
use crate::documents::tests_child_projection_fixtures::build_container_fixture;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{
    CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, empty_sync_ok_response, setup_authed_engine,
};
use crate::sync::tests_live_sync_fixtures::{
    DocProjectionFixture, LiveActor, build_doc_projection_for_container, call_ok,
};
use crate::test_host::{
    NativeCallbackHost, apply_session_edit_proto, apply_session_edit_req,
    apply_session_req_res_proto, open_session_proto, open_session_req, set_text_edit,
};
use crate::tests_proto_dispatch::call_proto;

const NOTE: &str = "l-open-unsaved";
const NOW: &str = "2026-04-07T00:05:00.000Z";

struct PurgeFixture {
    host: NativeCallbackHost,
    state: WasmEngineState,
    served: DocProjectionFixture,
    valid_proof: Value,
}

impl PurgeFixture {
    fn synced_open_note(initial_text: &str) -> Self {
        let (host, state, actor) = setup_authed_engine(true);
        let mut rng = HostRng::new(&host);
        let folder = build_container_fixture(&mut rng, ORG_ID, CTR_ID, &actor);
        let served = build_doc_projection_for_container(
            &mut rng, ORG_ID, CTR_ID, &folder, None, DOC_ID, &actor,
        );
        let valid_proof = build_signed_purge_proof(&host, &actor, &folder.bundle, &served);
        let mut fixture = Self {
            host,
            state,
            served,
            valid_proof,
        };
        crate::test_host::upsert_container_proto(
            &fixture.host,
            &mut fixture.state,
            CTR_ID,
            ORG_ID,
            Some("Notes"),
        );
        let _ = fixture.ok(
            "saveDocument",
            &json!({
                "appKind": "documents", "localId": NOTE, "documentId": DOC_ID,
                "containerId": CTR_ID, "organizationId": ORG_ID, "documentKind": "note",
                "title": initial_text, "text": initial_text, "runtimePeerSeed": RUNTIME_SEED,
            }),
        );
        let proj = fixture.served.projection.clone();
        fixture.drive_doc_sync_proto(&|path, body| {
            if path.ends_with("/writer-projections/query") {
                return (200, proj.clone());
            }
            let accepted: Vec<String> = body["outgoingUpdates"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|u| u["id"].as_str().map(str::to_owned))
                .collect();
            let synced = empty_sync_ok_response(&accepted);
            if path.ends_with("/pulls/query") {
                (
                    200,
                    json!({ "results": [{ "documentId": DOC_ID, "sync": synced }] }),
                )
            } else {
                (200, synced)
            }
        });
        {
            let mut storage = HostStoragePort::new(&fixture.host);
            let pin = get_access_manifest_checkpoint(&mut storage, "document", ORG_ID, DOC_ID)
                .unwrap()
                .expect("verified doc checkpoint");
            assert_eq!(pin.manifest_hash, fixture.served.doc_manifest_hash);
            assert!(!has_queued_history_updates(&mut storage, "documents", NOTE).unwrap());
        }
        let opened = fixture.open_session();
        assert_eq!(opened.text, initial_text);
        assert!(!opened.unsaved_local_edits);
        fixture
    }

    fn ok(&mut self, method: &str, params: &Value) -> Value {
        call_ok(&self.host, &mut self.state, method, params)
    }

    fn open_session(&mut self) -> DocumentSessionSnapshot {
        open_session_proto(
            &self.host,
            &mut self.state,
            &open_session_req(NOTE, RUNTIME_SEED, None, false),
        )
    }

    fn edit(&mut self, mode: DocumentSessionCommitMode, text: &str) -> DocumentSessionSnapshot {
        apply_session_edit_proto(&self.host, &mut self.state, NOTE, set_text_edit(text), mode)
    }

    fn edit_res(
        &mut self,
        mode: DocumentSessionCommitMode,
        text: &str,
    ) -> Result<DocumentSessionSnapshot, tearleads_proto::v1::ErrorResponse> {
        let req = apply_session_edit_req(NOTE, set_text_edit(text), mode);
        apply_session_req_res_proto(&self.host, &mut self.state, &req)
    }

    fn proto<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        &mut self,
        rpc: &str,
        req: &Req,
    ) -> Resp {
        call_proto(
            &self.host,
            &mut self.state,
            &format!("tearleads.engine.v1.EngineSyncService/{rpc}"),
            req,
        )
        .unwrap()
    }

    /// Drives live `DocumentSync` over the production Protobuf `EngineSyncService`
    /// handlers (`proto_sync.rs`), returning the paths requested.
    fn drive_doc_sync_proto(
        &mut self,
        answer: &dyn Fn(&str, &Value) -> (u16, Value),
    ) -> Vec<String> {
        let _: SyncRequestDocumentSyncResponse = self.proto(
            "SyncRequestDocumentSync",
            &SyncRequestDocumentSyncRequest {
                local_id: NOTE.to_owned(),
                document_id: DOC_ID.to_owned(),
                if_needed: false,
            },
        );
        let mut status = self
            .proto::<_, SyncStepResponse>("SyncStep", &SyncStepRequest {})
            .status
            .unwrap();
        let mut asked = Vec::new();
        while let Some((req_id, url, body)) = find_proto_http(&status) {
            assert!(asked.len() < 20, "sync loop did not terminate: {asked:?}");
            let path = url.trim_start_matches("https://api.example").to_owned();
            let (code, resp_json) = answer(&path, &body);
            asked.push(path);
            let delivered: SyncDeliverHttpResponseResponse = self.proto(
                "SyncDeliverHttpResponse",
                &SyncDeliverHttpResponseRequest {
                    request_id: req_id,
                    status: u32::from(code),
                    headers: vec![SyncHttpHeader {
                        name: "content-type".to_owned(),
                        value: "application/json".to_owned(),
                    }],
                    body: serde_json::to_vec(&resp_json).unwrap(),
                },
            );
            status = delivered.status.unwrap();
        }
        asked
    }

    fn deliver_valid_purge(&mut self) -> Vec<String> {
        let proof = self.valid_proof.clone();
        self.deliver_remote_purge(&proof)
    }

    fn assert_read_doc_err(&mut self, code: tearleads_proto::v1::ErrorCode, tag: &str) {
        let err =
            crate::test_host::read_document_proto(&self.host, &mut self.state, NOTE).unwrap_err();
        crate::test_host::assert_proto_err_tag(&err, code, tag);
    }

    fn deliver_remote_purge(&mut self, proof: &Value) -> Vec<String> {
        let gone = not_found(DOC_ID);
        self.drive_doc_sync_proto(&|path, _| match () {
            () if path.contains("/purge") => (200, proof.clone()),
            () if path.ends_with("/sync") => (
                404,
                json!({ "code": "document_not_found", "error": "gone" }),
            ),
            () => (200, gone.clone()),
        })
    }

    fn exec_sql(&self, sql: &str) {
        let _ = HostStoragePort::new(&self.host)
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
}

fn find_proto_http(
    status: &tearleads_proto::engine::v1::SyncStatus,
) -> Option<(u64, String, Value)> {
    status
        .effects
        .iter()
        .find_map(|effect| match &effect.effect {
            Some(host_effect::Effect::SendHttp(http)) => {
                let body = http
                    .body
                    .as_deref()
                    .and_then(|b| serde_json::from_slice(b).ok())
                    .unwrap_or(Value::Null);
                Some((http.request_id, http.url.clone(), body))
            }
            _ => None,
        })
}

fn build_signed_purge_proof(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    ctr_bundle: &Value,
    served: &DocProjectionFixture,
) -> Value {
    let batch = decode_document_writer_projections_batch(
        &served.projection,
        &[DOC_ID.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .unwrap();
    let DecodedDocumentProjectionItem::Projection {
        projection: dec, ..
    } = &batch.results[0]
    else {
        panic!("missing decoded projection");
    };
    let path_hashes = vec![served.ctr_manifest_hash.clone()];
    let body = json!({
        "eventType": "document.purge", "containerId": CTR_ID,
        "containerManifestHash": served.ctr_manifest_hash,
        "documentManifestHash": served.doc_manifest_hash,
        "authorizingContainerManifestHashes": path_hashes,
    });
    let signed = sign_access_event(
        &mut HostRng::new(host),
        &AccessEventSignInput {
            object_kind: "document",
            object_id: DOC_ID,
            organization_id: ORG_ID,
            event_type: "document.purge",
            previous_manifest_hash: Some(&served.doc_manifest_hash),
            dependency_manifest_hashes: &path_hashes,
            body: &body,
            event_id: "00000000-0000-4000-8000-0000000000f9",
            signed_at: NOW,
        },
        &actor.author,
    )
    .unwrap();
    json!({
        "documentId": DOC_ID, "purgedAt": NOW,
        "purgeEvent": { "event": signed.event, "body": body },
        "authorizingContainerPath": [ctr_bundle], "documentManifest": dec["documentManifest"],
    })
}

fn assert_recovery_snapshot(snap: &DocumentSessionSnapshot, expected_text: &str) {
    assert_eq!(snap.text, expected_text);
    assert!(!snap.can_write);
    assert_eq!(snap.container_id, None);
    assert!(!snap.unsaved_local_edits);
}

fn assert_preserved_in_recovery(fixture: &mut PurgeFixture, expected_text: &str) {
    {
        let mut s = HostStoragePort::new(&fixture.host);
        assert!(
            get_document_purge_checkpoint(&mut s, DOC_ID)
                .unwrap()
                .is_some()
        );
        let rec = get_document(&mut s, "documents", NOTE)
            .unwrap()
            .expect("dirty open note must be preserved in Recovery, not wiped");
        assert!(matches!(
            rec.sync_failure,
            DocumentSyncFailure::RemotelyPurged { .. }
        ));
        assert!(!rec.restored_from_backup);
        let proj = get_document_projection(&mut s, NOTE)
            .unwrap()
            .expect("Recovery projection row must exist");
        assert_eq!(proj.container_id, None);
        assert_eq!(proj.organization_id.as_deref(), Some(ORG_ID));
        assert_eq!(proj.title, expected_text);
        assert_eq!(
            list_document_container_links(&mut s, DOC_ID).unwrap(),
            Vec::<String>::new()
        );
        assert_eq!(
            list_document_container_links(&mut s, NOTE).unwrap(),
            Vec::<String>::new()
        );
    }
    let pending =
        crate::test_host::list_pending_writes_proto(&fixture.host, &mut fixture.state, None);
    assert_eq!(pending.orphaned_document_count, 1);
    assert_eq!(pending.orphaned_document_ids, vec![NOTE.to_owned()]);

    // Open session stays open read-only with rescued text and unsaved flag cleared.
    assert_recovery_snapshot(&fixture.open_session(), expected_text);

    // Closing the session and reopening strictly from SQLite STILL preserves the unsaved text!
    let _ = crate::test_host::close_session_proto(&fixture.host, &mut fixture.state, NOTE, false);
    assert!(!fixture.state.editing_sessions.is_open(NOTE));
    assert_recovery_snapshot(&fixture.open_session(), expected_text);
    fixture.assert_read_doc_err(
        tearleads_proto::v1::ErrorCode::InvalidArgument,
        "document_remotely_purged",
    );
}

#[test]
fn failed_save_unsaved_text_in_open_note_is_preserved_in_recovery_on_remote_purge() {
    let mut fixture = PurgeFixture::synced_open_note("Synced body");
    {
        let mut storage = HostStoragePort::new(&fixture.host);
        upsert_attachment_blob_projection(
            &mut storage,
            &AttachmentBlobProjectionRecord {
                local_id: NOTE.to_owned(),
                slot_id: "slot-synced".to_owned(),
                blob_id: Some("blob-srv-1".to_owned()),
                storage_key: "blob-local-synced".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                byte_length: 12,
                content_sha256: "aa".repeat(32),
                detached_at: None,
                updated_at: NOW.to_owned(),
            },
        )
        .unwrap();
    }

    // Simulate a SQLite write failure during an immediate save.
    fixture.exec_sql(
        r#"CREATE TEMP TRIGGER fail_history_insert
           BEFORE INSERT ON "document_history_updates"
           BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END"#,
    );
    let failed = fixture.edit_res(
        DocumentSessionCommitMode::Immediate,
        "Synced body + text from failed save",
    );
    assert!(failed.is_err(), "save must fail while trigger is armed");
    fixture.exec_sql("DROP TRIGGER temp.fail_history_insert");
    assert!(
        !has_queued_history_updates(&mut HostStoragePort::new(&fixture.host), "documents", NOTE)
            .unwrap()
    );
    assert!(
        fixture
            .state
            .editing_sessions
            .get(NOTE)
            .is_some_and(tearleads_engine::editing::DocumentSession::unsaved_local_edits)
    );

    let asked = fixture.deliver_valid_purge();
    assert!(asked.iter().any(|p| p.contains("/purge")), "{asked:?}");

    assert_preserved_in_recovery(&mut fixture, "Synced body + text from failed save");
    let atts =
        list_attachment_blob_projections(&mut HostStoragePort::new(&fixture.host), NOTE).unwrap();
    assert_eq!(atts.len(), 1);
    assert_eq!(atts[0].storage_key, "blob-local-synced");
}

#[test]
fn stage_only_unsaved_text_and_later_unsaved_edit_over_queued_edit_both_preserve_in_recovery() {
    // Case A: clean SQLite + stageOnly unsaved edit in open note.
    let mut stage_only = PurgeFixture::synced_open_note("Clean base");
    assert!(
        stage_only
            .edit(
                DocumentSessionCommitMode::StageOnly,
                "Clean base + staged draft",
            )
            .unsaved_local_edits
    );
    let _ = stage_only.deliver_valid_purge();
    assert_preserved_in_recovery(&mut stage_only, "Clean base + staged draft");

    // Case B: earlier saved queued edit + later unsaved edit in open note.
    let mut queued_plus_unsaved = PurgeFixture::synced_open_note("Base");
    let _ = queued_plus_unsaved.edit(
        DocumentSessionCommitMode::Immediate,
        "Base + saved unsent v1",
    );
    let _ = queued_plus_unsaved.edit(
        DocumentSessionCommitMode::StageOnly,
        "Base + saved unsent v1 + unsaved v2",
    );
    let _ = queued_plus_unsaved.deliver_valid_purge();
    assert_preserved_in_recovery(
        &mut queued_plus_unsaved,
        "Base + saved unsent v1 + unsaved v2",
    );
}

#[test]
fn clean_open_note_without_unsaved_edits_deletes_cleanly_without_recovery_copy() {
    let mut fixture = PurgeFixture::synced_open_note("Clean note");
    let asked = fixture.deliver_valid_purge();
    assert!(asked.iter().any(|p| p.contains("/purge")), "{asked:?}");

    {
        let mut s = HostStoragePort::new(&fixture.host);
        assert!(
            get_document_purge_checkpoint(&mut s, DOC_ID)
                .unwrap()
                .is_some()
        );
        assert!(get_document(&mut s, "documents", NOTE).unwrap().is_none());
        assert!(get_document_projection(&mut s, NOTE).unwrap().is_none());
    }
    assert!(!fixture.state.editing_sessions.is_open(NOTE));
    assert_eq!(
        crate::test_host::list_pending_writes_proto(&fixture.host, &mut fixture.state, None)
            .orphaned_document_count,
        0
    );
    fixture.assert_read_doc_err(tearleads_proto::v1::ErrorCode::NotFound, "not_found");
}

#[test]
fn invalid_purge_proof_leaves_dirty_open_session_unflushed_and_writable() {
    let mut fixture = PurgeFixture::synced_open_note("Original");
    let _ = fixture.edit(
        DocumentSessionCommitMode::StageOnly,
        "Original + still staged",
    );
    let mut forged = fixture.valid_proof.clone();
    let sig = forged["purgeEvent"]["event"]["signature"]
        .as_str()
        .unwrap()
        .to_owned();
    forged["purgeEvent"]["event"]["signature"] = json!(format!("AAAAAAAA{}", &sig[8..]));

    let asked = fixture.deliver_remote_purge(&forged);
    assert!(asked.iter().any(|p| p.contains("/purge")), "{asked:?}");

    {
        let mut s = HostStoragePort::new(&fixture.host);
        assert!(
            get_document_purge_checkpoint(&mut s, DOC_ID)
                .unwrap()
                .is_none()
        );
        assert!(!has_queued_history_updates(&mut s, "documents", NOTE).unwrap());
        assert_eq!(
            get_document_projection(&mut s, NOTE)
                .unwrap()
                .unwrap()
                .container_id
                .as_deref(),
            Some(CTR_ID)
        );
    }
    let snap = fixture.open_session();
    assert_eq!(snap.text, "Original + still staged");
    assert!(snap.unsaved_local_edits);
    assert!(snap.can_write);
}
