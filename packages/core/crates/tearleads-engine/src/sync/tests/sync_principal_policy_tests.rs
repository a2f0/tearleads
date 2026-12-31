#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::PrincipalPolicyPin;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};

use super::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, PrincipalPolicySyncOutcome,
    PrincipalPolicySyncRequest, fetch_principal_member_envelopes, sync_principal_policy,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

struct AdminSigner<'a> {
    user_id: &'a str,
    pub_key: &'a [u8],
    priv_key: &'a [u8],
    id_bundle_fp: &'a str,
}

fn build_signed_principal_bundle(
    principal_id: &str,
    (version, prev_state_hash): (u64, Option<&str>),
    admin: &AdminSigner<'_>,
    principal_kem_pub: &[u8],
    signed_at: &str,
    previous_states: &Value,
) -> (Value, String) {
    let admin_sign_fp = hex_lower(&sha256_bytes(admin.pub_key));
    let key_fp = hex_lower(&sha256_bytes(principal_kem_pub));
    let kem_b64 = encode_canonical_base64(principal_kem_pub);
    let projection = json!([{
        "userId": admin.user_id,
        "role": "admin",
        "identityBundleFingerprint": admin.id_bundle_fp,
    }]);
    let members = projection.clone();
    let grants = json!([]);
    let envelopes = json!([{
        "userId": admin.user_id,
        "userKeyEpoch": 1,
        "userDeviceStateHash": "b".repeat(64),
        "memberKeyFingerprint": "c".repeat(64),
        "kemCipherText": encode_canonical_base64(&[0x01_u8; 1568]),
        "wrappedKey": encode_canonical_base64(&[0x02_u8; 3184]),
    }]);
    let payload_ct = format!("encrypted-policy-payload-v{version}");

    let members_art = artifact_from_json(&members).unwrap();
    let proj_art = artifact_from_json(&projection).unwrap();
    let grants_art = artifact_from_json(&grants).unwrap();
    let envs_art = artifact_from_json(&envelopes).unwrap();
    let membership_root = hex_lower(
        &read_artifact(Some(&members_art), "m", principal_membership_root)
            .unwrap()
            .unwrap(),
    );
    let projection_root = hex_lower(
        &read_artifact(Some(&proj_art), "p", principal_projection_root)
            .unwrap()
            .unwrap(),
    );
    let grant_root = hex_lower(
        &read_artifact(Some(&grants_art), "g", principal_container_grant_root)
            .unwrap()
            .unwrap(),
    );
    let member_envelopes_root = hex_lower(
        &read_artifact(Some(&envs_art), "e", principal_member_envelopes_root)
            .unwrap()
            .unwrap(),
    );
    let payload_ciphertext_hash = hex_lower(&principal_state_payload_ciphertext_hash(&payload_ct));

    let unsigned_state = json!({
        "principalType": "organization",
        "principalId": principal_id,
        "version": version,
        "prevStateHash": prev_state_hash,
        "keyEpoch": version,
        "encapsulationPublicKey": kem_b64,
        "keyFingerprint": key_fp,
        "membershipMode": "projection",
        "membershipRoot": membership_root,
        "memberEnvelopesRoot": member_envelopes_root,
        "projectionRoot": projection_root,
        "grantRoot": grant_root,
        "payloadCiphertextHash": payload_ciphertext_hash,
        "memberCount": 1,
        "grantCount": 0,
        "externalAuthority": Value::Null,
        "signedAt": signed_at,
        "signerDeviceId": "root",
        "signerUserId": admin.user_id,
        "signerUserKeyFingerprint": admin_sign_fp,
    });
    let st_art = artifact_from_json(&unsigned_state).unwrap();
    let (frame, state_hash) = read_artifact(Some(&st_art), "state", |val| {
        let st = PrincipalState::normalize(val)?;
        Ok((st.frame(), hex_lower(&st.hash())))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, admin.priv_key, &[], &[], true).unwrap();
    let mut signed_state = unsigned_state;
    signed_state.as_object_mut().unwrap().insert(
        "signature".to_owned(),
        Value::String(encode_canonical_base64(&sig)),
    );
    signed_state
        .as_object_mut()
        .unwrap()
        .insert("stateHash".to_owned(), Value::String(state_hash.clone()));

    let bundle = json!({
        "currentState": signed_state,
        "currentPayload": { "ciphertext": payload_ct },
        "currentProjection": projection,
        "currentGrants": grants,
        "currentMemberEnvelopes": {
            "principalType": "organization",
            "principalId": principal_id,
            "epoch": version,
            "stateHash": state_hash,
            "envelopes": envelopes,
        },
        "previousStates": previous_states,
    });
    (bundle, state_hash)
}

struct PolicySyncFixture {
    org_id: &'static str,
    admin_id: &'static str,
    bundle1: Value,
    bundle2: Value,
    forged_bundle2: Value,
    hash2: String,
    kem2_fp: String,
    signers: Vec<PrincipalPolicySignerKey>,
}

fn build_policy_sync_fixture() -> PolicySyncFixture {
    let org_id = "org-policy-1";
    let admin_id = "user-admin-1";
    let (admin_pub, admin_priv) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
    let (_, other_priv) = ml_dsa87_keygen(&[0x32_u8; 32]).unwrap();
    let (kem_pub1, _) = ml_kem1024_keygen(&[0x33_u8; 64]).unwrap();
    let (kem_pub2, _) = ml_kem1024_keygen(&[0x34_u8; 64]).unwrap();
    let admin_fp = hex_lower(&sha256_bytes(&admin_pub));
    let kem2_fp = hex_lower(&sha256_bytes(&kem_pub2));
    let id_bundle_fp = "a".repeat(64);

    let admin = AdminSigner {
        user_id: admin_id,
        pub_key: &admin_pub,
        priv_key: &admin_priv,
        id_bundle_fp: &id_bundle_fp,
    };
    let (bundle1, hash1) = build_signed_principal_bundle(
        org_id,
        (1, None),
        &admin,
        &kem_pub1,
        "2026-06-01T00:00:00.000Z",
        &json!([]),
    );
    let prev1 = json!([{
        "state": bundle1["currentState"],
        "projection": bundle1["currentProjection"],
        "grants": bundle1["currentGrants"],
    }]);
    let (bundle2, hash2) = build_signed_principal_bundle(
        org_id,
        (2, Some(&hash1)),
        &admin,
        &kem_pub2,
        "2026-06-02T00:00:00.000Z",
        &prev1,
    );
    let mut forged_bundle2 = bundle2.clone();
    let bad_sig = ml_dsa87_sign(b"forged", &other_priv, &[], &[], true).unwrap();
    forged_bundle2["currentState"]["signature"] = Value::String(encode_canonical_base64(&bad_sig));
    let signers = vec![PrincipalPolicySignerKey {
        user_id: admin_id.to_owned(),
        signing_key_fingerprint: admin_fp,
        signing_public_key: admin_pub,
    }];
    PolicySyncFixture {
        org_id,
        admin_id,
        bundle1,
        bundle2,
        forged_bundle2,
        hash2,
        kem2_fp,
        signers,
    }
}

fn make_policy_session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok-test".to_owned(),
        issued_at_ms: 100_000,
        login_ws_ticket: None,
    }
}

#[test]
fn principal_policy_sync_verifies_signatures_handles_unchanged_and_refuses_tampering_or_rollback() {
    let fx = build_policy_sync_fixture();
    let dir = TempTestDir::new("sync-principal-policy");
    let mut conn = open_chacha_db(&dir, "pp.db", 0x19);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fx.bundle2),
        json_resp(
            200,
            &json!({ "unchanged": true, "head": { "version": 2, "stateHash": fx.hash2 } }),
        ),
        json_resp(200, &fx.forged_bundle2),
        json_resp(200, &fx.bundle1),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(make_policy_session(fx.admin_id))
        .unwrap();

    let run_sync = |conn: &mut _, client: &mut _, owner: &str, ts: &str| {
        sync_principal_policy(
            conn,
            client,
            &PrincipalPolicySyncRequest {
                organization_id: owner,
                principal_type: "organization",
                principal_id: fx.org_id,
                signers: &fx.signers,
                expected_reference: None,
                now_iso: ts,
            },
        )
    };

    let PrincipalPolicySyncOutcome::Updated {
        head, checkpoint, ..
    } = run_sync(
        &mut conn,
        &mut client,
        fx.org_id,
        "2026-06-02T00:00:00.000Z",
    )
    .unwrap()
    else {
        panic!("expected Updated outcome");
    };
    assert_eq!(head.version, 2);
    assert_eq!(head.state_hash, fx.hash2);
    assert_eq!(
        checkpoint.pin,
        PrincipalPolicyPin::Pinned {
            version: 2,
            state_hash: fx.hash2.clone(),
            updated_at: "2026-06-02T00:00:00.000Z".to_owned(),
        }
    );

    let out2 = run_sync(
        &mut conn,
        &mut client,
        fx.org_id,
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap();
    assert!(matches!(out2, PrincipalPolicySyncOutcome::Unchanged { .. }));

    let forged_err = run_sync(
        &mut conn,
        &mut client,
        fx.org_id,
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        forged_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
    ));

    let rb_err = run_sync(
        &mut conn,
        &mut client,
        fx.org_id,
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        rb_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
    ));

    let own_err = run_sync(
        &mut conn,
        &mut client,
        "other-org",
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        own_err,
        SyncError::Repo(RepoError::OwnershipMismatch(_))
    ));
    assert!(client.http().seen[1].url.contains("ifVersion=2"));
}

#[test]
fn principal_policy_expected_reference_enforces_head_and_refuses_unconditional_unchanged() {
    let fx = build_policy_sync_fixture();
    let dir = TempTestDir::new("sync-principal-expected-ref");
    let mut conn = open_chacha_db(&dir, "pp-ref.db", 0x1a);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fx.bundle2),
        json_resp(
            200,
            &json!({ "unchanged": true, "head": { "version": 2, "stateHash": fx.hash2 } }),
        ),
        json_resp(200, &fx.bundle2),
        json_resp(200, &fx.bundle2),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(make_policy_session(fx.admin_id))
        .unwrap();

    let run_with_ref = |conn: &mut _, client: &mut _, expected: Option<&ExpectedPrincipalHead>| {
        sync_principal_policy(
            conn,
            client,
            &PrincipalPolicySyncRequest {
                organization_id: fx.org_id,
                principal_type: "organization",
                principal_id: fx.org_id,
                signers: &fx.signers,
                expected_reference: expected,
                now_iso: "2026-06-03T00:00:00.000Z",
            },
        )
    };

    run_with_ref(&mut conn, &mut client, None).unwrap();

    let expected_v2 = ExpectedPrincipalHead {
        principal_type: "organization".to_owned(),
        principal_id: fx.org_id.to_owned(),
        version: 2,
        key_epoch: 2,
        key_fingerprint: fx.kem2_fp.clone(),
        state_hash: fx.hash2.clone(),
    };

    // Unconditional fetch with expected_reference MUST refuse { unchanged: true }.
    let shortcut_err = run_with_ref(&mut conn, &mut client, Some(&expected_v2)).unwrap_err();
    assert!(matches!(shortcut_err, SyncError::Protocol(_)));
    assert!(!client.http().seen[1].url.contains("ifVersion="));

    // Full bundle matching expected_reference succeeds.
    let ok = run_with_ref(&mut conn, &mut client, Some(&expected_v2)).unwrap();
    assert!(matches!(ok, PrincipalPolicySyncOutcome::Updated { .. }));

    // Bundle disagreeing with expected_reference refuses with HashMismatch.
    let mismatched_ref = ExpectedPrincipalHead {
        state_hash: "f".repeat(64),
        ..expected_v2
    };
    let mismatch_err = run_with_ref(&mut conn, &mut client, Some(&mismatched_ref)).unwrap_err();
    assert!(matches!(
        mismatch_err,
        SyncError::Keying(ref r)
            if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch)
    ));

    // Path traversal / invalid hex validation refuses before hitting network.
    let bad_path = sync_principal_policy(
        &mut conn,
        &mut client,
        &PrincipalPolicySyncRequest {
            organization_id: fx.org_id,
            principal_type: "organization",
            principal_id: "../evil",
            signers: &fx.signers,
            expected_reference: None,
            now_iso: "2026-06-03T00:00:00.000Z",
        },
    )
    .unwrap_err();
    assert!(matches!(bad_path, SyncError::Protocol(_)));
}

#[test]
fn fetch_principal_member_envelopes_verifies_signed_root_and_refuses_tampering() {
    let fx = build_policy_sync_fixture();
    let valid_root = fx.bundle2["currentState"]["memberEnvelopesRoot"]
        .as_str()
        .unwrap();
    let mut wrong_epoch = fx.bundle2["currentMemberEnvelopes"].clone();
    wrong_epoch["epoch"] = json!(99);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &fx.bundle2["currentMemberEnvelopes"]),
        json_resp(200, &wrong_epoch),
        json_resp(
            200,
            &json!({
                "principalType": "organization",
                "principalId": fx.org_id,
                "epoch": 2,
                "stateHash": fx.hash2,
                "envelopes": []
            }),
        ),
    ]);
    let clock = FixedClock(100_000);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    client
        .set_session(make_policy_session(fx.admin_id))
        .unwrap();

    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    assert!(matches!(
        fetch_principal_member_envelopes(
            &mut db,
            &mut client,
            "organization",
            fx.org_id,
            2,
            "not-hex",
            valid_root,
        ),
        Err(SyncError::Protocol(_))
    ));

    let envs = fetch_principal_member_envelopes(
        &mut db,
        &mut client,
        "organization",
        fx.org_id,
        2,
        &fx.hash2,
        valid_root,
    )
    .unwrap();
    assert_eq!(envs["envelopes"].as_array().unwrap().len(), 1);

    let wrong_epoch_err = fetch_principal_member_envelopes(
        &mut db,
        &mut client,
        "organization",
        fx.org_id,
        2,
        &fx.hash2,
        valid_root,
    )
    .unwrap_err();
    assert!(matches!(wrong_epoch_err, SyncError::Protocol(_)));

    let tampered_err = fetch_principal_member_envelopes(
        &mut db,
        &mut client,
        "organization",
        fx.org_id,
        2,
        &fx.hash2,
        valid_root,
    )
    .unwrap_err();
    assert!(matches!(tampered_err, SyncError::Crypto(_)));
}
