//! A false identity pinned in Eve's organization must not block Alice's changes
//! or shares for Bob in Alice's organization, and a checked identity link must
//! override Eve's observed pin globally.

use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::org_identity_pins::{
    get_effective_user_identity_pin, get_org_observed_identity_pin,
};

use super::invented_members::{EVES_ORG, false_bob};
use super::*;

impl Installs {
    fn import_bob_with(
        &mut self,
        org: Option<&str>,
        provenance: &str,
        expected_fp: &str,
        use_cached_pin: bool,
    ) -> Value {
        let prov = match provenance {
            "link" => tearleads_proto::engine::v1::IdentityPinProvenance::Link,
            "self" => tearleads_proto::engine::v1::IdentityPinProvenance::Self_,
            _ => tearleads_proto::engine::v1::IdentityPinProvenance::Observed,
        };
        let mut req = crate::test_host::org_import_user_req(org, BOB_ID, prov, use_cached_pin);
        req.expected_signing_key_fingerprint = Some(expected_fp.to_owned());
        let Groups { host, state, .. } = &mut self.device;
        let asked = crate::test_host::proto_status_to_test_json(
            &crate::test_host::remote_org_proto(host, state, &req),
        );
        self.serve(asked)
    }

    fn org_pin_fp(&self, org_id: &str) -> Option<String> {
        let storage = &mut HostStoragePort::new(&self.device.host);
        get_org_observed_identity_pin(storage, API, org_id, BOB_ID)
            .unwrap()
            .map(|pin| pin.signing_key_fingerprint)
    }

    fn global_pin(&self) -> Option<(String, IdentityPinProvenance)> {
        let storage = &mut HostStoragePort::new(&self.device.host);
        get_trusted_user_identity_pin(storage, API, BOB_ID)
            .unwrap()
            .map(|pin| (pin.signing_key_fingerprint, pin.provenance))
    }

    /// Reads Eve's organization and pins Eve's false Bob inside `EVES_ORG`.
    fn pin_false_bob_in_eves_org(&mut self) -> String {
        let fake = false_bob();
        let fake_fp = fake.signing_fp.clone();
        self.read_eves_organization();
        self.posing = Some(fake);
        let imported = self.import_bob_with(Some(EVES_ORG), "observed", &fake_fp, true);
        assert_eq!(imported["ok"], true, "{imported}");
        assert_eq!(imported["data"]["signingKeyFingerprint"], fake_fp);
        assert_eq!(self.org_pin_fp(EVES_ORG), Some(fake_fp.clone()));
        assert_eq!(self.global_pin(), None);
        self.posing = None;
        fake_fp
    }
}

/// Eve (admin of `EVES_ORG`) and a dishonest server pin a false Bob in `EVES_ORG`.
/// In the same live engine session AND after restart, Alice can still import Real Bob,
/// modify groups, and share folders with Real Bob in her own organization (`ORG_ID`).
#[test]
fn false_bob_pinned_in_eves_org_does_not_block_alices_org_changes_or_shares() {
    let mut installs = Installs::with_bob_in_the_group();
    let fake_fp = installs.pin_false_bob_in_eves_org();

    // Same live session: ORG_ID resolves Real Bob cleanly without being blocked by EVES_ORG.
    let imported = installs.import_bob();
    assert_eq!(imported["ok"], true, "{imported}");
    assert_eq!(
        imported["data"]["signingKeyFingerprint"],
        installs.bobs(),
        "{imported}"
    );
    assert_eq!(installs.org_pin_fp(EVES_ORG), Some(fake_fp.clone()));
    assert_eq!(installs.org_pin_fp(ORG_ID), Some(installs.bobs()));
    assert_eq!(installs.global_pin(), None);

    // Group mutation in ORG_ID succeeds with Real Bob.
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
    let refusal = json!({ "error": "done", "code": "forbidden" });
    let Groups { host, state, .. } = &mut installs.device;
    let _ = deliver_json(host, state, installs.sent, 403, &refusal);

    // Folder share in ORG_ID wraps to Real Bob's key, never Fake Bob's.
    let asked = installs.ask_to_share();
    let share = installs.serve(asked);
    let wraps = share["wraps"]
        .as_array()
        .unwrap_or_else(|| panic!("expected share wraps, got: {share}"));
    let to_bob = wraps.iter().find(|wrap| wrap["recipientId"] == BOB_ID);
    let wrapped_fp = &to_bob.unwrap()["recipientKeyFingerprint"];
    let real_bob_enc_fp = hex_lower(&sha256_bytes(&installs.bobs_keys.encap_key));
    assert_eq!(*wrapped_fp, real_bob_enc_fp);

    // Restart preserves isolated per-org pins and serves ORG_ID from cache without HTTP.
    let Groups { host, state, .. } = &mut installs.device;
    *state = start_app(host, USER_ID, true);
    let real_fp = installs.bobs();
    let cached = installs.ask_for_bob(Some(ORG_ID), &real_fp);
    assert_eq!(cached["activeHttpRequestIds"], json!([]), "{cached}");
    assert_eq!(cached["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        cached["lastWorkflowResult"]["data"]["signingKeyFingerprint"],
        real_fp
    );
    assert_eq!(installs.org_pin_fp(EVES_ORG), Some(fake_fp));
    assert_eq!(installs.org_pin_fp(ORG_ID), Some(real_fp));
    assert_eq!(installs.global_pin(), None);
}

/// After Eve's org has pinned Fake Bob, checking Real Bob's identity link MUST succeed
/// (never blocked by `EVES_ORG`'s observed pin), purge `EVES_ORG`'s observed pin, and
/// make `EVES_ORG` refuse Fake Bob from then on.
#[test]
fn checked_identity_link_overrides_false_org_pin_and_blocks_eves_org_impostor() {
    let mut installs = Installs::with_bob_in_the_group();
    let fake_fp = installs.pin_false_bob_in_eves_org();
    let real_fp = installs.bobs();

    // Verify Real Bob's checked identity link globally.
    let linked = installs.import_bob_with(None, "link", &real_fp, true);
    assert_eq!(linked["ok"], true, "{linked}");
    assert_eq!(linked["data"]["signingKeyFingerprint"], real_fp);
    assert_eq!(
        installs.global_pin(),
        Some((real_fp.clone(), IdentityPinProvenance::Link))
    );
    assert_eq!(
        installs.org_pin_fp(EVES_ORG),
        None,
        "link verification must purge superseded org-observed pin in EVES_ORG"
    );

    // Effective pin in EVES_ORG is now Real Bob's global Link pin, so Fake Bob is refused.
    {
        let storage = &mut HostStoragePort::new(&installs.device.host);
        let eff = get_effective_user_identity_pin(storage, API, Some(EVES_ORG), BOB_ID)
            .unwrap()
            .unwrap();
        assert_eq!(eff.signing_key_fingerprint, real_fp);
        assert_eq!(eff.provenance, IdentityPinProvenance::Link);
    }
    installs.posing = Some(false_bob());
    let refused = installs.import_bob_with(Some(EVES_ORG), "observed", &fake_fp, true);
    assert_eq!(refused["ok"], false, "{refused}");
    let err = refused["error"].as_str().unwrap_or_default();
    assert!(
        err.contains("does not match expected fingerprint") || err.contains("equivocation"),
        "{refused}"
    );

    // Alice's own organization still succeeds cleanly with Real Bob.
    installs.posing = None;
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
}

/// Within a single organization (`EVES_ORG`), an already-pinned observed identity still
/// refuses a silent key swap to a third key.
#[test]
fn same_org_observed_pin_still_refuses_silent_key_swap() {
    let mut installs = Installs::with_bob_in_the_group();
    let fake_fp = installs.pin_false_bob_in_eves_org();
    let third = gen_keys(0xe2);
    let third_fp = third.signing_fp.clone();

    installs.posing = Some(third);
    let refused = installs.import_bob_with(Some(EVES_ORG), "observed", &third_fp, false);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(installs.org_pin_fp(EVES_ORG), Some(fake_fp));
}

/// Even when an older version or restored backup left a false `observed` pin in the
/// global `trusted_user_identity_pins` table, verifying a real checked identity link
/// MUST replace it cleanly and unblock Alice's organization.
#[test]
fn checked_identity_link_replaces_legacy_global_observed_false_bob() {
    let mut installs = Installs::with_bob_in_the_group();
    let fake = false_bob();
    let fake_fp = fake.signing_fp.clone();
    let real_fp = installs.bobs();

    // Seed a legacy/restored global `observed` row for Fake Bob in trusted_user_identity_pins.
    {
        let storage = &mut HostStoragePort::new(&installs.device.host);
        let legacy_pin = TrustedUserIdentityPin {
            identity_trust_domain: API.to_owned(),
            user_id: BOB_ID.to_owned(),
            format_version: 1,
            signing_suite: "ML-DSA-87".to_owned(),
            signing_public_key: encode_canonical_base64(&fake.verify_key),
            signing_key_fingerprint: fake.signing_fp.clone(),
            encapsulation_suite: "ML-KEM-1024".to_owned(),
            encapsulation_public_key: encode_canonical_base64(&fake.encap_key),
            encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&fake.encap_key)),
            first_seen_at: "2026-04-07T00:01:00.000Z".to_owned(),
            provenance: IdentityPinProvenance::Observed,
        };
        upsert_trusted_user_identity_pin(storage, &legacy_pin).unwrap();
    }
    assert_eq!(
        installs.global_pin(),
        Some((fake_fp, IdentityPinProvenance::Observed))
    );

    // Checking Real Bob's identity link replaces the global `observed` row cleanly.
    let linked = installs.import_bob_with(None, "link", &real_fp, true);
    assert_eq!(linked["ok"], true, "{linked}");
    assert_eq!(linked["data"]["signingKeyFingerprint"], real_fp);
    assert_eq!(
        installs.global_pin(),
        Some((real_fp, IdentityPinProvenance::Link))
    );

    // Group mutation in Alice's org now succeeds cleanly with Real Bob.
    let commit = installs.change_group();
    assert_eq!(members(&commit, "groupPolicy"), [BOB_ID, USER_ID]);
}

/// Calling `EngineOrgService/SetIdentityAccountBinding` with `Link` provenance
/// must also evict superseded org-scoped observed signers from the live sync
/// executor, matching `importVerifiedUser`.
#[test]
fn set_identity_account_binding_link_evicts_live_executor_org_signer() {
    use tearleads_client::repos::org_identity_pins::upsert_org_observed_identity_pin;
    use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
    use tearleads_proto::Message as _;
    use tearleads_proto::engine::v1::{
        IdentityPinProvenance as ProtoPinProvenance, SetIdentityAccountBindingRequest,
    };
    use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

    const PEER_ID: &str = "55555555-5555-4555-8555-555555555555";
    let mut groups = Groups::new();
    let fake = false_bob();
    let fake_fp = fake.signing_fp.clone();
    let real = gen_keys(0x73);

    let obs_pin = TrustedUserIdentityPin {
        identity_trust_domain: API.to_owned(),
        user_id: PEER_ID.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&fake.verify_key),
        signing_key_fingerprint: fake_fp.clone(),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&fake.encap_key),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&fake.encap_key)),
        first_seen_at: "2026-04-07T00:01:00.000Z".to_owned(),
        provenance: IdentityPinProvenance::Observed,
    };
    upsert_org_observed_identity_pin(&mut HostStoragePort::new(&groups.host), EVES_ORG, &obs_pin)
        .unwrap();

    // Seed Fake Peer's root signer into the live executor's EVES_ORG scope.
    let exec = groups
        .state
        .sync
        .as_mut()
        .and_then(|s| s.executor.as_mut())
        .expect("live sync executor");
    exec.register_org_trusted_signer_key(
        EVES_ORG,
        WriterKeyIdentity {
            writer_user_id: PEER_ID.to_owned(),
            writer_device_id: "root".to_owned(),
            writer_key_fingerprint: fake_fp.clone(),
        },
        fake.verify_key,
    )
    .unwrap();
    assert!(
        exec.signers_for_org(Some(EVES_ORG))
            .iter()
            .any(|(id, _)| id.writer_user_id == PEER_ID && id.writer_key_fingerprint == fake_fp)
    );

    let req = SetIdentityAccountBindingRequest {
        identity_trust_domain: API.to_owned(),
        user_id: PEER_ID.to_owned(),
        signing_public_key: real.verify_key,
        encapsulation_public_key: real.encap_key,
        provenance: ProtoPinProvenance::Link.into(),
        first_seen_at: None,
    };
    let rpc = RpcRequest {
        method: "tearleads.engine.v1.EngineOrgService/SetIdentityAccountBinding".to_owned(),
        payload: req.encode_to_vec(),
    };
    let raw = crate::proto_dispatch::dispatch_engine_proto_with_state(
        &groups.host,
        &mut groups.state,
        &rpc.encode_to_vec(),
    );
    let resp = RpcResponse::decode(raw.as_slice()).unwrap();
    assert!(
        matches!(resp.result, Some(rpc_response::Result::Payload(_))),
        "expected SetIdentityAccountBinding success, got {resp:?}"
    );

    let exec = groups
        .state
        .sync
        .as_ref()
        .and_then(|s| s.executor.as_ref())
        .expect("live sync executor");
    assert!(
        !exec
            .signers_for_org(Some(EVES_ORG))
            .iter()
            .any(|(id, _)| id.writer_user_id == PEER_ID && id.writer_key_fingerprint == fake_fp),
        "SetIdentityAccountBinding(Link) must evict superseded org-observed signer from live executor"
    );
    assert_eq!(
        get_org_observed_identity_pin(
            &mut HostStoragePort::new(&groups.host),
            API,
            EVES_ORG,
            PEER_ID,
        )
        .unwrap(),
        None
    );
}
