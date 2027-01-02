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

use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::policy_mutations_ops::{
    InitialOrgPolicyInput, build_initial_organization_policy,
};
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalProjectionEntry, PrincipalSigner,
    SignedPrincipalPolicyOutput,
};
use crate::admin::tests::admin_roster_vouching_fixtures::MockRosterHttp;
use crate::test_support::TestRng;
use crate::test_support::json_resp;

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::step_http::SyncStepProgress;
use crate::sync::steps::step_machine_attach_security_tests::{SEC_ENV, sec_deps};
use crate::sync::steps::step_machine_repair_fixture::TestActor;
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::signed_policy_fixture::{PolicyDraft, citing_folder, served_policy};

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

fn sign_group(
    actor: &TestActor,
    group_id: &str,
    external_authority: Option<&PrincipalHeadRef>,
    seed: u8,
) -> SignedPrincipalPolicyOutput {
    let mut draft = PolicyDraft::first("group", group_id);
    if let Some(authority) = external_authority {
        draft = draft.authorized_by(authority);
    }
    draft.sign(seed, &actor.author, &actor.target)
}

fn group_head(group_id: &str, state_hash: &str, key_fingerprint: &str) -> PrincipalHeadRef {
    PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: group_id.to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: state_hash.repeat(64),
        key_fingerprint: key_fingerprint.repeat(64),
    }
}

#[test]
fn policy_warmup_uses_sqlite_cache_and_enforces_external_authority() {
    let (mut db, actor, mut exec) = alices_device(73);
    let mut rng = TestRng(0x73);

    // 1) Local SQLite cached policy bundle satisfies warmup with ZERO HTTP requests.
    let cached = sign_group(&actor, "grp-cached", None, 0x81);
    let served = served_policy(&cached, &[]);
    save_current_principal_policy_bundle(
        &mut db,
        &PrincipalPolicyBundle {
            principal_type: "group".to_owned(),
            principal_id: "grp-cached".to_owned(),
            state_hash: cached.head.state_hash.clone(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: served["currentState"].to_string(),
            current_payload_json: served["currentPayload"].to_string(),
            current_projection_json: served["currentProjection"].to_string(),
            current_grants_json: served["currentGrants"].to_string(),
            current_member_envelopes_json: served["currentMemberEnvelopes"].to_string(),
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
    let mut step_cached =
        GroupPolicyWarmupStep::for_projection(&deps, &citing_folder(&cached.head));
    let SyncStepProgress::Done(staged) = step_cached.step(&mut deps, None, &mut warmed).unwrap()
    else {
        panic!("expected cached SQLite bundle to warm with zero HTTP calls");
    };
    assert!(staged.policies.contains_key("grp-cached"));

    // 2) Self-referential `externalAuthority` MUST be refused.
    let itself = group_head("grp-self", "a", "b");
    let cites_itself = sign_group(&actor, "grp-self", Some(&itself), 0x82);
    let mut step_self =
        GroupPolicyWarmupStep::for_projection(&deps, &citing_folder(&cites_itself.head));
    assert!(matches!(
        step_self.step(&mut deps, None, &mut warmed).unwrap(),
        SyncStepProgress::NeedHttp(_)
    ));
    let err_self = step_self
        .step(
            &mut deps,
            Some(Ok(json_resp(200, &served_policy(&cites_itself, &[])))),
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

    let admins = sign_group(&actor, "grp-auth", None, 0x92);
    let custom = sign_group(&actor, "grp-custom", Some(&admins.head), 0x93);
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
            group_heads: &[admins.head.clone(), group_head("grp-members", "c", "d")],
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
    let mut step = GroupPolicyWarmupStep::for_projection(&deps, &citing_folder(&custom.head));

    let SyncStepProgress::NeedHttp(req1) = step.step(&mut deps, None, &mut warmed).unwrap() else {
        panic!("expected fetch for grp-custom");
    };
    assert!(req1.url.contains("/principals/group/grp-custom/policy"));

    let SyncStepProgress::NeedHttp(req2) = step
        .step(
            &mut deps,
            Some(Ok(json_resp(200, &served_policy(&custom, &[])))),
            &mut warmed,
        )
        .unwrap()
    else {
        panic!("expected fetch for the organization's policy");
    };
    assert!(req2.url.contains("/principals/organization/org-1/policy"));

    let SyncStepProgress::NeedHttp(req3) = step
        .step(&mut deps, Some(Ok(json_resp(200, org_bundle))), &mut warmed)
        .unwrap()
    else {
        panic!("expected fetch for the Admins group that the policy names");
    };
    assert!(req3.url.contains("/principals/group/grp-auth/policy"));

    let SyncStepProgress::Done(staged) = step
        .step(
            &mut deps,
            Some(Ok(json_resp(200, &served_policy(&admins, &[])))),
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
