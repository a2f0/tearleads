//! Security tests proving co-admin session bootstrap pins provisioned member
//! root identities BEFORE syncing principal policies, blocking server-forged
//! higher-epoch root chains.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::deterministic::derive_member_recovery_key;
use tearleads_engine::seed::roster::{MemberRegistrar, RegisteredSeedMember};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::targets::TargetName;

use super::tests::{FixedClock, ThreeDeviceFixture, build_three_device_fixture, make_test_derived};
use super::{
    SessionRefreshContext, UserRefreshGate, classify_seed_stale_error, pin_known_root_identity,
    refresh_session_chains_and_policies, resolve_delegated_user_grant_recipient,
};
use crate::cmd_register_mock_server::make_register_env;
use crate::cmd_seed_delegated_grants::{
    CoAdminIdentity, DelegatedGrantsScope, DelegatedOwnerRef, bootstrap_co_admin_session,
};
use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_keys_tests::{
    D1_ID, PEER_UID, ScriptedHttp, TEST_ORIGIN, build_three_step_chain, peer_routes,
};
use crate::online_sync_mock_crypto::{NOW, ORG_PERSONAL, USER_ID};
use crate::online_sync_orgs_tests::sign_policy_bundle_for_org;
use crate::seed_registrar::{CliMemberRegistrar, finalize_seed_engine_result};
use crate::test_support::MockIo;
use crate::trace::Tracer;

fn build_co_admin_routes(
    admin_fx: &ThreeDeviceFixture,
    peer_fx: &crate::online_sync_keys_tests::ThreeStepChainFixture,
) -> BTreeMap<String, Value> {
    let (org_kem_pub, _) = ml_kem1024_keygen(&[0x72; 64]).unwrap();
    let (policy_bundle, _, _) = sign_policy_bundle_for_org(
        ORG_PERSONAL,
        1,
        None,
        (&peer_fx.signer(D1_ID, 0), (&peer_fx.d1_pk, &peer_fx.d1_sk)),
        &peer_fx.identity_bundle_fp,
        &org_kem_pub,
        None,
    );
    let mut routes = peer_routes(peer_fx);
    let _ = routes.insert(
        format!("/auth/device-states/{USER_ID}"),
        json!({ "head": { "version": 1, "stateHash": admin_fx.h1 }, "links": [admin_fx.link1] }),
    );
    let _ = routes.insert(
        "/auth/device-state/keys".to_owned(),
        json!({
            "head": { "version": 1, "stateHash": admin_fx.h1 },
            "keyEnvelopes": admin_fx.envs1,
            "sealedUserKeyring": Value::Null,
        }),
    );
    let _ = routes.insert(
        format!("/principals/organization/{ORG_PERSONAL}/policy"),
        policy_bundle,
    );
    routes
}

fn open_scripted_co_admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = SyncHttpClient::new(TEST_ORIGIN, http, clock).unwrap();
    client
        .set_session(SessionContext {
            token: "tok-1".to_owned(),
            issued_at_ms: 1,
            login_ws_ticket: None,
            user_id: USER_ID.to_owned(),
        })
        .unwrap();
    client
}

fn make_delegated_scope<'a>(
    admin_fx: &'a ThreeDeviceFixture,
    registered_members: &'a StringMap<RegisteredSeedMember>,
    empty_groups: &'a StringMap<GroupPrincipalPolicyRef>,
    empty_folders: &'a StringMap<String>,
) -> DelegatedGrantsScope<'a> {
    DelegatedGrantsScope {
        target: TargetName::Development,
        api_origin: TEST_ORIGIN,
        owner: DelegatedOwnerRef {
            user_id: USER_ID,
            signing_fp: &admin_fx.derived.signing_fingerprint,
            org_id: ORG_PERSONAL,
            signing_sk: &admin_fx.derived.keys.signing_secret_key,
        },
        org_metadata_container_id: "ctr-meta",
        roster_profile_container_id: "ctr-profile",
        pre_existing_grants: &[],
        registered_members,
        group_policies_by_name: empty_groups,
        folder_ids_by_path: empty_folders,
    }
}

#[test]
fn bootstrap_co_admin_session_pins_members_before_policy_sync_blocking_forged_epoch_2_root() {
    let admin_fx = build_three_device_fixture();
    let real_member_derived = make_test_derived([0x71; 32]);
    let forged_fx = build_three_step_chain(0x73);
    let routes = build_co_admin_routes(&admin_fx, &forged_fx);
    let real_member = RegisteredSeedMember {
        created: false,
        user_key_epoch: 1,
        user_device_state_hash: "1".repeat(64),
        user_encryption_public_key: vec![0x33; 64],
        signing_public_key: real_member_derived.keys.signing_public_key,
        encapsulation_public_key: real_member_derived.keys.encapsulation_public_key,
        device_id: D1_ID.to_owned(),
        organization_id: "org-sam".to_owned(),
        user_id: PEER_UID.to_owned(),
    };
    let registered_members = StringMap::from([("sam".to_owned(), real_member.clone())]);
    let (empty_groups, empty_folders, clock, mut rng) =
        (StringMap::new(), StringMap::new(), FixedClock, NativeRng);
    let admin = CoAdminIdentity {
        derived: &admin_fx.derived,
        user_id: USER_ID,
    };

    // With provisioned member pinned before policy sync, the server's forged
    // root + epoch-2 chain is rejected immediately without trusting `/auth/user-identity`.
    let mut http = ScriptedHttp::ok_routes(routes.clone());
    let mut client = open_scripted_co_admin_client(&mut http, &clock);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &admin_fx.derived.signing_fingerprint,
        1,
    )
    .unwrap();
    let pinned_scope = make_delegated_scope(
        &admin_fx,
        &registered_members,
        &empty_groups,
        &empty_folders,
    );
    let pinned_res =
        bootstrap_co_admin_session(&mut store, &mut client, &mut rng, &pinned_scope, admin, NOW);
    assert!(
        pinned_res.is_err(),
        "forged epoch-2 root chain must be rejected once member SelfPin is installed"
    );
    assert_eq!(client.http_mut().identity_gets, 0);
    store.close_now();

    // Control without pinning: forged org-observed epoch-2 chain gets cached during
    // policy sync, proving why pre-policy pinning is required.
    let mut unpinned_http = ScriptedHttp::ok_routes(routes);
    let mut unpinned_client = open_scripted_co_admin_client(&mut unpinned_http, &clock);
    let mut unpinned_store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &admin_fx.derived.signing_fingerprint,
        2,
    )
    .unwrap();
    let empty_members = StringMap::new();
    let unpinned_scope =
        make_delegated_scope(&admin_fx, &empty_members, &empty_groups, &empty_folders);
    let mut session = bootstrap_co_admin_session(
        &mut unpinned_store,
        &mut unpinned_client,
        &mut rng,
        &unpinned_scope,
        admin,
        NOW,
    )
    .unwrap();
    session
        .ensure_user_chain_resolved(
            unpinned_store.db_mut(),
            &mut unpinned_client,
            ORG_PERSONAL,
            PEER_UID,
            NOW,
        )
        .unwrap();
    let forged_target = resolve_delegated_user_grant_recipient(
        "sam",
        &real_member,
        &session.member_encryption_targets(ORG_PERSONAL),
    )
    .unwrap();
    assert_eq!(forged_target.user_key_epoch, 2);
    unpinned_store.close_now();
}

fn classify_409_users(code: &str, uid: &str) -> super::SeedStaleRecovery {
    classify_seed_stale_error(&CliError::Seed(SeedError::Sync(SyncError::http_status(
        409,
        Some(code.to_owned()),
        "conflict".to_owned(),
        None,
        Some(json!({ "userIds": [uid] })),
    ))))
    .unwrap()
}

#[test]
fn carried_rekey_stage_stale_skips_strangers_and_user_key_epoch_stale_recognizes_self_pinned_member()
 {
    let admin_fx = build_three_device_fixture();
    let peer_fx = build_three_step_chain(0x79);
    let peer_rec_pk = decode_canonical_base64(
        peer_fx.identity_resp["encapsulationPublicKey"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let routes = build_co_admin_routes(&admin_fx, &peer_fx);

    let clock = FixedClock;
    let crypto = PureRustBulkCrypto;
    let mut http = ScriptedHttp::ok_routes(routes);
    let mut client = open_scripted_co_admin_client(&mut http, &clock);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &admin_fx.derived.signing_fingerprint,
        3,
    )
    .unwrap();
    let mut sync = CliSyncSession::bootstrap(
        store.db_mut(),
        &mut client,
        &crypto,
        crate::online_sync_keys::BootstrapSessionParams {
            derived: &admin_fx.derived,
            own_user_id: USER_ID,
            organization_id: ORG_PERSONAL,
            own_peer_id: 101,
            now_iso: NOW,
        },
    )
    .unwrap();

    // Pin PEER_UID's authentic root keys (as CliMemberRegistrar does on first seed)
    // BEFORE PEER_UID is present in `sync.executor`.
    let _ = pin_known_root_identity(
        store.db_mut(),
        TEST_ORIGIN,
        PEER_UID,
        &peer_fx.root_pk,
        &peer_rec_pk,
        NOW,
    )
    .unwrap();
    let refresh_ctx = SessionRefreshContext {
        derived: &admin_fx.derived,
        own_user_id: USER_ID,
        organization_id: ORG_PERSONAL,
        resync_org_policy: false,
        now_iso: NOW,
    };

    // 1. `user_key_epoch_stale` naming a SelfPin-recorded member (not yet in executor)
    // recognizes the member as known, verifies their chain against the pin, and succeeds.
    assert!(
        sync.executor
            .user_target_for_org(Some(ORG_PERSONAL), PEER_UID)
            .is_none()
    );
    let epoch_stale = classify_409_users("user_key_epoch_stale", PEER_UID);
    assert!(
        refresh_session_chains_and_policies(
            &mut sync,
            store.db_mut(),
            &mut client,
            &refresh_ctx,
            &epoch_stale,
        )
        .unwrap()
    );
    assert_eq!(client.http_mut().identity_gets, 0);
    assert!(
        sync.executor
            .user_target_for_org(Some(ORG_PERSONAL), PEER_UID)
            .is_some()
    );

    // 2. `carried_rekey_stage_stale` with an unknown stranger ID drops the stranger
    // without fetching `/auth/user-identity` while still refreshing org policies.
    let policy_gets_before = client.http_mut().policy_gets;
    let carried = classify_409_users("carried_rekey_stage_stale", "stranger-uid");
    assert_eq!(carried.user_gate, UserRefreshGate::KnownUsersOptional);
    assert!(
        refresh_session_chains_and_policies(
            &mut sync,
            store.db_mut(),
            &mut client,
            &refresh_ctx,
            &carried,
        )
        .unwrap()
    );
    assert_eq!(client.http_mut().identity_gets, 0);
    assert_eq!(client.http_mut().policy_gets, policy_gets_before + 1);
    store.close_now();
}

struct FailingPinStorage;

impl StoragePort for FailingPinStorage {
    fn exec(&mut self, _query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        Err(PortError::Io("simulated pin write error".to_owned()))
    }
}

#[test]
fn registrar_pins_registered_members_across_failed_seed_and_preserves_stale_error() {
    let admin_fx = build_three_device_fixture();
    let (env, _state) = make_register_env(TEST_ORIGIN, None);
    let tracer = Tracer::default();
    let mut io = MockIo::new();
    let mut registrar = CliMemberRegistrar::new(
        &env.http_factory,
        TargetName::Development,
        TEST_ORIGIN,
        true,
        &tracer,
        &mut io,
    );
    let phrase =
        derive_member_recovery_key(&admin_fx.derived.keys.signing_secret_key, "sam").unwrap();
    let member = registrar.register_member(&phrase).unwrap();
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &admin_fx.derived.signing_fingerprint,
        4,
    )
    .unwrap();

    // Even when seeding returns a retryable stale error, `finalize_seed_engine_result`
    // persists the registrar's `SelfPin` and returns the original stale error unchanged.
    let stale_err = || {
        CliError::Seed(SeedError::Sync(SyncError::http_status(
            409,
            Some("user_key_epoch_stale".to_owned()),
            "conflict".to_owned(),
            None,
            Some(json!({ "userIds": [member.user_id] })),
        )))
    };
    let returned = finalize_seed_engine_result::<_, _, ()>(
        &mut registrar,
        store.db_mut(),
        NOW,
        &tracer,
        Err(stale_err()),
    )
    .unwrap_err();
    assert!(classify_seed_stale_error(&returned).is_some());
    let pin = get_trusted_user_identity_pin(store.db_mut(), TEST_ORIGIN, &member.user_id)
        .unwrap()
        .expect("registrar must persist SelfPin for newly registered member");
    assert_eq!(
        decode_canonical_base64(&pin.signing_public_key).unwrap(),
        member.signing_public_key
    );

    // A pin write failure on a failed seed must NOT mask the retryable stale error...
    let preserved = finalize_seed_engine_result::<_, _, ()>(
        &mut registrar,
        &mut FailingPinStorage,
        NOW,
        &tracer,
        Err(stale_err()),
    )
    .unwrap_err();
    assert!(classify_seed_stale_error(&preserved).is_some());

    // ...while a pin write failure after a successful seed propagates as an error.
    let pin_err = finalize_seed_engine_result(
        &mut registrar,
        &mut FailingPinStorage,
        NOW,
        &tracer,
        Ok("seeded"),
    )
    .unwrap_err();
    assert!(pin_err.to_string().contains("simulated pin write error"));
    store.close_now();
}
