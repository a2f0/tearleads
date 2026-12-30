//! Alice's shared note, Bob's device with an edit that it did not send yet, and a
//! server that has newer text of Alice's.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, get_document, set_document_sync_failure,
};

use crate::crdt::document_shape::read_document_text;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response, share_container_at,
};
use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan, status_resp};
use crate::test_support::{TestRng, seed_founder};

use crate::sync::SyncError;
use crate::sync::documents::tail_settlement::reconstruct_document_from_storage;
use crate::sync::keys::content_key_signer_device::{Device, Edit};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, ORG, SIGNED_AT, link_document,
};
use crate::sync::keys::content_key_signer_folder::{FIRST_KEY, Folder, twin};

pub(in crate::sync) const ALICES: &str = "Alice wrote this meanwhile.";
pub(in crate::sync) const BOBS: &str = "Bob wrote this while he still could.";
const BOBS_EDIT: Edit = Edit {
    update_id: "11111111-2222-4333-8444-5555555555b0",
    text: BOBS,
    peer_id: 78,
};
const ALICES_EDIT: Edit = Edit {
    update_id: "11111111-2222-4333-8444-5555555555a0",
    text: ALICES,
    peer_id: 79,
};

/// The folder in the states that Alice gave it, and Bob's device.
pub(in crate::sync) struct Note {
    pub(in crate::sync) folder: Folder,
    pub(in crate::sync) alice: UserActor,
    pub(in crate::sync) device: Device,
    /// Alice's text as the server hands it out, once it is written.
    pub(in crate::sync) newer: Option<Value>,
}

/// What became of one pass of Bob's device.
pub(in crate::sync) struct Outcome {
    pub(in crate::sync) result: Result<(), SyncError>,
    /// The requests that carried an edit.
    pub(in crate::sync) sent: Vec<Value>,
    /// How often the server was asked for the note's folders.
    pub(in crate::sync) folder_reads: usize,
}

impl Outcome {
    pub(in crate::sync) fn is_refused(&self) -> bool {
        let refusal = self.result.as_ref().err();
        matches!(refusal, Some(err) if err.is_http_status(403))
    }
}

impl Note {
    pub(in crate::sync) fn new() -> Self {
        let folder = Folder::new();
        let alice = twin(&folder.alice);
        let mut device = Device::writing(&folder.bob, &[&alice, &folder.bob], &BOBS_EDIT);
        seed_founder(&mut device.storage, ORG, &alice.author.signer_user_id);
        Self {
            folder,
            alice,
            device,
            newer: None,
        }
    }

    /// `state` once Alice gave Bob `level` access.
    pub(in crate::sync) fn share(&mut self, state: &Value, level: &str) -> Value {
        let (rng, bob) = (&mut self.folder.rng, &self.folder.bob);
        share_container_at(rng, state, &self.alice, bob, level, SIGNED_AT).0
    }

    /// What the server says about the note while its folder is at `state`.
    pub(in crate::sync) fn at(&mut self, state: &Value) -> Value {
        let spec = BundleSpec {
            signer: &self.alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[state],
            targets: &[state],
        };
        self.folder.serve(&spec, &[state])
    }

    /// Alice writes into the note while the server has it at `served`.
    pub(in crate::sync) fn alice_writes(&mut self, served: &Value) {
        let mut hers = Device::writing(&self.alice, &[&self.alice], &ALICES_EDIT);
        let pass = hers.sync(served, &[]);
        pass.result.unwrap();
        let mut update = pass.pushed[0]["outgoingUpdates"][0].clone();
        update["documentId"] = json!(DOC);
        update["accessEpoch"] = json!(1);
        update["createdAt"] = json!(SIGNED_AT);
        update["authorFingerprint"] = update["writeHeader"]["writerKeyFingerprint"].clone();
        self.newer = Some(update);
    }

    /// Bob's device syncs. The server hands out each of `states` in turn and stays
    /// at the last one. It `refuses` what carries an edit.
    pub(in crate::sync) fn sync(&mut self, states: &[&Value], refuses: bool) -> Outcome {
        self.sync_with_containers(states, &[], refuses)
    }

    /// [`Self::sync`], also answering container projection queries with `containers`.
    pub(in crate::sync) fn sync_with_containers(
        &mut self,
        states: &[&Value],
        containers: &[&Value],
        refuses: bool,
    ) -> Outcome {
        let newer = self.newer.as_ref();
        let (mut sent, mut folder_reads) = (Vec::new(), 0);
        let pass = self.device.sync_answering(&[&self.alice], |_, request| {
            if request.url.ends_with("/documents/writer-projections/query") {
                let state = states[folder_reads.min(states.len() - 1)];
                folder_reads += 1;
                return Some(encode_document_query_response(state));
            }
            if !containers.is_empty()
                && request
                    .url
                    .ends_with("/containers/writer-projections/query")
            {
                return Some(encode_container_query_response(containers));
            }
            if !request.url.ends_with(&format!("/documents/{DOC}/sync")) {
                return None;
            }
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            let answer = answer_sync(DOC, &body, newer, refuses);
            if carries_an_edit(&body) {
                sent.push(body);
            }
            Some(answer)
        });
        Outcome {
            result: pass.result,
            sent,
            folder_reads,
        }
    }

    /// The text of the note as Bob sees it.
    pub(in crate::sync) fn text(&mut self) -> String {
        let (app_kind, local_id) = (self.device.app_kind, self.device.local_id);
        let db = &mut self.device.storage;
        let note = reconstruct_document_from_storage(db, app_kind, local_id, 99).unwrap();
        read_document_text(&note.doc)
    }

    /// The code that the note's last pass left on it.
    pub(in crate::sync) fn stored_reason(&mut self) -> Option<String> {
        let (app_kind, local_id) = (self.device.app_kind, self.device.local_id);
        let note = get_document(&mut self.device.storage, app_kind, local_id);
        match note.unwrap().unwrap().sync_failure {
            DocumentSyncFailure::Failed { code, .. } => code,
            _ => None,
        }
    }

    /// Alice's text is there, and Bob's edit waits for him to decide.
    pub(in crate::sync) fn assert_edit_kept(&mut self, case: &str) {
        let text = self.text();
        assert!(text.contains(ALICES), "{case}: {text}");
        assert!(text.contains(BOBS), "{case}: {text}");
        assert_eq!(self.device.queued(), 1, "{case}");
        let reason = self.stored_reason();
        let expected = Some(WRITE_ACCESS_DENIED_REFUSAL_CODE);
        assert_eq!(reason.as_deref(), expected, "{case}");
    }
}

/// Serves a multi-linked document linked into `shared` and `private`; read-only
/// views (`writer = false`) omit `linkedContainerPublicPaths` (`writerProjection.ts`).
pub(in crate::sync) fn serve_multi_linked(
    note: &mut Note,
    alice: &UserActor,
    shared: &Value,
    private: &Value,
    writer: bool,
) -> Value {
    let spec = BundleSpec {
        signer: alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[shared, private],
        targets: &[shared, private],
    };
    let mut served = note.folder.serve(&spec, &[shared, private]);
    served["authorizingContainerPaths"] = json!([shared]);
    served["linkedContainerPublicPaths"] = if writer {
        json!([{
            "containerId": "ctr-private",
            "containerKeyEpoch": 1,
            "path": private["path"],
        }])
    } else {
        json!([])
    };
    served
}

/// Builds a multi-linked note shared with Bob at `"write"` then lowered to
/// `"read"` alongside an unshared co-linked folder `"ctr-private"`.
pub(in crate::sync) fn multi_linked_note() -> (Note, UserActor, Value, Value, Value, Value, Value) {
    let mut note = Note::new();
    let alice = twin(&note.alice);
    let created = note.folder.created.clone();
    let first_write = note.share(&created, "write");
    let first_read = note.share(&first_write, "read");
    let private_other =
        make_root_plan(&mut TestRng(77), ORG, "ctr-private", &alice).writer_projection;
    let first_doc = link_document(&mut note.folder.rng, &first_write, &alice, &FIRST_KEY, None);
    note.folder.document = link_document(
        &mut note.folder.rng,
        &private_other,
        &alice,
        &FIRST_KEY,
        Some(&first_doc),
    );
    let served_write = serve_multi_linked(&mut note, &alice, &first_write, &private_other, true);
    let served_read = serve_multi_linked(&mut note, &alice, &first_read, &private_other, false);
    (
        note,
        alice,
        first_read,
        private_other,
        served_write,
        served_read,
        first_write,
    )
}

/// Clears queued text edits on `(app_kind, local_id)`, marks the note refused
/// with `write_access_denied`, and stages one pending local attachment.
pub(in crate::sync) fn seed_refused_pending_attachment<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    slot_id: &str,
) {
    let del = SqlQuery {
        sql: r#"DELETE FROM "document_history_updates" WHERE local_id = ?1"#.to_owned(),
        bindings: vec![SqlValue::Text(local_id.to_owned())],
    };
    let _ = storage.exec(&del).unwrap();
    let refused = DocumentSyncFailure::Failed {
        code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
        message: "attachment waiting".to_owned(),
        attempted_at: SIGNED_AT.to_owned(),
    };
    let _ = set_document_sync_failure(storage, app_kind, local_id, &refused, SIGNED_AT).unwrap();
    let pending = PendingAttachmentRecord {
        upload: None,
        requeued: true,
        mime_type: None,
        byte_length: 12,
        slot_id: slot_id.into(),
        name: "photo.jpg".into(),
        storage_key: format!("blob-{slot_id}"),
        local_id: local_id.into(),
        created_at: SIGNED_AT.into(),
        content_sha256: "b".repeat(64),
    };
    upsert_pending_attachment(storage, &pending).unwrap();
}

pub(in crate::sync) fn carries_an_edit(body: &Value) -> bool {
    let edits = body["outgoingUpdates"].as_array();
    edits.is_some_and(|edits| !edits.is_empty())
}

/// The server's answer to a sync of a document. A cursor says that the device has
/// `newer`.
pub(in crate::sync) fn answer_sync(
    document_id: &str,
    body: &Value,
    newer: Option<&Value>,
    refuses: bool,
) -> HttpResponse {
    if refuses && carries_an_edit(body) {
        return status_resp(403, &json!({ "error": "Forbidden" }));
    }
    let through = newer.map(|update| &update["id"]);
    let is_known = body["processedThroughUpdateId"].is_string();
    let updates: Vec<&Value> = newer.into_iter().filter(|_| !is_known).collect();
    let edits = body["outgoingUpdates"].as_array().into_iter().flatten();
    status_resp(
        200,
        &json!({
            "documentId": document_id,
            "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": edits.map(|edit| edit["id"].clone()).collect::<Value>(),
            "contentKeyBundles": [], "updates": updates,
            "pullPage": {
                "hasMore": false, "nextCursor": Value::Null,
                "throughUpdateCount": usize::from(newer.is_some()), "throughUpdateId": through,
            },
        }),
    )
}
