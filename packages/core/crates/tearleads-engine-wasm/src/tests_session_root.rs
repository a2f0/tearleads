//! The root folder that a sign-in names counts only when its signed history
//! proves it (`SystemDestination.tla::RefuseRootSwap`). The API of these tests
//! names and serves whatever the case asks for.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::VecDeque;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, VerifiedSessionRoot, upsert_container, upsert_verified_session_root,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::session_root::accept_served_root;
use tearleads_proto::engine::v1::{GetOrganizationRootRequest, GetOrganizationRootResponse};

use crate::WasmEngineState;
use crate::commands_session_root::get_organization_root_core;
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::sync_intent_eligible::{SelectedIntent, select_next_eligible_intent};
use crate::sync_intent_reconcile::tests::{QueueHttp, json_http};
use crate::sync_intent_roots::ReplayWorkItem;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_foreign_doc_create::install_credentials_with_extra_signer;
use crate::tests_live_sync::{DEV_ID, ORG_ID, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok, deliver_http_json, find_http_effect};
use crate::tests_mutations::ROOT_ID;

const ORIGIN: &str = "https://api.example";
const NOW: &str = "2026-04-07T00:01:00.000Z";
const OTHER_ORG_ID: &str = "org-founded-by-bob";
const SHARED_ID: &str = "40000000-0000-4000-8000-0000000000d1";

/// Pins `actor`'s identity, as sign-in material of this install or as the
/// server's word.
pub(crate) fn pin_identity(
    host: &NativeCallbackHost,
    actor: &LiveActor,
    provenance: IdentityPinProvenance,
) {
    let _ = upsert_trusted_user_identity_pin(
        &mut HostStoragePort::new(host),
        &TrustedUserIdentityPin {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: actor.author.signer_user_id.clone(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&actor.author.signer_public_key),
            signing_key_fingerprint: actor.signer_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&actor.target.public_key),
            encapsulation_key_fingerprint: actor.target.key_fingerprint.clone(),
            first_seen_at: NOW.to_owned(),
            provenance,
        },
    )
    .unwrap();
}

/// What the last sign-in named as the user's own root.
fn name_root(state: &mut WasmEngineState, root_id: &str) {
    state.sync.as_mut().unwrap().session_root_binding =
        Some((USER_ID.to_owned(), ORG_ID.to_owned(), root_id.to_owned()));
}

pub(crate) fn remote_root_row(id: &str, organization_id: &str) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        parent_id: None,
        organization_id: organization_id.to_owned(),
        system_slot: None,
        display_name: Some("Root".to_owned()),
        icon: None,
        metadata_document_id: Some(format!("meta-{id}")),
        root_lane_member: true,
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
        server_created_at: Some(NOW.to_owned()),
        server_updated_at: Some(NOW.to_owned()),
        effective_access_level: "admin".to_owned(),
    }
}

fn root_batch(
    host: &NativeCallbackHost,
    organization_id: &str,
    root_id: &str,
    signer: &LiveActor,
) -> Value {
    let root = build_container_fixture(&mut HostRng::new(host), organization_id, root_id, signer);
    projection_batch(organization_id, &[&root])
}

fn selected_root(host: &NativeCallbackHost, state: &WasmEngineState) -> Option<(String, bool)> {
    match select_next_eligible_intent(state.sync.as_ref().unwrap(), host).unwrap() {
        SelectedIntent::Run(work) => match *work {
            ReplayWorkItem::VerifyOrganizationRoot { root_id, own, .. } => Some((root_id, own)),
            other => panic!("expected a root to verify, got {other:?}"),
        },
        _ => None,
    }
}

fn replay_answer(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    status: u16,
    body: &Value,
) {
    let sync = state.sync.as_mut().unwrap();
    sync.engine.request_local_intents_replay();
    let step = call_ok(host, state, "syncStep", &json!({}));
    let (request_id, _, url, _) = find_http_effect(&step)
        .unwrap_or_else(|| panic!("expected the root's projection to be fetched, got {step}"));
    assert!(
        url.contains("/containers/writer-projections/query"),
        "{url}"
    );
    let _ = deliver_http_json(host, state, request_id, status, body);
}

fn ask_root(
    host: &NativeCallbackHost,
    organization_id: &str,
    owner: Option<&str>,
) -> GetOrganizationRootResponse {
    get_organization_root_core(
        host,
        &GetOrganizationRootRequest {
            identity_trust_domain: ORIGIN.to_owned(),
            organization_id: organization_id.to_owned(),
            owner_user_id: owner.map(str::to_owned),
        },
    )
    .unwrap()
}

fn own_root(host: &NativeCallbackHost) -> Option<String> {
    ask_root(host, ORG_ID, Some(USER_ID)).root_container_id
}

fn root_incidents(host: &NativeCallbackHost) -> Vec<SecurityIncidentRecord> {
    list_security_incidents(&mut HostStoragePort::new(host), 100)
        .unwrap()
        .into_iter()
        .filter(|incident| incident.operation == "session.root.acknowledge")
        .collect()
}

#[test]
fn a_first_sign_in_learns_the_root_from_the_users_own_signature() {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, ROOT_ID);
    assert_eq!(own_root(&host), None, "a served id alone is no root");
    assert_eq!(
        selected_root(&host, &state),
        Some((ROOT_ID.to_owned(), true))
    );

    let batch = root_batch(&host, ORG_ID, ROOT_ID, &actor);
    replay_answer(&host, &mut state, 200, &batch);

    assert_eq!(own_root(&host).as_deref(), Some(ROOT_ID));
    assert_eq!(selected_root(&host, &state), None, "it is verified once");
    assert_eq!(root_incidents(&host).len(), 0);
}

#[test]
fn a_root_signed_by_a_device_removed_since_is_still_the_users_root() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let former = LiveActor::new(92, ORG_ID, USER_ID, "device-removed-since");
    install_credentials_with_extra_signer(&host, &mut state, &actor, &former);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, ROOT_ID);

    let batch = root_batch(&host, ORG_ID, ROOT_ID, &former);
    replay_answer(&host, &mut state, 200, &batch);

    assert_eq!(own_root(&host).as_deref(), Some(ROOT_ID));
    assert_eq!(root_incidents(&host).len(), 0);
}

#[test]
fn a_stranger_cannot_sign_a_root_with_the_users_own_ids() {
    let (host, mut state, actor) = setup_authed_engine(false);
    let stranger = LiveActor::new(91, ORG_ID, "user-stranger", "device-stranger");
    install_credentials_with_extra_signer(&host, &mut state, &actor, &stranger);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, ROOT_ID);

    let batch = root_batch(&host, ORG_ID, ROOT_ID, &stranger);
    replay_answer(&host, &mut state, 200, &batch);

    assert_eq!(own_root(&host), None);
    assert_eq!(
        selected_root(&host, &state),
        None,
        "it is not asked for again"
    );
    let incidents = root_incidents(&host);
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].object_id.as_deref(), Some(ROOT_ID));
    assert_eq!(incidents[0].organization_id.as_deref(), Some(ORG_ID));

    // The next sign-in names it again: refused again, recorded once.
    state
        .sync
        .as_mut()
        .unwrap()
        .rejected_reconcile_targets
        .clear();
    replay_answer(&host, &mut state, 200, &batch);
    assert_eq!(own_root(&host), None);
    let incidents = root_incidents(&host);
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].occurrence_count, 1);
}

#[test]
fn an_honest_shared_folder_is_not_a_root() {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, SHARED_ID);

    // The user made the folder too, so only its place in the tree tells.
    let mut rng = HostRng::new(&host);
    let root = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    let parent = Some((ROOT_ID, &root));
    let shared =
        build_container_fixture_impl(&mut rng, ORG_ID, SHARED_ID, parent, None, &actor, None);
    let batch = projection_batch(ORG_ID, &[&root, &shared]);
    replay_answer(&host, &mut state, 200, &batch);

    assert_eq!(own_root(&host), None);
    assert_eq!(root_incidents(&host).len(), 1);
}

#[test]
fn a_root_waits_until_the_users_identity_is_pinned_by_this_install() {
    let (host, mut state, actor) = setup_authed_engine(true);
    name_root(&mut state, ROOT_ID);
    assert_eq!(selected_root(&host, &state), None);

    pin_identity(&host, &actor, IdentityPinProvenance::Observed);
    assert_eq!(selected_root(&host, &state), None, "the server said so");
    upsert_verified_session_root(
        &mut HostStoragePort::new(&host),
        &verified_root(ORG_ID, ROOT_ID, USER_ID),
    )
    .unwrap();
    assert_eq!(own_root(&host), None);

    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    assert_eq!(own_root(&host).as_deref(), Some(ROOT_ID));
}

pub(crate) fn verified_root(
    organization_id: &str,
    root_id: &str,
    signer: &str,
) -> VerifiedSessionRoot {
    VerifiedSessionRoot {
        organization_id: organization_id.to_owned(),
        container_id: root_id.to_owned(),
        create_signer_user_id: signer.to_owned(),
        root_container_id: root_id.to_owned(),
        root_create_signer_user_id: signer.to_owned(),
        parent_id: None,
        system_slot: None,
    }
}

#[test]
fn a_sign_in_cannot_replace_a_verified_root() {
    let (host, _state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let mut storage = HostStoragePort::new(&host);
    let mut sign_in = |served: &str| {
        accept_served_root(&mut storage, ORIGIN, USER_ID, ORG_ID, served, NOW).unwrap()
    };
    assert_eq!(sign_in(SHARED_ID), None, "nothing is verified yet");
    assert_eq!(root_incidents(&host).len(), 0);

    upsert_verified_session_root(
        &mut HostStoragePort::new(&host),
        &verified_root(ORG_ID, ROOT_ID, USER_ID),
    )
    .unwrap();
    assert_eq!(sign_in(ROOT_ID).as_deref(), Some(ROOT_ID));
    assert_eq!(root_incidents(&host).len(), 0);
    for _ in 0..3 {
        assert_eq!(sign_in(SHARED_ID).as_deref(), Some(ROOT_ID));
    }
    let incidents = root_incidents(&host);
    assert_eq!(incidents.len(), 1, "one incident for each refused folder");
    assert_eq!(incidents[0].code, "object_mismatch");
    assert_eq!(incidents[0].occurrence_count, 1);
}

#[test]
fn a_row_by_another_signer_neither_counts_nor_blocks_the_users_root() {
    let (host, _state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let mut storage = HostStoragePort::new(&host);
    upsert_verified_session_root(&mut storage, &verified_root(ORG_ID, SHARED_ID, "user-bob"))
        .unwrap();
    assert_eq!(own_root(&host), None);
    upsert_verified_session_root(&mut storage, &verified_root(ORG_ID, ROOT_ID, USER_ID)).unwrap();
    assert_eq!(own_root(&host).as_deref(), Some(ROOT_ID));
    upsert_container(&mut storage, &remote_root_row(ROOT_ID, ORG_ID)).unwrap();
    let without_session = ask_root(&host, "", None).local_root_container_id;
    assert_eq!(without_session.as_deref(), Some(ROOT_ID));
}

/// An install of an earlier version: it opened the key of the root that
/// `signer_id` made, as every sync does, but wrote no root row.
fn engine_with_root_history(signer_id: &str) -> NativeCallbackHost {
    let (host, mut state, actor) = setup_authed_engine(false);
    let mut signer = LiveActor::new(92, ORG_ID, signer_id, "device-removed-since");
    if signer_id == USER_ID {
        // Another device of the same identity.
        signer.target = actor.target.clone();
    }
    install_credentials_with_extra_signer(&host, &mut state, &actor, &signer);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let root = build_container_fixture_impl(
        &mut HostRng::new(&host),
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &signer,
        Some(&actor),
    );
    let answer = json_http(200, &projection_batch(ORG_ID, &[&root]));
    let mut http = QueueHttp(VecDeque::from([answer]));
    let clock = FixedClock(1_765_000_000_000);
    let mut client = SyncHttpClient::new(ORIGIN, &mut http, &clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: USER_ID.to_owned(),
            token: "token".to_owned(),
            issued_at_ms: 1,
            login_ws_ticket: None,
        })
        .unwrap();
    let mut storage = HostStoragePort::new(&host);
    let executor = state.sync.as_mut().unwrap().executor.as_mut().unwrap();
    let _ = executor
        .verify_and_unwrap_container(
            &mut storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut HeldProjectionCitations::default(),
            ROOT_ID,
            false,
            NOW,
        )
        .unwrap();
    upsert_container(&mut storage, &remote_root_row(ROOT_ID, ORG_ID)).unwrap();
    host
}

#[test]
fn an_offline_start_finds_the_root_in_the_history_of_an_earlier_version() {
    let host = engine_with_root_history(USER_ID);
    assert_eq!(own_root(&host).as_deref(), Some(ROOT_ID));

    // A damaged row proves nothing, so the server has to be asked again.
    HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: r#"UPDATE "verified_access_manifest_bundles"
                    SET bundle_json = replace(bundle_json, ?1, 'user-other')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(USER_ID.to_owned())],
        })
        .unwrap();
    assert_eq!(own_root(&host), None);
}

#[test]
fn a_start_without_a_session_finds_the_users_own_root_again() {
    let host = engine_with_root_history(USER_ID);
    let answer = ask_root(&host, "", None);
    assert_eq!(
        answer.root_container_id, None,
        "no organization was asked for"
    );
    assert_eq!(answer.local_root_container_id.as_deref(), Some(ROOT_ID));

    let host = engine_with_root_history("user-stranger");
    assert_eq!(ask_root(&host, "", None).local_root_container_id, None);
}

#[test]
fn the_history_of_a_strangers_root_does_not_make_it_the_users() {
    let host = engine_with_root_history("user-stranger");
    assert_eq!(own_root(&host), None);
    assert_eq!(
        ask_root(&host, ORG_ID, None).root_container_id.as_deref(),
        Some(ROOT_ID),
        "the history is there, only its signer is wrong"
    );
    // Nor does a row that was changed to name the user.
    HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: r#"UPDATE "verified_access_manifest_bundles"
                    SET bundle_json = replace(bundle_json, 'user-stranger', ?1)"#
                .to_owned(),
            bindings: vec![SqlValue::Text(USER_ID.to_owned())],
        })
        .unwrap();
    assert_eq!(own_root(&host), None);
}

#[test]
fn an_unreachable_root_neither_blocks_the_lane_nor_raises_an_alarm() {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    name_root(&mut state, SHARED_ID);
    replay_answer(&host, &mut state, 404, &json!({ "error": "not found" }));
    assert_eq!(selected_root(&host, &state), None);
    assert_eq!(root_incidents(&host).len(), 0);

    // A server fault is no verdict: the root stays to be verified.
    name_root(&mut state, ROOT_ID);
    replay_answer(&host, &mut state, 500, &json!({ "error": "fault" }));
    assert_eq!(
        selected_root(&host, &state),
        Some((ROOT_ID.to_owned(), true))
    );
    assert_eq!(root_incidents(&host).len(), 0);
}

#[test]
fn the_root_of_an_organization_founded_by_somebody_else_is_verified_and_kept() {
    let (host, mut state, _actor) = setup_authed_engine(false);
    let member = LiveActor::new(7, OTHER_ORG_ID, USER_ID, DEV_ID);
    let founder = LiveActor::new(91, OTHER_ORG_ID, "user-bob", "device-bob");
    install_credentials_with_extra_signer(&host, &mut state, &member, &founder);
    pin_identity(&host, &member, IdentityPinProvenance::SelfPin);
    upsert_container(
        &mut HostStoragePort::new(&host),
        &remote_root_row(SHARED_ID, OTHER_ORG_ID),
    )
    .unwrap();
    let batch = root_batch(&host, OTHER_ORG_ID, SHARED_ID, &founder);
    // A sign-in that names it as the user's own root does not spoil it.
    name_root(&mut state, SHARED_ID);
    replay_answer(&host, &mut state, 200, &batch);
    assert_eq!(
        selected_root(&host, &state),
        Some((SHARED_ID.to_owned(), false))
    );
    replay_answer(&host, &mut state, 200, &batch);

    let root = |owner| ask_root(&host, OTHER_ORG_ID, owner).root_container_id;
    assert_eq!(root(None).as_deref(), Some(SHARED_ID));
    assert_eq!(root(Some(USER_ID)), None, "it is not the user's own");

    let mut storage = HostStoragePort::new(&host);
    upsert_verified_session_root(
        &mut storage,
        &verified_root(OTHER_ORG_ID, "later", "user-bob"),
    )
    .unwrap();
    assert_eq!(root(None).as_deref(), Some(SHARED_ID), "the first is kept");
}

#[test]
fn the_query_names_the_root_made_before_any_sign_in() {
    let (host, _state, _actor) = setup_authed_engine(true);
    assert_eq!(ask_root(&host, ORG_ID, None).local_root_container_id, None);
    let local = ContainerRecord {
        metadata_document_id: None,
        server_created_at: None,
        server_updated_at: None,
        ..remote_root_row("local-root", "")
    };
    upsert_container(&mut HostStoragePort::new(&host), &local).unwrap();
    let answer = ask_root(&host, ORG_ID, None);
    assert_eq!(
        answer.local_root_container_id.as_deref(),
        Some("local-root")
    );
    assert_eq!(answer.root_container_id, None);
}
