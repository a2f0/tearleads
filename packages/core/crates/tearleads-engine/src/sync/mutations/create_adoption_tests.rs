use serde_json::{Value, json};
use tearleads_client::repos::containers::ContainerRecord;

use super::verify_adoptable_self_authored_create;

fn sample_container(system_slot: Option<&str>) -> ContainerRecord {
    ContainerRecord {
        id: "ctr-child".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        system_slot: system_slot.map(str::to_owned),
        metadata_document_id: None,
        display_name: Some("Contacts".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        server_created_at: None,
        server_updated_at: None,
        local_created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        local_updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

fn sample_projection(
    parent: Option<&str>,
    signer: &str,
    epoch: u64,
    meta_hash: Option<&str>,
    server_created_at: Option<&str>,
) -> serde_json::Value {
    let mut obj = json!({
        "containerId": "ctr-child",
        "metadataDocumentId": "meta-child",
        "metadataDocument": {
            "documentId": "meta-child",
            "documentManifest": {
                "manifestHash": meta_hash,
            }
        },
        "path": [{
            "manifestHash": "a".repeat(64),
            "state": {
                "containerId": "ctr-child",
                "organizationId": "org-1",
                "parentContainerId": parent,
                "systemSlot": "contacts",
                "metadataDocumentId": "meta-child",
                "epoch": epoch,
            },
            "event": {
                "event": {
                    "eventType": "container.create",
                    "signerUserId": signer,
                    "signedAt": "1999-01-01T00:00:00.000Z",
                }
            }
        }]
    });
    if let Some(ts) = server_created_at {
        obj["createdAt"] = json!(ts);
    }
    obj
}

fn moved_folder_projection(
    birth_parent: &str,
    head_parent: &str,
    birth_signer: &str,
    move_signer: &str,
    birth_org: &str,
    meta_hash: &str,
) -> serde_json::Value {
    let ep1_hash = "1".repeat(64);
    let ep2_hash = "2".repeat(64);
    let ep1 = json!({
        "manifestHash": ep1_hash,
        "state": {
            "containerId": "ctr-child",
            "organizationId": birth_org,
            "parentContainerId": birth_parent,
            "systemSlot": null,
            "metadataDocumentId": "meta-child",
            "epoch": 1,
        },
        "event": {
            "event": {
                "eventType": "container.create",
                "signerUserId": birth_signer,
            }
        }
    });
    let ep2 = json!({
        "manifestHash": ep2_hash,
        "state": {
            "containerId": "ctr-child",
            "organizationId": "org-1",
            "parentContainerId": head_parent,
            "previousManifestHash": ep1_hash,
            "systemSlot": null,
            "metadataDocumentId": "meta-child",
            "epoch": 2,
        },
        "event": {
            "event": {
                "eventType": "container.move",
                "signerUserId": move_signer,
            }
        }
    });
    json!({
        "containerId": "ctr-child",
        "createdAt": "2026-04-07T00:00:09.000Z",
        "metadataDocumentId": "meta-child",
        "metadataDocument": {
            "documentId": "meta-child",
            "documentManifest": {
                "manifestHash": meta_hash,
            }
        },
        "path": [ep2],
        "containerKeks": [{
            "containerId": "ctr-child",
            "containerManifestHistory": [ep1],
        }]
    })
}

#[test]
fn adopts_only_self_authored_epoch1_matching_parent_with_metadata_hash() {
    let ctr = sample_container(Some("contacts"));
    let real_meta_hash = "b".repeat(64);
    let valid = sample_projection(
        Some("ctr-root"),
        "alice",
        1,
        Some(&real_meta_hash),
        Some("2026-04-07T00:00:09.000Z"),
    );
    let verified =
        verify_adoptable_self_authored_create(&valid, &ctr, "org-1", "ctr-root", "alice")
            .expect("self-authored matching create with real metadata manifestHash must adopt");
    assert_eq!(verified.metadata_document_id, "meta-child");
    assert_eq!(verified.metadata_manifest_hash, real_meta_hash);
    assert_eq!(verified.birth_parent_id, "ctr-root");
    assert_eq!(verified.head_parent_id, "ctr-root");
    // Must use server createdAt and NEVER client-signed event.signedAt ("1999-01-01...").
    assert_eq!(verified.server_created_at, "2026-04-07T00:00:09.000Z");

    // When server createdAt is absent, returns empty string (caller uses local clock now_iso, never event.signedAt).
    let no_server_ts = sample_projection(Some("ctr-root"), "alice", 1, Some(&real_meta_hash), None);
    let verified_no_ts =
        verify_adoptable_self_authored_create(&no_server_ts, &ctr, "org-1", "ctr-root", "alice")
            .expect("missing server createdAt delegates to now_iso");
    assert_eq!(verified_no_ts.server_created_at, "");

    // SECURITY: missing or empty metadataDocument.documentManifest.manifestHash MUST refuse adoption
    // (never silently substituting the container leaf manifestHash or "").
    let missing_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, None, None);
    assert!(
        verify_adoptable_self_authored_create(
            &missing_meta_hash,
            &ctr,
            "org-1",
            "ctr-root",
            "alice"
        )
        .is_err()
    );
    let empty_meta_hash = sample_projection(Some("ctr-root"), "alice", 1, Some(""), None);
    assert!(
        verify_adoptable_self_authored_create(&empty_meta_hash, &ctr, "org-1", "ctr-root", "alice")
            .is_err()
    );

    // SECURITY (#3950): foreign signer, root container, wrong systemSlot parent,
    // or epoch >= 2 without verified epoch-1 lineage must refuse adoption.
    let foreign = sample_projection(Some("ctr-root"), "mallory", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&foreign, &ctr, "org-1", "ctr-root", "alice")
            .is_err()
    );
    let wrong_slot_parent =
        sample_projection(Some("ctr-other"), "alice", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(
            &wrong_slot_parent,
            &ctr,
            "org-1",
            "ctr-root",
            "alice"
        )
        .is_err()
    );
    let root_c = sample_projection(None, "alice", 1, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&root_c, &ctr, "org-1", "ctr-root", "alice").is_err()
    );
    let ep2 = sample_projection(Some("ctr-root"), "alice", 2, Some(&real_meta_hash), None);
    assert!(
        verify_adoptable_self_authored_create(&ep2, &ctr, "org-1", "ctr-root", "alice").is_err()
    );
}

#[test]
fn adopts_moved_folder_through_verified_epoch1_birth_lineage_and_refuses_foreign_birth() {
    let folder = sample_container(None);
    let real_meta_hash = "c".repeat(64);

    // Peer moved Alice's folder from ctr-drafts -> ctr-archive (epoch 2).
    let moved_by_peer = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "alice",
        "bob",
        "org-1",
        &real_meta_hash,
    );
    let verified = verify_adoptable_self_authored_create(
        &moved_by_peer,
        &folder,
        "org-1",
        "ctr-drafts",
        "alice",
    )
    .expect("peer-moved self-authored folder with full epoch-1 lineage must adopt");
    assert_eq!(verified.birth_parent_id, "ctr-drafts");
    assert_eq!(verified.head_parent_id, "ctr-archive");
    assert_eq!(verified.metadata_document_id, "meta-child");
    assert_eq!(verified.metadata_manifest_hash, real_meta_hash);

    // Local user also moved the ordinary folder before hydration (expected_parent = ctr-work).
    let verified_local_move = verify_adoptable_self_authored_create(
        &moved_by_peer,
        &folder,
        "org-1",
        "ctr-work",
        "alice",
    )
    .expect("local pre-hydration move on self-authored ordinary folder must adopt");
    assert_eq!(verified_local_move.birth_parent_id, "ctr-drafts");
    assert_eq!(verified_local_move.head_parent_id, "ctr-archive");

    // SECURITY: epoch-2 folder moved by Alice whose epoch-1 birth was signed by Mallory MUST fail as foreign.
    let foreign_birth = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "mallory",
        "alice",
        "org-1",
        &real_meta_hash,
    );
    assert!(
        verify_adoptable_self_authored_create(
            &foreign_birth,
            &folder,
            "org-1",
            "ctr-drafts",
            "alice"
        )
        .unwrap_err()
        .starts_with("foreign_container_create:")
    );

    // Incomplete lineage (missing epoch-1 predecessor) MUST route to revalidation_refused, not foreign.
    let mut truncated = moved_by_peer;
    truncated["containerKeks"][0]["containerManifestHistory"] = json!([]);
    assert!(
        verify_adoptable_self_authored_create(&truncated, &folder, "org-1", "ctr-drafts", "alice")
            .unwrap_err()
            .starts_with("revalidation_refused:")
    );

    // SECURITY: epoch-1 birth in a different organization MUST fail.
    let foreign_org = moved_folder_projection(
        "ctr-drafts",
        "ctr-archive",
        "alice",
        "alice",
        "org-other",
        &real_meta_hash,
    );
    assert!(
        verify_adoptable_self_authored_create(
            &foreign_org,
            &folder,
            "org-1",
            "ctr-drafts",
            "alice"
        )
        .is_err()
    );
}

pub(crate) fn seed_local_pending_create(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    parent_id: &str,
    intent_id: &str,
    now: &str,
) {
    use tearleads_client::repos::containers::upsert_container;
    use tearleads_client::repos::intents::{
        LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
        upsert_local_intent,
    };
    let mut rec = sample_container(None);
    rec.id = id.to_owned();
    rec.parent_id = Some(parent_id.to_owned());
    rec.local_created_at = now.to_owned();
    rec.local_updated_at = now.to_owned();
    upsert_container(db, &rec).expect("seed local container");
    upsert_local_intent(
        db,
        &LocalIntentRecord {
            id: intent_id.to_owned(),
            lane: LocalIntentLane::ContainerCreate,
            subject_id: id.to_owned(),
            intent_type: "container.create".to_owned(),
            local_id: None,
            target_container_id: parent_id.to_owned(),
            source_container_id: None,
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            hold: LocalIntentHold::None,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: now.to_owned(),
            updated_at: now.to_owned(),
        },
    )
    .expect("seed pending create intent");
}

pub(crate) fn crawl_parent_page_once(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    clock: &crate::test_support::FixedClock,
    parent_id: &str,
    items: &Value,
    tombstones: &Value,
    rev: &str,
    ts: &str,
) {
    use crate::sync::containers::crawl_container_parent_lane;
    use crate::sync::tests::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};

    let page = json!({
        "results": [{
            "laneId": format!("parent:{parent_id}"),
            "page": { "items": items, "tombstones": tombstones, "hasMore": false, "nextWatermark": Value::Null }
        }]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &page)]);
    let mut client = authed_client(&mut http, clock);
    let _ = crawl_container_parent_lane(db, &mut client, Some(parent_id), rev, ts)
        .expect("crawl parent");
}

#[test]
fn post_hydration_move_cancel_retargets_unsynced_container_create() {
    use tearleads_client::repos::containers::get_container;
    use tearleads_client::repos::intent_ops::{
        AdoptionPlacementInput, SettleContainerCreateInput, get_local_intent,
        settle_container_create_intent_cas,
    };
    use tearleads_client::repos::intents::{LocalIntentLane, upsert_local_intent};

    use crate::editing::container_move::{cancel_container_move, move_container};
    use crate::sync::tests::sync_root_membership_tests::{
        T0, T1, T2, full_item, open_test_db, seed_ctr,
    };
    use crate::test_support::TestRng;

    let (_dir, mut db, clock) = open_test_db("move-cancel-retargets-create", 0x5f);
    for id in ["drafts", "work", "home"] {
        seed_ctr(&mut db, id, None, "admin", true, None);
    }
    seed_local_pending_create(&mut db, "folder-f", "drafts", "ic-f", T0);

    let mut rng = TestRng(0x5f);
    let _ = move_container(&mut db, &mut rng, "folder-f", "work", T0).expect("drafts->work");
    let mut item = full_item("folder-f", "admin", None);
    item["parentId"] = json!("drafts");
    let (items, empty) = (json!([item]), json!([]));
    crawl_parent_page_once(&mut db, &clock, "drafts", &items, &empty, "r1", T1);
    let _ = move_container(&mut db, &mut rng, "folder-f", "home", T1).expect("work->home");
    crawl_parent_page_once(&mut db, &clock, "drafts", &items, &empty, "r2", T2);
    let mv = get_local_intent(&mut db, LocalIntentLane::ContainerMove, "folder-f")
        .expect("mv")
        .expect("mv");
    assert_eq!(mv.source_container_id.as_deref(), Some("drafts"));

    // Move Home -> Drafts queues the way back AND retargets container.create to Drafts.
    let back = move_container(&mut db, &mut rng, "folder-f", "drafts", T2).expect("move back");
    assert!(back.intent_enqueued);
    let mv = get_local_intent(&mut db, LocalIntentLane::ContainerMove, "folder-f")
        .expect("m")
        .expect("m");
    assert_eq!(mv.target_container_id, "drafts");
    let create = get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "folder-f")
        .expect("c")
        .expect("c");
    assert_eq!(create.target_container_id, "drafts");

    // Explicit cancel_container_move also retargets an unsynced container.create.
    let _ = move_container(&mut db, &mut rng, "folder-f", "work", T2).expect("drafts->work");
    let mut stale = create;
    stale.target_container_id = "home".to_owned();
    upsert_local_intent(&mut db, &stale).expect("stale target");
    assert!(
        cancel_container_move(&mut db, &mut rng, "folder-f", "2026-04-01T00:03:00.000Z")
            .expect("cancel")
            .cancelled
    );
    let create = get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "folder-f")
        .expect("c")
        .expect("c");
    assert_eq!(create.target_container_id, "drafts");

    assert!(
        settle_container_create_intent_cas(
            &mut db,
            &SettleContainerCreateInput {
                container_id: "folder-f",
                expected_id: &create.id,
                expected_updated_at: &create.updated_at,
                remote_container_id: "folder-f",
                remote_metadata_document_id: "meta-f",
                remote_metadata_access_state_hash: "mh-f",
                server_timestamp: T1,
                now_iso: "2026-04-01T00:04:00.000Z",
                adoption_placement: Some(AdoptionPlacementInput {
                    birth_parent_id: "drafts",
                    remote_parent_id: "drafts",
                    desired_parent_id: &create.target_container_id,
                    owed_move_intent_id: None,
                }),
            },
        )
        .expect("settle create")
    );
    assert_eq!(
        get_container(&mut db, "folder-f")
            .expect("f")
            .expect("f")
            .parent_id
            .as_deref(),
        Some("drafts")
    );
    assert!(
        get_local_intent(&mut db, LocalIntentLane::ContainerMove, "folder-f")
            .expect("m")
            .is_none()
    );
}

#[test]
fn moving_local_child_out_of_hydrated_foreign_folder_allows_discarding_foreign() {
    use crate::editing::container_move::move_container;
    use crate::sync::tests::sync_root_membership_tests::{T0, T1, open_test_db, seed_ctr};
    use crate::test_support::TestRng;
    use tearleads_client::repos::containers::count_pending_container_intents;
    use tearleads_client::repos::intent_ops::{
        discard_blocked_local_container_create, get_local_intent,
    };
    use tearleads_client::repos::intents::{
        LocalIntentLane, LocalIntentSyncStatus, upsert_local_intent,
    };

    let (_dir, mut db, _clock) = open_test_db("discard-foreign-after-child-move", 0x62);
    seed_ctr(&mut db, "root-1", None, "admin", true, None);
    seed_ctr(&mut db, "safe-dst", Some("root-1"), "admin", true, None);
    seed_local_pending_create(&mut db, "foreign-f", "root-1", "ic-for", T0);
    seed_ctr(&mut db, "foreign-f", Some("root-1"), "admin", false, None);
    let mut f_int = get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "foreign-f")
        .expect("f")
        .expect("f");
    f_int.sync_status = LocalIntentSyncStatus::Blocked;
    f_int.failure_code = Some("foreign_container_create".to_owned());
    upsert_local_intent(&mut db, &f_int).expect("block foreign");

    seed_local_pending_create(&mut db, "child-c", "foreign-f", "ic-child", T0);
    let mut rng = TestRng(0x62);
    let _ = move_container(&mut db, &mut rng, "child-c", "safe-dst", T1).expect("move child out");
    let child_int = get_local_intent(&mut db, LocalIntentLane::ContainerCreate, "child-c")
        .expect("c")
        .expect("c");
    assert_eq!(child_int.source_container_id.as_deref(), Some("foreign-f"));
    assert_eq!(
        count_pending_container_intents(&mut db, "foreign-f").expect("cnt"),
        0
    );
    assert!(discard_blocked_local_container_create(&mut db, "foreign-f").expect("discard foreign"));
}
