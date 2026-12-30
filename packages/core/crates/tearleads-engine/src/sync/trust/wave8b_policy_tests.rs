//! Targeted Wave 8B group-policy warmup tests: local SQLite cache zero-HTTP
//! warmup, self-referential `externalAuthority` refusal, and a custom group whose
//! signer is an admin of the group that the organization's policy names.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root, principal_state_payload_ciphertext_hash,
};
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::policy_mutations_ops::{
    InitialOrgPolicyInput, build_initial_organization_policy,
};
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalProjectionEntry, PrincipalSigner,
};
use crate::admin::tests::admin_roster_vouching_fixtures::MockRosterHttp;
use crate::test_support::TestRng;

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::{SEC_ENV, sec_deps, sec_json_resp};
use crate::sync::steps::step_machine_repair_fixture::TestActor;
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::{artifact_from_json, hex_lower};

/// A signed state of a group, with what the server sends beside it.
struct SignedGroup {
    principal_id: String,
    state: Value,
    state_hash: String,
    key_fingerprint: String,
    projection: Value,
    grants: Value,
    envelopes: Value,
    ciphertext: String,
}

impl SignedGroup {
    /// How a folder or another policy cites this state.
    fn reference(&self) -> Value {
        json!({
            "principalType": "group", "principalId": self.principal_id,
            "version": self.state["version"], "keyEpoch": self.state["keyEpoch"],
            "stateHash": self.state_hash, "keyFingerprint": self.key_fingerprint,
        })
    }

    /// A folder of the organization that cites this state.
    fn citing_folder(&self) -> Value {
        json!({
            "path": [{ "state": {
                "organizationId": "org-1",
                "referencedPrincipalHeads": [self.reference()],
            }}],
        })
    }

    fn member_envelopes(&self) -> Value {
        json!({
            "principalType": "group", "principalId": self.principal_id, "epoch": 1,
            "stateHash": self.state_hash, "envelopes": self.envelopes,
        })
    }

    /// The server's answer for this group.
    fn served(&self) -> Value {
        json!({
            "currentState": self.state, "currentPayload": { "ciphertext": self.ciphertext },
            "currentProjection": self.projection, "currentGrants": self.grants,
            "currentMemberEnvelopes": self.member_envelopes(), "previousStates": [],
        })
    }
}

/// Alice's device with an empty database, which trusts her own key.
fn alices_device(seed: u8) -> (NativeSqliteConnection, TestActor, DefaultSyncLaneExecutor) {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_044_800_000).unwrap();
    let actor = TestActor::new(seed, "org-1", "alice", "dev-1");
    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys.clone(), "note", 7);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new("alice", "root", &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    (db, actor, exec)
}

fn sign_group_policy_state(
    actor: &TestActor,
    principal_id: &str,
    ver: u64,
    prev: Option<&str>,
    ext_authority: &Value,
    empty_projection: bool,
    seed: u8,
) -> SignedGroup {
    let (gpk, gsk) = ml_kem1024_keygen(&[seed; 64]).unwrap();
    let (gfp, gb64) = (
        hex_lower(&sha256_bytes(&gpk)),
        encode_canonical_base64(&gpk),
    );
    let wrapped = wrap_dek(
        &gsk,
        &[DekRecipient {
            public_key: &actor.target.public_key,
            encapsulation_seed: &[seed; 32],
        }],
    )
    .unwrap();
    let (proj, envs, member_count) = if empty_projection {
        (json!([]), json!([]), 0_u64)
    } else {
        (
            json!([{
                "userId": actor.author.signer_user_id, "role": "admin",
                "identityBundleFingerprint": "a".repeat(64),
            }]),
            json!([{
                "userId": actor.author.signer_user_id, "userKeyEpoch": 1,
                "userDeviceStateHash": actor.target.user_device_state_hash,
                "memberKeyFingerprint": actor.target.key_fingerprint,
                "kemCipherText": encode_canonical_base64(&wrapped[0].kem_ciphertext),
                "wrappedKey": encode_canonical_base64(&wrapped[0].wrapped_key),
            }]),
            1_u64,
        )
    };
    let grants = json!([]);
    let root_of = |v: &Value,
                   lbl: &str,
                   f: fn(
        tearleads_core::keying::JsValue<'_>,
    ) -> tearleads_core::keying::KeyingResult<[u8; 32]>| {
        let art = artifact_from_json(v).unwrap();
        hex_lower(&read_artifact(Some(&art), lbl, f).unwrap().unwrap())
    };
    let ct = format!("enc-{principal_id}-v{ver}");
    let mut st = json!({
        "principalType": "group", "principalId": principal_id, "version": ver,
        "prevStateHash": prev, "keyEpoch": 1, "encapsulationPublicKey": gb64,
        "keyFingerprint": gfp, "membershipMode": "projection",
        "membershipRoot": root_of(&proj, "m", principal_membership_root),
        "memberEnvelopesRoot": root_of(&envs, "e", principal_member_envelopes_root),
        "projectionRoot": root_of(&proj, "p", principal_projection_root),
        "grantRoot": root_of(&grants, "g", principal_container_grant_root),
        "payloadCiphertextHash": hex_lower(&principal_state_payload_ciphertext_hash(&ct)),
        "memberCount": member_count, "grantCount": 0, "externalAuthority": ext_authority,
        "signedAt": "2026-04-07T00:00:00.000Z", "signerDeviceId": "root",
        "signerUserId": actor.author.signer_user_id,
        "signerUserKeyFingerprint": actor.signer_fp,
    });
    let art = artifact_from_json(&st).unwrap();
    let (frame, sh) = read_artifact(Some(&art), "st", |v| {
        let p = PrincipalState::normalize(v)?;
        Ok((p.frame(), hex_lower(&p.hash())))
    })
    .unwrap()
    .unwrap();
    let sig = ml_dsa87_sign(&frame, &actor.author.signer_secret_key, &[], &[], true).unwrap();
    st["signature"] = Value::String(encode_canonical_base64(&sig));
    st["stateHash"] = Value::String(sh.clone());
    SignedGroup {
        principal_id: principal_id.to_owned(),
        state: st,
        state_hash: sh,
        key_fingerprint: gfp,
        projection: proj,
        grants,
        envelopes: envs,
        ciphertext: ct,
    }
}

#[test]
fn policy_warmup_uses_sqlite_cache_and_enforces_external_authority() {
    let (mut db, actor, mut exec) = alices_device(73);
    let mut rng = TestRng(0x73);

    // 1) Local SQLite cached policy bundle satisfies warmup with ZERO HTTP requests.
    let cached = sign_group_policy_state(&actor, "grp-cached", 1, None, &Value::Null, false, 0x81);
    save_current_principal_policy_bundle(
        &mut db,
        &PrincipalPolicyBundle {
            principal_type: "group".to_owned(),
            principal_id: "grp-cached".to_owned(),
            state_hash: cached.state_hash.clone(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: cached.state.to_string(),
            current_payload_json: json!({ "ciphertext": cached.ciphertext }).to_string(),
            current_projection_json: cached.projection.to_string(),
            current_grants_json: cached.grants.to_string(),
            current_member_envelopes_json: cached.member_envelopes().to_string(),
            previous_states_json: "[]".to_owned(),
            updated_at: SEC_ENV.now_iso.to_owned(),
        },
        1,
        None,
        None,
        &[],
    )
    .unwrap();
    let mut held = HeldProjectionCitations::default();
    let mut warmed = StringSet::new();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    let mut step_cached = GroupPolicyWarmupStep::for_projection(&deps, &cached.citing_folder());
    let SyncStepProgress::Done(staged) = step_cached.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected cached SQLite bundle to warm with zero HTTP calls");
    };
    assert!(staged.policies.contains_key("grp-cached"));

    // 2) Self-referential `externalAuthority` MUST be refused.
    let cites_itself = sign_group_policy_state(
        &actor,
        "grp-self",
        1,
        None,
        &json!({
            "principalType": "group",
            "principalId": "grp-self",
            "version": 1,
            "keyEpoch": 1,
            "stateHash": "a".repeat(64),
            "keyFingerprint": "b".repeat(64),
        }),
        true,
        0x82,
    );
    let mut step_self = GroupPolicyWarmupStep::for_projection(&deps, &cites_itself.citing_folder());
    assert!(matches!(
        step_self.step(&mut deps, None, &mut warmed).unwrap(),
        SyncStepProgress::NeedHttp(_)
    ));
    let err_self = step_self
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &cites_itself.served()))),
            &mut warmed,
        )
        .unwrap_err();
    assert!(
        err_self
            .to_string()
            .contains("cannot reference itself as externalAuthority")
    );
}

#[test]
fn policy_warmup_reads_the_authority_that_the_organization_names() {
    let (mut db, actor, mut exec) = alices_device(91);
    let mut rng = TestRng(0x91);

    let admins = sign_group_policy_state(&actor, "grp-auth", 1, None, &Value::Null, false, 0x92);
    let custom = sign_group_policy_state(
        &actor,
        "grp-custom",
        1,
        None,
        &admins.reference(),
        true,
        0x93,
    );
    let head = |principal_id: &str, state_hash: &str, key_fingerprint: &str| PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: principal_id.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: state_hash.to_owned(),
        key_fingerprint: key_fingerprint.to_owned(),
    };
    let organization = build_initial_organization_policy(
        &mut rng,
        &PrincipalSigner {
            user_id: "alice",
            device_id: "root",
            signing_public_key: &actor.author.signer_public_key,
            signing_secret_key: &actor.author.signer_secret_key,
            checkpoints: RecipientCheckpoints::none(),
        },
        &InitialOrgPolicyInput {
            organization_id: "org-1",
            admin_group_id: "grp-auth",
            member_group_id: "grp-members",
            group_heads: &[
                head("grp-auth", &admins.state_hash, &admins.key_fingerprint),
                head("grp-members", &"c".repeat(64), &"d".repeat(64)),
            ],
            founder_projection: &PrincipalProjectionEntry {
                user_id: "alice".to_owned(),
                role: "admin".to_owned(),
                identity_bundle_fingerprint: "a".repeat(64),
            },
            founder_target: &MemberEncryptionTarget {
                user_id: "alice".to_owned(),
                user_device_state_hash: actor.target.user_device_state_hash.clone(),
                user_key_epoch: u64::from(actor.target.user_key_epoch),
                public_key: actor.target.public_key.clone(),
            },
            signed_at: "2026-04-07T00:00:00.000Z",
        },
    )
    .unwrap();
    let mut server = MockRosterHttp::new();
    server.register_policy("organization", "org-1", &[&organization]);
    let org_bundle = &server.policies["/principals/organization/org-1/policy"];
    let mut held = HeldProjectionCitations::default();
    let mut warmed = StringSet::new();
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut held);
    let mut step = GroupPolicyWarmupStep::for_projection(&deps, &custom.citing_folder());

    let SyncStepProgress::NeedHttp(req1) = step.step(&mut deps, None, &mut warmed).unwrap() else {
        panic!("expected fetch for grp-custom");
    };
    assert!(req1.url.contains("/principals/group/grp-custom/policy"));

    let SyncStepProgress::NeedHttp(req2) = step
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &custom.served()))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected fetch for the organization's policy");
    };
    assert!(req2.url.contains("/principals/organization/org-1/policy"));

    let SyncStepProgress::NeedHttp(req3) = step
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, org_bundle))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected fetch for the Admins group that the policy names");
    };
    assert!(req3.url.contains("/principals/group/grp-auth/policy"));

    let SyncStepProgress::Done(staged) = step
        .step(
            &mut deps,
            Some(Ok(sec_json_resp(200, &admins.served()))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected warmup completion after reading the Admins group");
    };
    assert!(staged.policies.contains_key("grp-auth"));
    assert!(staged.policies.contains_key("grp-custom"));
    assert_eq!(
        staged
            .authority_parents
            .get("grp-custom")
            .map(String::as_str),
        Some("grp-auth")
    );
}
