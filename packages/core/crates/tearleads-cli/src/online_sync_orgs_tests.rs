//! Unit and security tests for per-state device-signed principal policy sync
//! and 404 separation in [`crate::online_sync_orgs`].

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, advance_principal_policy_checkpoint, get_principal_policy_checkpoint,
    pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{KeyingRefusal, read_artifact};
use tearleads_core::pqc::{ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_engine::sync::{SyncError, artifact_from_json, hex_lower};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::error::CliError;
use crate::online_sync_keys::CliSyncSession;
use crate::online_sync_keys_tests::{
    D1_ID, D2_ID, NOW_ISO, PEER_UID, ScriptedHttp, ThreeStepChainFixture, build_three_step_chain,
    hash_root, make_authed_client, peer_routes,
};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::online_sync_orgs::sync_principal_and_unwrap_with_refusals;
use crate::online_sync_refusals::{RefusedItemKind, RefusedSyncItem};

const ORG_ID: &str = "org-device-policy";

fn sign_policy_bundle(
    version: u64,
    prev: Option<(&str, &Value)>,
    signer_device_id: &str,
    signer_keys: (&[u8], &[u8]),
    principal_kem_pub: &[u8],
) -> (Value, Value, String) {
    sign_policy_bundle_with_payload(
        version,
        prev,
        signer_device_id,
        signer_keys,
        principal_kem_pub,
        None,
    )
}

fn sign_policy_bundle_with_payload(
    version: u64,
    prev: Option<(&str, &Value)>,
    signer_device_id: &str,
    signer_keys: (&[u8], &[u8]),
    principal_kem_pub: &[u8],
    payload_override: Option<String>,
) -> (Value, Value, String) {
    sign_policy_bundle_for_org(
        ORG_ID,
        version,
        prev,
        signer_device_id,
        signer_keys,
        principal_kem_pub,
        payload_override,
    )
}

pub(crate) fn sign_policy_bundle_for_org(
    org_id: &str,
    version: u64,
    prev: Option<(&str, &Value)>,
    signer_device_id: &str,
    signer_keys: (&[u8], &[u8]),
    principal_kem_pub: &[u8],
    payload_override: Option<String>,
) -> (Value, Value, String) {
    let signer_fp = hex_lower(&sha256_bytes(signer_keys.0));
    let key_fp = hex_lower(&sha256_bytes(principal_kem_pub));
    let projection = json!([{
        "userId": PEER_UID, "role": "admin", "identityBundleFingerprint": "a".repeat(64),
    }]);
    let grants = json!([]);
    let envelopes = json!([{
        "userId": PEER_UID, "userKeyEpoch": 1,
        "userDeviceStateHash": "b".repeat(64), "memberKeyFingerprint": "c".repeat(64),
        "kemCipherText": encode_canonical_base64(&[0x01_u8; 1568]),
        "wrappedKey": encode_canonical_base64(&[0x02_u8; 3184]),
    }]);
    let payload_ct = payload_override.unwrap_or_else(|| format!("org-policy-payload-v{version}"));
    let mut state = json!({
        "principalType": "organization", "principalId": org_id,
        "version": version, "prevStateHash": prev.map(|(h, _)| h),
        "keyEpoch": version,
        "encapsulationPublicKey": encode_canonical_base64(principal_kem_pub),
        "keyFingerprint": key_fp, "membershipMode": "projection",
        "membershipRoot": hash_root(&projection, "m", principal_membership_root),
        "memberEnvelopesRoot": hash_root(&envelopes, "e", principal_member_envelopes_root),
        "projectionRoot": hash_root(&projection, "p", principal_projection_root),
        "grantRoot": hash_root(&grants, "g", principal_container_grant_root),
        "payloadCiphertextHash": hex_lower(&principal_state_payload_ciphertext_hash(&payload_ct)),
        "memberCount": 1, "grantCount": 0, "externalAuthority": Value::Null,
        "signedAt": NOW_ISO, "signerDeviceId": signer_device_id,
        "signerUserId": PEER_UID, "signerUserKeyFingerprint": signer_fp,
    });
    let st_art = artifact_from_json(&state).unwrap();
    let (frame, state_hash) = read_artifact(Some(&st_art), "state", |v| {
        let st = PrincipalState::normalize(v)?;
        Ok::<_, KeyingRefusal>((st.frame(), hex_lower(&st.hash())))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, signer_keys.1, &[], &[], true).unwrap();
    let obj = state.as_object_mut().unwrap();
    let _ = obj.insert("signature".to_owned(), json!(encode_canonical_base64(&sig)));
    let _ = obj.insert("stateHash".to_owned(), json!(state_hash));
    let prev_entry = json!({ "state": state, "projection": projection, "grants": grants });
    let previous_states = match prev {
        Some((_, entry)) => json!([entry]),
        None => json!([]),
    };
    let bundle = json!({
        "currentState": state, "currentPayload": { "ciphertext": payload_ct },
        "currentProjection": projection, "currentGrants": grants,
        "currentMemberEnvelopes": {
            "principalType": "organization", "principalId": org_id,
            "epoch": version, "stateHash": state_hash, "envelopes": envelopes,
        },
        "previousStates": previous_states,
    });
    (bundle, prev_entry, state_hash)
}

fn run_policy_sync_routes_inner(
    root_fp: &str,
    routes: BTreeMap<String, (u16, Value)>,
    collect_refusals: bool,
) -> (
    Result<(), CliError>,
    usize,
    PrincipalPolicyPin,
    Vec<RefusedSyncItem>,
    bool,
) {
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, root_fp, 1_775_520_000_000)
            .unwrap();
    let mut keys = CliSyncSession::empty_for_test();
    let mut http = ScriptedHttp {
        routes,
        policy_gets: 0,
        identity_gets: 0,
        device_state_gets: 0,
    };
    let clock = NativeClock;
    let mut refused = Vec::new();
    let res = {
        let mut client = make_authed_client(&mut http, &clock);
        sync_principal_and_unwrap_with_refusals(
            &mut keys,
            store.db_mut(),
            &mut client,
            ORG_ID,
            "organization",
            ORG_ID,
            NOW_ISO,
            collect_refusals.then_some(&mut refused),
        )
    };
    let pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_ID)
        .unwrap()
        .map_or(PrincipalPolicyPin::OwnerOnly, |cp| cp.pin);
    let has_org_snap = keys
        .principal_policy_snapshots
        .contains_key(&("organization".to_owned(), ORG_ID.to_owned()));
    (res, http.policy_gets, pin, refused, has_org_snap)
}

fn run_policy_sync_routes(
    root_fp: &str,
    routes: BTreeMap<String, (u16, Value)>,
) -> (Result<(), CliError>, usize, PrincipalPolicyPin) {
    let (res, gets, pin, _, _) = run_policy_sync_routes_inner(root_fp, routes, false);
    (res, gets, pin)
}

fn ok_peer_routes(fx: &ThreeStepChainFixture) -> BTreeMap<String, (u16, Value)> {
    peer_routes(fx)
        .into_iter()
        .map(|(k, v)| (k, (200, v)))
        .collect()
}

fn run_policy_sync_case(
    fx: &ThreeStepChainFixture,
    policy_bundle: Value,
) -> (Result<(), CliError>, usize, PrincipalPolicyPin) {
    let mut routes = ok_peer_routes(fx);
    let _ = routes.insert(
        format!("/principals/organization/{ORG_ID}/policy"),
        (200, policy_bundle),
    );
    run_policy_sync_routes(&fx.root_fp, routes)
}

#[test]
fn sync_principal_and_unwrap_verifies_device_signed_policy_and_refuses_removed_or_spoofed_signers()
{
    let fx = build_three_step_chain(0x31);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x71; 64]).unwrap();
    let (org_kem_v2, _) = ml_kem1024_keygen(&[0x72; 64]).unwrap();
    let d1 = (fx.d1_pk.as_slice(), fx.d1_sk.as_slice());
    let d2 = (fx.d2_pk.as_slice(), fx.d2_sk.as_slice());
    let v1 = |did: &str, kp| sign_policy_bundle(1, None, did, kp, &org_kem_v1);
    let v2 =
        |p: (&str, &Value), did: &str, kp| sign_policy_bundle(2, Some(p), did, kp, &org_kem_v2);

    // 1. Valid multi-version policy: v1 signed by d1@h1 (before removal), v2 by d2@h2.
    let (_, v1_prev, v1_hash) = v1(&fx.signer(D1_ID, 0), d1);
    let (valid_v2, _, v2_hash) = v2((&v1_hash, &v1_prev), &fx.signer(D2_ID, 1), d2);
    let (res, gets, pin) = run_policy_sync_case(&fx, valid_v2);
    res.expect("valid device-signed policy bundle must verify");
    assert_eq!(gets, 1, "peer chain warming must verify in one policy GET");
    assert!(
        matches!(pin, PrincipalPolicyPin::Pinned { version: 2, ref state_hash, .. } if state_hash == &v2_hash)
    );

    // 2. Post-removal, monotonicity-violation, and root-spoof bundles MUST fail
    //    closed with a Crypto error without advancing `principal_policy_checkpoints`.
    let (removed, _, _) = v1(&fx.signer(D1_ID, 2), d1);
    let (_, v1_h3_prev, v1_h3_hash) = v1(&fx.signer(D2_ID, 2), d2);
    let (backdated, _, _) = v2((&v1_h3_hash, &v1_h3_prev), &fx.signer(D1_ID, 0), d1);
    let (root_spoof, _, _) = v1("root", d2);
    for (label, bundle) in [
        ("post-removal device policy state", removed),
        ("backdated removed-device policy state", backdated),
        ("device key claiming signerDeviceId=root", root_spoof),
    ] {
        let (res, _, pin) = run_policy_sync_case(&fx, bundle);
        assert!(
            matches!(res, Err(CliError::Sync(SyncError::Crypto(_)))),
            "{label}: expected Crypto refusal, got {res:?}"
        );
        assert_eq!(
            pin,
            PrincipalPolicyPin::OwnerOnly,
            "{label} MUST NOT advance checkpoint"
        );
    }
}

#[test]
fn sync_principal_and_unwrap_surfaces_peer_404_instead_of_treating_policy_as_absent() {
    let fx = build_three_step_chain(0x37);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x77; 64]).unwrap();
    let d1 = (fx.d1_pk.as_slice(), fx.d1_sk.as_slice());
    let (bundle, _, _) = sign_policy_bundle(1, None, &fx.signer(D1_ID, 0), d1, &org_kem_v1);
    let policy_route = format!("/principals/organization/{ORG_ID}/policy");

    // 1. Policy GET returns 200, but peer `/auth/device-states/{peer}` returns 404:
    //    MUST fail with HTTP 404 rather than silently skipping the org.
    let routes_peer_404 = BTreeMap::from([
        (
            format!("/auth/user-identity/{PEER_UID}"),
            (200, fx.identity_resp.clone()),
        ),
        (
            format!("/auth/device-states/{PEER_UID}"),
            (404, json!({ "error": "not found" })),
        ),
        (policy_route.clone(), (200, bundle)),
    ]);
    let (res, _, pin) = run_policy_sync_routes(&fx.root_fp, routes_peer_404);
    assert!(
        matches!(
            res,
            Err(CliError::Sync(SyncError::HttpStatus(ref http))) if http.status == 404
        ),
        "peer device-states 404 must surface as HTTP 404 error, got {res:?}"
    );
    assert_eq!(pin, PrincipalPolicyPin::OwnerOnly);

    // 2. Policy GET itself returning 404 with no local cache still means "no policy yet".
    let routes_policy_404 =
        BTreeMap::from([(policy_route, (404, json!({ "error": "not found" })))]);
    let (res, _, pin) = run_policy_sync_routes(&fx.root_fp, routes_policy_404);
    res.expect("policy GET 404 with no cached bundle should return Ok");
    assert_eq!(pin, PrincipalPolicyPin::OwnerOnly);
}

#[test]
fn sync_principal_and_unwrap_refreshes_prewarmed_peer_chain_for_newer_device_policy_signer() {
    let fx = build_three_step_chain(0x3B);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x7B; 64]).unwrap();
    let d2 = (fx.d2_pk.as_slice(), fx.d2_sk.as_slice());
    let (bundle, _, state_hash) =
        sign_policy_bundle(1, None, &fx.signer(D2_ID, 1), d2, &org_kem_v1);
    let dev_route = format!("/auth/device-states/{PEER_UID}");
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, &fx.root_fp, 1_775_520_000_000)
            .unwrap();
    let mut keys = CliSyncSession::empty_for_test();
    let mut http = ScriptedHttp {
        routes: BTreeMap::from([
            (
                format!("/auth/user-identity/{PEER_UID}"),
                (200, fx.identity_resp.clone()),
            ),
            (dev_route.clone(), (200, fx.device_states_v1_resp.clone())),
            (
                format!("/principals/organization/{ORG_ID}/policy"),
                (200, bundle),
            ),
        ]),
        policy_gets: 0,
        identity_gets: 0,
        device_state_gets: 0,
    };
    let clock = NativeClock;

    // Pre-warm the peer chain at v1 (`d1@h1` only), then advance the server to v2.
    {
        let mut client = make_authed_client(&mut http, &clock);
        keys.ensure_user_chain_resolved(store.db_mut(), &mut client, ORG_ID, PEER_UID, NOW_ISO)
            .unwrap();
    }
    let _ = http
        .routes
        .insert(dev_route, (200, fx.device_states_v2_resp.clone()));
    {
        let mut client = make_authed_client(&mut http, &clock);
        sync_principal_and_unwrap(
            &mut keys,
            store.db_mut(),
            &mut client,
            ORG_ID,
            "organization",
            ORG_ID,
            NOW_ISO,
        )
        .expect("policy sync must refresh cached peer chain for newer d2@h2 signer");
    }
    assert_eq!(http.identity_gets, 1, "refresh must reuse pinned identity");
    assert_eq!(http.device_state_gets, 2);
    assert_eq!(http.policy_gets, 1);
    let pin = get_principal_policy_checkpoint(store.db_mut(), "organization", ORG_ID)
        .unwrap()
        .unwrap()
        .pin;
    assert!(
        matches!(pin, PrincipalPolicyPin::Pinned { version: 1, state_hash: ref sh, .. } if sh == &state_hash)
    );
}

#[test]
fn sync_principal_and_unwrap_refetches_unconditionally_when_checkpoint_lacks_cached_bundle() {
    let fx = build_three_step_chain(0x41);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x81; 64]).unwrap();
    let d1 = (fx.d1_pk.as_slice(), fx.d1_sk.as_slice());
    let (bundle, _, state_hash) =
        sign_policy_bundle(1, None, &fx.signer(D1_ID, 0), d1, &org_kem_v1);
    let mut store =
        NativeAccountStore::open_ephemeral(TargetName::Development, &fx.root_fp, 1_775_520_000_000)
            .unwrap();
    // Simulate GroupPolicyWarmupStep or clearRemoteSyncState: checkpoint is pinned,
    // but `principal_policy_bundles` has no cached row for this principal.
    let _ = pin_principal_policy_owner(store.db_mut(), "organization", ORG_ID, ORG_ID).unwrap();
    let _ = advance_principal_policy_checkpoint(
        store.db_mut(),
        "organization",
        ORG_ID,
        ORG_ID,
        1,
        &state_hash,
        NOW_ISO,
    )
    .unwrap();

    let mut routes = ok_peer_routes(&fx);
    let _ = routes.insert(
        format!("/principals/organization/{ORG_ID}/policy"),
        (200, bundle),
    );
    let mut keys = CliSyncSession::empty_for_test();
    let mut http = ScriptedHttp {
        routes,
        policy_gets: 0,
        identity_gets: 0,
        device_state_gets: 0,
    };
    let clock = NativeClock;
    {
        let mut client = make_authed_client(&mut http, &clock);
        sync_principal_and_unwrap(
            &mut keys,
            store.db_mut(),
            &mut client,
            ORG_ID,
            "organization",
            ORG_ID,
            NOW_ISO,
        )
        .expect("pinned checkpoint without cached bundle must refetch unconditionally");
    }
    assert_eq!(http.policy_gets, 1);
    assert!(
        keys.principal_policy_snapshots
            .contains_key(&("organization".to_owned(), ORG_ID.to_owned())),
        "unconditional refetch must populate principal_policy_snapshots"
    );
    let cached = get_current_principal_policy_bundle(store.db_mut(), "organization", ORG_ID)
        .unwrap()
        .expect("unconditional refetch must persist bundle row");
    assert_eq!(cached.state_hash, state_hash);
}

#[test]
fn sync_principal_and_unwrap_with_refusals_keeps_org_when_one_group_head_fails() {
    let fx = build_three_step_chain(0x52);
    let (org_kem_v1, _) = ml_kem1024_keygen(&[0x91; 64]).unwrap();
    let d1 = (fx.d1_pk.as_slice(), fx.d1_sk.as_slice());
    let desc_json = json!({
        "version": 2,
        "organizationId": ORG_ID,
        "adminGroupId": "grp-bad",
        "memberGroupId": "grp-ok",
        "groupHeads": [
            {
                "principalType": "group", "principalId": "grp-bad",
                "version": 1, "keyEpoch": 1,
                "stateHash": "1".repeat(64), "keyFingerprint": "2".repeat(64),
            },
            {
                "principalType": "group", "principalId": "grp-ok",
                "version": 1, "keyEpoch": 1,
                "stateHash": "3".repeat(64), "keyFingerprint": "4".repeat(64),
            },
        ],
    });
    let desc_b64 = encode_canonical_base64(desc_json.to_string().as_bytes());
    let (bundle, _, _) = sign_policy_bundle_with_payload(
        1,
        None,
        &fx.signer(D1_ID, 0),
        d1,
        &org_kem_v1,
        Some(desc_b64),
    );

    let mut routes = ok_peer_routes(&fx);
    let _ = routes.insert(
        format!("/principals/organization/{ORG_ID}/policy"),
        (200, bundle),
    );
    let _ = routes.insert(
        "/principals/group/grp-bad/policy".to_owned(),
        (
            200,
            json!({ "currentState": { "principalType": "group", "principalId": "grp-bad" } }),
        ),
    );
    let _ = routes.insert(
        "/principals/group/grp-ok/policy".to_owned(),
        (404, json!({ "error": "not found" })),
    );

    // Resilient mode records the damaged group without dropping the organization or
    // skipping subsequent group heads.
    let (res, gets, _, refused, has_org_snap) =
        run_policy_sync_routes_inner(&fx.root_fp, routes.clone(), true);
    res.expect("damaged group head must not abort organization sync in resilient mode");
    assert_eq!(gets, 3, "org + grp-bad + grp-ok must all be visited");
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].kind, RefusedItemKind::Group);
    assert_eq!(refused[0].id, "grp-bad");
    assert!(has_org_snap);

    // Fail-closed mode still rejects the organization sync when a group head fails.
    let (strict_res, _, _) = run_policy_sync_routes(&fx.root_fp, routes);
    assert!(
        strict_res.is_err(),
        "strict sync must fail on a damaged group head"
    );
}
