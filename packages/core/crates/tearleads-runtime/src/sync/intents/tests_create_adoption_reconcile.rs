//! Parent-lane reconciliation and post-hydration placement settlement tests for
//! [`super`] (`reconcile_slot_taken_intents_for_parent`), atomic parent-lane
//! create reconciliation (`crawl_container_parent_lane` / `apply_parent_lane_page`),
//! and `settle_container_create_intent_cas` / `settle_quarantined_container_create_cas`.

use std::collections::VecDeque;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::container_reconcile::list_dormant_container_metadata_by_org;
use tearleads_client::repos::containers::{
    ContainerRecord, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::intent_ops::{
    get_local_intent, settle_quarantined_container_create_cas,
};
use tearleads_client::repos::intents::upsert_local_intent;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::{ParentLaneCrawlOutcome, crawl_container_parent_lane};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};

use super::*;
use crate::host_bridge::{FixedClock, HostStoragePort};
use crate::test_host::NativeCallbackHost;

const ORG: &str = "org-1";

pub(crate) struct QueueHttp(pub(crate) VecDeque<HttpResponse>);

impl HttpPort for QueueHttp {
    fn send(&mut self, _req: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.0
            .pop_front()
            .ok_or_else(|| PortError::Network("unexpected extra HTTP request".to_owned()))
    }
}

pub(crate) fn json_http(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "X-Tearleads-Api-Version".to_owned(),
            value: "7".to_owned(),
        }],
        body: body.to_string().into_bytes(),
    }
}

pub(crate) fn run_parent_crawl(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    parent_id: Option<&str>,
    pages: Vec<HttpResponse>,
    now: &str,
) -> Result<ParentLaneCrawlOutcome, SyncError> {
    let mut http = QueueHttp(VecDeque::from(pages));
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new("https://api.example", &mut http, &clock).unwrap();
    let sess = SessionContext {
        user_id: "u1".to_owned(),
        token: "t1".to_owned(),
        issued_at_ms: 1,
        login_ws_ticket: None,
    };
    client.set_session(sess).unwrap();
    crawl_container_parent_lane(storage, &mut client, parent_id, "rev-1", now)
}

pub(crate) fn parent_page(
    lane_id: &str,
    items: &Value,
    tombstones: &Value,
    next_wm: &Value,
) -> HttpResponse {
    json_http(
        200,
        &json!({ "results": [{ "laneId": lane_id, "page": {
            "items": items, "tombstones": tombstones,
            "hasMore": !next_wm.is_null(), "nextWatermark": next_wm,
        }}] }),
    )
}

fn dormant_ids(storage: &mut HostStoragePort<'_, NativeCallbackHost>) -> Vec<String> {
    list_dormant_container_metadata_by_org(storage, ORG)
        .unwrap()
        .into_iter()
        .map(|d| d.container_id)
        .collect()
}

pub(crate) fn create_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
) -> Option<LocalIntentRecord> {
    get_local_intent(storage, LocalIntentLane::ContainerCreate, id).unwrap()
}

pub(crate) fn make_ctr(
    id: &str,
    parent_id: &str,
    slot: Option<&str>,
    synced: bool,
    now: &str,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: ORG.to_owned(),
        parent_id: Some(parent_id.to_owned()),
        metadata_document_id: synced.then(|| format!("meta-{id}")),
        system_slot: slot.map(str::to_owned),
        display_name: Some("Folder".to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: false,
        local_created_at: now.to_owned(),
        local_updated_at: now.to_owned(),
        server_created_at: synced.then(|| now.to_owned()),
        server_updated_at: synced.then(|| now.to_owned()),
    }
}

fn seed_meta_updates(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    cid: &str,
    count: usize,
    now: &str,
) {
    let _ = upsert_document(
        storage,
        &DocumentRecord {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: cid.to_owned(),
            document_id: None,
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: now.to_owned(),
        },
    )
    .unwrap();
    let updates: Vec<DocumentHistoryUpdate> = (0..count)
        .map(|i| DocumentHistoryUpdate {
            id: format!("row-{cid}-{i}"),
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: cid.to_owned(),
            update_data: format!("AQID-{i}"),
            created_at: now.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: format!("upd-{cid}-{i}"),
                partial: None,
                rekey_count: 0,
            },
        })
        .collect();
    append_history_updates(storage, &updates).unwrap();
}

pub(crate) fn seed_create_intent_only(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent: &str,
    status: LocalIntentSyncStatus,
    failure_code: Option<&str>,
    now: &str,
) -> LocalIntentRecord {
    let rec = LocalIntentRecord {
        id: format!("intent-{id}"),
        lane: LocalIntentLane::ContainerCreate,
        intent_type: "container.create".to_owned(),
        subject_id: id.to_owned(),
        local_id: None,
        target_container_id: parent.to_owned(),
        source_container_id: None,
        replace_linked_containers: false,
        remote_container_id: None,
        remote_metadata_document_id: None,
        remote_metadata_access_state_hash: None,
        sync_status: status,
        hold: LocalIntentHold::None,
        failure_code: failure_code.map(str::to_owned),
        last_error: failure_code.map(|_| "err".to_owned()),
        last_attempted_at: None,
        created_at: now.to_owned(),
        updated_at: now.to_owned(),
    };
    upsert_local_intent(storage, &rec).unwrap();
    rec
}

pub(crate) fn seed_create(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent: &str,
    meta_updates: usize,
    status: LocalIntentSyncStatus,
    failure_code: Option<&str>,
    now: &str,
) -> LocalIntentRecord {
    upsert_container(storage, &make_ctr(id, parent, None, false, now)).unwrap();
    if meta_updates > 0 {
        seed_meta_updates(storage, id, meta_updates, now);
    }
    seed_create_intent_only(storage, id, parent, status, failure_code, now)
}

fn seed_slot_intent(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    id: &str,
    parent: &str,
    now: &str,
) {
    let mut rec = seed_create(
        storage,
        id,
        parent,
        0,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    upsert_container(storage, &make_ctr(id, parent, Some("contacts"), false, now)).unwrap();
    rec.hold = LocalIntentHold::Held {
        kind: "slot_taken".to_owned(),
        since: now.to_owned(),
    };
    upsert_local_intent(storage, &rec).unwrap();
}

#[test]
fn reconcile_slot_taken_blocks_duplicate_or_releases_transient_hold() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let parent = "root-1";
    let now = "2026-04-07T00:01:00.000Z";
    seed_slot_intent(&mut storage, "local-free", parent, now);
    assert!(reconcile_slot_taken_intents_for_parent(
        &mut storage,
        parent,
        now
    ));
    let released = create_intent(&mut storage, "local-free").unwrap();
    assert_eq!(released.sync_status, LocalIntentSyncStatus::Pending);
    assert_eq!(released.hold, LocalIntentHold::None);

    seed_slot_intent(&mut storage, "local-dup", parent, now);
    upsert_container(
        &mut storage,
        &make_ctr("remote-contacts", parent, Some("contacts"), true, now),
    )
    .unwrap();
    assert!(!reconcile_slot_taken_intents_for_parent(
        &mut storage,
        parent,
        now
    ));
    let blocked = create_intent(&mut storage, "local-dup").unwrap();
    assert_eq!(blocked.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(blocked.failure_code.as_deref(), Some("system_slot_taken"));
    assert_eq!(blocked.hold, LocalIntentHold::None);
}

#[test]
fn parent_lane_page1_tombstones_and_hydration_settle_atomically_when_page2_fails() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let parent = "parent-1";
    let now = "2026-04-07T00:01:00.000Z";
    upsert_container(&mut storage, &make_ctr(parent, "root-1", None, true, now)).unwrap();

    for (id, updates, status, code) in [
        (
            "del-seed",
            1,
            LocalIntentSyncStatus::Unavailable,
            Some("destination_deleted"),
        ),
        ("del-edited", 2, LocalIntentSyncStatus::Pending, None),
        (
            "del-denied",
            1,
            LocalIntentSyncStatus::Denied,
            Some("write_access_denied"),
        ),
        (
            "del-blocked",
            1,
            LocalIntentSyncStatus::Blocked,
            Some("path_too_deep"),
        ),
        (
            "del-foreign",
            1,
            LocalIntentSyncStatus::Blocked,
            Some("foreign_container_create"),
        ),
    ] {
        let _ = seed_create(&mut storage, id, parent, updates, status, code, now);
    }
    let _ = seed_create(
        &mut storage,
        "live-back",
        parent,
        1,
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );

    let tomb = |id: &str| {
        json!({
            "containerId": id, "parentId": parent, "reason": "deleted", "updatedAt": now,
        })
    };
    let page1 = parent_page(
        "parent:parent-1",
        &json!([{
            "id": "live-back", "organizationId": ORG, "parentId": parent,
            "systemSlot": Value::Null, "metadataDocumentId": "meta-live-back",
            "effectiveAccessLevel": "admin", "createdAt": now, "updatedAt": now,
        }]),
        &json!([
            tomb("del-seed"),
            tomb("del-edited"),
            tomb("del-denied"),
            tomb("del-blocked"),
            tomb("del-foreign"),
        ]),
        &json!({ "updatedAt": now, "id": "cursor-p1" }),
    );
    let page2_err = json_http(500, &json!({ "error": "boom on page 2" }));
    assert!(matches!(
        run_parent_crawl(&mut storage, Some(parent), vec![page1, page2_err], now),
        Err(SyncError::HttpStatus(http)) if http.status == 500
    ));

    for id in [
        "del-seed",
        "del-edited",
        "del-denied",
        "del-blocked",
        "del-foreign",
    ] {
        assert!(create_intent(&mut storage, id).is_none(), "{id} settled");
    }
    for dropped in ["del-seed", "del-denied", "del-blocked"] {
        assert!(
            get_document(&mut storage, CONTAINER_METADATA_APP_KIND, dropped)
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(dormant_ids(&mut storage), vec!["del-edited", "del-foreign"]);

    let woken = create_intent(&mut storage, "live-back").expect("live-back woken");
    assert_eq!(woken.sync_status, LocalIntentSyncStatus::Pending);
    assert!(woken.failure_code.is_none());
}

#[test]
fn deleted_parent_retains_offline_child_dormant_while_revoked_parent_preserves_intent() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:02:00.000Z";
    for p in ["drafts", "shared", "still-live"] {
        upsert_container(&mut storage, &make_ctr(p, "root-1", None, true, now)).unwrap();
    }
    let _ = seed_create(
        &mut storage,
        "offline-sub",
        "drafts",
        1,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let _ = seed_create(
        &mut storage,
        "revoked-sub",
        "shared",
        1,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    let _ = seed_create(
        &mut storage,
        "revoked-self",
        "root-1",
        1,
        LocalIntentSyncStatus::Pending,
        None,
        now,
    );
    // Previously hydrated Unavailable create on an empty parent page must NOT loop.
    let _ = seed_create(
        &mut storage,
        "moved-purged",
        "still-live",
        0,
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    upsert_container(
        &mut storage,
        &make_ctr("moved-purged", "still-live", None, true, now),
    )
    .unwrap();

    let root_page = parent_page(
        "parent:root-1",
        &json!([]),
        &json!([
            { "containerId": "drafts", "parentId": "root-1", "reason": "deleted", "updatedAt": now },
            { "containerId": "shared", "parentId": "root-1", "reason": "access_revoked", "updatedAt": now },
            { "containerId": "revoked-self", "parentId": "root-1", "reason": "access_revoked", "updatedAt": now },
        ]),
        &Value::Null,
    );
    let out = run_parent_crawl(&mut storage, Some("root-1"), vec![root_page], now).unwrap();
    assert!(!out.woken_create_intents);

    // Offline child under deleted parent: intent settled + dormant metadata retained;
    // under access_revoked parent: intent preserved (LocalWorkSurvives) + dormant retained for recovery.
    assert!(create_intent(&mut storage, "offline-sub").is_none());
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, "offline-sub")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        dormant_ids(&mut storage),
        vec!["offline-sub", "revoked-self", "revoked-sub"]
    );

    assert!(create_intent(&mut storage, "revoked-sub").is_some());
    assert!(create_intent(&mut storage, "revoked-self").is_some());
    assert!(
        get_document(&mut storage, CONTAINER_METADATA_APP_KIND, "revoked-sub")
            .unwrap()
            .is_some()
    );

    // Empty page on still-live parent must NOT reset previously hydrated Unavailable create.
    let empty_page = parent_page("parent:still-live", &json!([]), &json!([]), &Value::Null);
    let out2 = run_parent_crawl(&mut storage, Some("still-live"), vec![empty_page], now).unwrap();
    assert!(!out2.woken_create_intents);
    assert_eq!(
        create_intent(&mut storage, "moved-purged")
            .unwrap()
            .sync_status,
        LocalIntentSyncStatus::Unavailable
    );
}

#[test]
fn settle_quarantined_create_refuses_to_drop_intent_when_dormant_org_unresolvable() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:02:30.000Z";
    upsert_container(&mut storage, &make_ctr("gone", "root-1", None, true, now)).unwrap();
    let orphan = seed_create(
        &mut storage,
        "edited-orphan",
        "gone",
        2,
        LocalIntentSyncStatus::Unavailable,
        Some("container_not_found"),
        now,
    );
    let _ = quarantine_containers_discovery(&mut storage, &[("gone", now)]).unwrap();

    assert!(
        !settle_quarantined_container_create_cas(&mut storage, &orphan, None, false, now).unwrap()
    );
    assert!(create_intent(&mut storage, "edited-orphan").is_some());
    assert!(
        settle_quarantined_container_create_cas(&mut storage, &orphan, Some(ORG), false, now)
            .unwrap()
    );
    assert!(create_intent(&mut storage, "edited-orphan").is_none());
    assert_eq!(dormant_ids(&mut storage), vec!["edited-orphan"]);
}
