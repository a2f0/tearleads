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
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};

use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::sync::principal_sync::{
    PrincipalPolicySignerKey, PrincipalPolicySyncOutcome, sync_principal_policy,
};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

#[allow(clippy::too_many_arguments)]
fn build_signed_principal_bundle(
    principal_id: &str,
    version: u64,
    prev_state_hash: Option<&str>,
    admin_user_id: &str,
    admin_sign_pub: &[u8],
    admin_sign_priv: &[u8],
    admin_id_bundle_fp: &str,
    principal_kem_pub: &[u8],
    signed_at: &str,
    previous_states: &Value,
) -> (Value, String) {
    let admin_sign_fp = hex_lower(&sha256_bytes(admin_sign_pub));
    let key_fp = hex_lower(&sha256_bytes(principal_kem_pub));
    let kem_b64 = encode_canonical_base64(principal_kem_pub);
    let projection = json!([{
        "userId": admin_user_id,
        "role": "admin",
        "identityBundleFingerprint": admin_id_bundle_fp,
    }]);
    let members = projection.clone();
    let grants = json!([]);
    let envelopes = json!([{
        "userId": admin_user_id,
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
        "signerUserId": admin_user_id,
        "signerUserKeyFingerprint": admin_sign_fp,
    });
    let st_art = artifact_from_json(&unsigned_state).unwrap();
    let (frame, state_hash) = read_artifact(Some(&st_art), "state", |val| {
        let st = PrincipalState::normalize(val)?;
        Ok((st.frame(), hex_lower(&st.hash())))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, admin_sign_priv, &[], &[], true).unwrap();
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
    let id_bundle_fp = "a".repeat(64);

    let (bundle1, hash1) = build_signed_principal_bundle(
        org_id,
        1,
        None,
        admin_id,
        &admin_pub,
        &admin_priv,
        &id_bundle_fp,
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
        2,
        Some(&hash1),
        admin_id,
        &admin_pub,
        &admin_priv,
        &id_bundle_fp,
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
        signers,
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
        .set_session(SessionContext {
            user_id: fx.admin_id.to_owned(),
            token: "tok-test".to_owned(),
            issued_at_ms: 100_000,
            login_ws_ticket: None,
            login_ws_ticket_issued_at_ms: None,
        })
        .unwrap();

    let run_sync = |conn: &mut _, client: &mut _, owner: &str, ts: &str| {
        sync_principal_policy(
            conn,
            client,
            owner,
            "organization",
            fx.org_id,
            &fx.signers,
            None,
            None,
            ts,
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
    assert!(matches!(forged_err, SyncError::Keying(_)));

    let rb_err = run_sync(
        &mut conn,
        &mut client,
        fx.org_id,
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(rb_err, SyncError::Keying(_)));

    let own_err = run_sync(
        &mut conn,
        &mut client,
        "other-org",
        "2026-06-03T00:00:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(
        own_err,
        SyncError::Repo(RepoError::OwnershipMismatch { .. })
    ));
    assert!(http.seen[1].url.contains("ifVersion=2"));
}
