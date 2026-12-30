//! Two-device `409` reconciliation tests for `seed-add:` preservation (todo
//! fields/rows and note text across both `+add` checkpoints and uncompacted
//! `seed-add:` tails), dirty `stageOnly` open sessions, and unsynced non-owner
//! round-trip relink verification.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, list_document_rows, read_document_text, read_raw_structured_fields,
};
use tearleads_engine::seed::deterministic::seed_folder_id;

use crate::remote::tests_mutations::ROOT_ID;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::sync::tests_live_sync_fixtures::call_ok;
use crate::test_host::NativeCallbackHost;

use super::cases::pack_seed_assets_with_files;
use super::pump_until_idle;
use super::reconcile_409::{RUNTIME_SEED_B, TwoSeededDevices, load_doc};
use super::reconcile_409_owner::edit_open_doc;

fn todo_and_note_additions_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [{ "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }],
        "groups": [{ "name": "Editors", "members": ["rosa"] }],
        "folders": [{
            "name": "Shared",
            "grants": [{ "group": "Editors", "access": "write" }],
            "notes": [
                {
                    "text": "Plan\n- Pack bag",
                    "additions": [{ "author": "rosa", "text": "- Bring charger" }]
                },
                {
                    "text": "Checklist\n- Lock door",
                    "additions": [{ "author": "rosa", "text": "- Set alarm" }]
                }
            ],
            "files": [{
                "kind": "todo_list",
                "fields": { "listName": "Errands" },
                "attachments": [],
                "rows": [{ "text": "Buy milk", "priority": "high", "dueOffsetDays": "2", "order": "1" }],
                "additions": [{
                    "author": "rosa",
                    "fields": { "notes": "Added by Rosa", "category": "Household" },
                    "rows": [
                        { "text": "Pick up mail", "priority": "low", "dueOffsetDays": "4", "order": "2" },
                        { "text": "Water plants", "priority": "low", "dueOffsetDays": "5", "order": "3" }
                    ]
                }]
            }]
        }]
    })
    .to_string();
    pack_seed_assets_with_files(&seed_json, &[])
}

fn save_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    text: &str,
    runtime_peer_seed: &str,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id,
            "documentKind": "note",
            "text": text,
            "runtimePeerSeed": runtime_peer_seed,
        }),
    );
}

#[test]
fn untouched_seed_add_tail_does_not_overwrite_or_resurrect_remote_edits_on_409() {
    let mut env =
        TwoSeededDevices::new_with_assets(todo_and_note_additions_assets(), true, false, 151);
    let (todo_local, todo_doc_id) = env.doc_ids("folder/0/file/0");
    let (note0_local, note0_doc_id) = env.doc_ids("folder/0/note/0");
    let (note1_local, note1_doc_id) = env.doc_ids("folder/0/note/1");

    // Device A edits one addition row, deletes the other, edits one addition field,
    // clears the second, edits note0's added line, and deletes note1's added line.
    let a_rows = list_document_rows(&load_doc(&env.host_a, &todo_local));
    let find_row = |txt: &str| {
        a_rows
            .iter()
            .find(|r| r.fields.get("text").map(String::as_str) == Some(txt))
            .unwrap()
            .id
            .clone()
    };
    let (mail_row_id, plants_row_id) = (find_row("Pick up mail"), find_row("Water plants"));
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &todo_local,
        RUNTIME_SEED,
        &json!({
            "kind": "batch",
            "edits": [
                { "kind": "patchFields", "patch": { "notes": "Device A edited", "category": null } },
                { "kind": "upsertRow", "rowId": mail_row_id, "fields": { "text": "Mail picked up", "priority": "done" }, "replaceAllFields": false },
                { "kind": "deleteRow", "rowId": plants_row_id },
            ]
        }),
    );
    save_note(
        &env.host_a,
        &mut env.state_a,
        &note0_local,
        "Plan\n- Pack bag\n\n- Bring USB-C charger",
        RUNTIME_SEED,
    );
    save_note(
        &env.host_a,
        &mut env.state_a,
        &note1_local,
        "Checklist\n- Lock door",
        RUNTIME_SEED,
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B makes UNRELATED offline edits BEFORE applying member additions,
    // so `seed-add:` lands as an uncompacted tail row outside `cp`.
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &todo_local,
        RUNTIME_SEED_B,
        &json!({
            "kind": "upsertRow",
            "rowId": "user-row-b",
            "fields": { "text": "Device B task", "order": "9" },
            "replaceAllFields": true,
        }),
    );
    save_note(
        &env.host_b,
        &mut env.state_b,
        &note0_local,
        "Plan\n- Pack bag\n- Pack snacks",
        RUNTIME_SEED_B,
    );
    save_note(
        &env.host_b,
        &mut env.state_b,
        &note1_local,
        "Checklist\n- Lock door\n- Check windows",
        RUNTIME_SEED_B,
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(&env.signing_sk),
            "referenceDate": "2026-04-02", "applyMemberAdditions": true,
            "runtimePeerSeed": RUNTIME_SEED_B, "assets": env.assets,
        }),
    );

    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[
        (&todo_local, &todo_doc_id),
        (&note0_local, &note0_doc_id),
        (&note1_local, &note1_doc_id),
    ]);

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        assert_untouched_seed_add_preserved(
            host,
            label,
            &todo_local,
            &mail_row_id,
            &plants_row_id,
            &note0_local,
            &note1_local,
        );
    }
}

fn assert_untouched_seed_add_preserved(
    host: &NativeCallbackHost,
    label: &str,
    todo_local: &str,
    mail_row_id: &str,
    plants_row_id: &str,
    note0_local: &str,
    note1_local: &str,
) {
    let doc = load_doc(host, todo_local);
    let fields = read_raw_structured_fields(&doc);
    assert_eq!(
        fields.get("notes"),
        Some(&RawFieldValue::String("Device A edited".to_owned())),
        "{label} overwrote Device A's edited addition field: {fields:?}"
    );
    assert_eq!(
        fields.get("category"),
        None,
        "{label} resurrected Device A's cleared addition field: {fields:?}"
    );
    let rows = list_document_rows(&doc);
    let mail = rows
        .iter()
        .find(|r| r.id == mail_row_id)
        .expect("mail row present");
    assert_eq!(
        mail.fields.get("text").map(String::as_str),
        Some("Mail picked up"),
        "{label} overwrote Device A's edited addition row: {mail:?}"
    );
    assert!(
        !rows.iter().any(|r| r.id == plants_row_id),
        "{label} resurrected Device A's deleted addition row: {rows:?}"
    );
    assert!(
        rows.iter().any(|r| r.id == "user-row-b"),
        "{label} lost Device B's unrelated offline row: {rows:?}"
    );
    let t0 = read_document_text(&load_doc(host, note0_local));
    assert!(
        t0.contains("- Bring USB-C charger")
            && t0.contains("- Pack snacks")
            && !t0.contains("- Bring charger"),
        "{label} resurrected edited note addition on uncompacted tail: {t0:?}"
    );
    let t1 = read_document_text(&load_doc(host, note1_local));
    assert!(
        t1.contains("- Check windows") && !t1.contains("- Set alarm"),
        "{label} resurrected deleted note addition on uncompacted tail: {t1:?}"
    );
}

#[test]
fn untouched_plus_add_checkpoint_note_does_not_resurrect_remote_edits_or_deletions() {
    let mut env =
        TwoSeededDevices::new_with_assets(todo_and_note_additions_assets(), true, true, 154);
    let (note0_local, note0_doc_id) = env.doc_ids("folder/0/note/0");
    let (note1_local, note1_doc_id) = env.doc_ids("folder/0/note/1");

    // Device A edits note0's added line and deletes note1's added line, then syncs.
    save_note(
        &env.host_a,
        &mut env.state_a,
        &note0_local,
        "Plan\n- Pack bag\n\n- Bring USB-C charger",
        RUNTIME_SEED,
    );
    save_note(
        &env.host_a,
        &mut env.state_a,
        &note1_local,
        "Checklist\n- Lock door",
        RUNTIME_SEED,
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B never touches either note (`+add` checkpoints), hits 409, and adopts.
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&note0_local, &note0_doc_id), (&note1_local, &note1_doc_id)]);

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        assert_eq!(
            read_document_text(&load_doc(host, &note0_local)),
            "Plan\n- Pack bag\n\n- Bring USB-C charger",
            "{label} re-appended edited note addition on +add checkpoint"
        );
        assert_eq!(
            read_document_text(&load_doc(host, &note1_local)),
            "Checklist\n- Lock door",
            "{label} resurrected deleted note addition on +add checkpoint"
        );
    }
}

#[test]
fn dirty_stage_only_row_edit_survives_409_seed_reconcile_and_flushes() {
    let mut env = TwoSeededDevices::new(false, false, 152);
    let (todo_local, todo_doc_id) = env.doc_ids("folder/0/file/0");
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B opens a live session and stages (without flushing) an edit to a
    // nested seeded row whose ContainerID will be replaced during 409 reconcile.
    let seeded_row_id = list_document_rows(&load_doc(&env.host_b, &todo_local))
        .remove(0)
        .id;
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": todo_local, "runtimePeerSeed": RUNTIME_SEED_B }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": todo_local,
            "commitMode": "stageOnly",
            "edit": {
                "kind": "upsertRow",
                "rowId": seeded_row_id,
                "fields": { "text": "Staged oat milk" },
                "replaceAllFields": false,
            }
        }),
    );

    // 409 adoption + seed reconcile replaces durable history under the dirty session.
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    // Flushing the dirty session must succeed (never fail with "no container") and sync.
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": todo_local,
            "commitMode": "immediate",
            "edit": { "kind": "batch", "edits": [] }
        }),
    );
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&todo_local, &todo_doc_id)]);

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let rows = list_document_rows(&load_doc(host, &todo_local));
        assert_eq!(
            rows.iter()
                .find(|r| r.id == seeded_row_id)
                .and_then(|r| r.fields.get("text"))
                .map(String::as_str),
            Some("Staged oat milk"),
            "{label} lost stageOnly edit across 409 reconcile: {rows:?}"
        );
    }
}

#[test]
fn unsynced_non_owner_seeded_doc_moved_away_and_back_verifies() {
    let mut env = TwoSeededDevices::new(false, false, 153);
    let (todo_local, _) = env.doc_ids("folder/0/file/0");
    let shared_folder = seed_folder_id(&env.signing_sk, ROOT_ID, "Shared").unwrap();

    // Relink the unsynced todo doc to ROOT_ID, then back to Shared (leaving
    // `document_container_projection` empty for a single-link unsynced doc).
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "relinkDocument",
        &json!({
            "localId": todo_local,
            "sourceContainerId": shared_folder,
            "targetContainerId": ROOT_ID,
        }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "relinkDocument",
        &json!({
            "localId": todo_local,
            "sourceContainerId": ROOT_ID,
            "targetContainerId": shared_folder,
        }),
    );
    let verify = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(&env.signing_sk),
            "verifyFoldersReferenceDate": "2026-04-02",
            "expectMemberAdditions": false, "assets": env.assets,
        }),
    );
    assert_eq!(
        verify["verified"], true,
        "verify after round-trip move: {verify}"
    );
}
