//! Security tests proving co-admin session bootstrap pins provisioned member
//! root identities BEFORE syncing principal policies, blocking server-forged
//! higher-epoch root chains.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ml_kem1024_keygen;
use tearleads_engine::seed::roster::RegisteredSeedMember;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::targets::TargetName;

use super::resolve_delegated_user_grant_recipient;
use super::tests::{FixedClock, ThreeDeviceFixture, build_three_device_fixture, make_test_derived};
use crate::cmd_seed_delegated_grants::{
    CoAdminIdentity, DelegatedGrantsScope, DelegatedOwnerRef, bootstrap_co_admin_session,
};
use crate::online_sync_keys_tests::{
    D1_ID, PEER_UID, ScriptedHttp, TEST_ORIGIN, build_three_step_chain, peer_routes,
};
use crate::online_sync_mock_crypto::{NOW, ORG_PERSONAL, USER_ID};
use crate::online_sync_orgs_tests::sign_policy_bundle_for_org;

fn build_forged_co_admin_routes(admin_fx: &ThreeDeviceFixture) -> BTreeMap<String, Value> {
    let forged_fx = build_three_step_chain(0x73);
    let (org_kem_pub, _) = ml_kem1024_keygen(&[0x72; 64]).unwrap();
    let (policy_bundle, _, _) = sign_policy_bundle_for_org(
        ORG_PERSONAL,
        1,
        None,
        (
            &forged_fx.signer(D1_ID, 0),
            (&forged_fx.d1_pk, &forged_fx.d1_sk),
        ),
        &forged_fx.identity_bundle_fp,
        &org_kem_pub,
        None,
    );
    let mut routes = peer_routes(&forged_fx);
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
    let routes = build_forged_co_admin_routes(&admin_fx);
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
