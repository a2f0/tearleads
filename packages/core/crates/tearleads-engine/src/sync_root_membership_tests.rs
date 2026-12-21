#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::containers::{
    TombstoneReason, get_container, record_container_tombstone, upsert_container,
};
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    get_document_lane_revalidation, list_owed_document_lane_containers,
    save_container_sync_watermark,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::containers::{
    ROOT_MEMBERSHIP_FULL_LANE_ID, ROOT_MEMBERSHIP_LANE_ID, crawl_root_parent_lane_with_membership,
};
use crate::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use crate::sync::http::SessionContext;
use crate::sync_coordinator_tests::RecordingExecutor;
use crate::sync_realtime_tests::MockWs;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container, seed_document_stub,
};

pub(crate) const T0: &str = "2026-04-01T00:00:00.000Z";
pub(crate) const T1: &str = "2026-04-01T00:01:00.000Z";
pub(crate) const T2: &str = "2026-04-01T00:02:00.000Z";

pub(crate) fn open_test_db(
    name: &str,
    seed: u8,
) -> (
    TempTestDir,
    tearleads_sqlite::NativeSqliteConnection,
    FixedClock,
) {
    let dir = TempTestDir::new(name);
    let db = open_chacha_db(&dir, "sweep.db", seed);
    (dir, db, FixedClock(1_765_000_000_000))
}

fn req_json(req: &HttpRequest) -> Value {
    serde_json::from_slice(&req.body).unwrap()
}

pub(crate) fn seed_ctr(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    parent_id: Option<&str>,
    level: &str,
    root_member: bool,
    system_slot: Option<String>,
) {
    seed_container(db, id, "org-1", parent_id, root_member);
    let mut rec = get_container(db, id).unwrap().unwrap();
    level.clone_into(&mut rec.effective_access_level);
    rec.system_slot = system_slot;
    upsert_container(db, &rec).unwrap();
}

pub(crate) fn seed_doc(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    app_kind: &str,
    local_id: &str,
    server_id: &str,
    level: &str,
) {
    seed_document_stub(db, app_kind, local_id, server_id);
    let mut rec = get_document(db, app_kind, local_id).unwrap().unwrap();
    level.clone_into(&mut rec.effective_access_level);
    let _ = upsert_document(db, &rec).unwrap();
}

pub(crate) fn save_wm(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    lane: &ContainerSyncLane,
    id: &str,
    ts: &str,
) {
    let wm = ContainerSyncWatermark {
        watermark_updated_at: ts.to_owned(),
        watermark_id: id.to_owned(),
        updated_at: ts.to_owned(),
    };
    let _ = save_container_sync_watermark(db, lane, &wm, Some(ts)).unwrap();
}

pub(crate) fn save_root_wm(db: &mut tearleads_sqlite::NativeSqliteConnection, id: &str, ts: &str) {
    save_wm(db, &ContainerSyncLane::Parent(None), id, ts);
}

pub(crate) fn ids_item(id: &str, level: &str) -> Value {
    json!({
        "id": id,
        "organizationId": "org-1",
        "parentId": Value::Null,
        "effectiveAccessLevel": level,
        "systemSlot": Value::Null,
    })
}

pub(crate) fn full_item(id: &str, level: &str, restoration_id: Option<&str>) -> Value {
    json!({
        "id": id,
        "organizationId": "org-1",
        "parentId": Value::Null,
        "systemSlot": Value::Null,
        "metadataDocumentId": format!("meta-{id}"),
        "effectiveAccessLevel": level,
        "restorationId": restoration_id,
        "hasChildContainers": false,
        "createdAt": T0,
        "updatedAt": T1,
    })
}

pub(crate) fn paired_resp(ids_items: &[Value], has_more: bool, next_wm: &Value) -> Value {
    json!({
        "results": [
            { "laneId": "root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null } },
            { "laneId": ROOT_MEMBERSHIP_LANE_ID, "idsPage": { "items": ids_items, "hasMore": has_more, "nextWatermark": next_wm } },
        ]
    })
}

pub(crate) fn crawl_root(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    http: &mut ScriptedHttp,
    clock: &FixedClock,
    rev: &str,
    ts: &str,
) -> crate::sync::containers::ParentLaneCrawlOutcome {
    let mut client = authed_client(http, clock);
    crawl_root_parent_lane_with_membership(db, &mut client, &StringSet::new(), rev, ts).unwrap()
}

pub(crate) fn assert_ctr_lvl(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    expected: &str,
) {
    let row = get_container(db, id).unwrap().unwrap();
    assert_eq!(row.effective_access_level, expected, "container {id}");
}

pub(crate) fn assert_doc_lvl(
    db: &mut tearleads_sqlite::NativeSqliteConnection,
    kind: &str,
    id: &str,
    expected: &str,
) {
    let row = get_document(db, kind, id).unwrap().unwrap();
    assert_eq!(row.effective_access_level, expected, "doc {kind}/{id}");
}

fn make_authed_engine() -> SyncEngine {
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: "u1".to_owned(),
        device_id: "d1".to_owned(),
    });
    engine
        .set_session(SessionContext {
            token: "tok-1".to_owned(),
            user_id: "u1".to_owned(),
            issued_at_ms: 1_765_000_000_000,
            login_ws_ticket: None,
        })
        .unwrap();
    engine.load_organization_pauses(
        StringSet::new(),
        tearleads_core::canonical::StringMap::new(),
    );
    engine
}

#[test]
fn warm_ids_only_sweep_propagates_policy_upgrade_and_downgrade_with_zero_fallback() {
    let (_dir, mut db, clock) = open_test_db("root-membership-policy", 0x51);

    seed_ctr(&mut db, "root-f", None, "read", true, None);
    seed_ctr(&mut db, "sub-g", Some("root-f"), "read", false, None);
    seed_doc(
        &mut db,
        "container-metadata",
        "root-f",
        "meta-root-f",
        "read",
    );
    seed_doc(&mut db, "container-metadata", "sub-g", "meta-sub-g", "read");
    seed_doc(&mut db, "documents", "loc-n", "srv-n", "read");
    replace_document_container_links(&mut db, "srv-n", &["sub-g"], T0).unwrap();
    save_root_wm(&mut db, "root-f", T0);

    let quiet_resp = paired_resp(&[ids_item("root-f", "read")], false, &Value::Null);
    let mut http_q = ScriptedHttp::new(vec![json_resp(200, &quiet_resp)]);
    let out_q = crawl_root(&mut db, &mut http_q, &clock, "r1", T1);
    assert_eq!(http_q.seen.len(), 1);
    let lanes = req_json(&http_q.seen[0])["lanes"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(lanes.len(), 2);
    assert_eq!(lanes[0]["laneId"], "root");
    assert!(lanes[0].get("idsOnly").is_none());
    assert_eq!(lanes[1]["laneId"], ROOT_MEMBERSHIP_LANE_ID);
    assert_eq!(lanes[1]["idsOnly"], true);
    assert!(lanes[1]["watermark"].is_null());
    assert!(!out_q.access_changed);
    assert_eq!(out_q.updated_document_count, 0);

    let up_resp = paired_resp(&[ids_item("root-f", "write")], false, &Value::Null);
    let mut http_u = ScriptedHttp::new(vec![json_resp(200, &up_resp)]);
    let out_u = crawl_root(&mut db, &mut http_u, &clock, "r2", T1);
    assert_eq!(http_u.seen.len(), 1);
    assert!(out_u.access_changed);
    assert_eq!(out_u.updated_document_count, 3);
    assert_ctr_lvl(&mut db, "sub-g", "write");
    assert_doc_lvl(&mut db, "documents", "loc-n", "write");
    assert_doc_lvl(&mut db, "container-metadata", "sub-g", "write");

    let mut http_d = ScriptedHttp::new(vec![json_resp(200, &quiet_resp)]);
    let out_d = crawl_root(&mut db, &mut http_d, &clock, "r3", T2);
    assert_eq!(http_d.seen.len(), 1);
    assert!(out_d.access_changed);
    assert_ctr_lvl(&mut db, "sub-g", "read");
    assert_doc_lvl(&mut db, "documents", "loc-n", "read");
}

#[test]
fn ids_only_missing_root_triggers_fallback_preserving_watermark_and_fences() {
    let (_dir, mut db, clock) = open_test_db("root-membership-fallback", 0x52);

    seed_ctr(&mut db, "held-root", None, "read", true, None);
    let _ =
        record_container_tombstone(&mut db, "deleted-root", TombstoneReason::Deleted, T0).unwrap();
    let _ = record_container_tombstone(&mut db, "revoked-root", TombstoneReason::AccessRevoked, T0)
        .unwrap();
    save_root_wm(&mut db, "held-root", T0);

    let del_only = paired_resp(
        &[
            ids_item("held-root", "read"),
            ids_item("deleted-root", "admin"),
        ],
        false,
        &Value::Null,
    );
    let mut http1 = ScriptedHttp::new(vec![json_resp(200, &del_only)]);
    let _ = crawl_root(&mut db, &mut http1, &clock, "r1", T1);
    assert_eq!(http1.seen.len(), 1);

    let rid = "c".repeat(64);
    let pass1 = paired_resp(
        &[
            ids_item("held-root", "read"),
            ids_item("new-root", "write"),
            ids_item("revoked-root", "write"),
        ],
        false,
        &Value::Null,
    );
    let fallback_resp = json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_FULL_LANE_ID,
            "page": {
                "items": [
                    full_item("held-root", "read", None),
                    full_item("new-root", "write", None),
                    full_item("revoked-root", "write", Some(&rid)),
                ],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "revoked-root", "updatedAt": T2 }
            }
        }]
    });
    let mut http2 = ScriptedHttp::new(vec![json_resp(200, &pass1), json_resp(200, &fallback_resp)]);
    let out = crawl_root(&mut db, &mut http2, &clock, "r2", T2);
    assert_eq!(http2.seen.len(), 2);
    assert_eq!(
        req_json(&http2.seen[1])["lanes"][0]["laneId"],
        ROOT_MEMBERSHIP_FULL_LANE_ID
    );
    assert!(out.hydrated_container_ids.contains(&"new-root".to_owned()));
    // The server's mark shows no removed folder. Its signed state is read for that.
    assert_eq!(out.fenced_container_ids, ["revoked-root"]);
    assert!(out.owes_restoration);
    assert!(!out.hydrated_container_ids.contains(&"held-root".to_owned()));
    let owed = list_owed_document_lane_containers(&mut db).unwrap();
    assert!(owed.contains(&"new-root".to_owned()));
    assert!(!owed.contains(&"held-root".to_owned()));
    let wm = get_container_sync_watermark(&mut db, &ContainerSyncLane::Parent(None))
        .unwrap()
        .unwrap();
    assert_eq!(
        (wm.watermark_id.as_str(), wm.watermark_updated_at.as_str()),
        ("held-root", T0)
    );
}

#[test]
fn paginated_ids_only_and_failure_abort_never_reconcile_partial_state() {
    let (_dir, mut db, clock) = open_test_db("root-membership-paging", 0x53);

    seed_ctr(&mut db, "root-a", None, "read", true, None);
    seed_ctr(&mut db, "root-b", None, "read", true, None);
    save_root_wm(&mut db, "root-b", T0);

    let p1 = paired_resp(
        &[ids_item("root-a", "write")],
        true,
        &json!({ "id": "root-a", "updatedAt": T0 }),
    );
    let p2_fail = json!({
        "results": [{ "laneId": ROOT_MEMBERSHIP_LANE_ID, "failure": { "status": 409, "error": "retry" } }]
    });
    let mut http_fail = ScriptedHttp::new(vec![json_resp(200, &p1), json_resp(200, &p2_fail)]);
    assert!(
        crawl_root(&mut db, &mut http_fail, &clock, "r1", T1)
            .lane_failure
            .is_some()
    );
    assert_ctr_lvl(&mut db, "root-a", "read");

    let p2_ok = json!({
        "results": [{
            "laneId": ROOT_MEMBERSHIP_LANE_ID,
            "idsPage": {
                "items": [ids_item("root-b", "admin")],
                "hasMore": false,
                "nextWatermark": { "id": "root-b", "updatedAt": T0 }
            }
        }]
    });
    let mut http_ok = ScriptedHttp::new(vec![json_resp(200, &p1), json_resp(200, &p2_ok)]);
    assert!(
        crawl_root(&mut db, &mut http_ok, &clock, "r2", T2)
            .lane_failure
            .is_none()
    );
    assert_ctr_lvl(&mut db, "root-a", "write");
    assert_ctr_lvl(&mut db, "root-b", "admin");
}

pub(crate) fn seed_org_root_and_roster(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let roster_slot = derive_organization_roster_profile_container_system_slot("org-1").unwrap();
    seed_ctr(db, "org-root", None, "read", true, None);
    seed_ctr(
        db,
        "roster-ctr",
        Some("org-root"),
        "read",
        false,
        Some(roster_slot),
    );
    save_wm(
        db,
        &ContainerSyncLane::Documents("roster-ctr".to_owned()),
        "d0",
        T0,
    );
}

fn run_roster_engine_step_case(
    name: &str,
    key_byte: u8,
    root_responses: Vec<tearleads_client::ports::HttpResponse>,
    expected_step1_ok: bool,
) {
    let (_dir, mut db, clock) = open_test_db(name, key_byte);
    let mut rng = TestRng(0x88);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut ws = MockWs::new();
    let mut exec = RecordingExecutor {
        synced_docs: Vec::new(),
        synced_attachments: Vec::new(),
        fail_doc_id: None,
    };

    seed_org_root_and_roster(&mut db);
    save_root_wm(&mut db, "org-root", T0);

    let mut engine = make_authed_engine();
    let _ = engine
        .held_citations_mut()
        .bundles
        .insert("b".repeat(64), json!({ "manifestHash": "b".repeat(64) }));

    let roster_docs = json!({
        "results": [{
            "laneId": "docs:roster-ctr",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
        }]
    });
    let mut scripted = vec![json_resp(200, &json!({ "ticket": "ws-1" }))];
    scripted.extend(root_responses);
    scripted.push(json_resp(200, &roster_docs));
    let mut http = ScriptedHttp::new(scripted);
    engine.request_container_crawl(None);
    let mut deps = SyncEngineDeps {
        storage: &mut db,
        http: &mut http,
        ws: &mut ws,
        blob_store: &mut blobs,
        crypto: &crypto,
        clock: &clock,
        rng: &mut rng,
    };
    let r1 = engine.step(&mut deps, &mut exec, T1).unwrap();
    assert_eq!(r1.lane_succeeded, Some(expected_step1_ok));
    assert_eq!(engine.held_citations().bundles.len(), 0);
    assert!(
        get_container_sync_watermark(
            deps.storage,
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_none()
    );
    assert!(
        get_document_lane_revalidation(deps.storage, "roster-ctr")
            .unwrap()
            .is_some()
    );

    let mut saw_roster = false;
    for _ in 0..3 {
        let step = engine.step(&mut deps, &mut exec, T2).unwrap();
        assert_eq!(step.lane_succeeded, Some(true));
        if step.executed_lane_key.as_deref() == Some("struct:docs:roster-ctr") {
            saw_roster = true;
            assert!(
                req_json(http.seen.last().unwrap())["lanes"][0]["watermark"].is_null(),
                "expected unwatermarked roster document-lane crawl"
            );
            break;
        }
    }
    assert!(saw_roster, "expected struct:docs:roster-ctr to execute");
}

#[test]
fn sync_engine_evicts_citations_and_enqueues_roster_crawl() {
    let root_promote = paired_resp(&[ids_item("org-root", "admin")], false, &Value::Null);
    run_roster_engine_step_case(
        "root-membership-engine",
        0x54,
        vec![json_resp(200, &root_promote)],
        true,
    );

    // Partial-failure path (`coordinator_exec.rs` error branch): Round 1 commits
    // `org-root = admin` + `roster-ctr` promotion while triggering fallback, then
    // Round 2 fallback returns HTTP 500 -> citations MUST still evict and owed
    // `docs:org-root` + `docs:roster-ctr` MUST still be enqueued and drained.
    let partial_round1 = json!({
        "results": [
            {
                "laneId": "root",
                "page": {
                    "items": [full_item("org-root", "admin", None)], "tombstones": [],
                    "hasMore": false, "nextWatermark": { "id": "org-root", "updatedAt": T1 }
                }
            },
            {
                "laneId": ROOT_MEMBERSHIP_LANE_ID,
                "idsPage": {
                    "items": [ids_item("org-root", "admin"), ids_item("missing-root", "read")],
                    "hasMore": false, "nextWatermark": Value::Null
                }
            }
        ]
    });
    let org_root_docs = json!({
        "results": [{
            "laneId": "docs:org-root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null }
        }]
    });
    run_roster_engine_step_case(
        "root-membership-engine-partial-fail",
        0x5d,
        vec![
            json_resp(200, &partial_round1),
            json_resp(500, &json!({ "error": "fallback_outage" })),
            json_resp(200, &org_root_docs),
        ],
        false,
    );
}
