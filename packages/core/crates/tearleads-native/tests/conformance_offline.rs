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
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1 as core_pb;

pub(crate) fn save_doc_req(
    local_id: &str,
    document_id: Option<&str>,
    container_id: &str,
    org_id: Option<&str>,
    seed: &str,
    text: &str,
) -> pb::SaveDocumentRequest {
    let mut req = pb::SaveDocumentRequest::default();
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
    let _: pb::MigrateSchemaResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    );
    let _: pb::InstallBlobKeyResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &pb::InstallBlobKeyRequest {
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

    let ping: core_pb::PingResponse = call_stateless(
        "tearleads.core.v1.CoreService/Ping",
        &core_pb::PingRequest {
            message: "black-box-abi-v6".to_owned(),
        },
    );
    assert_eq!(ping.message, "black-box-abi-v6");

    let keypair: core_pb::MlDsa87KeygenResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Keygen",
        &core_pb::MlDsa87KeygenRequest {
            seed: vec![0xA5_u8; 32],
        },
    );
    assert!(!keypair.public_key.is_empty() && !keypair.secret_key.is_empty());

    let signed: core_pb::MlDsa87SignResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Sign",
        &core_pb::MlDsa87SignRequest {
            message: b"conformance-message".to_vec(),
            secret_key: keypair.secret_key.clone(),
            randomness: Vec::new(),
            context: b"tearleads-conformance".to_vec(),
            deterministic: true,
        },
    );
    let verified: core_pb::MlDsa87VerifyResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Verify",
        &core_pb::MlDsa87VerifyRequest {
            signature: signed.signature.clone(),
            message: b"conformance-message".to_vec(),
            public_key: keypair.public_key.clone(),
            context: b"tearleads-conformance".to_vec(),
        },
    );
    assert!(verified.valid);

    let tampered: core_pb::MlDsa87VerifyResponse = call_stateless(
        "tearleads.core.v1.PqcService/MlDsa87Verify",
        &core_pb::MlDsa87VerifyRequest {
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
        Some(core_pb::rpc_response::Result::Error(err))
            if err.code == i32::from(core_pb::ErrorCode::Unimplemented)
    ));

    let (rc, malformed_bytes) = dispatch_stateless_raw(&[0xFF, 0xFF, 0xFF, 0xFF]);
    assert_eq!(rc, STATUS_OK);
    let decoded =
        core_pb::RpcResponse::decode(malformed_bytes.as_slice()).expect("decode error RpcResponse");
    assert!(matches!(
        &decoded.result,
        Some(core_pb::rpc_response::Result::Error(err))
            if err.code == i32::from(core_pb::ErrorCode::DecodeError)
    ));
}

fn apply_edit(engine: &NativeEngineHandle, edit: pb::document_session_edit::Edit) -> String {
    let req = pb::ApplyDocumentSessionEditRequest {
        local_id: "doc-conf-1".to_owned(),
        operation: Some(
            pb::apply_document_session_edit_request::Operation::EditOperation(
                pb::ApplySessionEditOperation {
                    edit: Some(pb::DocumentSessionEdit { edit: Some(edit) }),
                    commit_mode: i32::from(pb::DocumentSessionCommitMode::Immediate),
                    user_id: None,
                },
            ),
        ),
        encryption: None,
    };
    let resp: pb::ApplyDocumentSessionEditResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &req,
    );
    resp.snapshot.as_ref().expect("edit snapshot").text.clone()
}

fn verify_editing_session_and_slices(engine: &NativeEngineHandle) {
    let mut open_req = pb::OpenDocumentSessionRequest::default();
    "doc-conf-1".clone_into(&mut open_req.local_id);
    "conformance-peer-seed".clone_into(&mut open_req.runtime_peer_seed);
    open_req.container_id = Some("ctr-conf-1".to_owned());
    open_req.organization_id = Some("org-conf-1".to_owned());
    open_req.effective_access_level = Some("write".to_owned());
    let opened: pb::OpenDocumentSessionResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    );
    assert_eq!(
        opened.snapshot.as_ref().expect("open snapshot").text,
        "Conformance Note\n\nInitial body."
    );

    let after_splice = apply_edit(
        engine,
        pb::document_session_edit::Edit::SpliceText(pb::SpliceTextSessionEdit {
            pos: 18,
            delete_len: 7,
            insert: "Updated".to_owned(),
            encoding: i32::from(pb::TextSpliceEncoding::Unicode),
        }),
    );
    assert_eq!(after_splice, "Conformance Note\n\nUpdated body.");

    let after_set = apply_edit(
        engine,
        pb::document_session_edit::Edit::SetText(pb::SetTextSessionEdit {
            text: "Conformance Note\n\nSession final.".to_owned(),
        }),
    );
    assert_eq!(after_set, "Conformance Note\n\nSession final.");

    let closed: pb::CloseDocumentSessionResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentSessionService/CloseDocumentSession",
        &pb::CloseDocumentSessionRequest {
            local_id: "doc-conf-1".to_owned(),
            discard_unsaved: false,
        },
    );
    assert!(closed.closed);

    let revisions: pb::ListSliceRevisionsResponse = engine.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    );
    assert!(revisions.revisions.iter().any(|r| r.slice == "explorer"));

    let explorer: pb::GetSliceSnapshotResponse = engine.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(pb::get_slice_snapshot_request::Params::Explorer(
                pb::ExplorerSliceParams {
                    organization_id: Some("org-conf-1".to_owned()),
                    container_id: Some("ctr-conf-1".to_owned()),
                    search_query: None,
                    limit: Some(25),
                },
            )),
        },
    );
    match &explorer.state {
        Some(pb::get_slice_snapshot_response::State::Explorer(state)) => {
            assert!(state.containers.iter().any(|c| c.id == "ctr-conf-1"));
            assert!(state.documents.iter().any(|d| d.local_id == "doc-conf-1"));
        }
        other => panic!("expected Explorer slice state, got {other:?}"),
    }
}

fn verify_vfs_and_error_codes(engine: &NativeEngineHandle) {
    let root_stat: pb::VfsStatResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsStat",
        &pb::VfsStatRequest {
            path: "/".to_owned(),
        },
    );
    let root_attr = root_stat.attr.expect("root attr");
    assert_eq!(root_attr.inode, 1);
    assert_eq!(root_attr.kind, i32::from(pb::VfsEntryKind::Directory));

    let root_dir: pb::VfsReadDirResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsReadDir",
        &pb::VfsReadDirRequest {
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

    let file_bytes: pb::VfsReadFileResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsReadFile",
        &pb::VfsReadFileRequest {
            path: "/Workspace/Conformance Note.md".to_owned(),
            encryption: None,
        },
    );
    assert_eq!(
        std::str::from_utf8(&file_bytes.data).expect("UTF-8 note"),
        "Conformance Note\n\nSession final."
    );

    let updated: pb::VfsUpdateNoteResponse = engine.call(
        "tearleads.engine.v1.EngineVfsService/VfsUpdateNote",
        &pb::VfsUpdateNoteRequest {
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
        &pb::VfsStatRequest {
            path: "/Workspace/Missing.md".to_owned(),
        },
    );
    assert_eq!(not_found.code, i32::from(core_pb::ErrorCode::NotFound));

    let bad_arg = engine.call_err(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &pb::UpsertContainerRequest {
            id: String::new(),
            organization_id: "org-conf-1".to_owned(),
            ..Default::default()
        },
    );
    assert_eq!(bad_arg.code, i32::from(core_pb::ErrorCode::InvalidArgument));

    let unknown = engine.call_rpc(
        "tearleads.engine.v1.EngineSystemService/NoSuchRpc",
        Vec::new(),
    );
    assert!(matches!(
        &unknown.result,
        Some(core_pb::rpc_response::Result::Error(err))
            if err.code == i32::from(core_pb::ErrorCode::Unimplemented)
    ));

    for billing_method in [
        "tearleads.engine.billing.v1.EngineBillingService/ResolveBillingView",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow",
        "tearleads.engine.billing.v1.EngineBillingService/RemoteRootBillingAdmin",
    ] {
        let resp = engine.call_rpc(billing_method, Vec::new());
        #[cfg(not(feature = "billing"))]
        let expected_code = i32::from(core_pb::ErrorCode::Unimplemented);
        #[cfg(feature = "billing")]
        let expected_code = i32::from(core_pb::ErrorCode::InvalidArgument);
        assert!(
            matches!(
                &resp.result,
                Some(core_pb::rpc_response::Result::Error(err)) if err.code == expected_code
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
    let ver: pb::GetVersionResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/GetVersion",
        &pb::GetVersionRequest {},
    );
    assert!(ver.table_count >= 70);
    bootstrap_engine(&engine, [0x33_u8; 32], "conformance-ns");

    let escalated = engine.call_err(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &pb::InstallBlobKeyRequest {
            blob_key: vec![0x44_u8; 32],
            blob_namespace: "conformance-ns".to_owned(),
            allow_local_seeding: true,
        },
    );
    assert_eq!(
        escalated.code,
        i32::from(core_pb::ErrorCode::InvalidArgument)
    );

    let ctr: pb::UpsertContainerResponse = engine.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &pb::UpsertContainerRequest {
            id: "ctr-conf-1".to_owned(),
            organization_id: "org-conf-1".to_owned(),
            display_name: Some("Workspace".to_owned()),
            effective_access_level: Some("write".to_owned()),
            ..Default::default()
        },
    );
    assert_eq!(ctr.id, "ctr-conf-1");

    let saved: pb::SaveDocumentResponse = engine.call(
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

    let final_doc: pb::ReadDocumentResponse = engine.call(
        "tearleads.engine.v1.EngineDocumentService/ReadDocument",
        &pb::ReadDocumentRequest {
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

#[test]
fn persistent_write_guard_and_streaming_backup_restore_round_trip() {
    backup::run_persistent_write_guard_and_streaming_backup_restore_round_trip();
}
