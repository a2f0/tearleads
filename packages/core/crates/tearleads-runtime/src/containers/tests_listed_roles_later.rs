//! Roles that a listing gave to folders, seen from the next session, from the
//! page, and from another place in the tree.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::container_roles::{
    find_container_role_claim, save_container_role_claim,
};
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::derive_organization_metadata_container_system_slot;
use tearleads_engine::sync::coordinator::SyncLaneKind;
use tearleads_proto::engine::v1::{ListContainersRequest, ListContainersResponse};

use crate::WasmEngineState;
use crate::auth::tests_session_root::pin_identity;
use crate::containers::tests_listed_roles::{
    FOLDER_ID, LISTED_NAME, NOW, SLOT, ask_for_listing, is_create_held, listed_folders,
    read_listing, seed_held_create,
};
use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child, ctr_rpc};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::sync_intent_lanes::ReplayWorkItem;
use crate::sync::intents::tests_intent_replay_extra::{
    empty_parent_pages, empty_parent_pages_for_request, upsert_synced_ctr,
};
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{call_ok, deliver_http_json, find_http_effect};
use crate::sync::tests_owed_reads::seed_read_name;
use crate::test_host::{NativeCallbackHost, deliver_http_json_proto, find_proto_http};
use crate::tests_proto_dispatch::ProtoHarness;

/// The session ended after the listing and before the signed head. The folder's
/// name had been read earlier, and a later read of it failed, so nothing else
/// would ask for that head.
#[test]
fn a_claim_from_an_earlier_session_is_looked_into_at_the_next_start() {
    let (host, mut state, actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, FOLDER_ID, Some(ROOT_ID), "Shared", None);
    let mut storage = HostStoragePort::new(&host);
    let mut folder = get_container(&mut storage, FOLDER_ID).unwrap().unwrap();
    folder.metadata_document_id = Some(LISTED_NAME.to_owned());
    upsert_container(&mut storage, &folder).unwrap();
    seed_read_name(&host, FOLDER_ID, LISTED_NAME);
    let failed = SqlQuery {
        sql: r#"UPDATE "documents" SET sync_failure_code = 'protocol_error'"#.to_owned(),
        bindings: Vec::new(),
    };
    let _ = storage.exec(&failed).unwrap();
    seed_held_create(&mut storage);
    let lane = SyncLaneKind::MetadataDocumentSync {
        container_id: FOLDER_ID.to_owned(),
        document_id: LISTED_NAME.to_owned(),
    };
    let sync = state.sync.as_mut().unwrap();
    for (claim, is_asked) in [(None, false), (Some(SLOT), true)] {
        save_container_role_claim(&mut storage, FOLDER_ID, claim).unwrap();
        sync.enqueue_durable_discovery_syncs(&mut storage);
        let queued = format!("{:?}", sync.engine.scheduler());
        assert_eq!(queued.contains(&lane.key()), is_asked, "{queued}");
    }

    // The signed head says that it is an ordinary folder. That can arrive before
    // the server has confirmed the connection.
    let credentials = actor.credentials_json(RUNTIME_SEED);
    let _ = call_ok(&host, &mut state, "syncInstallCredentials", &credentials);
    assert!(is_create_held(&mut storage));
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let sync = state.sync.as_mut().unwrap();
    assert!(sync.pending_ack_discovery_recovery);
    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
    assert!(!is_create_held(&mut storage));
}

/// A failed document listing backs off without holding back metadata name reads,
/// so a refresh keeps checking its listed roles and settles once the name read
/// finishes (or fails itself).
#[test]
fn a_refresh_still_checks_a_listed_role_while_another_listing_is_refused() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let asked = ask_for_listing(&host, &mut state);
    let (request, _, _, _) = find_proto_http(&asked).unwrap();
    let listed = deliver_http_json(
        &host,
        &mut state,
        request,
        200,
        &listed_folders(&[(FOLDER_ID, Some(SLOT))]),
    );
    assert_eq!(listed["rootRefreshInProgress"], true, "{listed}");
    let (request, _, url, _) = find_http_effect(&listed).unwrap();
    assert!(url.ends_with("/containers/documents/query"), "{url}");

    // Refusing the unrelated document listing must not abandon the refresh:
    // the folder's metadata projection request runs immediately past its backoff.
    let refused = deliver_http_json(&host, &mut state, request, 503, &json!({}));
    assert_eq!(refused["rootRefreshInProgress"], true, "{refused}");
    let (meta_req, _, meta_url, _) = find_http_effect(&refused).expect("metadata read past 503");
    assert!(
        meta_url.ends_with("/containers/writer-projections/query"),
        "{meta_url}"
    );

    // If the name read itself fails, the refresh ends unconfirmed and keeps the claim open.
    let meta_failed = deliver_http_json(&host, &mut state, meta_req, 503, &json!({}));
    assert_eq!(meta_failed["rootRefreshInProgress"], false, "{meta_failed}");
    assert_eq!(meta_failed["rootListingConfirmed"], false, "{meta_failed}");
    let mut storage = HostStoragePort::new(&host);
    let open = find_container_role_claim(&mut storage, FOLDER_ID).unwrap();
    assert_eq!(open.as_deref(), Some(SLOT), "the role is still unproven");

    // A second refresh while that document listing still backs off also stays in
    // progress until the role is checked (confirming once settled).
    let asked = ask_for_listing(&host, &mut state);
    let (request, _, url, body) = find_proto_http(&asked).unwrap();
    assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
    let unchanged = empty_parent_pages(&body);
    let answered = deliver_http_json(&host, &mut state, request, 200, &unchanged);
    assert_eq!(answered["rootRefreshInProgress"], true, "{answered}");
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    state.sync.as_mut().unwrap().on_container_name_synced(
        &host,
        FOLDER_ID,
        LISTED_NAME,
        true,
        host.now_ms(),
    );
    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .root_listing_refresh
            .is_confirmed()
    );
}

/// A folder that was shared by itself is listed among the roots. Once its signed
/// head refutes the role, the create that the role held back goes on.
#[test]
fn a_role_that_was_claimed_among_the_roots_holds_no_create_for_good() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let asked = ask_for_listing(&host, &mut state);
    let (request, _, _, _) = find_proto_http(&asked).unwrap();
    let mut page = listed_folders(&[(FOLDER_ID, Some(SLOT))]);
    let shared = page["results"][1]["page"]["items"].take();
    page["results"][0]["page"]["items"] = shared;
    page["results"][1]["page"]["items"] = json!([]);
    let _ = deliver_http_json(&host, &mut state, request, 200, &page);
    let mut storage = HostStoragePort::new(&host);
    let claim = find_container_role_claim(&mut storage, FOLDER_ID).unwrap();
    assert_eq!(claim.as_deref(), Some(SLOT));
    seed_held_create(&mut storage);

    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let sync = state.sync.as_mut().unwrap();
    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
    assert!(!is_create_held(&mut storage));
}

/// The first page of a listing is stored even if a later one fails, so the role
/// that it claims holds a create back. Settling that role has to release it, also
/// when the signed head arrives between the two pages, and when no listing at all
/// ended with the first one.
#[test]
fn a_role_from_a_page_before_a_failed_one_holds_no_create_for_good() {
    for (is_settled_between_pages, has_more_roots) in
        [(false, false), (false, true), (true, false), (true, true)]
    {
        let (host, mut state, _actor) = setup_authed_engine(false);
        upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
        let asked = ask_for_listing(&host, &mut state);
        let (request, _, _, _) = find_proto_http(&asked).unwrap();
        let mut page = listed_folders(&[(FOLDER_ID, Some(SLOT))]);
        page["results"][1]["page"]["hasMore"] = json!(true);
        page["results"][1]["page"]["nextWatermark"] = json!({ "id": FOLDER_ID, "updatedAt": NOW });
        if has_more_roots {
            page["results"][0]["page"]["hasMore"] = json!(true);
            page["results"][0]["page"]["nextWatermark"] =
                json!({ "id": ROOT_ID, "updatedAt": NOW });
        }
        let more = deliver_http_json(&host, &mut state, request, 200, &page);
        let (request, _, url, _) = find_http_effect(&more).unwrap();
        assert!(url.ends_with("/containers/parent-lanes/query"), "{url}");
        if !is_settled_between_pages {
            let _ = deliver_http_json(&host, &mut state, request, 503, &json!({}));
        }

        let mut storage = HostStoragePort::new(&host);
        let claim = find_container_role_claim(&mut storage, FOLDER_ID).unwrap();
        assert_eq!(claim.as_deref(), Some(SLOT));
        seed_held_create(&mut storage);
        save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
        let sync = state.sync.as_mut().unwrap();
        sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
        let is_held = is_create_held(&mut storage);
        assert!(
            !is_held,
            "between pages: {is_settled_between_pages}, more roots: {has_more_roots}"
        );
    }
}

/// Signs in, and reads a listing that has one more root, with `system_slot`.
fn read_listed_root(
    system_slot: &str,
) -> (
    NativeCallbackHost,
    WasmEngineState,
    tearleads_proto::engine::v1::SyncStatus,
) {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let mut status = ask_for_listing(&host, &mut state);
    let mut answer = listed_folders(&[(FOLDER_ID, Some(system_slot))]);
    let mut items = answer["results"][1]["page"]["items"].take();
    items[0]["parentId"] = Value::Null;
    answer["results"][0]["page"]["items"] = items;
    answer["results"][1]["page"]["items"] = json!([]);
    // The new root is asked for its own children next.
    while let Some((request, _, url, _)) = find_proto_http(&status)
        && url.ends_with("/containers/parent-lanes/query")
    {
        status = deliver_http_json_proto(&host, &mut state, request, 200, &answer);
        if let Some((_, _, next_url, next_body)) = find_proto_http(&status)
            && next_url.ends_with("/containers/parent-lanes/query")
        {
            answer = empty_parent_pages(&next_body);
        }
    }
    (host, state, status)
}

/// A second Contacts cannot be made while a root claims that role, so a refresh
/// that ended here would promise too much.
#[test]
fn a_refresh_waits_for_a_role_that_is_claimed_among_the_roots() {
    let (host, mut state, listed) = read_listed_root(SLOT);
    assert!(listed.root_refresh_in_progress, "{listed:?}");
    let mut storage = HostStoragePort::new(&host);
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let sync = state.sync.as_mut().unwrap();
    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
    assert!(sync.root_listing_refresh.is_confirmed());
}

/// A folder that was shared by itself is listed among the roots, under its parent.
/// It can arrive there once the listing of that parent has ended without it.
#[test]
fn a_refresh_waits_for_a_role_that_arrives_after_its_parents_listing() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let asked = ask_for_listing(&host, &mut state);
    let (request, _, _, body) = find_proto_http(&asked).unwrap();
    let listed = listed_folders(&[(FOLDER_ID, Some(SLOT))]);
    let mut first = empty_parent_pages(&body);
    for result in first["results"].as_array_mut().unwrap() {
        if result["laneId"] == "root" {
            result["page"]["hasMore"] = json!(true);
            result["page"]["nextWatermark"] = json!({ "id": ROOT_ID, "updatedAt": NOW });
        }
    }
    let mut status = deliver_http_json(&host, &mut state, request, 200, &first);
    let mut is_listed = false;
    while let Some((request, _, url, _)) = find_http_effect(&status)
        && url.ends_with("/containers/parent-lanes/query")
    {
        let mut answer = empty_parent_pages_for_request(&status);
        for result in answer["results"].as_array_mut().unwrap() {
            if result["laneId"] == "root" && !is_listed {
                result["page"]["items"] = listed["results"][1]["page"]["items"].clone();
                is_listed = true;
            }
        }
        status = deliver_http_json(&host, &mut state, request, 200, &answer);
    }
    assert!(is_listed, "{status}");
    assert_eq!(status["rootRefreshInProgress"], true, "{status}");

    let mut storage = HostStoragePort::new(&host);
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let sync = state.sync.as_mut().unwrap();
    sync.on_container_name_synced(&host, FOLDER_ID, LISTED_NAME, true, host.now_ms());
    assert!(sync.root_listing_refresh.is_confirmed());
}

/// A device can have notes from before its sign-in, and may never be able to read
/// the group names. Those notes still go to the account's own root.
#[test]
fn the_folder_of_group_names_is_not_taken_for_the_accounts_root() {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    let mut storage = HostStoragePort::new(&host);
    let mut root = get_container(&mut storage, ROOT_ID).unwrap().unwrap();
    root.metadata_document_id = Some("name-of-the-root".to_owned());
    upsert_container(&mut storage, &root).unwrap();
    let mut names = root.clone();
    FOLDER_ID.clone_into(&mut names.id);
    names.metadata_document_id = Some(LISTED_NAME.to_owned());
    upsert_container(&mut storage, &names).unwrap();
    let mut local = root;
    "local-root".clone_into(&mut local.id);
    local.organization_id.clear();
    local.metadata_document_id = None;
    local.server_created_at = None;
    local.server_updated_at = None;
    upsert_container(&mut storage, &local).unwrap();
    let sync = state.sync.as_mut().unwrap();
    sync.session_root_binding = None;

    // Any other role says nothing about which of the two roots is the account's.
    let names_slot = derive_organization_metadata_container_system_slot(ORG_ID).unwrap();
    for (slot, is_adopted) in [(SLOT, false), (names_slot.as_str(), true)] {
        save_container_role_claim(&mut storage, FOLDER_ID, Some(slot)).unwrap();
        let selected = select_next_eligible_intent(sync, &host).unwrap();
        let is_own_root = matches!(
            selected,
            SelectedIntent::Run(ref work) if matches!(
                work.as_ref(),
                ReplayWorkItem::ReconcileLocalRoot { remote_root_id, .. } if remote_root_id == ROOT_ID
            )
        );
        assert_eq!(is_own_root, is_adopted, "{slot}");
    }
}

/// That folder is a root with an honest server too, and it takes no other role.
#[test]
fn a_refresh_does_not_wait_for_the_folder_of_group_names() {
    let slot = derive_organization_metadata_container_system_slot(ORG_ID).unwrap();
    let (host, _state, listed) = read_listed_root(&slot);
    assert!(!listed.root_refresh_in_progress, "{listed:?}");
    assert!(listed.root_listing_confirmed);
    let mut storage = HostStoragePort::new(&host);
    let open = find_container_role_claim(&mut storage, FOLDER_ID).unwrap();
    assert_eq!(open, Some(slot), "the role is still unproven");
}

/// The user can delete a folder while its name is still to be read. Nothing
/// reads that name any more, so a refresh would wait for its role without end.
#[test]
fn a_refresh_does_not_wait_for_the_role_of_a_folder_that_is_gone() {
    for is_claim_gone in [true, false] {
        let (host, mut state, listed) = read_listing();
        assert_eq!(listed["rootRefreshInProgress"], true, "{listed}");
        if is_claim_gone {
            let mut storage = HostStoragePort::new(&host);
            save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
        }
        let (sync, mut sync_deps) = state.split_sync_mut().unwrap();
        sync.pump_effects(&host, &mut sync_deps, &mut Vec::new());
        assert!(sync.root_listing_refresh.is_refresh_in_progress());

        let gone = StringSet::from([FOLDER_ID.to_owned()]);
        sync.engine.drop_container_lanes(&gone);
        sync.pump_effects(&host, &mut sync_deps, &mut Vec::new());

        assert!(!sync.root_listing_refresh.is_refresh_in_progress());
        assert_eq!(sync.root_listing_refresh.is_confirmed(), is_claim_gone);
    }
}

/// The folder that keeps an organization's own data is a root. Looked up under
/// the account's root, it would be missing, and a second one would be made there.
#[test]
fn no_second_system_folder_is_made_while_a_listed_root_claims_the_role() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    upsert_synced_ctr(&host, &mut state, ROOT_ID, None, "Root", None);
    upsert_synced_ctr(&host, &mut state, FOLDER_ID, None, "Metadata", None);
    let mut storage = HostStoragePort::new(&host);
    save_container_role_claim(&mut storage, FOLDER_ID, Some(SLOT)).unwrap();
    let ensure = crate::test_host::ensure_system_container_req(
        ROOT_ID,
        ORG_ID,
        SLOT,
        "Metadata",
        RUNTIME_SEED,
        true,
    );
    let refused = crate::test_host::ensure_system_container_proto(&host, &mut state, &ensure);
    assert!(refused.is_err(), "{refused:?}");

    // A claim in another organization says nothing about this one.
    let mut bobs = get_container(&mut storage, FOLDER_ID).unwrap().unwrap();
    "bobs".clone_into(&mut bobs.id);
    "org-bob".clone_into(&mut bobs.organization_id);
    upsert_container(&mut storage, &bobs).unwrap();
    save_container_role_claim(&mut storage, "bobs", Some(SLOT)).unwrap();
    save_container_role_claim(&mut storage, FOLDER_ID, None).unwrap();
    let made = crate::test_host::ensure_system_container_proto(&host, &mut state, &ensure).unwrap();
    assert_ne!(made.container.unwrap().id, FOLDER_ID);
}

#[test]
fn the_page_learns_a_claimed_role_apart_from_the_role() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root", "org-1")?;
    let _ = create_child(&mut h, "root", "org-1", "folder", "Shared", true)?;
    let mut list = |claim: Option<&str>| -> TestRes<(Option<String>, Option<String>)> {
        save_container_role_claim(&mut HostStoragePort::new(&h.host), "folder", claim)?;
        let listed: ListContainersResponse = h.call(
            &ctr_rpc("ListContainers"),
            &ListContainersRequest::default(),
        )?;
        let folder = listed.containers.into_iter().find(|c| c.id == "folder");
        let folder = folder.ok_or("the folder is missing")?;
        Ok((folder.system_slot, folder.claimed_system_slot))
    };
    assert_eq!(list(Some(SLOT))?, (None, Some(SLOT.to_owned())));
    assert_eq!(list(None)?, (None, None));
    Ok(())
}
