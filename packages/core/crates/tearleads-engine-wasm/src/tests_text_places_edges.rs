use super::*;
use crate::host_bridge::HostRng;
use crate::tests_child_projection_fixtures::{build_container_fixture_impl, projection_batch};
use crate::tests_intent_replay_extra::upsert_synced_ctr;
use crate::tests_live_sync::USER_ID;
use crate::tests_live_sync_fixtures::build_doc_projection_for_container;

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
