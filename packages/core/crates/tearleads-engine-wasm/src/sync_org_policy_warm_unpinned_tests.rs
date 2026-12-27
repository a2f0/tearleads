//! Tests for unpinned-signer policy warming vs pinned-signer missing-key
//! security incidents, trust-epoch wakeups, and Admins/Group propagation (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, upsert_trusted_user_identity_pin,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::admin::policy_history_page_step::{
    PolicyHistoryPageRead, PolicyHistoryPageReadStep, PolicyHistoryRead, PolicyHistorySource,
};
use tearleads_engine::admin::policy_mutations::{
    InitialOrgPolicyInput, PrincipalSigner, build_initial_organization_policy,
};
use tearleads_engine::admin::policy_types::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalProjectionEntry, SignedPrincipalPolicyOutput,
};
use tearleads_engine::auth::register_policies::{
    BuiltPrincipalPolicy, RegistrationAuthorContext, build_founding_principal_policies,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::author::ContainerMutationAuthor;
use tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::recipient_checkpoints::RecipientCheckpoints;
use tearleads_engine::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use zeroize::Zeroizing;

use super::*;
use crate::commands::migrate_schema_core;
use crate::commands_organization_check::{OrganizationCheck, OrganizationCheckRun};
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::{RecordedHttpStep, http_request_digest};
use crate::session_state::WasmEngineState;
use crate::sync_effects::StepHttpPort;
use crate::sync_org_policy_warm::tests::acknowledged_runtime;
use crate::test_host::NativeCallbackHost;

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-04-01T00:00:00.000Z";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const ADMINS_ID: &str = "33333333-3333-4333-8333-333333333333";
const MEMBERS_ID: &str = "44444444-4444-4444-8444-444444444444";

struct TestRng(u8);
impl RngPort for TestRng {
    fn fill_bytes(&mut self, buf: &mut [u8]) -> Result<(), tearleads_client::ports::PortError> {
        for b in buf {
            self.0 = self.0.wrapping_add(17);
            *b = self.0;
        }
        Ok(())
    }
}

struct IdentityFixture {
    user_id: String,
    sign_pk: Vec<u8>,
    sign_sk: Vec<u8>,
    rec_pk: Vec<u8>,
    sign_fp: String,
    rec_fp: String,
}

impl IdentityFixture {
    fn generate(seed: u8, user_id: &str) -> Self {
        let (signing_public, signing_secret) = ml_dsa87_keygen(&[seed; 32]).unwrap();
        let (rec_pk, _) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
        let sign_fp = hex_lower(&sha256_bytes(&signing_public));
        let rec_fp = hex_lower(&sha256_bytes(&rec_pk));
        Self {
            user_id: user_id.to_owned(),
            sign_pk: signing_public,
            sign_sk: signing_secret,
            rec_pk,
            sign_fp,
            rec_fp,
        }
    }

    fn pin(&self) -> TrustedUserIdentityPin {
        TrustedUserIdentityPin {
            identity_trust_domain: "https://api.tearleads.test".to_owned(),
            user_id: self.user_id.clone(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&self.sign_pk),
            signing_key_fingerprint: self.sign_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&self.rec_pk),
            encapsulation_key_fingerprint: self.rec_fp.clone(),
            provenance: IdentityPinProvenance::Link,
            first_seen_at: "2026-04-01T00:00:00.000Z".to_owned(),
        }
    }
}

fn runtime_for_bob(org_id: &str, bob: &IdentityFixture) -> WasmSyncRuntime {
    let mut rt = acknowledged_runtime(org_id);
    rt.executor = Some(DefaultSyncLaneExecutor::new(
        ContainerMutationAuthor {
            organization_id: org_id.to_owned(),
            signer_user_id: bob.user_id.clone(),
            signer_device_id: "root".to_owned(),
            signer_public_key: bob.sign_pk.clone(),
            signer_secret_key: Zeroizing::new(bob.sign_sk.clone()),
        },
        CallerUnwrapKeys::default(),
        "documents".to_owned(),
        1_u64,
    ));
    rt
}

fn founding_org(
    founder: &IdentityFixture,
    org_id: &str,
    admins_id: &str,
    members_id: &str,
) -> (
    BuiltPrincipalPolicy,
    BuiltPrincipalPolicy,
    BuiltPrincipalPolicy,
) {
    let mut rng = TestRng(99);
    let dev_hash = "d".repeat(64);
    let epoch1 = [5_u8; 32];
    let ctx = RegistrationAuthorContext {
        api_origin: "https://api.tearleads.test",
        user_id: &founder.user_id,
        organization_id: org_id,
        root_signing_public_key: &founder.sign_pk,
        root_recovery_public_key: &founder.rec_pk,
        signer_signing_public_key: &founder.sign_pk,
        signer_signing_secret_key: &founder.sign_sk,
        signer_key_fingerprint: &founder.sign_fp,
        signer_device_id: "root",
        user_device_state_hash: &dev_hash,
        user_key_epoch: 1,
        user_epoch_secret: &epoch1,
        signed_at: "2026-04-01T00:00:00.000Z",
    };
    build_founding_principal_policies(&mut rng, &ctx, admins_id, members_id).unwrap()
}

fn page_json_from_request(kind: &str, id: &str, state_hash: &str, req: &Value) -> Value {
    let mut state = req["state"].clone();
    if state.get("stateHash").is_none() {
        state
            .as_object_mut()
            .unwrap()
            .insert("stateHash".to_owned(), Value::String(state_hash.to_owned()));
    }
    json!({
        "principalType": kind, "principalId": id,
        "currentState": state, "currentPayload": req["encryptedPayload"],
        "currentProjection": req["projection"], "currentGrants": req["grants"],
        "currentMemberEnvelopes": req["memberEnvelopes"], "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null, "hasMore": false }
    })
}

fn principal_policy_page_json(p: &BuiltPrincipalPolicy) -> Value {
    page_json_from_request(
        &p.principal_type,
        &p.principal_id,
        &p.state_hash,
        &p.request_json,
    )
}

fn signed_org_policy_page_json(p: &SignedPrincipalPolicyOutput) -> Value {
    page_json_from_request(
        "organization",
        &p.head.principal_id,
        &p.head.state_hash,
        &p.request_json,
    )
}

fn seed_read_model_head(host: &NativeCallbackHost, org_id: &str, org_hash: &str, members_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: "INSERT INTO organization_read_model_state \
                  (organization_id, cursor, member_group_id, member_group_state_hash, \
                   organization_state_hash, organization_state_version, organization_key_epoch, \
                   organization_key_fingerprint, organization_member_count, updated_at) \
                  VALUES (?, 'cur-1', ?, ?, ?, 1, 1, ?, 1, '2026-04-01T00:00:00.000Z')"
                .to_owned(),
            bindings: vec![
                SqlValue::Text(org_id.to_owned()),
                SqlValue::Text(members_id.to_owned()),
                SqlValue::Text("b".repeat(64)),
                SqlValue::Text(org_hash.to_owned()),
                SqlValue::Text("c".repeat(64)),
            ],
        })
        .unwrap();
}

/// Drives `run_org_policy_warm` until it finishes, serving `org` on `/policy`
/// and `404` on any `/auth/device-states/` lookup.
fn run_warm_until_settled(
    host: &NativeCallbackHost,
    rt: &WasmSyncRuntime,
    org: &BuiltPrincipalPolicy,
) -> CheckReport {
    let run = OrganizationCheckRun::for_test(
        OrganizationCheck::OrgPolicyWarm { pass: 1 },
        org.principal_id.clone(),
        rt.session_user_id(),
        10_000,
        "2026-04-01T00:00:00.000Z".to_owned(),
        rt.trust_epoch(),
    );
    let clock = FixedClock(10_000);
    let mut storage = HostStoragePort::new(host);
    let mut answers = Vec::new();
    for _ in 0..8 {
        let mut http = StepHttpPort::answered(answers);
        let client = rt.build_step_sync_client(&mut http, &clock).unwrap();
        let report = rt.run_org_policy_warm(&mut storage, client, &run).unwrap();
        let (mut returned_answers, wanted) = http.into_answers();
        let Some(req) = wanted else {
            return report;
        };
        let resp = if req.url.contains("/principals/organization/") {
            HttpResponse {
                status: 200,
                headers: Vec::new(),
                body: principal_policy_page_json(org).to_string().into_bytes(),
            }
        } else {
            HttpResponse {
                status: 404,
                headers: Vec::new(),
                body: br#"{"error":"not_found"}"#.to_vec(),
            }
        };
        returned_answers.push(RecordedHttpStep {
            request_digest: http_request_digest(&req),
            mutating: false,
            response: Ok(resp),
            answered_at_ms: 10_000,
        });
        answers = returned_answers;
    }
    panic!("run_warm_until_settled did not settle within 8 steps");
}

#[test]
fn unpinned_signer_records_no_incident_and_wakes_on_trust_commit() {
    let host = open_migrated_host();
    let alice = IdentityFixture::generate(11, "22222222-2222-4222-8222-222222222222");
    let bob = IdentityFixture::generate(61, "99999999-9999-4999-8999-999999999999");
    let (_, _, org) = founding_org(&alice, ORG_ID, ADMINS_ID, MEMBERS_ID);
    seed_read_model_head(&host, ORG_ID, &org.state_hash, MEMBERS_ID);

    // Bob has NO identity pin for Alice -> unpinned signer must NOT record an incident.
    let mut rt = runtime_for_bob(ORG_ID, &bob);
    let report = run_warm_until_settled(&host, &rt, &org);
    assert!(report.refusals.is_empty(), "{:?}", report.refusals);
    let epoch = rt.trust_epoch();
    let expected = PolicyWarmOutcome::Unpinned {
        org_state_hash: org.state_hash.clone(),
        trust_epoch: epoch,
    };
    assert_eq!(report.warm, Some(expected.clone()));

    // Settling Unpinned holds off retries at the same trust epoch, then wakes once
    // a background lane calls executor.note_trust_commit() (bypassing rt.note_trust_commit()).
    rt.checks.org_policy_warm.want(ORG_ID);
    let pass = rt.checks.org_policy_warm.start();
    assert!(
        rt.checks
            .org_policy_warm
            .finish(ORG_ID, pass, &expected, 10_000)
    );
    assert_eq!(rt.org_policy_warm_wakeup_ms(), None);
    assert!(
        rt.checks
            .org_policy_warm
            .is_settled(ORG_ID, &org.state_hash, epoch)
    );
    rt.executor.as_mut().unwrap().note_trust_commit();
    assert_eq!(rt.org_policy_warm_wakeup_ms(), Some(0));
    let mut effects = Vec::new();
    rt.start_due_org_policy_warm(&host, 10_000, &mut effects);
    assert!(
        effects.iter().any(|fx| matches!(
            fx,
            tearleads_client::execution::HostEffect::SendHttp { request, .. }
                if request.url.contains("/principals/organization/")
        )),
        "start_due_org_policy_warm must re-arm and start after executor.note_trust_commit()"
    );
}

#[test]
fn pinned_signer_with_mismatched_key_still_records_security_incident() {
    let host = open_migrated_host();
    let signer_alice = IdentityFixture::generate(21, "22222222-2222-4222-8222-222222222223");
    let pinned_other_alice = IdentityFixture::generate(55, "22222222-2222-4222-8222-222222222223");
    let bob = IdentityFixture::generate(62, "99999999-9999-4999-8999-999999999998");
    let (_, _, org) = founding_org(&signer_alice, ORG_ID, ADMINS_ID, MEMBERS_ID);
    seed_read_model_head(&host, ORG_ID, &org.state_hash, MEMBERS_ID);

    // Pin Alice with a DIFFERENT root signing key -> missing key is NOT an unpinned signer.
    let mut storage = HostStoragePort::new(&host);
    let _ = upsert_trusted_user_identity_pin(&mut storage, &pinned_other_alice.pin()).unwrap();

    let report = run_warm_until_settled(&host, &runtime_for_bob(ORG_ID, &bob), &org);
    assert!(
        report.refusals.iter().any(|(_, err)| matches!(
            err,
            SyncError::Keying(k)
                if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
        )),
        "expected MissingDependency refusal: {:?}",
        report.refusals
    );
}

fn principal_head_ref(p: &BuiltPrincipalPolicy) -> PrincipalHeadRef {
    PrincipalHeadRef {
        principal_type: "group".to_owned(),
        principal_id: p.principal_id.clone(),
        version: 1,
        state_hash: p.state_hash.clone(),
        key_epoch: 1,
        key_fingerprint: p.key_fingerprint.clone(),
    }
}

fn build_org_referencing_groups(
    host: &NativeCallbackHost,
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    alice: &IdentityFixture,
    admins: &BuiltPrincipalPolicy,
    members: &BuiltPrincipalPolicy,
) -> SignedPrincipalPolicyOutput {
    let dev_hash = "d".repeat(64);
    let _ = advance_user_device_chain_checkpoint(
        storage,
        &UserDeviceChainCheckpoint {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: alice.user_id.clone(),
            root_signing_key_fingerprint: alice.sign_fp.clone(),
            root_recovery_key_fingerprint: alice.rec_fp.clone(),
            version: 1,
            state_hash: dev_hash.clone(),
            updated_at: NOW.to_owned(),
        },
    )
    .unwrap();
    let heads = [principal_head_ref(admins), principal_head_ref(members)];
    let proj = PrincipalProjectionEntry {
        user_id: alice.user_id.clone(),
        role: "admin".to_owned(),
        identity_bundle_fingerprint: user_identity_bundle_fingerprint(
            ORIGIN,
            &alice.user_id,
            &alice.sign_pk,
            &alice.rec_pk,
        ),
    };
    let target = MemberEncryptionTarget {
        user_id: alice.user_id.clone(),
        user_device_state_hash: dev_hash,
        user_key_epoch: 1,
        public_key: alice.rec_pk.clone(),
    };
    build_initial_organization_policy(
        &mut HostRng::new(host),
        &PrincipalSigner {
            user_id: &alice.user_id,
            device_id: "root",
            signing_public_key: &alice.sign_pk,
            signing_secret_key: &alice.sign_sk,
            checkpoints: RecipientCheckpoints::load_with_identities(storage).unwrap(),
        },
        &InitialOrgPolicyInput {
            organization_id: ORG_ID,
            admin_group_id: &admins.principal_id,
            member_group_id: &members.principal_id,
            group_heads: &heads,
            founder_projection: &proj,
            founder_target: &target,
            signed_at: NOW,
        },
    )
    .unwrap()
}

fn open_migrated_host() -> NativeCallbackHost {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::default();
    migrate_schema_core(&host, &mut state).unwrap();
    host
}

#[test]
fn unpinned_signers_only_propagates_through_admins_phase() {
    let host = open_migrated_host();
    let alice = IdentityFixture::generate(31, "22222222-2222-4222-8222-222222222224");
    let carol = IdentityFixture::generate(41, "22222222-2222-4222-8222-222222222225");
    let (carol_admins, carol_members, _) = founding_org(&carol, ORG_ID, ADMINS_ID, MEMBERS_ID);

    let mut storage = HostStoragePort::new(&host);
    let _ = upsert_trusted_user_identity_pin(&mut storage, &alice.pin()).unwrap();
    let org =
        build_org_referencing_groups(&host, &mut storage, &alice, &carol_admins, &carol_members);

    let mut step = PolicyHistoryPageReadStep::new(PolicyHistoryPageRead {
        history: PolicyHistoryRead {
            organization_id: ORG_ID.to_owned(),
            principal_type: "organization".to_owned(),
            principal_id: ORG_ID.to_owned(),
            source: PolicyHistorySource::Principal {
                pinned_state_hash: Some(org.head.state_hash.clone()),
                stage_id: None,
            },
            signers: vec![PrincipalPolicySignerKey {
                user_id: alice.user_id.clone(),
                signing_key_fingerprint: alice.sign_fp.clone(),
                signing_public_key: alice.sign_pk.clone(),
            }],
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: 10_000,
        },
        before_version: None,
    });

    // Step 1: Org policy verifies (Alice is pinned).
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, None).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("/principals/organization/")
    ));
    let org_body = signed_org_policy_page_json(&org);
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, Some(Ok(org_body))).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("/policy-history")
    ));

    // Step 2: Directory binds org's signed payload naming carol_admins (unpinned Carol).
    let dir_body = json!({
        "organizationId": ORG_ID, "stateHash": org.head.state_hash,
        "beforeVersion": 2, "nextBeforeVersion": null,
        "evidence": {
            "organizationPayloads": [{
                "reference": {
                    "principalType": "organization", "principalId": ORG_ID, "version": 1,
                    "stateHash": org.head.state_hash, "keyEpoch": 1,
                    "keyFingerprint": org.head.key_fingerprint,
                },
                "payload": org.request_json["encryptedPayload"],
            }],
            "groups": [
                { "head": carol_admins.referenced_head_json(), "grant": "grant-admins" },
                { "head": carol_members.referenced_head_json(), "grant": "grant-members" },
            ]
        }
    });
    assert!(matches!(
        step.step(&mut storage, ORIGIN, NOW, Some(Ok(dir_body))).unwrap(),
        VerifiedReadProgress::Get(p) if p.contains("grant-admins")
    ));

    // Step 3: Admins history signed by unpinned Carol -> MissingDependency with flag true.
    let err = step
        .step(
            &mut storage,
            ORIGIN,
            NOW,
            Some(Ok(principal_policy_page_json(&carol_admins))),
        )
        .unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref k)
                if k.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::MissingDependency)
        ),
        "expected MissingDependency, got {err:?}"
    );
    assert!(step.is_unpinned_signers_only());
}
