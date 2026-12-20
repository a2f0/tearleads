//! What the answers to a sign-in and to a replaced organization leave behind:
//! the page learns of a root only after this install has verified it.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::{upsert_container, upsert_verified_session_root};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_proto::engine::v1::{GetOrganizationRootRequest, GetOrganizationRootResponse};

use crate::WasmEngineState;
use crate::commands_session_root::get_organization_root_core;
use crate::host_bridge::HostStoragePort;
use crate::test_host::NativeCallbackHost;
use crate::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::tests_remote_reset::enroll_test_device;
use crate::tests_session_root::{remote_root_row, verified_root};

const ORIGIN: &str = "https://api.example";
const USER: &str = "u-1";
const ORG: &str = "11111111-1111-4111-8111-111111111111";
const NEW_ORG: &str = "22222222-2222-4222-8222-222222222222";
const ROOT: &str = "33333333-3333-4333-8333-333333333333";
const NEW_ROOT: &str = "55555555-5555-4555-8555-555555555555";
const SHARED: &str = "77777777-7777-4777-8777-777777777777";
const NOW: &str = "2026-04-02T12:00:00.000Z";
const CLAIM_TOKEN: &str = "claim-session-root-0123456789abcdef";

/// Signs in; the server names `served_root`. Returns what the page is told.
fn sign_in(host: &NativeCallbackHost, state: &mut WasmEngineState, served_root: &str) -> Value {
    let (public, private) = ml_dsa87_keygen(&[0x31_u8; 32]).unwrap();
    let started = call_ok(
        host,
        state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "claimToken": CLAIM_TOKEN,
            "installSession": true,
            "signingPublicKeyBase64": encode_canonical_base64(&public),
            "signingSecretKeyBase64": encode_canonical_base64(&private),
        }),
    );
    let (challenge, _, _, _) = first_http(&started);
    let verifying = deliver_json(
        host,
        state,
        challenge,
        200,
        &json!({ "challenge": "a".repeat(64) }),
    );
    let (verify, _, _, _) = first_http(&verifying);
    let done = deliver_json(
        host,
        state,
        verify,
        200,
        &json!({
            "authenticated": true, "userId": USER, "token": "tok-2", "wsTicket": "ws-2",
            "organizationId": ORG, "rootContainerId": served_root, "isRoot": false
        }),
    );
    let workflow_id = done["lastWorkflowResult"]["requestId"].as_u64().unwrap();
    let claimed = call_ok(
        host,
        state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": workflow_id, "claimToken": CLAIM_TOKEN }),
    );
    claimed["data"].clone()
}

fn bound_root(state: &WasmEngineState) -> Option<&str> {
    let binding = state.sync.as_ref().unwrap().session_root_binding.as_ref();
    binding.map(|(_, _, root)| root.as_str())
}

fn verify_root_of(host: &NativeCallbackHost, organization_id: &str, root_id: &str) {
    upsert_verified_session_root(
        &mut HostStoragePort::new(host),
        &verified_root(organization_id, root_id, USER),
    )
    .unwrap();
}

fn pin_user(host: &NativeCallbackHost) {
    let _ = upsert_trusted_user_identity_pin(
        &mut HostStoragePort::new(host),
        &TrustedUserIdentityPin {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: USER.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&[1_u8; 32]),
            signing_key_fingerprint: "a".repeat(64),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&[2_u8; 32]),
            encapsulation_key_fingerprint: "b".repeat(64),
            first_seen_at: NOW.to_owned(),
            provenance: IdentityPinProvenance::SelfPin,
        },
    )
    .unwrap();
}

fn ask_root(host: &NativeCallbackHost, organization_id: &str) -> GetOrganizationRootResponse {
    get_organization_root_core(
        host,
        &GetOrganizationRootRequest {
            identity_trust_domain: ORIGIN.to_owned(),
            organization_id: organization_id.to_owned(),
            owner_user_id: Some(USER.to_owned()),
        },
    )
    .unwrap()
}

#[test]
fn a_sign_in_names_no_root_before_it_is_verified_and_then_only_that_one() {
    let (host, mut state) = setup_sync(false);
    pin_user(&host);
    let first = sign_in(&host, &mut state, ROOT);
    assert!(first["rootContainerId"].is_null(), "{first}");
    assert_eq!(bound_root(&state), Some(ROOT), "kept for verification");
    let lanes = format!("{:?}", state.sync.as_ref().unwrap().engine.scheduler());
    assert!(
        lanes.contains("LocalIntents"),
        "nothing would verify it: {lanes}"
    );

    verify_root_of(&host, ORG, ROOT);
    let later = sign_in(&host, &mut state, SHARED);
    assert_eq!(later["rootContainerId"], ROOT);
    assert_eq!(bound_root(&state), Some(ROOT));
    let incidents = list_security_incidents(&mut HostStoragePort::new(&host), 10).unwrap();
    let refused: Vec<_> = incidents
        .iter()
        .filter(|incident| incident.operation == "session.root.acknowledge")
        .collect();
    assert_eq!(refused.len(), 1);
    assert_eq!(refused[0].object_id.as_deref(), Some(SHARED));
}

#[test]
fn a_page_without_a_session_gets_no_root_when_the_user_founded_several() {
    let (host, _state) = setup_sync(false);
    pin_user(&host);
    let mut without_session = |organization_id: &str, root_id: &str| {
        verify_root_of(&host, organization_id, root_id);
        let row = remote_root_row(root_id, organization_id);
        upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
        ask_root(&host, "").local_root_container_id
    };
    assert_eq!(without_session(ORG, ROOT).as_deref(), Some(ROOT));
    assert_eq!(
        without_session(NEW_ORG, NEW_ROOT),
        None,
        "one may be shared"
    );
}

#[test]
fn a_replaced_organization_takes_its_root_with_it() {
    let (host, mut state) = setup_sync(true);
    pin_user(&host);
    enroll_test_device(&host, USER, &[0x42_u8; 32]);
    verify_root_of(&host, ORG, ROOT);
    state.sync.as_mut().unwrap().session_root_binding =
        Some((USER.to_owned(), ORG.to_owned(), ROOT.to_owned()));
    // The new organization was created, and its root signed, before the reset.
    verify_root_of(&host, NEW_ORG, NEW_ROOT);

    let _ = call_ok(
        &host,
        &mut state,
        "clearRemoteSyncState",
        &json!({
            "organizationId": ORG,
            "replacement": {
                "organizationId": NEW_ORG, "rootContainerId": NEW_ROOT, "userId": USER,
            },
            "nowIso": NOW,
        }),
    );
    assert_eq!(bound_root(&state), None);
    assert_eq!(ask_root(&host, ORG).root_container_id, None);
    assert_eq!(
        ask_root(&host, NEW_ORG).root_container_id.as_deref(),
        Some(NEW_ROOT)
    );
}
