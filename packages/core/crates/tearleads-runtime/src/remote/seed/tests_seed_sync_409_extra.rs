//! Edge-case regression tests for adopted seed reconciliation:
//! 1. Ambiguous single-device push (server commits then returns 503) retries
//!    without replaying/duplicating own post-seed edits.
//! 2. Both devices edit multi-line text AND delete/edit different rows before
//!    Device B's 409 (proving three-way text merge & ID-based row merge).
//! 3. Empty server shell on first push + 503 retry after Device A uploads base
//!    without additions preserves Device B's `seed-add:` additions.
//! 4. Server histories exceeding 64 pull pages continue seamlessly across passes
//!    and reconcile instead of failing permanently.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::crdt::document_shape::{list_document_rows, read_document_text};

use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync::RUNTIME_SEED;
use crate::sync::tests_live_sync_fixtures::call_ok;

use super::cases::pack_seed_assets_with_files;
use super::pump_until_idle;
use super::reconcile_409::{RUNTIME_SEED_B, TwoSeededDevices, load_doc};

fn three_row_divergent_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [{ "text": "Line 1\nLine 2\nLine 3" }],
        "files": [{
            "id": "shared-list",
            "kind": "todo_list",
            "fields": { "listName": "Chores" },
            "attachments": [],
            "rows": [
                { "text": "Row zero", "priority": "low", "dueOffsetDays": "1", "order": "1" },
                { "text": "Row one", "priority": "low", "dueOffsetDays": "2", "order": "2" },
                { "text": "Row two", "priority": "low", "dueOffsetDays": "3", "order": "3" }
            ]
        }]
    })
    .to_string();
    pack_seed_assets_with_files(&seed_json, &[])
}

#[test]
fn ambiguous_push_committed_before_503_does_not_duplicate_own_post_seed_edit() {
    let mut env = TwoSeededDevices::new(false, false, 307);
    let (note_local, note_doc_id) = env.doc_ids("note/0");

    // Device A seeds & edits note/0 offline (2 queued rows -> POST /documents sends no initialSync).
    let expected = "Standalone note\nKeep synced.\nOwn offline edit";
    let _ = call_ok(
        &env.host_a,
        &mut env.state_a,
        "saveDocument",
        &json!({
            "localId": note_local,
            "documentKind": "note",
            "text": expected,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );

    // Server COMMITS Device A's /sync push, then returns 503 (simulating lost HTTP response).
    env.server
        .commit_then_fail_next_doc_sync_push
        .insert(note_doc_id.clone(), 503);
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    assert_ne!(
        env.server.docs[&note_doc_id].updates.len(),
        0,
        "server must have committed Device A's push before 503"
    );

    // Retry on Device A (committed_version and last_commit_lsn are still None!).
    let _ = call_ok(
        &env.host_a,
        &mut env.state_a,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    assert_eq!(
        list_queued_history_updates(
            &mut HostStoragePort::new(&env.host_a),
            "documents",
            &note_local
        )
        .unwrap()
        .len(),
        0
    );
    assert_eq!(
        read_document_text(&load_doc(&env.host_a, &note_local)),
        expected,
        "retrying after committed-but-lost push must never duplicate own offline edit"
    );
    env.assert_no_voids();
}

struct DivergentEdit<'a> {
    runtime_seed: &'a str,
    note_local: &'a str,
    note_text: &'a str,
    todo_local: &'a str,
    delete_row_id: &'a str,
    update_row_id: &'a str,
    row_patch: Value,
    replace_all_fields: bool,
}

fn apply_divergent_edits(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    edit: &DivergentEdit<'_>,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": edit.note_local,
            "documentKind": "note",
            "text": edit.note_text,
            "runtimePeerSeed": edit.runtime_seed,
        }),
    );
    let _ = call_ok(
        host,
        state,
        "openDocumentSession",
        &json!({
            "appKind": "documents",
            "localId": edit.todo_local,
            "runtimePeerSeed": edit.runtime_seed,
        }),
    );
    let _ = call_ok(
        host,
        state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": edit.todo_local,
            "commitMode": "immediate",
            "edit": {
                "kind": "batch",
                "edits": [
                    { "kind": "deleteRow", "rowId": edit.delete_row_id },
                    {
                        "kind": "upsertRow",
                        "rowId": edit.update_row_id,
                        "fields": edit.row_patch,
                        "replaceAllFields": edit.replace_all_fields,
                    },
                ],
            },
        }),
    );
}

#[test]
fn divergent_edits_on_both_devices_merge_text_three_way_and_rows_by_id_without_misdeletion() {
    let mut env =
        TwoSeededDevices::new_with_assets(three_row_divergent_seed_assets(), false, false, 313);
    let (note_local, note_doc_id) = env.doc_ids("note/0");
    let (todo_local, todo_doc_id) = env.doc_ids("file/0");

    let rows_a0 = list_document_rows(&load_doc(&env.host_a, &todo_local));
    assert_eq!(rows_a0.len(), 3);
    let (row0_id, row1_id, row2_id) = (
        rows_a0[0].id.clone(),
        rows_a0[1].id.clone(),
        rows_a0[2].id.clone(),
    );

    // Device A edits Line 1, deletes row 0, edits row 2's text, and syncs first.
    let edit_a = DivergentEdit {
        runtime_seed: RUNTIME_SEED,
        note_local: &note_local,
        note_text: "Line 1 (A)\nLine 2\nLine 3",
        todo_local: &todo_local,
        delete_row_id: &row0_id,
        update_row_id: &row2_id,
        row_patch: json!({ "text": "Row two (A)" }),
        replace_all_fields: false,
    };
    apply_divergent_edits(&env.host_a, &mut env.state_a, &edit_a);
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B edits Line 3, deletes row 1, updates row 2's priority AND clears its `dueDate` offline.
    let edit_b = DivergentEdit {
        runtime_seed: RUNTIME_SEED_B,
        note_text: "Line 1\nLine 2\nLine 3 (B)",
        delete_row_id: &row1_id,
        row_patch: json!({ "text": "Row two", "priority": "high", "order": "3" }),
        replace_all_fields: true,
        ..edit_a
    };
    apply_divergent_edits(&env.host_b, &mut env.state_b, &edit_b);

    // Device B syncs (409 -> three-way merge) and Device A pulls.
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&note_local, &note_doc_id), (&todo_local, &todo_doc_id)]);

    let (text_a, text_b) = env.read_both_texts(&note_local);
    let expected_text = "Line 1 (A)\nLine 2\nLine 3 (B)";
    assert_eq!(text_a, expected_text, "dev_a three-way text merge");
    assert_eq!(text_b, expected_text, "dev_b three-way text merge");

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let rows = list_document_rows(&load_doc(host, &todo_local));
        assert_eq!(
            rows.len(),
            1,
            "{label} must keep row2 after A deleted row0 and B deleted row1: {rows:?}"
        );
        assert_eq!(rows[0].id, row2_id, "{label} wrong surviving row");
        assert_eq!(
            rows[0].fields.get("text").map(String::as_str),
            Some("Row two (A)"),
            "{label} lost A's row2 text edit"
        );
        assert_eq!(
            rows[0].fields.get("priority").map(String::as_str),
            Some("high"),
            "{label} lost B's row2 priority edit"
        );
        assert_eq!(
            rows[0].fields.get("dueDate"),
            None,
            "{label} kept row2 dueDate cleared offline by B: {:?}",
            rows[0].fields
        );
    }
    env.assert_no_voids();
}

#[test]
fn empty_shell_first_push_failure_preserves_seed_additions_when_base_arrives_before_retry() {
    let mut env = TwoSeededDevices::new(false, true, 331);
    let (note_local, note_doc_id) = env.doc_ids("folder/0/note/0");

    // Device A creates the doc without additions; temporarily empty its server updates to
    // simulate an empty document shell race before Device B's first push attempt.
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let base_updates = std::mem::take(&mut env.server.docs.get_mut(&note_doc_id).unwrap().updates);
    env.server
        .fail_next_doc_sync_push
        .insert(note_doc_id.clone(), 503);

    // Device B sees empty server history, tries to push without coalescing seed rows, hits 503.
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    let queued_after_fail = list_queued_history_updates(
        &mut HostStoragePort::new(&env.host_b),
        "documents",
        &note_local,
    )
    .unwrap();
    assert_eq!(queued_after_fail.len(), 2);
    assert!(
        queued_after_fail
            .iter()
            .any(|u| u.id.starts_with("seed-init:"))
    );
    assert!(
        queued_after_fail
            .iter()
            .any(|u| u.id.starts_with("seed-add:"))
    );

    // Device A's base founding update lands on server before Device B retries.
    env.server.docs.get_mut(&note_doc_id).unwrap().updates = base_updates;
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&note_local, &note_doc_id)]);

    let (text_a, text_b) = env.read_both_texts(&note_local);
    let expected = "Plan\n- Pack bag\n- Bring charger";
    assert_eq!(text_a, expected, "dev_a missing B's preserved addition");
    assert_eq!(text_b, expected, "dev_b missing B's preserved addition");
    env.assert_no_voids();
}

#[test]
fn adopted_seed_verification_continues_past_64_pull_pages_and_reconciles() {
    let mut env = TwoSeededDevices::new(false, false, 347);
    let (note_local, note_doc_id) = env.doc_ids("note/0");
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let server_updates_before = env.server.docs[&note_doc_id].updates.len();

    // Serve 66 distinct pull pages (> MAX_PULL_PAGES_PER_SYNC = 64) before completing.
    env.server
        .extra_empty_pull_pages
        .insert(note_doc_id.clone(), 66);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    assert_eq!(
        env.server.docs[&note_doc_id].updates.len(),
        server_updates_before,
        "66-page verification must continue across passes and reconcile without pushing duplicate seed"
    );
    assert_eq!(
        list_queued_history_updates(
            &mut HostStoragePort::new(&env.host_b),
            "documents",
            &note_local
        )
        .unwrap()
        .len(),
        0
    );
    let (text_a, text_b) = env.read_both_texts(&note_local);
    assert_eq!(text_a, "Standalone note\nKeep synced.");
    assert_eq!(text_b, "Standalone note\nKeep synced.");
    env.assert_no_voids();
}

#[test]
fn add_edit_readd_on_seeded_note_reconciles_on_409_without_unresolved_dependencies() {
    use crate::remote::tests_mutations::ROOT_ID;
    use crate::sync::tests_live_sync::{ORG_ID, USER_ID};
    use tearleads_core::keying::base64::encode_canonical_base64;

    // Device A uploads base note (without additions); Device B starts with
    // applyMemberAdditions=true (`cp.revision = seed-*+add`), edits the added
    // line offline, then re-runs seedLocalContinuity(applyMemberAdditions=true)
    // which queues a second `seed-add:` causally dependent on the user's edit.
    let mut env = TwoSeededDevices::new(false, true, 360);
    let (note_local, note_doc_id) = env.doc_ids("folder/0/note/0");
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "openDocumentSession",
        &json!({
            "localId": note_local, "runtimePeerSeed": RUNTIME_SEED_B, "userId": USER_ID,
        }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": note_local,
            "commitMode": "immediate",
            "edit": { "kind": "setText", "text": "Plan\n- Pack bag\n- Bring USB-C charger" },
        }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "closeDocumentSession",
        &json!({ "localId": note_local }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(&env.signing_sk),
            "applyMemberAdditions": true,
            "assets": super::cases::additions_seed_assets(),
        }),
    );
    let queued_before = list_queued_history_updates(
        &mut HostStoragePort::new(&env.host_b),
        "documents",
        &note_local,
    )
    .unwrap();
    let add_count = queued_before
        .iter()
        .filter(|u| u.id.starts_with("seed-add:"))
        .count();
    assert_eq!(
        add_count, 2,
        "re-seeding after editing added line must queue a second seed-add: row: {queued_before:?}"
    );

    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    assert_eq!(
        list_queued_history_updates(
            &mut HostStoragePort::new(&env.host_b),
            "documents",
            &note_local
        )
        .unwrap()
        .len(),
        0,
        "add -> user edit -> second add must reconcile on 409 without UnresolvedDependencies"
    );
    env.pull_on_a(&[(&note_local, &note_doc_id)]);

    let (text_a, text_b) = env.read_both_texts(&note_local);
    let expected = "Plan\n- Pack bag\n- Bring USB-C charger\n- Bring charger";
    assert_eq!(text_a, expected);
    assert_eq!(text_b, expected);
    env.assert_no_voids();
}

#[test]
fn owner_self_contact_v1_vs_v2_seed_tag_mismatch_reconciles_without_duplicate_rows() {
    use tearleads_engine::crdt::document_shape::{
        RawFieldValue, list_document_attachments, read_raw_structured_fields,
    };

    use super::reconcile_409_owner::{OwnerTwoDeviceHarness, edit_open_doc};

    let build_version = |email: &str, extra_v2: bool| -> Value {
        let mut fields = json!({ "firstName": "Maya", "lastName": "Reyes", "email": email });
        let mut rows = vec![json!({ "recordType": "phone", "label": "Home", "value": "555-0100" })];
        let mut photos = Vec::new();
        let mut files: Vec<(&str, &[u8])> =
            vec![("tearleads/maya.png", b"\x89PNG\x01\x02\x03\x04")];
        if extra_v2 {
            fields["website"] = json!("https://maya.example");
            rows.push(json!({ "recordType": "phone", "label": "Office", "value": "555-0300" }));
            photos.push(json!({ "file": "photo-v2.jpg", "mimeType": "image/jpeg" }));
            files.push(("tearleads/photo-v2.jpg", b"\xFF\xD8\xFF\xE0V2PHOTO"));
        }
        let seed_json = json!({
            "schemaVersion": 10,
            "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
            "owner": { "id": "maya-reyes", "avatar": { "file": "maya.png", "mimeType": "image/png" }, "photos": photos, "fields": fields, "rows": rows }
        }).to_string();
        pack_seed_assets_with_files(&seed_json, &files)
    };

    let mut env = OwnerTwoDeviceHarness::new();
    let v1_params = env.seed_params(&build_version("maya@v1.example", false));
    let _ = call_ok(
        &env.host_a,
        &mut env.state_a,
        "seedLocalContinuity",
        &v1_params,
    );
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &env.self_local,
        RUNTIME_SEED,
        &json!({ "kind": "patchFields", "patch": { "firstName": "Maya-A" } }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    let v2_params = env.seed_params(&build_version("maya@v2.example", true));
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedLocalContinuity",
        &v2_params,
    );
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({ "kind": "patchFields", "patch": { "bio": "B offline note" } }),
    );
    env.sync_b_and_pull_a();

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let doc = load_doc(host, &env.self_local);
        let fields = read_raw_structured_fields(&doc);
        for (k, want) in [
            ("firstName", "Maya-A"),
            ("website", "https://maya.example"),
            ("bio", "B offline note"),
        ] {
            assert_eq!(
                fields.get(k),
                Some(&RawFieldValue::String(want.to_owned())),
                "{label} field {k} mismatch: {fields:?}"
            );
        }
        let rows = list_document_rows(&doc);
        let count = |v: &str| {
            rows.iter()
                .filter(|r| r.fields.get("value").map(String::as_str) == Some(v))
                .count()
        };
        assert_eq!(count("555-0100"), 1, "{label} duplicated Home: {rows:?}");
        assert_eq!(count("555-0300"), 1, "{label} missing Office: {rows:?}");
        assert_eq!(list_document_attachments(&doc).len(), 2, "{label}");
    }
}
