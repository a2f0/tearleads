use super::*;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::HostRng;
use crate::sync::intents::tests_intent_replay_extra::upsert_synced_ctr;
use crate::sync::tests_live_sync::USER_ID;
use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;

/// An import makes the document first and holds its first edit back until the file is there.
#[test]
fn a_held_import_keeps_the_place_that_was_shown_when_it_began() {
    for is_moved in [true, false] {
        let (host, mut state, mut server) = device_showing_plans(SignedUnder::Private, ROOT_ID);
        let (_, _, other_server) = device_showing_plans(SignedUnder::Shared, ROOT_ID);
        let moved = other_server.folders[1].1.clone();
        let opened = call_ok(
            &host,
            &mut state,
            "openDocumentSession",
            &json!({
                "localId": NEW_NOTE, "runtimePeerSeed": RUNTIME_SEED, "userId": USER_ID,
                "containerId": PLANS_ID, "organizationId": ORG_ID, "documentKind": "file",
                "createIfMissing": true, "deferInitialUpdate": true, "initialText": "my private text",
            }),
        );
        assert_eq!(opened["deferInitialUpdate"], true);
        server.serve(&host, &mut state);
        assert_eq!(server.sent_to("/documents"), 0, "{is_moved}");

        drop(state);
        let mut state = restart_authed_engine(&host, &mut server);
        if is_moved {
            move_plans_to_shared(&host, &mut state, &mut server, &moved);
        }
        let _ = call_ok(
            &host,
            &mut state,
            "openDocumentSession",
            &json!({
                "localId": NEW_NOTE, "runtimePeerSeed": RUNTIME_SEED, "userId": USER_ID,
            }),
        );
        let _ = call_ok(
            &host,
            &mut state,
            "applyDocumentSessionEdit",
            &json!({
                "localId": NEW_NOTE, "edit": { "kind": "setText", "text": "my private text, longer" },
            }),
        );
        let _ = call_ok(
            &host,
            &mut state,
            "applyDocumentSessionEdit",
            &json!({
                "localId": NEW_NOTE, "action": "settleDeferredInitialUpdate",
            }),
        );
        state
            .sync
            .as_mut()
            .unwrap()
            .engine
            .request_local_intents_replay();
        server.serve(&host, &mut state);
        assert_eq!(
            server.sent_to("/documents"),
            usize::from(!is_moved),
            "{is_moved}"
        );
    }
}

/// The device has read PLANS in the private folder before. What counts is the projection that
/// the text is encrypted with, and not what was kept of an earlier one.
#[test]
fn a_place_that_was_read_earlier_does_not_let_text_go_to_a_new_one() {
    for is_moved in [true, false] {
        let (host, mut state, mut server) = device_showing_plans(SignedUnder::Private, PLANS_ID);
        let (_, _, other_server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
        type_in_plans(&host, &mut state);
        server.serve(&host, &mut state);
        assert_eq!(server.sent_to("/sync"), 1, "{is_moved}");

        server.sent.clear();
        if is_moved {
            // Advance past the first read's manifest checkpoint while keeping
            // `container_signed_places` from the earlier private read intact.
            HostStoragePort::new(&host)
                .exec(&SqlQuery {
                    sql: r#"DELETE FROM "access_manifest_checkpoints""#.to_owned(),
                    bindings: Vec::new(),
                })
                .unwrap();
            server.document = other_server.document.clone();
        }
        let _ = call_ok(
            &host,
            &mut state,
            "syncSetOnline",
            &json!({ "online": false }),
        );
        let online_step = call_ok(
            &host,
            &mut state,
            "syncSetOnline",
            &json!({ "online": true }),
        );
        ask_for_sync(
            &host,
            &mut state,
            LOCAL_ID,
            &derive_stable_document_id(LOCAL_ID),
        );
        server.serve_from(&host, &mut state, &online_step);
        assert_eq!(
            server.sent_to("/sync"),
            usize::from(!is_moved),
            "{is_moved}"
        );
    }
}

#[test]
fn new_note_in_a_new_folder_under_shared_does_not_wait() {
    let (host, mut state, actor, other) = setup_foreign_collision_engine();
    let mut rng = HostRng::new(&host);
    let shared = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        SHARED_ID,
        None,
        None,
        &other,
        Some(&actor),
    );
    let sub = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        SUB_ID,
        Some((SHARED_ID, &shared)),
        None,
        &actor,
        Some(&other),
    );
    upsert_synced_ctr(&host, &mut state, SHARED_ID, None, "Shared", None);
    upsert_synced_ctr(&host, &mut state, SUB_ID, Some(SHARED_ID), "Sub", None);
    let doc_id = derive_stable_document_id(NEW_NOTE);
    let document = build_doc_projection_for_container(
        &mut rng,
        ORG_ID,
        SUB_ID,
        &sub,
        Some(&shared),
        &doc_id,
        &actor,
    );
    let mut server = Server {
        folders: vec![(SUB_ID, projection_batch(ORG_ID, &[&shared, &sub]))],
        document: document.projection,
        sent: Vec::new(),
        asked: Vec::new(),
    };
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": NEW_NOTE, "containerId": SUB_ID, "organizationId": ORG_ID,
            "documentKind": "note", "title": "team note", "text": "shared text",
            "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/documents"), 1);
}

fn deliver_single_item_crawl(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    crawl_parent: Option<&str>,
    item: &Value,
) -> Value {
    let params = crawl_parent.map_or_else(|| json!({}), |pid| json!({ "parentId": pid }));
    let _ = call_ok(host, state, "syncRequestCrawl", &params);
    let crawl = call_ok(host, state, "syncStep", &json!({}));
    let (req_id, _, url, _) = find_http_effect(&crawl).expect("crawl request");
    assert!(url.ends_with("/containers/parent-lanes/query"));
    deliver_http_json(
        host,
        state,
        req_id,
        200,
        &json!({
            "results": [{
                "laneId": "0",
                "page": { "items": [item], "tombstones": [], "hasMore": false, "nextWatermark": null }
            }]
        }),
    )
}

#[test]
fn folder_with_unlisted_parent_holds_when_signed_under_different_shared_root() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
    // List PLANS under an unlisted parent (`SUB_ID`, absent from `containers`) while it is
    // actually signed under `SHARED_ID` -> must hold!
    HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: r#"UPDATE "containers" SET parent_id = ?1 WHERE id = ?2"#.to_owned(),
            bindings: vec![
                SqlValue::Text(SUB_ID.to_owned()),
                SqlValue::Text(PLANS_ID.to_owned()),
            ],
        })
        .unwrap();
    type_in_plans(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);
    let pending = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    assert_eq!(
        pending
            .items
            .iter()
            .find_map(|item| item.held_place.as_ref())
            .expect("held place")
            .held_path,
        format!("{PLANS_ID}/{SHARED_ID}//")
    );
}

#[test]
fn listing_update_wakes_held_text_edit_and_preserves_hold_or_sends_when_back() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
    type_in_plans(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 0);

    // A parent-lane listing update bumps `server_updated_at` on PLANS while signed path is still
    // SHARED. The engine must re-check the held text edit instead of silently dropping the hold.
    let after = deliver_single_item_crawl(
        &host,
        &mut state,
        Some(ROOT_ID),
        &json!({
            "id": PLANS_ID, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "systemSlot": null, "metadataDocumentId": format!("meta-{PLANS_ID}"),
            "effectiveAccessLevel": "admin", "restorationId": null,
            "hasChildContainers": false, "createdAt": SINCE,
            "updatedAt": "2026-04-08T00:00:00.000Z",
        }),
    );
    server.serve_from(&host, &mut state, &after);
    assert_eq!(server.sent_to("/sync"), 0);
    let pending = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    assert_eq!(
        pending
            .items
            .iter()
            .filter(|item| item.held_place.is_some())
            .count(),
        1,
        "{pending:?}"
    );
}

#[test]
fn placement_intent_without_local_id_gets_normalized_by_list_pending_writes() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, ROOT_ID);
    move_a_plain_note(&host, &mut state);
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/link"), 0);

    // Clear `local_id` on the persisted placement intent row to verify `name_held_places`
    // resolves and populates `local_id` so the UI never splits one move into two queue rows.
    HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: r#"UPDATE "local_intents" SET local_id = NULL WHERE lane = 'document.placement'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let pending = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    assert_eq!(pending.items.len(), 1, "{pending:?}");
    let item = &pending.items[0];
    assert_eq!(item.local_id, LOCAL_ID, "{pending:?}");
    assert!(
        item.operations.iter().any(|op| {
            op.kind() == tearleads_proto::engine::v1::PendingWriteOperationKind::Move
                && op.refusal_code.as_deref() == Some("folder_place_changed")
                && op.updated_at.is_some()
        }),
        "{pending:?}"
    );
    assert!(item.held_place.is_some(), "{pending:?}");
}

#[test]
fn listing_rejects_parent_id_containing_slash_or_quote() {
    let (host, mut state, _) = device_showing_plans(SignedUnder::Private, ROOT_ID);
    let _ = deliver_single_item_crawl(
        &host,
        &mut state,
        None,
        &json!({
            "id": SUB_ID, "organizationId": ORG_ID, "parentId": format!("{ROOT_ID}//"),
            "systemSlot": null, "metadataDocumentId": format!("meta-{SUB_ID}"),
            "effectiveAccessLevel": "admin", "restorationId": null,
            "hasChildContainers": false, "createdAt": SINCE, "updatedAt": SINCE,
        }),
    );
    let rows = HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: r#"SELECT id FROM "containers" WHERE id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(SUB_ID.to_owned())],
        })
        .unwrap();
    assert!(
        rows.rows.is_empty(),
        "poisoned container must not be stored"
    );
}

#[test]
fn cancelled_synced_folder_move_settled_under_shared_still_holds_queued_text() {
    let (host, mut state, mut server) = device_showing_plans(SignedUnder::Shared, PLANS_ID);
    upsert_synced_ctr(&host, &mut state, SHARED_ID, None, "Shared", None);
    type_in_plans(&host, &mut state);

    // Move PLANS locally to SHARED, then cancel the move back to ROOT before sync.
    let _ = call_ok(
        &host,
        &mut state,
        "moveContainer",
        &json!({ "containerId": PLANS_ID, "targetParentId": SHARED_ID }),
    );
    let _ = crate::test_host::cancel_container_move_proto(&host, &mut state, PLANS_ID).unwrap();

    // Server settles the cancelled move showing PLANS verified under SHARED. That server-supplied
    // parent must NOT advance `document_typed_places`, so the queued text still holds!
    server.serve(&host, &mut state);
    assert_eq!(
        server.sent_to("/sync"),
        0,
        "text must not leak after settling cancelled move to SHARED"
    );
    let pending = crate::test_host::list_pending_writes_proto(&host, &mut state, None);
    let held_path = format!("{PLANS_ID}/{SHARED_ID}//");
    assert_eq!(
        pending
            .items
            .iter()
            .find_map(|item| item.held_place.as_ref())
            .expect("held place")
            .held_path,
        held_path,
        "{pending:?}"
    );

    // Explicit confirmation lets the held edit leave.
    assert!(confirm::confirm_place(
        &host,
        &mut state,
        "documents",
        LOCAL_ID,
        &held_path
    ));
    server.serve(&host, &mut state);
    assert_eq!(server.sent_to("/sync"), 1);
}

fn assert_held_child_intent_and_confirm(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut Server,
    signed: SignedUnder,
    endpoint: &str,
) {
    server.serve(host, state);
    if signed == SignedUnder::Private {
        assert_eq!(server.sent_to(endpoint), 1, "honest {endpoint} must send");
        return;
    }
    assert_eq!(server.sent_to(endpoint), 0, "{endpoint} must not leak");
    let pending = crate::test_host::list_pending_writes_proto(host, state, None);
    let held_path = format!("{SUB_ID}/{PLANS_ID}/{SHARED_ID}//");
    let held = pending
        .items
        .iter()
        .find(|item| item.held_place.is_some())
        .expect("held container intent");
    assert_eq!(
        held.object_kind(),
        tearleads_proto::engine::v1::PendingWriteObjectKind::Container
    );
    assert_eq!(held.local_id, SUB_ID);
    assert_eq!(held.held_place.as_ref().unwrap().held_path, held_path);
    let expected_kind = if endpoint == "/move" {
        tearleads_proto::engine::v1::PendingWriteOperationKind::Move
    } else {
        tearleads_proto::engine::v1::PendingWriteOperationKind::Create
    };
    assert!(
        held.operations.iter().any(|op| {
            op.kind() == expected_kind
                && op.refusal_code.as_deref() == Some("folder_place_changed")
                && op.updated_at.is_some()
        }),
        "{held:?}"
    );
    assert!(confirm::confirm_place(
        host,
        state,
        "container-metadata",
        SUB_ID,
        &held_path
    ));
    server.serve(host, state);
    assert_eq!(server.sent_to(endpoint), 1);
}

#[test]
fn new_subfolder_in_spoofed_parent_holds_and_sends_after_confirm() {
    for signed in [SignedUnder::Shared, SignedUnder::Private] {
        let (host, mut state, mut server) = device_showing_plans(signed, ROOT_ID);
        let _ = call_ok(
            &host,
            &mut state,
            "createChildContainer",
            &json!({
                "containerId": SUB_ID, "parentId": PLANS_ID, "organizationId": ORG_ID,
                "name": "Secret Sub", "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
            }),
        );
        assert_held_child_intent_and_confirm(
            &host,
            &mut state,
            &mut server,
            signed,
            "/containers/with-metadata-document",
        );
    }
}

#[test]
fn moving_folder_into_spoofed_destination_holds_and_sends_after_confirm() {
    for signed in [SignedUnder::Shared, SignedUnder::Private] {
        let (host, mut state, actor, other) = setup_foreign_collision_engine();
        let mut rng = HostRng::new(&host);
        let root =
            build_container_fixture_impl(&mut rng, ORG_ID, ROOT_ID, None, None, &actor, None);
        let shared = build_container_fixture_impl(
            &mut rng,
            ORG_ID,
            SHARED_ID,
            None,
            None,
            &other,
            Some(&actor),
        );
        let (above, plans) = match signed {
            SignedUnder::Shared => (
                &shared,
                build_container_fixture_impl(
                    &mut rng,
                    ORG_ID,
                    PLANS_ID,
                    Some((SHARED_ID, &shared)),
                    None,
                    &other,
                    Some(&actor),
                ),
            ),
            SignedUnder::Private => (
                &root,
                build_container_fixture_impl(
                    &mut rng,
                    ORG_ID,
                    PLANS_ID,
                    Some((ROOT_ID, &root)),
                    None,
                    &actor,
                    None,
                ),
            ),
        };
        let sub = build_container_fixture_impl(
            &mut rng,
            ORG_ID,
            SUB_ID,
            Some((ROOT_ID, &root)),
            None,
            &actor,
            None,
        );
        upsert_synced_ctr(&host, &mut state, PLANS_ID, Some(ROOT_ID), "Plans", None);
        upsert_synced_ctr(&host, &mut state, SUB_ID, Some(ROOT_ID), "Sub", None);
        let mut server = Server {
            folders: vec![
                (ROOT_ID, projection_batch(ORG_ID, &[&root])),
                (PLANS_ID, projection_batch(ORG_ID, &[above, &plans])),
                (SUB_ID, projection_batch(ORG_ID, &[&root, &sub])),
            ],
            document: Value::Null,
            sent: Vec::new(),
            asked: Vec::new(),
        };
        let _ = call_ok(
            &host,
            &mut state,
            "moveContainer",
            &json!({ "containerId": SUB_ID, "targetParentId": PLANS_ID }),
        );
        assert_held_child_intent_and_confirm(&host, &mut state, &mut server, signed, "/move");
    }
}
