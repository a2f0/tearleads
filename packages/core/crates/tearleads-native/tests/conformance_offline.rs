//! Offline black-box C ABI v6 + Protobuf conformance suite.
//!
//! Runs in BOTH default (commercial) and `--no-default-features` (OSS) builds,
//! exercising `docs/developer/core-host-runtime-contract.md` using ONLY C ABI
//! exports and generated `tearleads-proto` messages.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    unused_crate_dependencies
)]

#[path = "conformance-helpers/backup.rs"]
mod backup;
#[path = "conformance-helpers/abi.rs"]
mod conformance_abi;

use conformance_abi::{
    EXPECTED_ABI_VERSION, NativeEngineHandle, STATUS_ERROR, STATUS_OK, abi_version, call_stateless,
    core_version, dispatch_stateless_raw, dispatch_stateless_rpc,
};
use tearleads_native::tearleads_native_engine_close;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    CloseDocumentSessionRequest, CloseDocumentSessionResponse, DocumentSessionCommitMode,
    DocumentSessionEdit, ExplorerSliceParams, GetSliceSnapshotRequest, GetSliceSnapshotResponse,
    GetVersionRequest, GetVersionResponse, InstallBlobKeyRequest, InstallBlobKeyResponse,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, MigrateSchemaRequest,
    MigrateSchemaResponse, OpenDocumentSessionRequest, OpenDocumentSessionResponse,
    ReadDocumentRequest, ReadDocumentResponse, SaveDocumentRequest, SaveDocumentResponse,
    SetTextSessionEdit, SpliceTextSessionEdit, TextSpliceEncoding, UpsertContainerRequest,
    UpsertContainerResponse, VfsEntryKind, VfsReadDirRequest, VfsReadDirResponse,
    VfsReadFileRequest, VfsReadFileResponse, VfsStatRequest, VfsStatResponse, VfsUpdateNoteRequest,
    VfsUpdateNoteResponse, apply_document_session_edit_request, document_session_edit,
    get_slice_snapshot_request, get_slice_snapshot_response,
};
use tearleads_proto::v1::{
    ErrorCode, MlDsa87KeygenRequest, MlDsa87KeygenResponse, MlDsa87SignRequest,
    MlDsa87SignResponse, MlDsa87VerifyRequest, MlDsa87VerifyResponse, PingRequest, PingResponse,
    RpcResponse, rpc_response,
};

pub(crate) fn save_doc_req(
    local_id: &str,
    document_id: Option<&str>,
    container_id: &str,
    org_id: Option<&str>,
    seed: &str,
    text: &str,
) -> SaveDocumentRequest {
    let mut req = SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.document_id = document_id.map(str::to_owned);
    req.container_id = Some(container_id.to_owned());
    req.organization_id = org_id.map(str::to_owned);
    req.effective_access_level = Some("write".to_owned());
    seed.clone_into(&mut req.runtime_peer_seed);
    req.text = Some(text.to_owned());
    req
}

pub(crate) fn bootstrap_engine(engine: &NativeEngineHandle, blob_key: [u8; 32], ns: &str) {
    let _: MigrateSchemaResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    );
    let _: InstallBlobKeyResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: blob_key.to_vec(),
            blob_namespace: ns.to_owned(),
            allow_local_seeding: false,
        },
    );
}

#[test]
fn abi_version_stateless_pqc_and_error_envelopes() {
    assert_eq!(abi_version(), EXPECTED_ABI_VERSION);
    assert!(!core_version().is_empty(), "core version must be non-empty");

    let ping: PingResponse = call_stateless(
        "tearleads.core.v1.CoreService/Ping",
        &PingRequest {
            message: "black-box-abi-v6".to_owned(),
        },
    );
    assert_eq!(ping.message, "black-box-abi-v6");

    let keypair: MlDsa87KeygenResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Keygen",
        &MlDsa87KeygenRequest {
            seed: vec![0xA5_u8; 32],
        },
    );
    assert!(!keypair.public_key.is_empty() && !keypair.secret_key.is_empty());

    let signed: MlDsa87SignResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Sign",
        &MlDsa87SignRequest {
            message: b"conformance-message".to_vec(),
            secret_key: keypair.secret_key.clone(),
            randomness: Vec::new(),
            context: b"tearleads-conformance".to_vec(),
            deterministic: true,
        },
    );
    let verified: MlDsa87VerifyResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Verify",
        &MlDsa87VerifyRequest {
            signature: signed.signature.clone(),
            message: b"conformance-message".to_vec(),
            public_key: keypair.public_key.clone(),
            context: b"tearleads-conformance".to_vec(),
        },
    );
    assert!(verified.valid);

    let tampered: MlDsa87VerifyResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Verify",
        &MlDsa87VerifyRequest {
            signature: signed.signature,
            message: b"tampered-message".to_vec(),
            public_key: keypair.public_key.clone(),
            context: b"tearleads-conformance".to_vec(),
        },
    );
    assert!(!tampered.valid);

    let unknown = dispatch_stateless_rpc("tearleads.core.v1.CoreService/DoesNotExist", Vec::new());
    assert!(matches!(
        &unknown.result,
        Some(rpc_response::Result::Error(err)) if err.code == i32::from(ErrorCode::Unimplemented)
    ));

    let (rc, malformed_bytes) = dispatch_stateless_raw(&[0xFF, 0xFF, 0xFF, 0xFF]);
    assert_eq!(rc, STATUS_OK);
    let decoded =
        RpcResponse::decode(malformed_bytes.as_slice()).expect("decode error RpcResponse");
    assert!(matches!(
        &decoded.result,
        Some(rpc_response::Result::Error(err)) if err.code == i32::from(ErrorCode::DecodeError)
    ));
}

fn apply_edit(engine: &NativeEngineHandle, edit: document_session_edit::Edit) -> String {
    let req = ApplyDocumentSessionEditRequest {
        local_id: "doc-conf-1".to_owned(),
        operation: Some(
            apply_document_session_edit_request::Operation::EditOperation(
                ApplySessionEditOperation {
                    edit: Some(DocumentSessionEdit { edit: Some(edit) }),
                    commit_mode: i32::from(DocumentSessionCommitMode::Immediate),
                    user_id: None,
                },
            ),
        ),
        encryption: None,
    };
    let resp: ApplyDocumentSessionEditResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &req,
    );
    resp.snapshot.as_ref().expect("edit snapshot").text.clone()
}

fn verify_editing_session_and_slices(engine: &NativeEngineHandle) {
    let mut open_req = OpenDocumentSessionRequest::default();
    "doc-conf-1".clone_into(&mut open_req.local_id);
    "conformance-peer-seed".clone_into(&mut open_req.runtime_peer_seed);
    open_req.container_id = Some("ctr-conf-1".to_owned());
    open_req.organization_id = Some("org-conf-1".to_owned());
    open_req.effective_access_level = Some("write".to_owned());
    let opened: OpenDocumentSessionResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    );
    assert_eq!(
        opened.snapshot.as_ref().expect("open snapshot").text,
        "Conformance Note\n\nInitial body."
    );

    let after_splice = apply_edit(
        engine,
        document_session_edit::Edit::SpliceText(SpliceTextSessionEdit {
            pos: 18,
            delete_len: 7,
            insert: "Updated".to_owned(),
            encoding: i32::from(TextSpliceEncoding::Unicode),
        }),
    );
    assert_eq!(after_splice, "Conformance Note\n\nUpdated body.");

    let after_set = apply_edit(
        engine,
        document_session_edit::Edit::SetText(SetTextSessionEdit {
            text: "Conformance Note\n\nSession final.".to_owned(),
        }),
    );
    assert_eq!(after_set, "Conformance Note\n\nSession final.");

    let closed: CloseDocumentSessionResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/CloseDocumentSession",
        &CloseDocumentSessionRequest {
            local_id: "doc-conf-1".to_owned(),
            discard_unsaved: false,
        },
    );
    assert!(closed.closed);

    let revisions: ListSliceRevisionsResponse = engine.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    );
    assert!(revisions.revisions.iter().any(|r| r.slice == "explorer"));

    let explorer: GetSliceSnapshotResponse = engine.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Explorer(
                ExplorerSliceParams {
                    organization_id: Some("org-conf-1".to_owned()),
                    container_id: Some("ctr-conf-1".to_owned()),
                    search_query: None,
                    limit: Some(25),
                },
            )),
        },
    );
    match &explorer.state {
        Some(get_slice_snapshot_response::State::Explorer(state)) => {
            assert!(state.containers.iter().any(|c| c.id == "ctr-conf-1"));
            assert!(state.documents.iter().any(|d| d.local_id == "doc-conf-1"));
        }
        other => panic!("expected Explorer slice state, got {other:?}"),
    }
}

fn verify_vfs_and_error_codes(engine: &NativeEngineHandle) {
    let root_stat: VfsStatResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsStat",
        &VfsStatRequest {
            path: "/".to_owned(),
        },
    );
    let root_attr = root_stat.attr.expect("root attr");
    assert_eq!(root_attr.inode, 1);
    assert_eq!(root_attr.kind, i32::from(VfsEntryKind::Directory));

    let root_dir: VfsReadDirResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsReadDir",
        &VfsReadDirRequest {
            path: "/".to_owned(),
        },
    );
    assert_eq!(
        root_dir
            .entries
            .iter()
            .map(|e| e.name.as_str())
            .collect::<Vec<_>>(),
        vec!["Workspace"]
    );

    let file_bytes: VfsReadFileResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsReadFile",
        &VfsReadFileRequest {
            path: "/Workspace/Conformance Note.md".to_owned(),
            encryption: None,
        },
    );
    assert_eq!(
        std::str::from_utf8(&file_bytes.data).expect("UTF-8 note"),
        "Conformance Note\n\nSession final."
    );

    let updated: VfsUpdateNoteResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsUpdateNote",
        &VfsUpdateNoteRequest {
            folder_path: "/Workspace".to_owned(),
            file_name: "Conformance Note.md".to_owned(),
            content_utf8: "Conformance Note\n\nEdited via VFS.".to_owned(),
            runtime_peer_seed: Some("conformance-vfs-seed".to_owned()),
            user_id: None,
            peer_id: None,
            now_iso: Some("2026-12-17T12:00:00.000Z".to_owned()),
        },
    );
    assert_eq!(updated.local_id, "doc-conf-1");
    assert!(updated.queued_update_id.is_some());

    let not_found = engine.call_err(
        "tearleads.engine.v1.EngineVfsService/VfsStat",
        &VfsStatRequest {
            path: "/Workspace/Missing.md".to_owned(),
        },
    );
    assert_eq!(not_found.code, i32::from(ErrorCode::NotFound));

    let bad_arg = engine.call_err(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: String::new(),
            organization_id: "org-conf-1".to_owned(),
            ..Default::default()
        },
    );
    assert_eq!(bad_arg.code, i32::from(ErrorCode::InvalidArgument));

    let unknown = engine.call_rpc(
        "tearleads.engine.v1.EngineSystemService/NoSuchRpc",
        Vec::new(),
    );
    assert!(matches!(
        &unknown.result,
        Some(rpc_response::Result::Error(err)) if err.code == i32::from(ErrorCode::Unimplemented)
    ));

    for billing_method in [
        "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteRootBillingAdmin",
    ] {
        let resp = engine.call_rpc(billing_method, Vec::new());
        #[cfg(not(feature = "billing"))]
        let expected_code = i32::from(ErrorCode::Unimplemented);
        #[cfg(feature = "billing")]
        let expected_code = i32::from(ErrorCode::InvalidArgument);
        assert!(
            matches!(
                &resp.result,
                Some(rpc_response::Result::Error(err)) if err.code == expected_code
            ),
            "unexpected error code for {billing_method}: {:?}",
            resp.result
        );
    }
}

#[test]
#[allow(unsafe_code)]
fn stateful_lifecycle_crud_sessions_slices_vfs_and_errors() {
    let engine = NativeEngineHandle::open_memory();
    let ver: GetVersionResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/GetVersion",
        &GetVersionRequest {},
    );
    assert!(ver.table_count >= 70);
    bootstrap_engine(&engine, [0x33_u8; 32], "conformance-ns");

    let escalated = engine.call_err(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x44_u8; 32],
            blob_namespace: "conformance-ns".to_owned(),
            allow_local_seeding: true,
        },
    );
    assert_eq!(escalated.code, i32::from(ErrorCode::InvalidArgument));

    let ctr: UpsertContainerResponse = engine.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-conf-1".to_owned(),
            organization_id: "org-conf-1".to_owned(),
            display_name: Some("Workspace".to_owned()),
            effective_access_level: Some("write".to_owned()),
            ..Default::default()
        },
    );
    assert_eq!(ctr.id, "ctr-conf-1");

    let saved: SaveDocumentResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save_doc_req(
            "doc-conf-1",
            Some("srv-doc-conf-1"),
            "ctr-conf-1",
            Some("org-conf-1"),
            "conformance-peer-seed",
            "Conformance Note\n\nInitial body.",
        ),
    );
    assert_eq!(saved.local_id, "doc-conf-1");

    verify_editing_session_and_slices(&engine);
    verify_vfs_and_error_codes(&engine);

    let final_doc: ReadDocumentResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &ReadDocumentRequest {
            local_id: "doc-conf-1".to_owned(),
        },
    );
    assert_eq!(final_doc.text, "Conformance Note\n\nEdited via VFS.");

    let raw_handle = engine.raw_handle();
    assert_eq!(engine.close(), STATUS_OK);
    // SAFETY: `tearleads_native_engine_close` rejects already-closed handle values cleanly.
    assert_eq!(
        unsafe { tearleads_native_engine_close(raw_handle) },
        STATUS_ERROR
    );
}
