#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for Phase 4 plain-intent org/group/sharing/
//! placement Protobuf decoders, v6 organization read-model wire JSON parsing,
//! purge-selection continuation parsing, and principal mutation journal auth.

use std::sync::LazyLock;

use serde_json::json;
use tearleads_client::ports::{PortError, RngPort};
use tearleads_client::repos::org_read_model::OrgReadModelMode;
use tearleads_client::repos::principal_policy::PrincipalMutationJournalRow;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, PrincipalMutationJournalScope, open_principal_mutation,
    principal_mutation_journal_record_id, seal_principal_mutation,
};
use tearleads_engine::sync::purge_selection::PurgeSelection;
use tearleads_engine::sync::{SyncError, hex_lower};
use tearleads_engine_wasm::{WasmEngineState, dispatch_engine_proto_with_state};
use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, rpc_response};

use crate::rpc_dispatch::{NoopFuzzEngineHost, assert_valid_rpc_response};

const PHASE4_INTENT_METHODS: &[(&str, &str)] = &[
    ("EngineRemoteWorkflowService", "RemoteOrgWorkflow"),
    ("EngineRemoteWorkflowService", "RemoteContainerMutation"),
    ("EngineRemoteWorkflowService", "RemoteAuthWorkflow"),
    ("EngineRemoteWorkflowService", "RemoteRootAdmin"),
    ("EngineDocumentService", "RelinkDocument"),
    ("EngineDocumentService", "PurgeDocument"),
    ("EngineContainerService", "CreateChildContainer"),
    ("EngineContainerService", "MoveContainer"),
    ("EngineContainerService", "DeleteContainer"),
    ("EngineContainerService", "PurgeContainer"),
    ("EngineContainerService", "EmptyTrash"),
];

struct FixedFuzzRng;

impl RngPort for FixedFuzzRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        dest.fill(0x5a);
        Ok(())
    }
}

struct JournalFuzzFixture {
    public_key: Vec<u8>,
    scope: PrincipalMutationJournalScope,
    valid_row: PrincipalMutationJournalRow,
    valid_sig_bytes: Vec<u8>,
}

static JOURNAL_FIXTURE: LazyLock<JournalFuzzFixture> = LazyLock::new(|| {
    let (public_key, secret_key) =
        ml_dsa87_keygen(&[0x42_u8; 32]).expect("deterministic ML-DSA-87 keygen");
    let signing_fingerprint = hex_lower(&sha256_bytes(&public_key));
    let scope = PrincipalMutationJournalScope {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        organization_id: "org-fuzz".to_owned(),
        user_id: "user-fuzz".to_owned(),
        signing_fingerprint: signing_fingerprint.clone(),
        device_signer: None,
    };
    let mutation = AuthoredPrincipalMutation::GroupDelete {
        group_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        request: json!({
            "organizationPolicy": {
                "state": {
                    "principalType": "organization",
                    "principalId": "org-fuzz",
                    "signerUserId": "user-fuzz",
                    "signerDeviceId": "root",
                    "signerUserKeyFingerprint": signing_fingerprint,
                }
            }
        }),
    };
    let valid_row = seal_principal_mutation(
        &mut FixedFuzzRng,
        &scope,
        &mutation,
        &public_key,
        &secret_key,
    )
    .expect("honest journal mutation must seal cleanly");
    let opened = open_principal_mutation(&scope, &valid_row, &public_key)
        .expect("honest sealed journal row must open cleanly");
    assert_eq!(opened, mutation);
    let valid_sig_bytes = decode_canonical_base64(&valid_row.signature)
        .expect("sealed ML-DSA-87 signature must be canonical base64");
    assert_eq!(valid_sig_bytes.len(), 4627);
    JournalFuzzFixture {
        public_key,
        scope,
        valid_row,
        valid_sig_bytes,
    }
});

pub(crate) fn check_phase4_plain_intent_proto(bytes: &[u8]) {
    let (selector, payload) = bytes
        .split_first()
        .map_or((0_u8, &[][..]), |(first, rest)| (*first, rest));
    let (service, rpc) = PHASE4_INTENT_METHODS[usize::from(selector) % PHASE4_INTENT_METHODS.len()];
    let method = format!("tearleads.engine.v1.{service}/{rpc}");
    let envelope = RpcRequest {
        method: method.clone(),
        payload: payload.to_vec(),
    }
    .encode_to_vec();
    let mut state = WasmEngineState::new();
    let raw = dispatch_engine_proto_with_state(&NoopFuzzEngineHost, &mut state, &envelope);
    let response = assert_valid_rpc_response(&raw);
    if let Some(rpc_response::Result::Error(ref err)) = response.result {
        assert_ne!(
            err.code,
            i32::from(ErrorCode::Unimplemented),
            "Phase 4 intent method {method} must be routed by the engine dispatcher"
        );
    }
}

#[test]
fn fuzz_phase4_plain_intent_org_share_and_placement_proto() {
    bolero::check!().for_each(|bytes: &[u8]| check_phase4_plain_intent_proto(bytes));
}

pub(crate) fn check_phase4_org_read_model_and_purge_selection(bytes: &[u8]) {
    let fixture = &*JOURNAL_FIXTURE;

    // 1. Flip a fuzz-chosen byte inside the real 4627-byte ML-DSA-87 signature
    // while keeping the exact signature length and valid body so `ml_dsa87_verify`
    // executes full cryptographic verification and rejects with `SignatureMismatch`.
    let mut tampered_sig = fixture.valid_sig_bytes.clone();
    let idx = usize::from(bytes.first().copied().unwrap_or(0))
        | (usize::from(bytes.get(1).copied().unwrap_or(0)) << 8);
    let delta = bytes.get(2).copied().unwrap_or(1).max(1);
    let sig_len = tampered_sig.len();
    tampered_sig[idx % sig_len] ^= delta;
    let sig_tampered_row = PrincipalMutationJournalRow {
        signature: encode_canonical_base64(&tampered_sig),
        ..fixture.valid_row.clone()
    };
    let _ = principal_mutation_journal_record_id(&sig_tampered_row);
    let sig_opened =
        open_principal_mutation(&fixture.scope, &sig_tampered_row, &fixture.public_key);
    assert!(
        matches!(
            sig_opened,
            Err(SyncError::Keying(ref refusal))
                if refusal.kind
                    == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
        ),
        "single-byte ML-DSA-87 signature tamper must fail with SignatureMismatch, got {sig_opened:?}"
    );

    let Ok(text) = core::str::from_utf8(bytes) else {
        return;
    };

    if let Ok(value) = serde_json::from_str::<serde_json::Value>(text)
        && let Ok(page) = parse_org_read_model_page(&value, "org-fuzz")
    {
        assert_eq!(page.organization_id, "org-fuzz");
        assert!(!(page.mode == OrgReadModelMode::Snapshot && page.has_more));
    }

    for keep_root in [false, true] {
        if let Ok(selection) = PurgeSelection::resume(text, "folder-root", keep_root) {
            assert_eq!(selection.keeps_root(), keep_root);
            let serialized = selection.continuation();
            let roundtripped = PurgeSelection::resume(&serialized, "folder-root", keep_root)
                .expect("serialized continuation must round-trip for identical root and mode");
            assert_eq!(roundtripped, selection);
            assert!(
                PurgeSelection::resume(&serialized, "folder-root", !keep_root).is_err(),
                "continuation must fail closed when keep_root flips"
            );
            assert!(
                PurgeSelection::resume(&serialized, "other-folder", keep_root).is_err(),
                "continuation must fail closed for a different root_id"
            );
        }
    }

    // 2. Replace the signed body with arbitrary UTF-8 while keeping the real
    // 4627-byte signature so body tampering also fails cryptographic verification.
    if text != fixture.valid_row.serialized_request {
        let body_tampered_row = PrincipalMutationJournalRow {
            serialized_request: text.to_owned(),
            ..fixture.valid_row.clone()
        };
        let body_opened =
            open_principal_mutation(&fixture.scope, &body_tampered_row, &fixture.public_key);
        assert!(
            matches!(
                body_opened,
                Err(SyncError::Keying(ref refusal))
                    if refusal.kind
                        == KeyingRefusalKind::Verification(
                            KeyingVerificationCode::SignatureMismatch
                        )
            ),
            "tampered journal body must fail ml_dsa87_verify with SignatureMismatch, got {body_opened:?}"
        );
    }
}

#[test]
fn fuzz_phase4_org_read_model_and_purge_selection_parsers() {
    bolero::check!()
        .for_each(|bytes: &[u8]| check_phase4_org_read_model_and_purge_selection(bytes));
}
