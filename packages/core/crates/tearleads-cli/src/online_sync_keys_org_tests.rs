//! Per-organization observed identity isolation tests for [`crate::online_sync_keys`]
//! and [`crate::online_sync_orgs`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::identity_pins::get_trusted_user_identity_pin;
use tearleads_client::repos::org_identity_pins::get_org_observed_identity_pin;
use tearleads_core::pqc::ml_kem1024_keygen;
use tearleads_engine::sync::SyncError;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_keys_tests::{
    D1_ID, NOW_ISO, PEER_UID, ScriptedHttp, TEST_ORIGIN, build_three_step_chain,
    make_authed_client, peer_routes,
};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::online_sync_orgs_tests::sign_policy_bundle_for_org;

const ORG_EVIL: &str = "org-evil";
const ORG_GOOD: &str = "org-good";

#[test]
fn resolve_signer_key_isolates_org_observed_identities_across_orgs() {
    let fx_evil = build_three_step_chain(0x51);
    let fx_good = build_three_step_chain(0x61);
    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx_good.root_fp,
        1_775_520_000_000,
    )
    .unwrap();
    let mut session = CliSyncSession::empty_for_test();
    let clock = NativeClock;

    // 1. Server serves a false identity for `PEER_UID` while resolving inside `org-evil`.
    let mut http_evil = ScriptedHttp::ok_routes(peer_routes(&fx_evil));
    {
        let mut client = make_authed_client(&mut http_evil, &clock);
        assert_eq!(
            session
                .resolve_signer_key(
                    store.db_mut(),
                    &mut client,
                    ORG_EVIL,
                    PEER_UID,
                    &fx_evil.signer(D1_ID, 0),
                    &fx_evil.d1_fp,
                    NOW_ISO,
                )
                .unwrap(),
            fx_evil.d1_pk
        );
    }

    // 2. Resolving the real identity for `PEER_UID` inside `org-good` in the SAME session
    //    and store must succeed and remain unaffected by `org-evil`'s false observed pin.
    let mut http_good = ScriptedHttp::ok_routes(peer_routes(&fx_good));
    {
        let mut client = make_authed_client(&mut http_good, &clock);
        assert_eq!(
            session
                .resolve_signer_key(
                    store.db_mut(),
                    &mut client,
                    ORG_GOOD,
                    PEER_UID,
                    &fx_good.signer(D1_ID, 0),
                    &fx_good.d1_fp,
                    NOW_ISO,
                )
                .unwrap(),
            fx_good.d1_pk
        );
        // Cross-org signers must not bleed into the other organization's scope.
        let evil_in_good = session.resolve_signer_key(
            store.db_mut(),
            &mut client,
            ORG_GOOD,
            PEER_UID,
            &fx_evil.signer(D1_ID, 0),
            &fx_evil.d1_fp,
            NOW_ISO,
        );
        assert!(matches!(
            evil_in_good,
            Err(CliError::Sync(SyncError::Crypto(_)))
        ));
    }

    // Neither org observation promotes into global `trusted_user_identity_pins`.
    assert!(
        get_trusted_user_identity_pin(store.db_mut(), TEST_ORIGIN, PEER_UID)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_org_observed_identity_pin(store.db_mut(), TEST_ORIGIN, ORG_EVIL, PEER_UID)
            .unwrap()
            .unwrap()
            .signing_key_fingerprint,
        fx_evil.root_fp
    );
    assert_eq!(
        get_org_observed_identity_pin(store.db_mut(), TEST_ORIGIN, ORG_GOOD, PEER_UID)
            .unwrap()
            .unwrap()
            .signing_key_fingerprint,
        fx_good.root_fp
    );
}

#[test]
fn sync_principal_and_unwrap_isolates_org_observed_identities_across_orgs() {
    let fx_evil = build_three_step_chain(0x71);
    let fx_good = build_three_step_chain(0x81);
    let (evil_kem, _) = ml_kem1024_keygen(&[0x91; 64]).unwrap();
    let (good_kem, _) = ml_kem1024_keygen(&[0x92; 64]).unwrap();
    let (evil_bundle, _, evil_hash) = sign_policy_bundle_for_org(
        ORG_EVIL,
        1,
        None,
        &fx_evil.signer(D1_ID, 0),
        (&fx_evil.d1_pk, &fx_evil.d1_sk),
        &evil_kem,
        None,
    );
    let (good_bundle, _, good_hash) = sign_policy_bundle_for_org(
        ORG_GOOD,
        1,
        None,
        &fx_good.signer(D1_ID, 0),
        (&fx_good.d1_pk, &fx_good.d1_sk),
        &good_kem,
        None,
    );

    let mut store = NativeAccountStore::open_ephemeral(
        TargetName::Development,
        &fx_good.root_fp,
        1_775_520_000_000,
    )
    .unwrap();
    let mut session = CliSyncSession::empty_for_test();
    let clock = NativeClock;

    // 1. Sync `org-evil` whose policy is signed by the false identity for `PEER_UID`.
    let mut evil_routes = peer_routes(&fx_evil);
    let _ = evil_routes.insert(
        format!("/principals/organization/{ORG_EVIL}/policy"),
        evil_bundle,
    );
    let mut http_evil = ScriptedHttp::ok_routes(evil_routes);
    {
        let mut client = make_authed_client(&mut http_evil, &clock);
        sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_EVIL,
            "organization",
            ORG_EVIL,
            NOW_ISO,
        )
        .expect("org-evil policy sync should establish org-scoped observed pin");
    }

    // 2. Sync `org-good` in the SAME CLI session with the honest identity for `PEER_UID`.
    let mut good_routes = peer_routes(&fx_good);
    let _ = good_routes.insert(
        format!("/principals/organization/{ORG_GOOD}/policy"),
        good_bundle,
    );
    let mut http_good = ScriptedHttp::ok_routes(good_routes);
    {
        let mut client = make_authed_client(&mut http_good, &clock);
        sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_GOOD,
            "organization",
            ORG_GOOD,
            NOW_ISO,
        )
        .expect("org-good policy sync must not be blocked by org-evil's false identity");
    }

    // 3. A policy for `org-evil` forged with `org-good`'s signer key must still be refused.
    let (forged_evil_v2, _, _) = sign_policy_bundle_for_org(
        ORG_EVIL,
        2,
        None,
        &fx_good.signer(D1_ID, 0),
        (&fx_good.d1_pk, &fx_good.d1_sk),
        &evil_kem,
        None,
    );
    let mut http_forged = ScriptedHttp::ok_routes(BTreeMap::from([
        (
            format!("/principals/organization/{ORG_EVIL}/policy"),
            forged_evil_v2,
        ),
        (
            format!("/auth/device-states/{PEER_UID}"),
            fx_evil.device_states_resp.clone(),
        ),
    ]));
    {
        let mut client = make_authed_client(&mut http_forged, &clock);
        let err = sync_principal_and_unwrap(
            &mut session,
            store.db_mut(),
            &mut client,
            ORG_EVIL,
            "organization",
            ORG_EVIL,
            NOW_ISO,
        )
        .expect_err("org-good signer must not validate inside org-evil");
        assert!(matches!(err, CliError::Sync(_)));
    }

    let evil_pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_EVIL)
        .unwrap()
        .unwrap()
        .pin;
    let good_pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_GOOD)
        .unwrap()
        .unwrap()
        .pin;
    assert!(
        matches!(evil_pin, PrincipalPolicyPin::Pinned { version: 1, state_hash: ref sh, .. } if sh == &evil_hash)
    );
    assert!(
        matches!(good_pin, PrincipalPolicyPin::Pinned { version: 1, state_hash: ref sh, .. } if sh == &good_hash)
    );
}
