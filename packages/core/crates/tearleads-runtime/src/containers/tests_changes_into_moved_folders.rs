//! What the user puts into a folder whose own move is not settled waits for that move.
//! On the server the folder is still in its old place, whose members could read it.

use tearleads_client::ports::SqlValue;
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::intent_ops::delete_local_intent_by_lane_subject;
use tearleads_client::repos::intents::LocalIntentLane;

use super::*;
use crate::queries::tests_query_ops::exec_sql;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::sync_intent_lanes::ReplayWorkItem;
use crate::tests::test_blob_key_b64;

const INNER: &str = "20000000-0000-4000-8000-000000000079";

impl Device {
    /// The note in Shared, and two more folders beside it.
    fn with_outer_and_inner() -> Self {
        let mut device = Self::new();
        let (host, state) = (&device.host, &mut device.state);
        upsert_synced_ctr(host, state, OUTER, Some(ROOT_ID), "Outer", None);
        upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
        let _ = device.sync();
        device
    }

    fn create_folder_in(&mut self, parent_id: &str) -> String {
        let folder = json!({
            "parentId": parent_id, "organizationId": ORG_ID, "name": "New",
            "runtimePeerSeed": RUNTIME_SEED,
        });
        let created = self.call("createChildContainer", &folder);
        created["container"]["id"].as_str().unwrap().to_owned()
    }

    /// The change that is sent next, as "what" and "where to".
    fn next_change(&self) -> Option<(LocalIntentLane, String, String)> {
        let sync = self.state.sync.as_ref().unwrap();
        match select_next_eligible_intent(sync, &self.host).unwrap() {
            SelectedIntent::Run(work) | SelectedIntent::RunAgain { work, .. } => match *work {
                ReplayWorkItem::Intent(intent) => {
                    Some((intent.lane, intent.subject_id, intent.target_container_id))
                }
                other => panic!("{other:?}"),
            },
            SelectedIntent::None => None,
            _ => panic!("nothing else is waited for"),
        }
    }

    /// The server takes one change after the other.
    fn changes_in_order(&self) -> Vec<(String, String)> {
        let mut order = Vec::new();
        while let Some((lane, subject, target)) = self.next_change() {
            let mut storage = HostStoragePort::new(&self.host);
            assert!(delete_local_intent_by_lane_subject(&mut storage, lane, &subject).unwrap());
            order.push((subject, target));
        }
        order
    }

    /// The reasons that Outgoing shows at folder changes and note moves.
    fn reasons_of_changes(&mut self) -> Vec<(String, Option<String>)> {
        let pending = list_pending_writes_proto(&self.host, &mut self.state, None);
        pending
            .items
            .iter()
            .flat_map(|item| {
                let kind = item.object_kind();
                let subject = item.remote_id.as_deref().unwrap_or(&item.local_id);
                item.operations
                    .iter()
                    .filter(move |op| {
                        op.kind() == PendingWriteOperationKind::Move
                            || (kind
                                == tearleads_proto::engine::v1::PendingWriteObjectKind::Container
                                && op.kind() == PendingWriteOperationKind::Create)
                    })
                    .map(move |op| (subject.to_owned(), op.refusal_code.clone()))
            })
            .collect()
    }

    /// Removes a file that the server has, while another one is still to be sent.
    fn remove_a_file(&self) {
        let sql = r#"INSERT INTO "document_pending_attachments"
                       (local_id, slot_id, name, storage_key, byte_length, content_sha256,
                        created_at, requeued)
                     VALUES (?1, 'never-sent', 'a.txt', 'a', 1, 'a', ?2, 1)"#;
        let now = "2026-04-07T00:00:00.000Z";
        let values = [NOTE, now].map(|value| SqlValue::Text(value.to_owned()));
        exec_sql(&self.host, sql, values.to_vec());
        let mut storage = HostStoragePort::new(&self.host);
        let removed = ["removed".to_owned()];
        let slots = record_attachment_slots(&mut storage, "documents", NOTE, DOC_ID, &removed, now);
        assert!(slots.unwrap());
    }

    fn passes_over_files(&self) -> u64 {
        let sync = self.state.sync.as_ref().unwrap();
        let executor = sync.executor.as_ref().unwrap();
        executor.stats().attachment_syncs_run
    }
}

fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
    let owned = |(what, to): &(&str, &str)| ((*what).to_owned(), (*to).to_owned());
    expected.iter().map(owned).collect()
}

/// Three folders are put into each other, and a new folder and a note into the last.
fn device_with_three_levels() -> (Device, String) {
    let mut device = Device::with_outer_and_inner();
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder_to(CTR_ID, OUTER);
    device.move_folder_to(INNER, CTR_ID);
    let new = device.create_folder_in(INNER);
    device.move_note(CTR_ID, INNER);
    (device, new)
}

#[test]
fn folders_are_moved_from_the_top_down_before_anything_is_put_into_them() {
    let (device, new) = device_with_three_levels();
    let order = device.changes_in_order();
    let expected = [
        (OUTER, ARCHIVE),
        (CTR_ID, OUTER),
        (INNER, CTR_ID),
        (new.as_str(), INNER),
        (DOC_ID, INNER),
    ];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn all_behind_a_refused_folder_move_waits_until_it_is_cancelled() {
    let (mut device, new) = device_with_three_levels();
    device.refusal = 403;
    assert_eq!(device.sync(), ["move"]);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    assert_eq!(device.sync(), [""; 0]);
    assert_eq!(device.next_change(), None);

    let reasons = device.reasons_of_changes();
    assert_eq!(reasons.len(), 5, "{reasons:?}");
    for (subject, reason) in reasons {
        let expected = if subject == OUTER {
            "move_access_denied"
        } else {
            "folder_move_refused"
        };
        assert_eq!(reason.as_deref(), Some(expected), "{subject}");
    }

    // An entry that the server has denied does not wait for the folder.
    let set_status = |device: &Device, status: &str| {
        let sql = r#"UPDATE "local_intents" SET sync_status = ?1 WHERE subject_id = ?2"#;
        let values = [status, DOC_ID].map(|value| SqlValue::Text(value.to_owned()));
        exec_sql(&device.host, sql, values.to_vec());
    };
    set_status(&device, "denied");
    let denied = (DOC_ID.to_owned(), None);
    let shown = device.reasons_of_changes();
    assert!(shown.contains(&denied), "{shown:?}");
    set_status(&device, "pending");

    device.cancel_move_of(OUTER);
    for (subject, reason) in device.reasons_of_changes() {
        assert_eq!(reason, None, "{subject}");
    }
    let expected = [
        (OUTER, ROOT_ID),
        (CTR_ID, OUTER),
        (INNER, CTR_ID),
        (new.as_str(), INNER),
        (DOC_ID, INNER),
    ];
    assert_eq!(device.changes_in_order(), pairs(&expected));
}

fn assert_writes_behind_org_wait(
    refusal: u16,
    refusal_code: Option<&'static str>,
    expected: &str,
    pauses_ms: &[u64],
) {
    let mut device = Device::with_outer_and_inner();
    device.refusal = refusal;
    device.refusal_code = refusal_code;
    device.move_folder();
    let new = device.create_folder_in(CTR_ID);
    device.save_new_note(&json!(CTR_ID));
    let _ = seed_pending_attachment_doc(&device.host, &mut device.state, NOTE, b"secret", "file-1");
    for &pause_ms in pauses_ms {
        device.host.advance_ms(pause_ms);
        let asked = device.sync();
        assert!(asked.contains(&"move"), "{asked:?}");
        assert!(!asked.contains(&"send"), "{asked:?}");
    }

    for (list, note) in [
        ("queuedUpdates", NOTE),
        ("queuedUpdates", NEW_NOTE),
        ("pendingAttachments", NOTE),
    ] {
        assert_eq!(
            device.reason(list, note).as_deref(),
            Some(expected),
            "{list}: {note}"
        );
    }
    let reasons = device.reasons_of_changes();
    assert_eq!(reasons.len(), 2, "{reasons:?}");
    for subject in [CTR_ID, new.as_str()] {
        let waiting = (subject.to_owned(), Some(expected.to_owned()));
        assert!(reasons.contains(&waiting), "{reasons:?}");
    }
}

/// Cancelling the move would not help. It goes out by itself once the bill is paid.
#[cfg(feature = "billing")]
#[test]
fn all_behind_a_move_that_waits_for_a_payment_says_so() {
    assert_writes_behind_org_wait(402, None, "billing_paused", &[0, 2_000, 4_000]);
}

/// Cancelling the move would not help. It goes out once two-factor authentication
/// is verified for the organization.
#[test]
fn all_behind_a_move_that_waits_for_two_factor_says_so() {
    assert_writes_behind_org_wait(
        403,
        Some("organization_two_factor_required"),
        "two_factor_required",
        &[0],
    );
}

#[test]
fn a_refused_ancestor_move_outranks_a_lower_two_factor_move_until_cancelled() {
    let mut device = Device::with_outer_and_inner();
    device.refusal = 403;
    device.refusal_code = Some("organization_two_factor_required");
    device.move_folder_to(CTR_ID, OUTER);
    assert_eq!(device.sync(), ["move"]);

    device.refusal_code = None;
    device.move_folder_to(OUTER, ARCHIVE);
    device.edit("private");
    assert_eq!(device.sync(), ["move", "read"]);
    assert_eq!(
        device.reason("queuedUpdates", NOTE).as_deref(),
        Some("folder_move_refused")
    );

    device.cancel_move_of(OUTER);
    assert_eq!(
        device.reason("queuedUpdates", NOTE).as_deref(),
        Some("two_factor_required")
    );
}

#[test]
fn a_new_folder_goes_out_in_the_step_after_the_refused_move_is_cancelled() {
    let mut device = Device::new();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder();
    let _ = device.create_folder_in(CTR_ID);
    assert_eq!(device.sync(), ["move"]);

    device.cancel_move_of(CTR_ID);
    assert_eq!(device.sync(), ["create folder"]);
}

#[test]
fn a_waiting_move_holds_nothing_that_leaves_its_folder() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let (host, state) = (&device.host, &mut device.state);
    upsert_synced_ctr(host, state, INNER, Some(ROOT_ID), "Inner", None);
    let _ = device.sync();
    device.move_folder_to(OUTER, ARCHIVE);
    assert_eq!(device.sync(), ["move"]);

    // Out of the folder that is being moved, and the note out of both.
    device.move_folder_to(CTR_ID, ROOT_ID);
    device.move_note(CTR_ID, INNER);
    let order = device.changes_in_order();
    let expected = [(DOC_ID, INNER), (CTR_ID, ROOT_ID), (OUTER, ARCHIVE)];
    assert_eq!(order, pairs(&expected));
}

#[test]
fn a_note_gets_a_second_folder_while_the_first_one_waits() {
    let mut device = Device::with_outer_and_inner();
    device.refusal = 403;
    device.move_folder();
    assert_eq!(device.sync(), ["move"]);
    let added = json!({ "localId": NOTE, "addContainerIds": [INNER] });
    assert_eq!(
        device.call("relinkDocument", &added)["intentEnqueued"],
        true
    );

    let (lane, subject, _) = device.next_change().unwrap();
    assert_eq!(lane, LocalIntentLane::DocumentPlacement);
    assert_eq!(subject, DOC_ID);
    let pending = list_pending_writes_proto(&device.host, &mut device.state, None);
    let note_link = pending
        .items
        .iter()
        .find(|item| item.remote_id.as_deref() == Some(DOC_ID))
        .expect("document.link pending item");
    assert_eq!(note_link.primary_refusal_code, None, "{pending:?}");
}

#[test]
fn a_file_removed_before_a_move_is_asked_for_again_once_the_move_is_settled() {
    let mut device = Device::new();
    let _ = device.sync();
    let key = json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-removed" });
    let _ = device.call("installBlobKey", &key);
    device.remove_a_file();
    let _ = crate::test_host::sync_request_attachment_proto(
        &device.host,
        &mut device.state,
        NOTE,
        DOC_ID,
    );

    // The folder is moved while the server is asked what files it has.
    let mut step = device.call("syncStep", &json!({}));
    let asked_for_files = loop {
        let (id, _, url, _) = find_http_effect(&step).unwrap();
        if url.ends_with("/attachments") {
            break id;
        }
        assert!(
            url.ends_with("/documents/writer-projections/query"),
            "{url}"
        );
        step = deliver_http_json(&device.host, &mut device.state, id, 200, &device.note);
    };
    device.move_folder();
    let none = json!({ "attachments": [] });
    let step = deliver_http_json(&device.host, &mut device.state, asked_for_files, 200, &none);
    assert_eq!(device.sync_from(step), ["move"]);

    let passes = device.passes_over_files();
    device.cancel_move_of(CTR_ID);
    device.host.advance_ms(UNTIL_NEXT_TRY_MS);
    let _ = device.sync();
    assert!(device.passes_over_files() > passes);
}

#[test]
fn a_failure_of_the_note_itself_is_shown_before_the_refused_folder() {
    let mut device = Device::new();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder();
    let _ = seed_pending_attachment_doc(&device.host, &mut device.state, NOTE, b"secret", "file-1");
    let _ = device.sync();
    let lists = ["queuedUpdates", "pendingAttachments"];
    for list in lists {
        assert_eq!(
            device.reason(list, NOTE).as_deref(),
            Some("folder_move_refused"),
            "{list}"
        );
    }

    let sql = r#"UPDATE "documents" SET sync_failure_message = 'broken' WHERE local_id = ?1"#;
    exec_sql(&device.host, sql, vec![SqlValue::Text(NOTE.to_owned())]);
    for list in lists {
        assert_eq!(device.reason(list, NOTE), None, "{list}");
    }

    // Also when only the attachment waits, with no queued history update.
    let drop_updates = r#"DELETE FROM "document_history_updates" WHERE local_id = ?1"#;
    exec_sql(
        &device.host,
        drop_updates,
        vec![SqlValue::Text(NOTE.to_owned())],
    );
    assert_eq!(device.reason("pendingAttachments", NOTE), None);
}

#[test]
fn a_refused_folder_move_is_the_named_reason_until_the_last_one_is_taken_back() {
    let mut device = Device::new();
    device.put_folder_into_outer();
    let _ = device.sync();
    device.refusal = 403;
    device.move_folder_to(OUTER, ARCHIVE);
    device.move_folder();
    let _ = seed_pending_attachment_doc(&device.host, &mut device.state, NOTE, b"secret", "file-1");
    device.save_new_note(&json!(CTR_ID));
    let _ = device.sync();

    let waiting = [
        ("queuedUpdates", NOTE),
        ("queuedUpdates", NEW_NOTE),
        ("pendingAttachments", NOTE),
    ];
    for cancelled in [CTR_ID, OUTER] {
        for (list, note) in waiting {
            assert_eq!(
                device.reason(list, note).as_deref(),
                Some("folder_move_refused"),
                "{list}: {note}"
            );
        }
        device.cancel_move_of(cancelled);
    }
    // Gone with the move, before anything is sent.
    for (list, note) in waiting {
        assert_eq!(device.reason(list, note), None, "{list}: {note}");
    }
}

#[test]
fn moving_a_refused_folder_back_by_hand_releases_its_notes() {
    use crate::documents::tests_child_projection_fixtures::{
        build_container_fixture, build_container_fixture_impl, projection_batch,
    };
    use crate::host_bridge::HostRng;
    use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;

    let mut device = Device::new();
    let mut rng = HostRng::new(&device.host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &device.actor);
    let ctr = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        CTR_ID,
        Some((ROOT_ID, &root)),
        None,
        &device.actor,
        None,
    );
    let note = build_doc_projection_for_container(
        &mut rng,
        ORG_ID,
        CTR_ID,
        &ctr,
        Some(&root),
        DOC_ID,
        &device.actor,
    );
    device.root = projection_batch(ORG_ID, &[&root]);
    device.folder = projection_batch(ORG_ID, &[&root, &ctr]);
    device.note = note.projection;
    device.incoming = None;
    let _ = device.sync();

    device.refusal = 403;
    device.move_folder();
    device.edit("private");
    device.save_new_note(&json!(CTR_ID));
    assert_eq!(device.sync(), ["move", "read"]);

    assert!(device.moved_folder(CTR_ID, ROOT_ID).intent_enqueued);
    let asked = device.sync();
    assert!(asked.contains(&"send"), "{asked:?}");
    assert!(asked.contains(&"create note"), "{asked:?}");
    assert!(!device.has_unsent_edits());
}

#[path = "tests_moves_out_of_moved_folders.rs"]
mod out_of_moved_folders;
#[path = "tests_retry_of_changes.rs"]
mod retry;
