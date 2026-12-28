#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for Phase 4 plain-intent org/group/sharing/
//! placement Protobuf decoders, v6 organization read-model wire JSON parsing,
//! purge-selection continuation parsing, and principal mutation journal auth.

use std::sync::LazyLock;

use tearleads_client::repos::org_read_model::OrgReadModelMode;
use tearleads_client::repos::principal_policy::PrincipalMutationJournalRow;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::admin::policy_journal::{
    PrincipalMutationJournalScope, open_principal_mutation, principal_mutation_journal_record_id,
    principal_mutation_journal_scope_id,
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

struct JournalFuzzFixture {
    public_key: Vec<u8>,
    scope: PrincipalMutationJournalScope,
    scope_id: String,
}

static JOURNAL_FIXTURE: LazyLock<JournalFuzzFixture> = LazyLock::new(|| {
    let (public_key, _secret_key) =
        ml_dsa87_keygen(&[0x42_u8; 32]).expect("deterministic ML-DSA-87 keygen");
    let signing_fingerprint = hex_lower(&sha256_bytes(&public_key));
    let scope = PrincipalMutationJournalScope {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        organization_id: "org-fuzz".to_owned(),
        user_id: "user-fuzz".to_owned(),
        signing_fingerprint,
        device_signer: None,
    };
    let scope_id = principal_mutation_journal_scope_id(&scope).expect("valid journal scope id");
    JournalFuzzFixture {
        public_key,
        scope,
        scope_id,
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

    // Populate matching organization, computed scope_id, matching ML-DSA-87
    // public key fingerprint, and canonical base64 signature bytes so
    // `open_principal_mutation` executes `ml_dsa87_verify` before rejecting
    // arbitrary bodies with `SignatureMismatch`.
    let fixture = &*JOURNAL_FIXTURE;
    let row = PrincipalMutationJournalRow {
        scope_id: fixture.scope_id.clone(),
        organization_id: fixture.scope.organization_id.clone(),
        identity_bundle_format: 1,
        serialized_request: text.to_owned(),
        signature: encode_canonical_base64(bytes),
    };
    let _ = principal_mutation_journal_record_id(&row);
    let opened = open_principal_mutation(&fixture.scope, &row, &fixture.public_key);
    assert!(
        matches!(
            opened,
            Err(SyncError::Keying(ref refusal))
                if refusal.kind
                    == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
        ),
        "forged journal row must fail ml_dsa87_verify with SignatureMismatch, got {opened:?}"
    );
}

#[test]
fn fuzz_phase4_org_read_model_and_purge_selection_parsers() {
    bolero::check!()
        .for_each(|bytes: &[u8]| check_phase4_org_read_model_and_purge_selection(bytes));
}
