//! Widening, backoff fairness, protocol-retry, keying-park, and unbreakable
//! cycle tests for hydrated `container.create` adoption.

use serde_json::{Value, json};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intent_ops::{get_local_intent, new_container_move_intent};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_core::canonical::StringSet;

use super::collect_widened_org_parents_for_deleted_creates;
use super::tests::{make_ctr, seed_create_intent_only};
use crate::WasmEngineState;
use crate::documents::tests_child_projection_fixtures::build_adopted_child_projection_batch;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::intents::tests_intent_replay_extra::{
    OTHER_ROOT, assert_other_org_runs_and_parks, first_http_body_utf8, hydrated_child,
    upsert_other_org_root, upsert_synced_ctr,
};
use crate::sync::tests_live_sync::{ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, build_doc_projection_fixture, deliver_http_json, expect_post, find_http_effect,
    sync_step_json,
};
use crate::test_host::NativeCallbackHost;

fn setup_two_org_hydrated_folder(
    name: &str,
) -> (NativeCallbackHost, WasmEngineState, LiveActor, String) {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_other_org_root(&host, &mut state);
    let folder_f = hydrated_child(&host, &mut state, name);
    (host, state, actor, folder_f)
}

pub(crate) fn read_create(host: &NativeCallbackHost, id: &str) -> LocalIntentRecord {
    let mut storage = HostStoragePort::new(host);
    get_local_intent(&mut storage, LocalIntentLane::ContainerCreate, id)
        .unwrap()
        .unwrap()
}

fn spawn_other_org_sibling(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    peer_seed: &str,
) -> String {
    host.advance_ms(10);
    crate::test_host::create_child_id_proto(
        host,
        state,
        OTHER_ROOT,
        Some("org-other"),
        "SiblingDrains",
        peer_seed,
    )
}

pub(crate) fn drive_two_step_adoption(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    folder_f: &str,
    ctr_batch: &Value,
    doc_batch: &Value,
) -> Value {
    let s1 = sync_step_json(host, state);
    let (req1, _, url1, _) = find_http_effect(&s1).expect("folder_f container query");
    assert!(
        url1.contains("/containers/writer-projections/query")
            && first_http_body_utf8(&s1).contains(folder_f)
    );
    let s2 = deliver_http_json(host, state, req1, 200, ctr_batch);
    let req2 = expect_post(&s2, "/documents/writer-projections/query");
    deliver_http_json(host, state, req2, 200, doc_batch)
}

fn assert_sibling_drains_denied(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    step: &Value,
    folder_f: &str,
    sibling_id: &str,
) {
    assert_other_org_runs_and_parks(host, state, step, folder_f);
    assert_eq!(
        read_create(host, sibling_id).sync_status,
        LocalIntentSyncStatus::Denied
    );
}

fn assert_selected_intent(
    state: &WasmEngineState,
    host: &NativeCallbackHost,
    expected_lane: LocalIntentLane,
    expected_subject: &str,
) {
    let sync = state.sync.as_ref().unwrap();
    match select_next_eligible_intent(sync, host).unwrap() {
        SelectedIntent::Run(work) => match *work {
            ReplayWorkItem::Intent(intent) => {
                assert_eq!(intent.lane, expected_lane);
                assert_eq!(intent.subject_id, expected_subject);
            }
            other => panic!("expected Intent({expected_subject}), got {other:?}"),
        },
        _ => panic!("expected SelectedIntent::Run({expected_subject})"),
    }
}

#[test]
fn deleted_create_widens_only_for_queued_409_404_subjects_once() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    let now = "2026-04-07T00:03:00.000Z";
    for (id, synced) in [
        ("folder-a", true),
        ("folder-b", true),
        ("archive", true),
        ("trash", true),
        ("local-only", false),
    ] {
        upsert_container(&mut storage, &make_ctr(id, "root-1", None, synced, now)).unwrap();
    }
    let mut other_org = make_ctr("other-org-folder", "other-root", None, true, now);
    other_org.organization_id = "org-2".to_owned();
    upsert_container(&mut storage, &other_org).unwrap();
    let mut root_ctr = make_ctr("root-1", "root-1", None, true, now);
    root_ctr.parent_id = None;
    upsert_container(&mut storage, &ContainerRecord { ..root_ctr }).unwrap();

    let mut rec = seed_create_intent_only(
        &mut storage,
        "child-del",
        "folder-a",
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    rec.source_container_id = Some("folder-b".to_owned());
    upsert_local_intent(&mut storage, &rec).unwrap();
    let non_adopted = seed_create_intent_only(
        &mut storage,
        "never-committed",
        "folder-a",
        LocalIntentSyncStatus::Unavailable,
        Some("destination_deleted"),
        now,
    );
    upsert_local_intent(&mut storage, &non_adopted).unwrap();

    let mut pending = StringSet::new();
    let collect = |st: &mut HostStoragePort<'_, NativeCallbackHost>,
                   pid: &str,
                   p: &mut StringSet|
     -> Vec<String> {
        collect_widened_org_parents_for_deleted_creates(st, pid, p)
            .into_iter()
            .collect()
    };
    assert_eq!(
        collect(&mut storage, "folder-a", &mut pending),
        Vec::<String>::new()
    );
    pending.insert("child-del".to_owned());
    assert_eq!(
        collect(&mut storage, "folder-a", &mut pending),
        vec!["archive", "root-1", "trash"]
    );
    assert_eq!(
        collect(&mut storage, "folder-b", &mut pending),
        Vec::<String>::new()
    );
}

#[test]
fn unbreakable_adoption_cycle_defers_create_and_drains_sibling_write() {
    const STUCK_CHILD: &str = "20000000-0000-4000-8000-000000000099";
    let (host, mut state, actor, folder_f) = setup_two_org_hydrated_folder("CyclicFolder");
    upsert_synced_ctr(
        &host,
        &mut state,
        STUCK_CHILD,
        Some(&folder_f),
        "StuckChild",
        None,
    );
    {
        let mut storage = HostStoragePort::new(&host);
        let mut intent = read_create(&host, &folder_f);
        intent.target_container_id = STUCK_CHILD.to_owned();
        upsert_local_intent(&mut storage, &intent).unwrap();
        // It was made in there on this device, so its head does not move it.
        let (blocked, now) = (LocalIntentSyncStatus::Blocked, "2026-04-07T00:00:00.000Z");
        let _ = seed_create_intent_only(&mut storage, STUCK_CHILD, &folder_f, blocked, None, now);
    }
    let sibling_id = spawn_other_org_sibling(&host, &mut state, "peer-sib-cyc");
    let (ctr_batch, doc_batch) =
        build_adopted_child_projection_batch(&host, ORG_ID, STUCK_CHILD, &folder_f, &actor);
    let after_cycle = drive_two_step_adoption(&host, &mut state, &folder_f, &ctr_batch, &doc_batch);
    let f_intent = read_create(&host, &folder_f);
    assert_eq!(f_intent.failure_code.as_deref(), Some("container_cycle"));
    assert_eq!(f_intent.sync_status, LocalIntentSyncStatus::Pending);
    assert_sibling_drains_denied(&host, &mut state, &after_cycle, &folder_f, &sibling_id);
    let mut storage = HostStoragePort::new(&host);
    assert_eq!(
        get_container(&mut storage, &folder_f)
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some(ROOT_ID)
    );
}

#[test]
fn hydrated_adoption_keying_failure_parks_records_incident_and_drains_sibling() {
    let (host, mut state, actor, folder_f) = setup_two_org_hydrated_folder("EquivocatingFolder");
    let sibling_id = spawn_other_org_sibling(&host, &mut state, "peer-sib-key");
    let (ctr_batch, _) =
        build_adopted_child_projection_batch(&host, ORG_ID, ROOT_ID, &folder_f, &actor);
    // Conflicting root-level manifest for `folder_f` triggers real `SyncError::Keying` equivocation.
    let bad_doc = build_doc_projection_fixture(
        &host,
        ORG_ID,
        &folder_f,
        &format!("meta-{folder_f}"),
        &actor,
    )
    .projection;
    let after_keying = drive_two_step_adoption(&host, &mut state, &folder_f, &ctr_batch, &bad_doc);
    let f_intent = read_create(&host, &folder_f);
    assert_eq!(f_intent.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        f_intent.failure_code.as_deref(),
        Some("revalidation_refused")
    );
    let mut storage = HostStoragePort::new(&host);
    let incidents = list_security_incidents(&mut storage, 20).unwrap();
    assert!(
        incidents
            .iter()
            .any(|i| i.operation == "container.destination.verify"
                && i.object_id.as_deref() == Some(folder_f.as_str())),
        "expected security incident for {folder_f}, got {incidents:?}"
    );
    assert_sibling_drains_denied(&host, &mut state, &after_keying, &folder_f, &sibling_id);

    // Routine syncNow (`syncRequestCrawl` with no id) must NOT re-verify a Blocked keying refusal
    // or loop security incident recording; only cold startup resets it.
    let _ = crate::test_host::sync_request_crawl_proto(&host, &mut state, None, None);
    assert_eq!(
        read_create(&host, &folder_f).sync_status,
        LocalIntentSyncStatus::Blocked
    );
    assert_eq!(
        tearleads_client::repos::intent_ops::wake_hydrated_parked_container_creates_on_startup(
            &mut HostStoragePort::new(&host),
            "2026-04-07T00:05:00.000Z",
        )
        .unwrap(),
        1
    );
    assert_eq!(
        read_create(&host, &folder_f).sync_status,
        LocalIntentSyncStatus::Pending
    );
}

#[test]
fn an_adopted_folder_without_its_document_counts_as_deleted() {
    let (host, mut state, actor, folder) = setup_two_org_hydrated_folder("DocumentGone");
    let (folder_batch, _) =
        build_adopted_child_projection_batch(&host, ORG_ID, ROOT_ID, &folder, &actor);
    let gone = json!({
        "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
        "results": [{
            "documentId": format!("meta-{folder}"),
            "failure": { "status": 404, "code": "document_not_found", "error": "gone" },
        }],
    });
    let step = drive_two_step_adoption(&host, &mut state, &folder, &folder_batch, &gone);
    // The first request cited what this device holds, so it is sent again without that.
    let (again, _, url, _) = find_http_effect(&step).expect("document query without citations");
    assert!(url.contains("/documents/writer-projections/query"));
    deliver_http_json(&host, &mut state, again, 200, &gone);
    let intent = read_create(&host, &folder);
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Unavailable);
    assert_eq!(intent.failure_code.as_deref(), Some("destination_deleted"));
}

#[test]
fn hydrated_adoption_malformed_200_backs_off_drains_sibling_and_recovers() {
    let (host, mut state, actor, folder_f) = setup_two_org_hydrated_folder("MalformedBodyFolder");
    let sibling_id = spawn_other_org_sibling(&host, &mut state, "peer-sib-html");
    let (ctr_batch, doc_batch) =
        build_adopted_child_projection_batch(&host, ORG_ID, ROOT_ID, &folder_f, &actor);

    // 1. Return a malformed JSON 200 body -> SyncError::Protocol -> Pending + RetryWithBackoff.
    let s1 = sync_step_json(&host, &mut state);
    let (req1, _, url1, _) = find_http_effect(&s1).expect("folder_f container query");
    assert!(
        url1.contains("/containers/writer-projections/query")
            && first_http_body_utf8(&s1).contains(&folder_f)
    );
    let after_html = crate::test_host::deliver_http_with_headers_json(
        &host,
        &mut state,
        req1,
        200,
        &[("content-type", "application/json")],
        b"{truncated json".to_vec(),
    );
    assert_eq!(
        read_create(&host, &folder_f).sync_status,
        LocalIntentSyncStatus::Pending
    );
    assert_eq!(
        list_security_incidents(&mut HostStoragePort::new(&host), 20)
            .unwrap()
            .len(),
        0
    );
    assert_sibling_drains_denied(&host, &mut state, &after_html, &folder_f, &sibling_id);

    // 2. Manual Retry (`syncNow` with resetBackoff) clears adoption cooldown immediately.
    let _ = crate::test_host::sync_reset_crawl_proto(&host, &mut state);
    // Drain the enqueued root crawl first, or step until folder_f's projection query is emitted.
    let s_retry = sync_step_json(&host, &mut state);
    let (first_retry_id, _, first_retry_url, _) =
        find_http_effect(&s_retry).expect("retry request");
    let step_ctr = if first_retry_url.contains("/containers/writer-projections/query") {
        s_retry
    } else {
        let after_root = deliver_http_json(
            &host,
            &mut state,
            first_retry_id,
            200,
            &json!({ "results": [{ "laneId": "parent:root", "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": Value::Null } }] }),
        );
        if find_http_effect(&after_root).is_some() {
            after_root
        } else {
            sync_step_json(&host, &mut state)
        }
    };
    let (ctr_req, _, ctr_url, _) = find_http_effect(&step_ctr).expect("folder_f immediate retry");
    assert!(
        ctr_url.contains("/containers/writer-projections/query")
            && first_http_body_utf8(&step_ctr).contains(&folder_f)
    );
    let step_doc = deliver_http_json(&host, &mut state, ctr_req, 200, &ctr_batch);
    let doc_req = expect_post(&step_doc, "/documents/writer-projections/query");
    let _ = deliver_http_json(&host, &mut state, doc_req, 200, &doc_batch);
    assert_eq!(
        read_create(&host, &folder_f).sync_status,
        LocalIntentSyncStatus::Synced
    );
}

#[test]
fn expired_adoption_retry_yields_to_ready_sibling_create_and_move() {
    let (host, mut state, _actor, cooled) = setup_two_org_hydrated_folder("ExpiredRetryFolder");
    let now_ms = host.now_ms();
    let retry_at = state
        .sync
        .as_mut()
        .unwrap()
        .record_adoption_retry_backoff(&cooled, now_ms);
    host.advance_ms(retry_at - now_ms + 500);

    for (id, label) in [("other-dst", "OtherDst"), ("other-mv", "OtherMv")] {
        upsert_synced_ctr(&host, &mut state, id, Some(OTHER_ROOT), label, None);
    }
    {
        let mut storage = HostStoragePort::new(&host);
        let mv = new_container_move_intent(
            "im-other".to_owned(),
            "other-mv",
            "other-dst",
            OTHER_ROOT.to_owned(),
            false,
            "2026-04-07T00:00:05.000Z".to_owned(),
            "2026-04-07T00:00:05.000Z",
        );
        upsert_local_intent(&mut storage, &mv).unwrap();
    }
    assert_selected_intent(&state, &host, LocalIntentLane::ContainerMove, "other-mv");
    let fresh_id = spawn_other_org_sibling(&host, &mut state, "peer-fresh-preempt");
    assert_selected_intent(&state, &host, LocalIntentLane::ContainerCreate, &fresh_id);
}

#[test]
fn wait_parent_listing_preserves_adoption_cooldown_wakeup() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let cooled = hydrated_child(&host, &mut state, "CooledFolder");
    {
        let mut storage = HostStoragePort::new(&host);
        let mut wait = seed_create_intent_only(
            &mut storage,
            "waiting-child",
            "unlisted-parent",
            LocalIntentSyncStatus::Pending,
            None,
            "2026-04-07T00:00:05.000Z",
        );
        wait.id = "intent-wait".to_owned();
        wait.hold = LocalIntentHold::Held {
            kind: "awaiting_parent_listing".to_owned(),
            since: "2026-04-07T00:00:05.000Z".to_owned(),
        };
        upsert_local_intent(&mut storage, &wait).unwrap();
        let mut p = make_ctr(
            "unlisted-parent",
            ROOT_ID,
            None,
            true,
            "2026-04-07T00:00:00.000Z",
        );
        p.server_created_at = Some("2026-04-07T00:00:00.000Z".to_owned());
        upsert_container(&mut storage, &p).unwrap();
        let mut c = make_ctr(
            "waiting-child",
            "unlisted-parent",
            None,
            false,
            "2026-04-07T00:00:05.000Z",
        );
        c.system_slot = Some("contacts".to_owned());
        upsert_container(&mut storage, &c).unwrap();
    }
    let now_ms = host.now_ms();
    let sync = state.sync.as_mut().unwrap();
    let retry_at = sync.record_adoption_retry_backoff(&cooled, now_ms);
    match select_next_eligible_intent(sync, &host).unwrap() {
        SelectedIntent::WaitParentListing {
            parent_id,
            cooldown_retry_at,
        } => {
            assert_eq!(parent_id, "unlisted-parent");
            assert_eq!(cooldown_retry_at, Some(retry_at));
        }
        other => panic!(
            "expected WaitParentListing with cooldown_retry_at={retry_at}, got {:?}",
            std::mem::discriminant(&other)
        ),
    }
}

#[test]
fn unhydrated_create_denied_for_2fa_wakes_on_session_install_and_retry() {
    let (host, mut state, actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let cid = crate::sync::intents::tests_create_adoption_recovery::create_child_id(
        &host,
        &mut state,
        ROOT_ID,
        "Unhydrated2fa",
    );
    let deny_2fa = |host: &NativeCallbackHost, state: &mut WasmEngineState| {
        let step = sync_step_json(host, state);
        let (req, _, _, _) = find_http_effect(&step).expect("unhydrated create request");
        let _ = deliver_http_json(
            host,
            state,
            req,
            403,
            &json!({ "code": "organization_two_factor_required", "error": "2fa required" }),
        );
        let rec = read_create(host, &cid);
        assert_eq!(rec.sync_status, LocalIntentSyncStatus::Denied);
        assert_eq!(rec.failure_code.as_deref(), Some("two_factor_required"));
    };
    deny_2fa(&host, &mut state);
    // Installing a fresh (2FA-verified) session wakes two_factor_required intents to Pending.
    let _ = crate::test_host::sync_set_session_proto(
        &host,
        &mut state,
        &actor.author.signer_user_id,
        "tok-2fa",
        host.now_ms(),
        None,
    );
    assert_eq!(
        read_create(&host, &cid).sync_status,
        LocalIntentSyncStatus::Pending
    );
    deny_2fa(&host, &mut state);
    // Manual Retry (`syncNow` with resetBackoff) also wakes two_factor_required intents to Pending.
    let _ = crate::test_host::sync_reset_crawl_proto(&host, &mut state);
    assert_eq!(
        read_create(&host, &cid).sync_status,
        LocalIntentSyncStatus::Pending
    );
}
