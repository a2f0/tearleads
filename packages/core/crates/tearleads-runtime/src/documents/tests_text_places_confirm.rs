use tearleads_proto::engine::v1::{
    ConfirmHeldPlaceRequest, ConfirmHeldPlaceResponse, ListPendingWritesRequest,
    ListPendingWritesResponse,
};

use super::*;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::HostRng;
use crate::sync::tests_live_sync::USER_ID;
use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;
use crate::test_host::{call_proto_ok, rename_container_proto};
use crate::tests_proto_dispatch::ProtoHarness;

pub(super) fn confirm_place(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    app_kind: &str,
    local_id: &str,
    held_path: &str,
) -> bool {
    let res: ConfirmHeldPlaceResponse = call_proto_ok(
        host,
        state,
        "tearleads.engine.v1.EngineQueryService/ConfirmHeldPlace",
        &ConfirmHeldPlaceRequest {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            held_path: held_path.to_owned(),
        },
    );
    res.confirmed
}

fn first_held_item(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> (
    tearleads_proto::engine::v1::ListPendingWritesResponse,
    String,
) {
    let pending = crate::test_host::list_pending_writes_proto(host, state, None);
    let path = pending
        .items
        .iter()
        .find_map(|item| item.held_place.as_ref())
        .expect("held place")
        .held_path
        .clone();
    (pending, path)
}

fn confirm_held_and_sync(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
    app_kind: &str,
    local_id: &str,
    held_path: &str,
) {
    assert!(confirm_place(host, state, app_kind, local_id, held_path));
    server.serve(host, state);
}

fn expect_held_op(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    op_kind: tearleads_proto::engine::v1::PendingWriteOperationKind,
) -> (
    tearleads_proto::engine::v1::ListPendingWritesResponse,
    String,
) {
    let (pending, path) = first_held_item(host, state);
    assert!(
        pending.items.iter().any(|item| {
            item.operations.iter().any(|op| {
                op.kind() == op_kind && op.refusal_code.as_deref() == Some("folder_place_changed")
            })
        }),
        "{pending:?}"
    );
    (pending, path)
}

#[test]
fn confirming_held_place_releases_held_new_note_and_rejects_stale_path() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, ROOT_ID);
    type_a_new_note(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 0);

    let (pending, held_path) = expect_held_op(
        &host,
        &mut state,
        tearleads_proto::engine::v1::PendingWriteOperationKind::Update,
    );
    let held: Vec<_> = pending
        .items
        .iter()
        .filter(|item| item.held_place.is_some())
        .collect();
    assert_eq!(held.len(), 1, "{pending:?}");
    let expected_path = format!("{PLANS_ID}/{SHARED_ID}//");
    assert_eq!(held_path, expected_path);
    assert_eq!(
        held[0].object_kind(),
        tearleads_proto::engine::v1::PendingWriteObjectKind::Document
    );
    assert_eq!(held[0].local_id, NEW_NOTE);
    let place = held[0].held_place.as_ref().unwrap();
    assert_eq!(
        place.container_ids,
        vec![SHARED_ID.to_owned(), PLANS_ID.to_owned()]
    );
    // SHARED was never listed on this device, so its name is empty.
    assert_eq!(place.container_names[0], "");

    // Wrong or stale path must not confirm or release the note.
    assert!(!confirm_place(
        &host,
        &mut state,
        "documents",
        NEW_NOTE,
        &format!("{PLANS_ID}/{ROOT_ID}//"),
    ));
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 0);

    // Confirming the exact verified path clears the hold and sends the note.
    confirm_held_and_sync(
        &host,
        &mut state,
        &mut server,
        "documents",
        NEW_NOTE,
        &expected_path,
    );
    let after = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    assert!(
        after.items.iter().all(|item| item.held_place.is_none()),
        "{after:?}"
    );
    assert_eq!(server.sent_to("/documents"), 1);
}

#[test]
fn confirming_held_place_releases_held_text_edit_after_restart() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
    type_in_plans(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);

    // Simulate a restart where in-memory `held_by_moves` is empty.
    drop(state);
    let mut state = restart_authed_engine(&host, &mut server);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);

    let (_, held_path) = first_held_item(&host, &mut state);
    confirm_held_and_sync(
        &host,
        &mut state,
        &mut server,
        "documents",
        LOCAL_ID,
        &held_path,
    );
    assert_eq!(server.sent_to("/sync"), 1);
}

#[test]
fn confirming_held_place_releases_held_move_and_attachment() {
    // 1. Held move (`document.placement` intent) sends after confirmation.
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, ROOT_ID);
    move_a_plain_note(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/link"), 0);
    let (_, held_path) = expect_held_op(
        &host,
        &mut state,
        tearleads_proto::engine::v1::PendingWriteOperationKind::Move,
    );
    confirm_held_and_sync(
        &host,
        &mut state,
        &mut server,
        "documents",
        LOCAL_ID,
        &held_path,
    );
    assert_eq!(server.sent_to("/link"), 1);

    // 2. Held attachment sends after confirmation.
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
    attach_a_file(&host, &mut state);
    server.serve(&host, &mut state);
    assert!(!server.sent.iter().any(|(url, _)| url.contains("/blobs/")));
    let (_, held_path) = expect_held_op(
        &host,
        &mut state,
        tearleads_proto::engine::v1::PendingWriteOperationKind::Attachment,
    );
    confirm_held_and_sync(
        &host,
        &mut state,
        &mut server,
        "documents",
        LOCAL_ID,
        &held_path,
    );
    assert!(
        server.sent.iter().any(|(url, _)| url.contains("/blobs/")),
        "{:?}",
        server.sent
    );
}

#[test]
fn proto_list_pending_writes_and_confirm_held_place_roundtrip() {
    let mut h = ProtoHarness::open_migrated().unwrap();
    let host = &h.host;
    let mut storage = HostStoragePort::new(host);
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "containers" (id, organization_id, parent_id, display_name, effective_access_level, local_created_at, local_updated_at)
                    VALUES (?1, ?2, NULL, 'Shared Space', 'admin', ?3, ?3),
                           (?4, ?2, ?1, 'Plans', 'admin', ?3, ?3)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(SHARED_ID.to_owned()),
                SqlValue::Text(ORG_ID.to_owned()),
                SqlValue::Text(SINCE.to_owned()),
                SqlValue::Text(PLANS_ID.to_owned()),
            ],
        })
        .unwrap();
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, access_epoch, effective_access_level, snapshot_end_version, restored_from_backup, updated_at)
                    VALUES ('documents', ?1, NULL, 1, 'admin', '', 0, ?2)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(NEW_NOTE.to_owned()),
                SqlValue::Text(SINCE.to_owned()),
            ],
        })
        .unwrap();
    let held_path = format!("{PLANS_ID}/{SHARED_ID}//");
    storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "document_typed_places" (app_kind, local_id, container_id, path, held_path)
                    VALUES ('documents', ?1, ?2, ?3, ?4)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(NEW_NOTE.to_owned()),
                SqlValue::Text(PLANS_ID.to_owned()),
                SqlValue::Text(format!("{PLANS_ID}/{ROOT_ID}//")),
                SqlValue::Text(held_path.clone()),
            ],
        })
        .unwrap();

    let pending: ListPendingWritesResponse = h
        .call(
            "tearleads.engine.v1.EngineQueryService/ListPendingWrites",
            &ListPendingWritesRequest {
                limit: Some(50),
                with_leavers: false,
            },
        )
        .unwrap();
    let held: Vec<_> = pending
        .items
        .iter()
        .filter(|it| it.held_place.is_some())
        .collect();
    assert_eq!(held.len(), 1);
    assert_eq!(
        (held[0].object_kind(), held[0].local_id.as_str()),
        (
            tearleads_proto::engine::v1::PendingWriteObjectKind::Document,
            NEW_NOTE
        )
    );
    let place = held[0].held_place.as_ref().unwrap();
    assert_eq!(place.held_path, held_path);
    assert_eq!(place.container_ids, vec![SHARED_ID, PLANS_ID]);
    assert_eq!(place.container_names, vec!["Shared Space", "Plans"]);

    let wrong: ConfirmHeldPlaceResponse = h
        .call(
            "tearleads.engine.v1.EngineQueryService/ConfirmHeldPlace",
            &ConfirmHeldPlaceRequest {
                app_kind: "documents".to_owned(),
                local_id: NEW_NOTE.to_owned(),
                held_path: "wrong//".to_owned(),
            },
        )
        .unwrap();
    assert!(!wrong.confirmed);

    let ok: ConfirmHeldPlaceResponse = h
        .call(
            "tearleads.engine.v1.EngineQueryService/ConfirmHeldPlace",
            &ConfirmHeldPlaceRequest {
                app_kind: "documents".to_owned(),
                local_id: NEW_NOTE.to_owned(),
                held_path,
            },
        )
        .unwrap();
    assert!(ok.confirmed);

    let after: ListPendingWritesResponse = h
        .call(
            "tearleads.engine.v1.EngineQueryService/ListPendingWrites",
            &ListPendingWritesRequest {
                limit: Some(50),
                with_leavers: false,
            },
        )
        .unwrap();
    assert!(after.items.iter().all(|it| it.held_place.is_none()));
}

#[test]
fn folder_rename_in_unexpected_place_waits_and_sends_after_confirm() {
    let (host, mut state, actor, other) = setup_foreign_collision_engine();
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture_impl(&mut rng, ORG_ID, ROOT_ID, None, None, &actor, None);
    let shared = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        SHARED_ID,
        None,
        None,
        &other,
        Some(&actor),
    );
    let plans = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        PLANS_ID,
        Some((SHARED_ID, &shared)),
        None,
        &other,
        Some(&actor),
    );
    let meta_doc_id = format!("meta-{PLANS_ID}");
    let meta_doc = build_doc_projection_for_container(
        &mut rng,
        ORG_ID,
        PLANS_ID,
        &plans,
        Some(&shared),
        &meta_doc_id,
        &actor,
    );
    let mut plans_batch = projection_batch(ORG_ID, &[&shared, &plans]);
    if let Some(meta_bundles) = meta_doc.projection["bundles"].as_object() {
        let bundles = plans_batch["bundles"].as_object_mut().unwrap();
        for (hash, bundle) in meta_bundles {
            bundles.insert(hash.clone(), bundle.clone());
        }
    }
    plans_batch["results"][0]["metadataDocument"] =
        meta_doc.projection["results"][0]["projection"].clone();
    let mut server = Server {
        folders: vec![(ROOT_ID, projection_batch(ORG_ID, &[&root]))],
        document: meta_doc.projection,
        sent: Vec::new(),
        asked: Vec::new(),
    };
    let _ = crate::test_host::sync_request_crawl_proto(&host, &mut state, Some(ROOT_ID), None);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);

    // The user names it before the device can read where it is signed.
    let _ = rename_container_proto(
        &host,
        &mut state,
        PLANS_ID,
        "Private Tax Returns",
        RUNTIME_SEED,
        Some(USER_ID),
    )
    .unwrap();
    server.folders.push((PLANS_ID, plans_batch));
    host.advance_ms(120_000);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);

    let (pending, held_path) = first_held_item(&host, &mut state);
    let held: Vec<_> = pending
        .items
        .iter()
        .filter(|item| item.held_place.is_some())
        .collect();
    assert_eq!(held.len(), 1, "{pending:?}");
    assert_eq!(
        held[0].object_kind(),
        tearleads_proto::engine::v1::PendingWriteObjectKind::Container
    );
    assert_eq!(held[0].local_id, PLANS_ID);
    assert_eq!(held_path, format!("{PLANS_ID}/{SHARED_ID}//"));

    assert!(confirm_place(
        &host,
        &mut state,
        "container-metadata",
        PLANS_ID,
        &held_path
    ));
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 1);
}

#[test]
fn held_only_count_does_not_double_count_truncated_queued_updates() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, ROOT_ID);
    type_a_new_note(&host, &mut state);
    save_diary_note(
        &host,
        &mut state,
        "note-second",
        false,
        PLANS_ID,
        Vec::new(),
    );
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 0);

    // Both local-only notes have queued updates AND held_path rows. With `limit = 1`,
    // `queuedUpdates` truncates the second note, so `totalCount` must still equal 2 (not 3).
    let limited = crate::test_host::list_pending_writes_proto(&host, &mut state, Some(1));
    let update_items = limited
        .items
        .iter()
        .filter(|item| {
            item.operations.iter().any(|op| {
                op.kind() == tearleads_proto::engine::v1::PendingWriteOperationKind::Update
            })
        })
        .count();
    let held_items = limited
        .items
        .iter()
        .filter(|item| item.held_place.is_some())
        .count();
    assert_eq!(update_items, 1);
    assert_eq!(held_items, 2);
    assert_eq!(limited.total_count, 2, "{limited:?}");
}
