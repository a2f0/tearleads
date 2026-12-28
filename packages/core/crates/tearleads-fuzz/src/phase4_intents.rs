#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Bolero + libFuzzer harnesses for Phase 4 plain-intent org/group/sharing/
//! placement Protobuf decoders, v6 organization read-model wire JSON parsing,
//! purge-selection continuation parsing, and principal mutation journal auth.

use tearleads_client::repos::org_read_model::OrgReadModelMode;
use tearleads_client::repos::principal_policy::PrincipalMutationJournalRow;
use tearleads_engine::admin::org_read_model::parse_org_read_model_page;
use tearleads_engine::admin::policy_journal::{
    PrincipalMutationJournalScope, open_principal_mutation, principal_mutation_journal_record_id,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::purge_selection::PurgeSelection;
use tearleads_engine_wasm::{WasmEngineState, dispatch_engine_proto_with_state};
use tearleads_proto::Message as _;
use tearleads_proto::v1::RpcRequest;

use crate::rpc_dispatch::{NoopFuzzEngineHost, assert_valid_rpc_response};

const PHASE4_INTENT_METHODS: &[&str] = &[
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
    "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin",
    "tearleads.engine.v1.EngineDocumentService/RelinkDocument",
    "tearleads.engine.v1.EngineDocumentService/PurgeDocument",
    "tearleads.engine.v1.EngineContainerService/CreateContainer",
    "tearleads.engine.v1.EngineContainerService/MoveContainer",
    "tearleads.engine.v1.EngineContainerService/DeleteContainer",
    "tearleads.engine.v1.EngineContainerService/PurgeContainer",
    "tearleads.engine.v1.EngineContainerService/EmptyTrash",
];

pub(crate) fn check_phase4_plain_intent_proto(bytes: &[u8]) {
    let (selector, payload) = bytes
        .split_first()
        .map_or((0_u8, &[][..]), |(first, rest)| (*first, rest));
    let method = PHASE4_INTENT_METHODS[usize::from(selector) % PHASE4_INTENT_METHODS.len()];
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: payload.to_vec(),
    }
    .encode_to_vec();
    let mut state = WasmEngineState::new();
    let raw = dispatch_engine_proto_with_state(&NoopFuzzEngineHost, &mut state, &envelope);
    let _ = assert_valid_rpc_response(&raw);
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

    // Principal mutation journal rows with arbitrary body/signature must always
    // fail closed at authentication before trusting serialized request contents.
    let scope = PrincipalMutationJournalScope {
        identity_trust_domain: "https://api.tearleads.test".to_owned(),
        organization_id: "org-fuzz".to_owned(),
        user_id: "user-fuzz".to_owned(),
        signing_fingerprint: "0".repeat(64),
        device_signer: None,
    };
    let row = PrincipalMutationJournalRow {
        scope_id: "invalid-scope".to_owned(),
        organization_id: "org-fuzz".to_owned(),
        identity_bundle_format: 1,
        serialized_request: text.to_owned(),
        signature: text.to_owned(),
    };
    let _ = principal_mutation_journal_record_id(&row);
    let opened = open_principal_mutation(&scope, &row, &[0_u8; 32]);
    assert!(
        matches!(opened, Err(SyncError::Keying(_))),
        "unauthenticated journal row must fail closed with SyncError::Keying"
    );
}

#[test]
fn fuzz_phase4_org_read_model_and_purge_selection_parsers() {
    bolero::check!()
        .for_each(|bytes: &[u8]| check_phase4_org_read_model_and_purge_selection(bytes));
}
