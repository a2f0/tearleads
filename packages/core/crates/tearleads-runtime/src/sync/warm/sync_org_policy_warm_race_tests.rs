//! Concurrency and interruption tests for background policy warming:
//! mid-pass trust-epoch advancement and mid-flight pause cancellation (#3424).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, RngPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::register_policies::{
    BuiltPrincipalPolicy, RegistrationAuthorContext, build_founding_principal_policies,
};
use tearleads_engine::editing::DocumentSessionManager;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::author::ContainerMutationAuthor;
use tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys;
use zeroize::Zeroizing;

use crate::host_bridge::HostStoragePort;
use crate::proto_system::migrate_schema_core;
use crate::session_state::{SyncHostDeps, WasmEngineState};
use crate::sync::sync_org_policy_warm::tests::acknowledged_runtime;
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::test_host::NativeCallbackHost;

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

pub(super) struct IdentityFixture {
    pub(super) user_id: String,
    pub(super) sign_pk: Vec<u8>,
    pub(super) sign_sk: Vec<u8>,
    pub(super) rec_pk: Vec<u8>,
    pub(super) sign_fp: String,
    pub(super) rec_fp: String,
}

impl IdentityFixture {
    pub(super) fn generate(seed: u8, user_id: &str) -> Self {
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

    pub(super) fn pin(&self) -> TrustedUserIdentityPin {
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

pub(super) fn runtime_for_bob(org_id: &str, bob: &IdentityFixture) -> WasmSyncRuntime {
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

pub(super) fn founding_org(
    founder: &IdentityFixture,
    org_id: &str,
    admins_id: &str,
    members_id: &str,
) -> (
    BuiltPrincipalPolicy,
    BuiltPrincipalPolicy,
    BuiltPrincipalPolicy,
) {
    founding_org_for_origin(
        founder,
        "https://api.tearleads.test",
        org_id,
        admins_id,
        members_id,
    )
}

pub(super) fn founding_org_for_origin(
    founder: &IdentityFixture,
    api_origin: &str,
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
        api_origin,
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
    build_founding_principal_policies(
        &mut rng,
        &ctx,
        admins_id,
        members_id,
        "55555555-5555-4555-8555-555555555555",
    )
    .unwrap()
}

pub(super) fn page_json_from_request(kind: &str, id: &str, state_hash: &str, req: &Value) -> Value {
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

pub(super) fn principal_policy_page_json(p: &BuiltPrincipalPolicy) -> Value {
    page_json_from_request(
        &p.head.principal_type,
        &p.head.principal_id,
        &p.head.state_hash,
        &p.request_json,
    )
}

pub(super) fn seed_read_model_head(
    host: &NativeCallbackHost,
    org_id: &str,
    org_hash: &str,
    members_id: &str,
) {
    let vals = [
        org_id,
        members_id,
        &"b".repeat(64),
        org_hash,
        &"c".repeat(64),
    ];
    let _ = HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: "INSERT INTO organization_read_model_state \
                  (organization_id, cursor, member_group_id, member_group_state_hash, \
                   organization_state_hash, organization_state_version, organization_key_epoch, \
                   organization_key_fingerprint, organization_member_count, updated_at) \
                  VALUES (?, 'cur-1', ?, ?, ?, 1, 1, ?, 1, '2026-04-01T00:00:00.000Z')"
                .to_owned(),
            bindings: vals
                .into_iter()
                .map(|s| SqlValue::Text(s.to_owned()))
                .collect(),
        })
        .unwrap();
}

const RACE_ORG_ID: &str = "11111111-1111-4111-8111-111111111121";
const RACE_ADMINS_ID: &str = "33333333-3333-4333-8333-333333333321";
const RACE_MEMBERS_ID: &str = "44444444-4444-4444-8444-444444444421";

fn first_http_req_id(effects: &[HostEffect]) -> u64 {
    effects
        .iter()
        .find_map(|fx| match fx {
            HostEffect::SendHttp { request_id, .. } => Some(*request_id),
            _ => None,
        })
        .unwrap()
}

fn setup_warm_fixture(seed: u8) -> (NativeCallbackHost, WasmSyncRuntime, BuiltPrincipalPolicy) {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::default();
    migrate_schema_core(&host, &mut state).unwrap();

    let alice = IdentityFixture::generate(seed, "22222222-2222-4222-8222-222222222221");
    let (_, _, org) = founding_org(&alice, RACE_ORG_ID, RACE_ADMINS_ID, RACE_MEMBERS_ID);
    seed_read_model_head(&host, RACE_ORG_ID, &org.head.state_hash, RACE_MEMBERS_ID);
    let _ =
        upsert_trusted_user_identity_pin(&mut HostStoragePort::new(&host), &alice.pin()).unwrap();
    let rt = runtime_for_bob(RACE_ORG_ID, &alice);
    (host, rt, org)
}

fn stale_v1_read_model_response(org: &BuiltPrincipalPolicy) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: Vec::new(),
        body: json!({
            "version": 6,
            "organizationId": RACE_ORG_ID,
            "mode": "delta",
            "hasMore": false,
            "nextCursor": "cur-2",
            "currentUser": { "isOrgAdmin": true },
            "lanes": {
                "organizationPolicy": {
                    "organizationId": RACE_ORG_ID,
                    "currentState": {
                        "stateHash": org.head.state_hash,
                        "version": 1,
                        "keyEpoch": 1,
                        "keyFingerprint": org.head.key_fingerprint,
                        "memberCount": 1,
                    },
                },
            },
        })
        .to_string()
        .into_bytes(),
    }
}

#[test]
fn partial_warm_step_bumps_trust_epoch_so_stale_read_model_restarts() {
    let (host, mut rt, org) = setup_warm_fixture(19);
    let epoch0 = rt.trust_epoch();

    // Start OrgPolicyWarm, then start foreground syncReadModel concurrently at epoch0.
    let mut warm_fx = Vec::new();
    rt.checks.org_policy_warm.want(RACE_ORG_ID);
    rt.start_due_org_policy_warm(&host, 10_000, &mut warm_fx);
    let warm_req_id = first_http_req_id(&warm_fx);

    let rm_fx = rt
        .start_org_read_model_sync(
            &host,
            RACE_ORG_ID,
            "user-1",
            "2026-04-01T00:00:00.000Z".to_owned(),
        )
        .unwrap();
    let rm_req_id = first_http_req_id(&rm_fx);

    // Deliver warm GET #1 (commits org policy & yields GET #2 /policy-history).
    let mut sessions = DocumentSessionManager::default();
    let mut deps = SyncHostDeps {
        blob_encryption: None,
        editing_sessions: &mut sessions,
    };
    let (mid_fx, _) = rt.deliver_http(
        &host,
        &mut deps,
        warm_req_id,
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: principal_policy_page_json(&org).to_string().into_bytes(),
        }),
    );
    assert!(mid_fx.iter().any(|fx| matches!(
        fx,
        HostEffect::SendHttp { request, .. } if request.url.contains("/policy-history")
    )));
    assert!(
        rt.trust_epoch() > epoch0,
        "partial warm step must bump trust_epoch before yielding GET #2"
    );

    // Advance checkpoint to v2 so the concurrent v1 read-model triggers Rollback.
    HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: "UPDATE principal_policy_checkpoints SET version = 2 \
                  WHERE principal_type = 'organization' AND principal_id = ?"
                .to_owned(),
            bindings: vec![SqlValue::Text(RACE_ORG_ID.to_owned())],
        })
        .unwrap();

    // Overtaken foreground read-model must restart cleanly with zero incidents.
    let (restart_fx, wf_result) = rt.deliver_http(
        &host,
        &mut deps,
        rm_req_id,
        Ok(stale_v1_read_model_response(&org)),
    );
    assert!(
        wf_result.is_none(),
        "overtaken read-model must restart, got {wf_result:?}"
    );
    assert!(restart_fx.iter().any(|fx| matches!(
        fx,
        HostEffect::SendHttp { request, .. } if request.url.contains("/read-model")
    )));
    let incidents = HostStoragePort::new(&host)
        .exec(&SqlQuery {
            sql: "SELECT COUNT(*) AS n FROM security_incidents".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert_eq!(
        incidents.rows[0].columns.get("n"),
        Some(&SqlValue::Integer(0))
    );
}

#[test]
fn inflight_warm_response_dropped_after_pause_with_no_followup_or_settlement() {
    let (host, mut rt, org) = setup_warm_fixture(29);
    let mut fx = Vec::new();
    rt.checks.org_policy_warm.want(RACE_ORG_ID);
    rt.start_due_org_policy_warm(&host, 10_000, &mut fx);
    let warm_req_id = first_http_req_id(&fx);

    // Pause organization while warm GET #1 is in flight.
    let mut paused = StringSet::new();
    paused.insert(RACE_ORG_ID.to_owned());
    rt.engine.load_organization_pauses(paused, StringMap::new());

    let mut sessions = DocumentSessionManager::default();
    let mut deps = SyncHostDeps {
        blob_encryption: None,
        editing_sessions: &mut sessions,
    };
    let (after_fx, _) = rt.deliver_http(
        &host,
        &mut deps,
        warm_req_id,
        Ok(HttpResponse {
            status: 200,
            headers: Vec::new(),
            body: principal_policy_page_json(&org).to_string().into_bytes(),
        }),
    );
    assert!(
        !after_fx
            .iter()
            .any(|e| matches!(e, HostEffect::SendHttp { .. })),
        "paused org warm response must emit no follow-up HTTP requests"
    );
    assert!(
        !rt.checks
            .org_policy_warm
            .is_settled(RACE_ORG_ID, &org.head.state_hash, rt.trust_epoch()),
        "paused org warm response must not mark the org settled"
    );
}
