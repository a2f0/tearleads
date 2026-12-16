//! Security and recovery regression tests for hydrated `container.create`
//! adoption and `409 -> 404` peer-delete parent-lane reconciliation.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::intent_ops::{
    AdoptionPlacementInput, SettleContainerCreateInput, get_local_intent,
    new_container_move_intent, settle_container_create_intent_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentSyncStatus, list_all_local_intents, upsert_local_intent,
};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;

use crate::host_bridge::HostStoragePort;
use crate::tests_intent_replay_and_seed::wrap_container_projection_batch;
use crate::tests_intent_replay_extra::{first_http_body_utf8, upsert_synced_ctr};
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
    install_credentials_with_foreign_signer,
};
use crate::tests_mutations::ROOT_ID;

fn create_child_id(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    name: &str,
) -> String {
    call_ok(
        host,
        state,
        "createChildContainer",
        &json!({
            "parentId": ROOT_ID,
            "organizationId": ORG_ID,
            "name": name,
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    )["container"]["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn hydrated_container_create_refuses_foreign_listing_instead_of_settling_blindly() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let foreign = LiveActor::new(97, ORG_ID, "foreign-user-2", "foreign-dev-2");
    install_credentials_with_foreign_signer(&host, &mut state, &actor, &foreign, RUNTIME_SEED);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);

    let child_id = create_child_id(&host, &mut state, "HydratedCollision");

    // Simulate unsigned discovery hydrating server_created_at & metadata_document_id
    // while the local container.create intent is still pending.
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": child_id,
            "organizationId": ORG_ID,
            "parentId": ROOT_ID,
            "metadataDocumentId": "meta-foreign-hydrated",
            "displayName": "HydratedCollision",
            "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:05.000Z"
        }),
    );

    let step1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, method1, url1, _) =
        find_http_effect(&step1).expect("hydrated create must verify projection before settling");
    assert_eq!(method1, "POST");
    assert!(
        url1.contains("/containers/writer-projections/query"),
        "expected projection query, got {url1}"
    );
    assert!(
        first_http_body_utf8(&step1).contains(&child_id),
        "must query hydrated child projection"
    );

    let foreign_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        &child_id,
        "30000000-0000-4000-8000-000000000097",
        &foreign,
    );
    let step2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &wrap_container_projection_batch(&foreign_fixture.projection, &child_id),
    );
    assert!(step2["pendingHttpRequestId"].is_null());

    let mut storage = HostStoragePort::new(&host);
    let intents: Vec<_> = list_all_local_intents(&mut storage, 64)
        .unwrap()
        .into_iter()
        .filter(|i| i.lane == LocalIntentLane::ContainerCreate && i.subject_id == child_id)
        .collect();
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        intents[0].failure_code.as_deref(),
        Some("foreign_container_create")
    );
}

fn assert_parked_destination_deleted(host: &crate::test_host::NativeCallbackHost, child_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let intent = list_all_local_intents(&mut storage, 64)
        .unwrap()
        .into_iter()
        .find(|i| i.lane == LocalIntentLane::ContainerCreate && i.subject_id == child_id)
        .expect("create intent parked");
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Unavailable);
    assert_eq!(intent.failure_code.as_deref(), Some("destination_deleted"));
    assert!(
        get_container(&mut storage, child_id).unwrap().is_some(),
        "LocalWorkSurvives: unsigned 404 must not delete local container row"
    );
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, child_id)
            .unwrap()
            .is_some(),
        "LocalWorkSurvives: unsigned 404 must not delete local metadata row"
    );
}

#[test]
fn container_create_409_then_404_parks_destination_deleted_and_reconciles_tombstone() {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let root_fixture = build_doc_projection_fixture(
        &host,
        ORG_ID,
        ROOT_ID,
        "30000000-0000-4000-8000-000000000098",
        &actor,
    );

    let child_id = create_child_id(&host, &mut state, "PeerDeleted");

    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (req1, _, url1, _) = find_http_effect(&s1).expect("parent projection fetch");
    assert!(url1.contains("/containers/writer-projections/query"));

    let s2 = deliver_http_json(
        &host,
        &mut state,
        req1,
        200,
        &wrap_container_projection_batch(&root_fixture.projection, ROOT_ID),
    );
    let (req2, _, url2, _) =
        find_http_effect(&s2).expect("POST /containers/with-metadata-document");
    assert!(url2.contains("/containers/with-metadata-document"));

    let s3 = deliver_http_json(
        &host,
        &mut state,
        req2,
        409,
        &json!({ "code": "container_manifest_already_exists", "error": "already exists" }),
    );
    let (req3, _, url3, _) = find_http_effect(&s3).expect("adoption projection fetch");
    assert!(url3.contains("/containers/writer-projections/query"));

    let s4 = deliver_http_json(
        &host,
        &mut state,
        req3,
        404,
        &json!({ "code": "container_not_found", "error": "not found" }),
    );
    assert_parked_destination_deleted(&host, &child_id);

    let (req4, _, url4, _) =
        find_http_effect(&s4).expect("404 adoption must schedule parent-lane crawl");
    assert!(
        url4.contains("/containers/parent-lanes/query"),
        "url={url4}"
    );
    assert!(first_http_body_utf8(&s4).contains(&format!("parent:{ROOT_ID}")));

    // Parent lane returns deletion tombstone -> settles parked create + birth seed.
    let s5 = deliver_http_json(
        &host,
        &mut state,
        req4,
        200,
        &json!({
            "results": [{
                "laneId": format!("parent:{ROOT_ID}"),
                "page": {
                    "items": [],
                    "tombstones": [{
                        "containerId": child_id,
                        "parentId": ROOT_ID,
                        "reason": "deleted",
                        "updatedAt": "2026-04-07T00:00:10.000Z"
                    }],
                    "hasMore": false,
                    "nextWatermark": null
                }
            }]
        }),
    );
    assert!(s5["pendingHttpRequestId"].is_null());

    let mut storage = HostStoragePort::new(&host);
    assert!(get_container(&mut storage, &child_id).unwrap().is_none());
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, &child_id)
            .unwrap()
            .is_none()
    );
    assert!(
        list_all_local_intents(&mut storage, 64)
            .unwrap()
            .into_iter()
            .all(|i| i.subject_id != child_id)
    );
}

#[test]
fn adopted_create_settlement_drops_matching_queued_move_and_rebases_divergent_move() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    for (id, name) in [
        ("drafts", "Drafts"),
        ("archive", "Archive"),
        ("work", "Work"),
    ] {
        upsert_synced_ctr(&host, &mut state, id, Some(ROOT_ID), name, None);
    }
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:03:00.000Z";
    let hash = "a".repeat(64);
    for (cid, queued_target, remote_parent) in [
        ("sub-match", "archive", "archive"),
        ("sub-rebase", "work", "archive"),
    ] {
        upsert_synced_ctr(&host, &mut state, cid, Some(queued_target), cid, None);
        let create = crate::sync_intent_reconcile::tests::seed_create_intent_only(
            &mut storage,
            cid,
            queued_target,
            LocalIntentSyncStatus::Pending,
            None,
            now,
        );
        upsert_local_intent(
            &mut storage,
            &new_container_move_intent(
                format!("mv-{cid}"),
                cid,
                queued_target,
                "drafts".to_owned(),
                false,
                now.to_owned(),
                now,
            ),
        )
        .unwrap();
        assert!(
            settle_container_create_intent_cas(
                &mut storage,
                &SettleContainerCreateInput {
                    container_id: cid,
                    expected_id: &create.id,
                    expected_updated_at: &create.updated_at,
                    remote_container_id: cid,
                    remote_metadata_document_id: &format!("meta-{cid}"),
                    remote_metadata_access_state_hash: &hash,
                    server_timestamp: now,
                    now_iso: now,
                    adoption_placement: Some(AdoptionPlacementInput {
                        birth_parent_id: "drafts",
                        remote_parent_id: remote_parent,
                        desired_parent_id: "drafts",
                        owed_move_intent_id: None,
                    }),
                },
            )
            .unwrap()
        );
    }

    assert!(
        get_local_intent(&mut storage, LocalIntentLane::ContainerMove, "sub-match")
            .unwrap()
            .is_none()
    );
    let matched = get_container(&mut storage, "sub-match").unwrap().unwrap();
    assert_eq!(matched.parent_id.as_deref(), Some("archive"));

    let rebased = get_local_intent(&mut storage, LocalIntentLane::ContainerMove, "sub-rebase")
        .unwrap()
        .expect("divergent move survives");
    assert_eq!(rebased.target_container_id, "work");
    assert_eq!(rebased.source_container_id.as_deref(), Some("archive"));
    let moved = get_container(&mut storage, "sub-rebase").unwrap().unwrap();
    assert_eq!(moved.parent_id.as_deref(), Some("work"));
}

#[test]
fn divergent_adopted_create_without_owed_move_id_returns_error() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    for (id, name) in [("drafts", "D"), ("archive", "A"), ("work", "W")] {
        upsert_synced_ctr(&host, &mut state, id, Some(ROOT_ID), name, None);
    }
    upsert_synced_ctr(&host, &mut state, "sub-missing-id", Some("work"), "M", None);
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:03:00.000Z";
    let hash = "a".repeat(64);
    let c3 = crate::sync_intent_reconcile::tests::seed_create_intent_only(
        &mut storage,
        "sub-missing-id",
        "work",
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    assert!(
        settle_container_create_intent_cas(
            &mut storage,
            &SettleContainerCreateInput {
                container_id: "sub-missing-id",
                expected_id: &c3.id,
                expected_updated_at: &c3.updated_at,
                remote_container_id: "sub-missing-id",
                remote_metadata_document_id: "meta-sub-missing-id",
                remote_metadata_access_state_hash: &hash,
                server_timestamp: now,
                now_iso: now,
                adoption_placement: Some(AdoptionPlacementInput {
                    birth_parent_id: "drafts",
                    remote_parent_id: "archive",
                    desired_parent_id: "work",
                    owed_move_intent_id: None,
                }),
            },
        )
        .is_err()
    );
}

#[test]
fn live_hydration_wakes_non_terminal_parked_creates_and_preserves_intended_slot() {
    use crate::sync_intent_reconcile::tests::{
        create_intent, make_ctr, parent_page, run_parent_crawl, seed_create,
    };
    let (host, _state) = crate::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:04:00.000Z";
    tearleads_client::repos::containers::upsert_container(
        &mut storage,
        &make_ctr("parent-1", "root-1", None, true, now),
    )
    .unwrap();
    for (id, status, code) in [
        (
            "wake-denied",
            LocalIntentSyncStatus::Denied,
            Some("write_access_denied"),
        ),
        (
            "wake-blocked",
            LocalIntentSyncStatus::Blocked,
            Some("path_too_deep"),
        ),
        (
            "wake-missing",
            LocalIntentSyncStatus::Unavailable,
            Some("missing_local_container"),
        ),
        (
            "stay-foreign",
            LocalIntentSyncStatus::Blocked,
            Some("foreign_container_create"),
        ),
    ] {
        let _ = seed_create(&mut storage, id, "parent-1", 1, status, code, now);
    }

    let live_item = |id: &str, slot: serde_json::Value| {
        json!({
            "id": id, "organizationId": "org-1", "parentId": "parent-1",
            "systemSlot": slot, "metadataDocumentId": format!("meta-{id}"),
            "effectiveAccessLevel": "admin", "createdAt": now, "updatedAt": now,
        })
    };
    let page = parent_page(
        "parent:parent-1",
        &json!([
            live_item("wake-denied", json!("contacts")),
            live_item("wake-blocked", serde_json::Value::Null),
            live_item("wake-missing", serde_json::Value::Null),
            live_item("stay-foreign", serde_json::Value::Null),
        ]),
        &json!([]),
        &serde_json::Value::Null,
    );
    let out = run_parent_crawl(&mut storage, Some("parent-1"), vec![page], now).unwrap();
    assert!(out.woken_create_intents);

    for id in ["wake-denied", "wake-blocked", "wake-missing"] {
        let intent = create_intent(&mut storage, id).unwrap();
        assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending, "{id}");
        assert!(intent.failure_code.is_none(), "{id} cleared failure_code");
    }
    // Terminal foreign_container_create stays parked even when listed live.
    let foreign = create_intent(&mut storage, "stay-foreign").unwrap();
    assert_eq!(foreign.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        foreign.failure_code.as_deref(),
        Some("foreign_container_create")
    );
    // Unsigned listing cannot overwrite intended local system_slot on unadopted folder.
    let hydrated = get_container(&mut storage, "wake-denied").unwrap().unwrap();
    assert_eq!(hydrated.system_slot, None);
    assert_eq!(hydrated.organization_id, "org-1");
}
