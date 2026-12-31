//! Unit tests for verified local system-container reconciliation (#3954),
//! including the kept-root case where the local root already shares the
//! session's remote container id while a pre-auth system copy (`organization_id = ""`)
//! sits directly beneath it beside the synced account twin.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::VecDeque;

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, get_container, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::documents::{get_document_projection, list_document_container_links};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_engine::seed::deterministic::derive_organization_system_slot;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::ids::{ContainerId, OrganizationId};
use tearleads_engine::sync::local_root_reconcile::{
    LocalContainerReconcileInput, LocalReconcileTarget, parse_container_projection_lineage,
    reconcile_local_container, verify_system_reconciliation_target,
};
use tearleads_engine::sync::projections_wire::{
    DecodedContainerProjectionItem, HeldProjectionCitations,
    decode_container_writer_projections_batch,
};
use tearleads_engine::sync::session_root::root_refusal_code;
use tearleads_engine::sync::step_projection_checkpoints::accept_container_projection;

use crate::WasmEngineState;
use crate::auth::tests_session_root::{pin_identity, verified_root};
use crate::documents::tests_child_projection_fixtures::build_system_child_projection_batch;
use crate::documents::tests_foreign_doc_create::install_credentials_with_extra_signer;
use crate::host_bridge::{FixedClock, HostStoragePort};
use crate::remote::tests_mutations::ROOT_ID;
use crate::sync::intents::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync::intents::sync_intent_reconcile::tests::{QueueHttp, seed_create_intent_only};
use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    LiveActor, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

const NOW: &str = "2026-04-07T00:01:00.000Z";
const LOCAL_CONTACTS_ID: &str = "40000000-0000-4000-8000-0000000000c1";
const REMOTE_CONTACTS_ID: &str = "40000000-0000-4000-8000-0000000000c2";

fn has_verified_session_root<S: StoragePort + ?Sized>(
    storage: &mut S,
    org_id: &str,
    container_id: &str,
) -> bool {
    !storage
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "verified_session_roots"
                    WHERE organization_id = ?1 AND container_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(container_id.to_owned()),
            ],
        })
        .unwrap()
        .rows
        .is_empty()
}

fn ctr_row(
    id: &str,
    parent_id: Option<&str>,
    org_id: &str,
    slot: Option<&str>,
    synced: bool,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        parent_id: parent_id.map(str::to_owned),
        organization_id: org_id.to_owned(),
        system_slot: slot.map(str::to_owned),
        display_name: Some("Contacts".to_owned()),
        icon: None,
        metadata_document_id: synced.then(|| format!("meta-{id}")),
        root_lane_member: synced && parent_id.is_none(),
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
        server_created_at: synced.then(|| NOW.to_owned()),
        server_updated_at: synced.then(|| NOW.to_owned()),
        effective_access_level: "admin".to_owned(),
    }
}

fn seed_kept_root_and_remote_twin(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    actor: &LiveActor,
    slot: &str,
) {
    // Registration kept the pre-auth root in place, so the kept root shares
    // the session's exact remote container id (ROOT_ID) with no separate
    // local-only root row.
    let mut storage = HostStoragePort::new(host);
    upsert_container(&mut storage, &ctr_row(ROOT_ID, None, ORG_ID, None, true)).unwrap();
    upsert_container(
        &mut storage,
        &ctr_row(REMOTE_CONTACTS_ID, Some(ROOT_ID), ORG_ID, Some(slot), true),
    )
    .unwrap();
    pin_identity(host, actor, IdentityPinProvenance::SelfPin);
    state.sync.as_mut().unwrap().session_root_binding = Some((
        actor.author.signer_user_id.clone(),
        ORG_ID.to_owned(),
        ROOT_ID.to_owned(),
    ));
}

fn seed_local_copy_with_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    parent_id: &str,
    local_org: &str,
    slot: &str,
    intent_status: LocalIntentSyncStatus,
    doc_local_id: &str,
) {
    {
        let mut storage = HostStoragePort::new(host);
        upsert_container(
            &mut storage,
            &ctr_row(
                LOCAL_CONTACTS_ID,
                Some(parent_id),
                local_org,
                Some(slot),
                false,
            ),
        )
        .unwrap();
        let _ = seed_create_intent_only(
            &mut storage,
            LOCAL_CONTACTS_ID,
            parent_id,
            intent_status,
            (intent_status == LocalIntentSyncStatus::Blocked).then_some("system_slot_taken"),
            NOW,
        );
    }
    let saved_sync = state.sync.take();
    let doc_org = (!local_org.is_empty()).then_some(local_org);
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": doc_local_id,
            "containerId": LOCAL_CONTACTS_ID,
            "organizationId": doc_org,
            "runtimePeerSeed": RUNTIME_SEED,
            "text": "Alice Example",
        }),
    );
    state.sync = saved_sync;
}

fn drive_reconcile_projection_fetch(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    proj_batch: &serde_json::Value,
    label: &str,
) {
    state
        .sync
        .as_mut()
        .unwrap()
        .engine
        .request_local_intents_replay();
    let st1 = call_ok(host, state, "syncStep", &json!({}));
    let (req_id, method, url, _) = find_http_effect(&st1)
        .unwrap_or_else(|| panic!("case {label}: expected projection fetch, got {st1}"));
    assert_eq!(method, "POST", "case {label}");
    assert!(
        url.contains("/containers/writer-projections/query"),
        "case {label}: must verify remote twin projection before folding, got {url}"
    );
    let _st2 = deliver_http_json(host, state, req_id, 200, proj_batch);
}

#[test]
fn kept_root_sharing_session_id_folds_pre_auth_system_container() {
    let slot = derive_organization_system_slot("contacts", ORG_ID);
    for (label, parent_id, local_org, intent_status) in [
        (
            "kept-account-root-pre-auth",
            ROOT_ID,
            "",
            LocalIntentSyncStatus::Blocked,
        ),
        (
            "kept-account-root-same-org",
            ROOT_ID,
            ORG_ID,
            LocalIntentSyncStatus::Pending,
        ),
        (
            "missing-pre-auth-root",
            "deleted-local-root",
            "",
            LocalIntentSyncStatus::Pending,
        ),
    ] {
        let (host, mut state, actor) = setup_authed_engine(true);
        seed_kept_root_and_remote_twin(&host, &mut state, &actor, &slot);
        seed_local_copy_with_doc(
            &host,
            &mut state,
            parent_id,
            local_org,
            &slot,
            intent_status,
            "local-contact-1",
        );

        let selected = select_next_eligible_intent(state.sync.as_ref().unwrap(), &host).unwrap();
        assert!(
            matches!(
                selected,
                SelectedIntent::Run(ref work)
                    if matches!(
                        work.as_ref(),
                        ReplayWorkItem::ReconcileLocalSystemContainer {
                            local_container_id,
                            remote_container_id,
                            remote_root_id,
                            remote_org_id,
                            system_slot,
                        } if local_container_id == LOCAL_CONTACTS_ID
                            && remote_container_id == REMOTE_CONTACTS_ID
                            && remote_root_id == ROOT_ID
                            && remote_org_id == ORG_ID
                            && system_slot == &slot
                    )
            ),
            "case {label}: expected ReconcileLocalSystemContainer"
        );

        let proj_batch = build_system_child_projection_batch(
            &host,
            ORG_ID,
            ROOT_ID,
            REMOTE_CONTACTS_ID,
            &slot,
            &actor,
            &actor,
        );
        drive_reconcile_projection_fetch(&host, &mut state, &proj_batch, label);

        let mut storage = HostStoragePort::new(&host);
        assert!(
            get_container(&mut storage, LOCAL_CONTACTS_ID)
                .unwrap()
                .is_none(),
            "case {label}: folded local Contacts copy must be deleted"
        );
        assert!(
            get_container(&mut storage, REMOTE_CONTACTS_ID)
                .unwrap()
                .is_some(),
            "case {label}: synced account Contacts twin must survive"
        );
        assert!(
            get_local_intent(
                &mut storage,
                LocalIntentLane::ContainerCreate,
                LOCAL_CONTACTS_ID
            )
            .unwrap()
            .is_none(),
            "case {label}: folded local Contacts create intent must be deleted"
        );
        let doc_proj = get_document_projection(&mut storage, "local-contact-1")
            .unwrap()
            .expect("contact projection must survive fold");
        assert_eq!(doc_proj.container_id.as_deref(), Some(REMOTE_CONTACTS_ID));
        assert_eq!(doc_proj.organization_id.as_deref(), Some(ORG_ID));
        let links = list_document_container_links(&mut storage, "local-contact-1").unwrap();
        assert_eq!(links, vec![REMOTE_CONTACTS_ID.to_owned()], "case {label}");
        assert!(has_verified_session_root(
            &mut storage,
            ORG_ID,
            REMOTE_CONTACTS_ID
        ));
    }
}

fn assert_foreign_projection_fails_only_creator_check(
    host: &NativeCallbackHost,
    state: &WasmEngineState,
    foreign_batch: &serde_json::Value,
    slot: &str,
    session_user_id: &str,
) {
    let decoded = decode_container_writer_projections_batch(
        foreign_batch,
        &[REMOTE_CONTACTS_ID.to_owned()],
        &HeldProjectionCitations::default(),
    )
    .expect("two-actor projection batch must decode cleanly");
    let DecodedContainerProjectionItem::Projection { ref projection, .. } = decoded.results[0]
    else {
        panic!("expected decoded projection item");
    };
    let exec = state.sync.as_ref().unwrap().executor.as_ref().unwrap();
    accept_container_projection(
        &mut HostStoragePort::new(host),
        projection,
        exec.author(),
        exec.signer_public_keys(),
        &tearleads_core::canonical::StringMap::new(),
        NOW,
    )
    .expect("two-actor projection must pass cryptographic verification");
    let lineage = parse_container_projection_lineage(projection);
    let target_err = verify_system_reconciliation_target(
        &lineage,
        REMOTE_CONTACTS_ID,
        ROOT_ID,
        ORG_ID,
        slot,
        session_user_id,
    )
    .expect_err("foreign leaf creator must fail reconciliation target verification");
    assert!(
        target_err
            .to_string()
            .contains("refusing to fold local system container"),
        "expected creator refusal message, got: {target_err}"
    );
}

#[test]
fn kept_root_refuses_foreign_system_container_and_preserves_local_copy() {
    let slot = derive_organization_system_slot("contacts", ORG_ID);
    let (host, mut state, actor) = setup_authed_engine(false);
    let foreign_actor = LiveActor::new(91, ORG_ID, "user-foreign", "device-foreign");
    install_credentials_with_extra_signer(&host, &mut state, &actor, &foreign_actor);
    seed_kept_root_and_remote_twin(&host, &mut state, &actor, &slot);
    seed_local_copy_with_doc(
        &host,
        &mut state,
        ROOT_ID,
        "",
        &slot,
        LocalIntentSyncStatus::Blocked,
        "local-contact-foreign-guard",
    );

    // Root is signed by the session user, but the remote Contacts leaf was
    // created by a foreign user: first prove the two-actor signed projection
    // passes cryptographic verification and fails specifically on creator check.
    let foreign_batch = build_system_child_projection_batch(
        &host,
        ORG_ID,
        ROOT_ID,
        REMOTE_CONTACTS_ID,
        &slot,
        &actor,
        &foreign_actor,
    );
    assert_foreign_projection_fails_only_creator_check(
        &host,
        &state,
        &foreign_batch,
        &slot,
        &actor.author.signer_user_id,
    );
    drive_reconcile_projection_fetch(&host, &mut state, &foreign_batch, "foreign-guard");

    assert!(
        state
            .sync
            .as_ref()
            .unwrap()
            .rejected_reconcile_targets
            .contains(&(ORG_ID.to_owned(), REMOTE_CONTACTS_ID.to_owned(), true)),
        "foreign remote system twin must be recorded in rejected_reconcile_targets"
    );
    let mut storage = HostStoragePort::new(&host);
    assert!(
        get_container(&mut storage, LOCAL_CONTACTS_ID)
            .unwrap()
            .is_some(),
        "local Contacts copy must remain intact after foreign twin refusal"
    );
    let doc_proj = get_document_projection(&mut storage, "local-contact-foreign-guard")
        .unwrap()
        .expect("contact projection must remain intact");
    assert_eq!(doc_proj.container_id.as_deref(), Some(LOCAL_CONTACTS_ID));
    assert!(!has_verified_session_root(
        &mut storage,
        ORG_ID,
        REMOTE_CONTACTS_ID
    ));
}

#[test]
fn nothing_is_folded_before_this_install_has_pinned_the_users_identity() {
    const LOCAL_ROOT_ID: &str = "40000000-0000-4000-8000-0000000000e1";
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::Observed);
    let mut storage = HostStoragePort::new(&host);
    upsert_container(&mut storage, &ctr_row(ROOT_ID, None, ORG_ID, None, true)).unwrap();
    upsert_container(&mut storage, &ctr_row(LOCAL_ROOT_ID, None, "", None, false)).unwrap();
    state.sync.as_mut().unwrap().session_root_binding = Some((
        actor.author.signer_user_id.clone(),
        ORG_ID.to_owned(),
        ROOT_ID.to_owned(),
    ));
    let is_folding = |state: &WasmEngineState| {
        let selected = select_next_eligible_intent(state.sync.as_ref().unwrap(), &host).unwrap();
        matches!(selected, SelectedIntent::Run(work)
            if matches!(*work, ReplayWorkItem::ReconcileLocalRoot { .. }))
    };
    assert!(!is_folding(&state), "only the server said who the user is");
    let mut http = QueueHttp(VecDeque::new());
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new("https://api.example", &mut http, &clock).unwrap();
    let mut held = HeldProjectionCitations::default();
    let exec = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    let targets = [
        LocalReconcileTarget::Root {
            local_root_id: ContainerId::new(LOCAL_ROOT_ID),
            remote_root_id: ContainerId::new(ROOT_ID),
        },
        LocalReconcileTarget::System {
            local_container_id: ContainerId::new(LOCAL_CONTACTS_ID),
            remote_container_id: ContainerId::new(REMOTE_CONTACTS_ID),
            remote_root_id: ContainerId::new(ROOT_ID),
            system_slot: "contacts",
        },
    ];
    for target in targets {
        let req = LocalContainerReconcileInput {
            remote_org_id: OrganizationId::new(ORG_ID),
            target,
            now_iso: NOW,
        };
        let err = reconcile_local_container(exec, &mut storage, &mut client, &mut held, &req)
            .unwrap_err();
        assert!(err.to_string().contains("identity is not pinned"), "{err}");
        assert_eq!(root_refusal_code(&err), None, "it is no proof of a swap");
    }

    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    assert!(is_folding(&state));
}

#[test]
fn kept_root_does_not_fold_other_org_or_subfolder_system_copies() {
    let slot = derive_organization_system_slot("contacts", ORG_ID);
    let cases = [
        (
            "same-org-subfolder",
            "local-sub-contacts",
            "subfolder-1",
            ORG_ID,
        ),
        (
            "other-organization",
            "local-other-org-contacts",
            ROOT_ID,
            "org-other",
        ),
    ];
    for (label, copy_id, parent_id, copy_org) in cases {
        let (host, mut state, actor) = setup_authed_engine(true);
        seed_kept_root_and_remote_twin(&host, &mut state, &actor, &slot);
        {
            let mut storage = HostStoragePort::new(&host);
            let sub = ctr_row("subfolder-1", Some(ROOT_ID), ORG_ID, None, true);
            let copy = ctr_row(copy_id, Some(parent_id), copy_org, Some(&slot), false);
            upsert_container(&mut storage, &sub).unwrap();
            upsert_container(&mut storage, &copy).unwrap();
            // So that the root itself leaves nothing to do.
            let root = verified_root(ORG_ID, ROOT_ID, &actor.author.signer_user_id);
            upsert_verified_session_root(&mut storage, &root).unwrap();
        }
        let sync = state.sync.as_mut().unwrap();
        sync.attempted_root_proof_backfills
            .get_mut()
            .insert(format!("{ORG_ID}\0{ROOT_ID}"));
        let selected = select_next_eligible_intent(sync, &host).unwrap();
        assert!(
            matches!(selected, SelectedIntent::None),
            "case {label}: ineligible system copy must not be selected for folding"
        );
    }
}
