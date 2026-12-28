//! Menu-bound single-document Trash purge placement tests (`TrashPurgePlacement.tla`,
//! `#4105`: `BindMenuFolder` and `BindMenuTrash`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;

use serde_json::{Value, json};
use tearleads_client::repos::documents::update_document_projection_container;
use tearleads_engine::seed::deterministic::derive_organization_trash_system_slot;

use crate::host_bridge::HostStoragePort;
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::ROOT_ID;
use crate::tests_remote_purge::{CHILD, KEEP, ONLY, PARENT, TRASH};
use crate::tests_remote_purge_placement::{
    HOME, SIGNED_TRASH, engine_with_trash_tree, run_purge, serving, show_only_in, shown_folder,
    signed_with,
};
use crate::tests_remote_purge_unsent::move_folder_here;

fn run_doc_purge(
    signed_trash: (&str, bool),
    prepare_local: impl FnOnce(
        &crate::test_host::NativeCallbackHost,
        &mut crate::session_state::WasmEngineState,
    ),
    input: &Value,
) -> (crate::test_host::NativeCallbackHost, Value, Vec<String>) {
    let (host, mut state, actor) = engine_with_trash_tree();
    upsert_synced_ctr(&host, &mut state, HOME, Some(ROOT_ID), "Home", None);
    prepare_local(&host, &mut state);
    let projs = signed_with(&host, &actor, signed_trash, &[]);
    let proof = RefCell::new(None);
    let mock = serving(&projs, &proof);
    let (result, ops) = run_purge(&host, &mut state, "purgeDocument", input, &mock);
    assert_eq!(result["ok"], true, "purgeDocument failed: {result}");
    (host, result["data"].clone(), ops)
}

#[test]
fn quiescent_menu_bound_purge_succeeds_when_document_stays_in_menu_trash() {
    let (host, data, ops) = run_doc_purge(
        SIGNED_TRASH,
        |_, _| {},
        &json!({
            "localId": "l-only",
            "documentId": ONLY,
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(
        ops,
        [format!("PURGE:https://api.example/documents/{ONLY}/purge")]
    );
    assert_eq!(data["documentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only"), None);
}

/// Guard-revert proof for `BindMenuFolder`: when a note was shown in `TRASH`
/// when the context menu opened, and background sync already hydrated its move
/// into `CHILD` inside the same Trash before `purgeDocument` runs, pinning
/// `expectedContainerId = TRASH` must keep the note instead of purging it.
#[test]
fn hydrated_move_within_same_trash_is_kept_by_menu_folder_binding() {
    let (host, data, ops) = run_doc_purge(
        SIGNED_TRASH,
        |host, _| {
            // Hydrated into CHILD (matching the signed head) while the menu opened on TRASH.
            show_only_in(host, CHILD);
            let mut storage = HostStoragePort::new(host);
            update_document_projection_container(
                &mut storage,
                "l-only",
                Some(CHILD),
                "2026-04-07T00:00:01.000Z",
            )
            .unwrap();
        },
        &json!({
            "localId": "l-only",
            "documentId": ONLY,
            "expectedContainerId": TRASH,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
}

/// Guard-revert proof for `BindMenuTrash`: when a note sits in subfolder `CHILD`
/// under `PARENT -> TRASH` and another device moves `PARENT` out of Trash to
/// `HOME`, AND background sync already hydrated `PARENT` under `HOME` in SQLite
/// before `purgeDocument` runs, pinning `expectedTrashId = TRASH` must keep the
/// note instead of letting `enclosing_trash` return `None` and purging it.
#[test]
fn hydrated_subfolder_restore_out_of_trash_is_kept_by_menu_trash_binding() {
    let (host, data, ops) = run_doc_purge(
        (HOME, false),
        |host, state| {
            // Local hydration already moved PARENT out of TRASH into HOME (non-Trash).
            upsert_synced_ctr(host, state, PARENT, Some(HOME), "Parent", None);
        },
        &json!({
            "localId": "l-only",
            "documentId": ONLY,
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
}

/// Even when a peer moved the subfolder into a different signed Trash (or a
/// live folder) and hydrated that placement locally, pinning the original menu
/// Trash and folder keeps the note.
#[test]
fn hydrated_move_to_another_trash_is_kept_by_menu_trash_binding() {
    const OTHER_TRASH: &str = "20000000-0000-4000-8000-000000000059";
    let slot = derive_organization_trash_system_slot(ORG_ID);
    let (host, data, ops) = run_doc_purge(
        (OTHER_TRASH, true),
        |host, state| {
            upsert_synced_ctr(
                host,
                state,
                OTHER_TRASH,
                Some(ROOT_ID),
                "Other Trash",
                Some(&slot),
            );
            upsert_synced_ctr(host, state, PARENT, Some(OTHER_TRASH), "Parent", None);
        },
        &json!({
            "localId": "l-only",
            "documentId": ONLY,
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
}

/// An unsent local move of the enclosing subfolder out of Trash must also keep
/// the synced document even while the server's signed head still shows Trash.
#[test]
fn unsent_local_subfolder_restore_out_of_trash_keeps_synced_document() {
    let (host, data, ops) = run_doc_purge(
        SIGNED_TRASH,
        |host, state| {
            move_folder_here(host, state, PARENT, HOME);
        },
        &json!({
            "localId": "l-only",
            "documentId": ONLY,
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(ops, Vec::<String>::new());
    assert_eq!(data["keptDocumentId"], ONLY);
    assert_eq!(shown_folder(&host, "l-only").as_deref(), Some(CHILD));
}

#[test]
fn local_only_document_purge_respects_menu_folder_and_trash_bindings() {
    let (host, mut state, _actor) = engine_with_trash_tree();
    upsert_synced_ctr(&host, &mut state, HOME, Some(ROOT_ID), "Home", None);
    let saved_sync = state.sync.take();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "l-local-only",
            "containerId": CHILD,
            "organizationId": ORG_ID,
            "runtimePeerSeed": RUNTIME_SEED,
            "text": "draft in trash child",
        }),
    );
    state.sync = saved_sync;

    // Wrong menu folder refuses local deletion.
    let wrong_folder = call_ok(
        &host,
        &mut state,
        "purgeDocument",
        &json!({
            "localId": "l-local-only",
            "expectedContainerId": KEEP,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(wrong_folder["mode"], "local");
    assert_eq!(wrong_folder["deleted"], false);
    assert_eq!(shown_folder(&host, "l-local-only").as_deref(), Some(CHILD));

    // Hydrated move of PARENT out of Trash refuses local deletion even when
    // the document itself is still in CHILD.
    upsert_synced_ctr(&host, &mut state, PARENT, Some(HOME), "Parent", None);
    let moved_out = call_ok(
        &host,
        &mut state,
        "purgeDocument",
        &json!({
            "localId": "l-local-only",
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(moved_out["mode"], "local");
    assert_eq!(moved_out["deleted"], false);
    assert_eq!(shown_folder(&host, "l-local-only").as_deref(), Some(CHILD));

    // Once PARENT is back under TRASH, the matching menu placement deletes it.
    upsert_synced_ctr(&host, &mut state, PARENT, Some(TRASH), "Parent", None);
    let matching = call_ok(
        &host,
        &mut state,
        "purgeDocument",
        &json!({
            "localId": "l-local-only",
            "expectedContainerId": CHILD,
            "expectedTrashId": TRASH,
        }),
    );
    assert_eq!(matching["mode"], "local");
    assert_eq!(matching["deleted"], true);
    assert_eq!(shown_folder(&host, "l-local-only"), None);
}

#[test]
fn device_first_pre_registration_trash_local_purge_matches_planned_trash_slot() {
    let host = crate::test_host::NativeCallbackHost::open_memory().unwrap();
    let mut state = crate::session_state::WasmEngineState::new();
    let _ = call_ok(&host, &mut state, "migrateSchema", &json!({}));
    let root_id = "20000000-0000-4000-8000-0000000000d0";
    let _ = call_ok(
        &host,
        &mut state,
        "bootstrapLocalRootContainer",
        &json!({ "containerId": root_id, "runtimePeerSeed": RUNTIME_SEED }),
    );
    let planned_org_id = tearleads_engine::auth::derive_registration_organization_id(root_id);
    let trash_slot = derive_organization_trash_system_slot(&planned_org_id);
    let trash_id = call_ok(
        &host,
        &mut state,
        "ensureSystemContainer",
        &json!({
            "parentId": root_id,
            "organizationId": "",
            "systemSlot": trash_slot,
            "name": "Trash",
            "runtimePeerSeed": RUNTIME_SEED,
            "deferRemoteSync": true,
        }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "l-offline-trash",
            "containerId": trash_id,
            "runtimePeerSeed": RUNTIME_SEED,
            "text": "offline trashed contact",
        }),
    );

    let wrong_trash = call_ok(
        &host,
        &mut state,
        "purgeDocument",
        &json!({
            "localId": "l-offline-trash",
            "expectedContainerId": trash_id,
            "expectedTrashId": root_id,
        }),
    );
    assert_eq!(wrong_trash["deleted"], false);

    let purged = call_ok(
        &host,
        &mut state,
        "purgeDocument",
        &json!({
            "localId": "l-offline-trash",
            "expectedContainerId": trash_id,
            "expectedTrashId": trash_id,
        }),
    );
    assert_eq!(purged["mode"], "local");
    assert_eq!(purged["deleted"], true);
    assert_eq!(shown_folder(&host, "l-offline-trash"), None);
}
