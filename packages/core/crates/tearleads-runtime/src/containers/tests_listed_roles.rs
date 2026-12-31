//! What waits while the role that a listing gives a folder is still unproven.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity, save_container_role_claim,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_core::canonical::StringSet;
use tearleads_engine::auth::derive_system_container_id;
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngine, SyncLaneKind};

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::sync_intent_lanes::ReplayWorkItem;
use crate::sync::intents::sync_intent_reconcile::reconcile_slot_taken_intents_for_parent;
use crate::sync::intents::sync_intent_reconcile::tests::{seed_create, seed_create_intent_only};
use crate::sync::intents::tests_intent_replay_extra::{
    empty_parent_pages_for_request, upsert_synced_ctr,
};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{deliver_http_json, find_http_effect};
use crate::test_host::{
    NativeCallbackHost, find_proto_http, sync_refresh_root_lane_proto, sync_refresh_root_req,
};

pub(crate) const NOW: &str = "2026-12-19T00:00:00.000Z";
pub(crate) const FOLDER_ID: &str = "40000000-0000-4000-8000-0000000000f1";
pub(crate) const SLOT: &str = "sys_v1_contacts";
pub(crate) const LISTED_NAME: &str = "40000000-0000-4000-8000-0000000000f2";
const SIGNED_NAME: &str = "40000000-0000-4000-8000-0000000000f3";

fn listed_contacts() -> Value {
    listed_folders(&[(FOLDER_ID, Some(SLOT))])
}

/// A listing that gives every folder the same name document.
pub(crate) fn listed_folders(folders: &[(&str, Option<&str>)]) -> Value {
    let items: Vec<Value> = folders
        .iter()
        .map(|(id, system_slot)| {
            json!({
                "id": id, "organizationId": ORG_ID, "parentId": ROOT_ID,
                "metadataDocumentId": LISTED_NAME, "systemSlot": system_slot,
                "accessEpoch": 1, "accessStateHash": "a".repeat(64),
                "hasChildContainers": false, "effectiveAccessLevel": "admin",
                "createdAt": NOW, "updatedAt": NOW,
            })
        })
        .collect();
    json!({ "results": [
        { "laneId": "root", "page": {
            "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null
        } },
        { "laneId": format!("parent:{ROOT_ID}"), "page": {
            "items": items, "tombstones": [], "hasMore": false, "nextWatermark": null
        } },
    ] })
}

/// Signs in, and reads a listing that calls one folder Contacts.
pub(crate) fn read_listing() -> (NativeCallbackHost, WasmEngineState, Value) {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let status = refresh_listing(&host, &mut state);
    (host, state, status)
}

fn refresh_listing(host: &NativeCallbackHost, state: &mut WasmEngineState) -> Value {
    let asked = ask_for_listing(host, state);
    let (request, _, _, _) = find_proto_http(&asked).unwrap();
    deliver_http_json(host, state, request, 200, &listed_contacts())
}

pub(crate) fn ask_for_listing(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
) -> tearleads_proto::engine::v1::SyncStatus {
    sync_refresh_root_lane_proto(host, state, &sync_refresh_root_req(true, Some(ORG_ID)))
}

/// Starts the request for the folder's name as the listing gave it, and expects
/// that nothing is sent for it.
fn start_listed_name_request(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    let kind = SyncLaneKind::MetadataDocumentSync {
        container_id: FOLDER_ID.to_owned(),
        document_id: LISTED_NAME.to_owned(),
    };
    let lane = AdmittedLane {
        key: kind.key(),
        kind,
        token: 0,
    };
    let mut effects = Vec::new();
    let (sync, mut sync_deps) = state.split_sync_mut().unwrap();
    let mut admit_ctx = crate::sync::sync_step_setup::LaneAdmitCtx {
        host,
        sync_deps: &mut sync_deps,
        now_ms: host.now_ms(),
        effects: &mut effects,
    };
    let _ = sync
        .admit_metadata_document_sync(&mut admit_ctx, &lane, FOLDER_ID, LISTED_NAME)
        .unwrap();
    assert_eq!(effects.len(), 0);
}

/// Stores what the signed head of a folder says.
pub(crate) fn read_signed_head(host: &NativeCallbackHost, container_id: &str, name_id: &str) {
    let signed = SignedContainerIdentity {
        container_id,
        organization_id: ORG_ID,
        parent_id: Some(ROOT_ID),
        metadata_document_id: name_id,
        system_slot: Some(SLOT),
    };
    confirm_container_identity(&mut HostStoragePort::new(host), &signed).unwrap();
}

/// Queues the create of a local system folder.
fn seed_queued_create(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    hold: LocalIntentHold,
) {
    let pending = LocalIntentSyncStatus::Pending;
    let mut intent = seed_create(storage, "copy", ROOT_ID, 0, pending, None, NOW);
    let mut folder = get_container(storage, "copy").unwrap().unwrap();
    folder.system_slot = Some(SLOT.to_owned());
    folder.metadata_document_id = Some("meta-copy".to_owned());
    upsert_container(storage, &folder).unwrap();
    intent.hold = hold;
    upsert_local_intent(storage, &intent).unwrap();
}

/// Holds that create back, because the API said that its slot is taken.
pub(crate) fn seed_held_create(storage: &mut HostStoragePort<'_, NativeCallbackHost>) {
    let hold = LocalIntentHold::Held {
        kind: "slot_taken".to_owned(),
        since: NOW.to_owned(),
    };
    seed_queued_create(storage, hold);
}

/// The queued create that would be sent next.
fn next_create(host: &NativeCallbackHost, state: &WasmEngineState) -> Option<String> {
    let sync = state.sync.as_ref().unwrap();
    match select_next_eligible_intent(sync, host).unwrap() {
        SelectedIntent::Run(work) => match *work {
            ReplayWorkItem::Intent(intent) => Some(intent.subject_id),
            _ => None,
        },
        _ => None,
    }
}

pub(crate) fn is_create_held(storage: &mut HostStoragePort<'_, NativeCallbackHost>) -> bool {
    let copy = get_local_intent(storage, LocalIntentLane::ContainerCreate, "copy");
    copy.unwrap().unwrap().hold != LocalIntentHold::None
}

/// Stores a synced folder under the root whose listed role cannot be read.
fn seed_unreadable_claim(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    upsert_synced_ctr(host, state, "broken", Some(ROOT_ID), "Broken", None);
    let mut storage = HostStoragePort::new(host);
    let mut folder = get_container(&mut storage, "broken").unwrap().unwrap();
    folder.metadata_document_id = Some("meta-broken".to_owned());
    upsert_container(&mut storage, &folder).unwrap();
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "container_role_claims" (container_id, system_slot)
                    VALUES (?1, x'00')"#
                .to_owned(),
            bindings: vec![SqlValue::Text("broken".to_owned())],
        })
        .unwrap();
}

#[test]
fn no_second_system_folder_is_made_while_a_listed_one_is_unproven() {
    let (host, mut state, status) = read_listing();
    assert_eq!(status["rootListingConfirmed"], false);
    let mut storage = HostStoragePort::new(&host);
    let held = get_container(&mut storage, FOLDER_ID).unwrap().unwrap();
    assert_eq!(held.system_slot, None);

    let ensure = crate::test_host::ensure_system_container_req(
        ROOT_ID,
        ORG_ID,
        SLOT,
        "Contacts",
        RUNTIME_SEED,
        true,
    );
    let refused =
        crate::test_host::ensure_system_container_proto(&host, &mut state, &ensure).unwrap_err();
    assert!(refused.message.contains("not verified yet"), "{refused:?}");

    // The signed head says that the folder is an ordinary one.
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let made = crate::test_host::ensure_system_container_proto(&host, &mut state, &ensure).unwrap();
    assert_ne!(made.container.unwrap().id, FOLDER_ID);
}

/// The id of a system folder can be predicted, so a listing can use it.
#[test]
fn a_listed_folder_with_a_predictable_id_is_not_taken_for_the_system_folder() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let id = derive_system_container_id(ROOT_ID, SLOT);
    upsert_synced_ctr(&host, &mut state, &id, Some(ROOT_ID), "Shared", None);
    let ensure = crate::test_host::ensure_system_container_req(
        ROOT_ID,
        ORG_ID,
        SLOT,
        "Contacts",
        RUNTIME_SEED,
        true,
    );
    let refused = crate::test_host::ensure_system_container_proto(&host, &mut state, &ensure);
    assert!(refused.is_err(), "{refused:?}");
    let mut storage = HostStoragePort::new(&host);
    let held = get_container(&mut storage, &id).unwrap().unwrap();
    assert_eq!(held.system_slot, None);
}

#[test]
fn a_create_waits_while_a_listed_folder_claims_its_slot() {
    let (host, _state) = crate::remote::tests_mutations::setup_local_root();
    let mut storage = HostStoragePort::new(&host);
    seed_held_create(&mut storage);
    let mut listed = get_container(&mut storage, "copy").unwrap().unwrap();
    listed.id = "listed".to_owned();
    listed.system_slot = None;
    listed.metadata_document_id = Some("meta-listed".to_owned());
    upsert_container(&mut storage, &listed).unwrap();
    let mut is_held = |claim: Option<&str>| {
        save_container_role_claim(&mut storage, "listed", claim).unwrap();
        let released = reconcile_slot_taken_intents_for_parent(&mut storage, ROOT_ID, NOW);
        let is_held = is_create_held(&mut storage);
        assert_ne!(is_held, released);
        is_held
    };
    assert!(is_held(Some(SLOT)));
    assert!(
        !is_held(None),
        "the signed head says it is an ordinary folder"
    );
}

/// The listing finished while the role was open, and the next one may be long
/// in coming. The name of another folder says nothing about the slot.
#[test]
fn a_held_create_goes_on_once_the_role_that_held_it_is_refuted() {
    let (host, mut state, _status) = read_listing();
    upsert_synced_ctr(&host, &mut state, "other", Some(ROOT_ID), "Other", None);
    let mut storage = HostStoragePort::new(&host);
    seed_held_create(&mut storage);
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let sync = state.sync.as_mut().unwrap();

    sync.on_container_name_synced(&host, "other", "meta-other", true, host.now_ms());
    assert!(is_create_held(&mut storage));

    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
    assert!(!is_create_held(&mut storage));
}

/// One answer can hold the signed heads of many folders, so a head can arrive
/// before the request for the folder's name starts.
#[test]
fn a_name_request_that_the_signed_head_overtook_ends_the_wait() {
    let (host, mut state, status) = read_listing();
    assert_eq!(status["rootListingConfirmed"], false);
    read_signed_head(&host, FOLDER_ID, SIGNED_NAME);

    start_listed_name_request(&host, &mut state);

    let sync = state.sync.as_ref().unwrap();
    assert!(sync.root_listing_refresh.is_confirmed());
    let asked = format!("{:?}", sync.engine.scheduler());
    assert!(asked.contains(SIGNED_NAME), "{asked}");
}

#[test]
fn roles_that_cannot_be_read_leave_the_listing_unconfirmed() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let asked = ask_for_listing(&host, &mut state);
    seed_unreadable_claim(&host, &mut state);

    let (request, _, _, _) = find_proto_http(&asked).unwrap();
    let status = deliver_http_json(&host, &mut state, request, 200, &listed_contacts());

    assert_eq!(status["rootListingConfirmed"], false);
    // The same folder is asked for once more. A request on its way keeps its
    // failure until it ends.
    let (request, _, url, _) = find_http_effect(&status).unwrap();
    assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
    let unchanged = empty_parent_pages_for_request(&status);
    let _ = deliver_http_json(&host, &mut state, request, 200, &unchanged);
    let engine = &mut state.sync.as_mut().unwrap().engine;
    let failing = |engine: &SyncEngine| -> Vec<String> {
        engine
            .lane_errors()
            .map(|(key, _)| key.to_owned())
            .collect()
    };
    let expected = [format!("containers:claimed_roles:{ROOT_ID}")];
    assert_eq!(failing(engine), expected);

    // Another document's lane ends. Only the folder's own deletion ends this.
    engine.drop_document_lanes("note", Some("doc-note"));
    assert_eq!(failing(engine), expected);
    engine.drop_container_lanes(&StringSet::from([ROOT_ID.to_owned()]));
    let left = format!("{:?}", engine.scheduler());
    assert_eq!(failing(engine), [] as [String; 0], "{left}");
}

#[test]
fn a_create_stays_held_while_the_listed_roles_cannot_be_read() {
    let (host, mut state) = crate::remote::tests_mutations::setup_local_root();
    seed_unreadable_claim(&host, &mut state);
    let mut storage = HostStoragePort::new(&host);
    seed_held_create(&mut storage);
    assert!(!reconcile_slot_taken_intents_for_parent(
        &mut storage,
        ROOT_ID,
        NOW
    ));
    assert!(is_create_held(&mut storage));
}

/// The create was queued before the listing arrived, for example offline.
#[test]
fn a_queued_create_is_not_sent_while_a_listed_folder_claims_its_slot() {
    let (host, state, _status) = read_listing();
    let mut storage = HostStoragePort::new(&host);
    let listed_since = LocalIntentHold::Held {
        kind: "awaiting_parent_listing".to_owned(),
        since: "2020-01-01T00:00:00.000Z".to_owned(),
    };
    for hold in [LocalIntentHold::None, listed_since] {
        seed_queued_create(&mut storage, hold);
        save_container_role_claim(&mut storage, FOLDER_ID, Some(SLOT)).unwrap();
        assert_eq!(next_create(&host, &state), None);
        save_container_role_claim(&mut storage, FOLDER_ID, Some("sys_v1_trash")).unwrap();
        assert_eq!(next_create(&host, &state).as_deref(), Some("copy"));
        save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
        assert_eq!(next_create(&host, &state).as_deref(), Some("copy"));
    }
}

#[test]
fn a_listed_role_of_a_folder_that_is_still_queued_ends_the_refresh() {
    let (host, mut state, status) = read_listing();
    assert_eq!(status["rootListingConfirmed"], false);
    let pending = LocalIntentSyncStatus::Pending;
    let mut storage = HostStoragePort::new(&host);
    let _ = seed_create_intent_only(&mut storage, FOLDER_ID, ROOT_ID, pending, None, NOW);
    let refresh = &state.sync.as_ref().unwrap().root_listing_refresh;
    assert!(refresh.is_refresh_in_progress());

    start_listed_name_request(&host, &mut state);

    let refresh = &state.sync.as_ref().unwrap().root_listing_refresh;
    assert!(!refresh.is_refresh_in_progress());
    assert!(!refresh.is_confirmed());
}
