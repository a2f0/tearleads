//! End-to-end Rust tests for stateful `tearleads.engine.v1.*` binary Protobuf
//! RPC dispatch over `WasmEngineState` and `NativeCallbackHost`.

use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    BlobThumbnailStatus, ClearSessionRequest, ClearSessionResponse, DeleteBlobThumbnailRequest,
    DeleteBlobThumbnailResponse, GetBlobThumbnailRequest, GetBlobThumbnailResponse,
    GetDatabaseCharacteristicsRequest, GetDatabaseCharacteristicsResponse, GetVersionRequest,
    GetVersionResponse, InstallBlobKeyRequest, InstallBlobKeyResponse,
    ListBlobsNeedingThumbnailsRequest, ListBlobsNeedingThumbnailsResponse,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, MigrateSchemaRequest,
    MigrateSchemaResponse, RecordBlobThumbnailRequest, RecordBlobThumbnailResponse,
};
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};

use crate::proto_dispatch::{
    dispatch_engine_proto_owned_with_state, dispatch_engine_proto_with_state,
};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;

/// Calls the engine through Protobuf, as the app does.
pub(crate) fn call_proto<
    Req: tearleads_proto::Message,
    Resp: tearleads_proto::Message + Default,
>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<Resp, Box<dyn std::error::Error>> {
    let resp = call_proto_raw(host, state, method, request)?;
    match &resp.result {
        Some(rpc_response::Result::Payload(bytes)) => Ok(Resp::decode(bytes.as_slice())?),
        Some(rpc_response::Result::Error(err)) => {
            Err(format!("unexpected RPC error ({}): {}", err.code, err.message).into())
        }
        None => Err("empty RPC response".into()),
    }
}

fn call_proto_raw<Req: tearleads_proto::Message>(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    method: &str,
    request: &Req,
) -> Result<RpcResponse, Box<dyn std::error::Error>> {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let bytes = dispatch_engine_proto_owned_with_state(host, state, envelope.encode_to_vec());
    Ok(RpcResponse::decode(bytes.as_slice())?)
}

pub(crate) struct ProtoHarness {
    pub(crate) host: NativeCallbackHost,
    pub(crate) state: WasmEngineState,
}

impl ProtoHarness {
    pub(crate) fn open() -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            host: NativeCallbackHost::open_memory()?,
            state: WasmEngineState::new(),
        })
    }

    pub(crate) fn open_migrated() -> Result<Self, Box<dyn std::error::Error>> {
        let mut h = Self::open()?;
        let _: MigrateSchemaResponse = h.call(
            "tearleads.engine.v1.EngineSystemService/MigrateSchema",
            &MigrateSchemaRequest {},
        )?;
        Ok(h)
    }

    fn call_raw<Req: tearleads_proto::Message>(
        &mut self,
        method: &str,
        request: &Req,
    ) -> Result<RpcResponse, Box<dyn std::error::Error>> {
        call_proto_raw(&self.host, &mut self.state, method, request)
    }

    pub(crate) fn call<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
        &mut self,
        method: &str,
        request: &Req,
    ) -> Result<Resp, Box<dyn std::error::Error>> {
        call_proto(&self.host, &mut self.state, method, request)
    }

    pub(crate) fn expect_err<Req: tearleads_proto::Message>(
        &mut self,
        method: &str,
        request: &Req,
        expected: ErrorCode,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let _ = self.expect_err_message(method, request, expected)?;
        Ok(())
    }

    pub(crate) fn expect_err_message<Req: tearleads_proto::Message>(
        &mut self,
        method: &str,
        request: &Req,
        expected: ErrorCode,
    ) -> Result<String, Box<dyn std::error::Error>> {
        let resp = self.call_raw(method, request)?;
        match &resp.result {
            Some(rpc_response::Result::Error(err)) => {
                assert_eq!(err.code, i32::from(expected));
                Ok(err.message.clone())
            }
            other => Err(format!("expected error {expected:?}, got {other:?}").into()),
        }
    }

    pub(crate) fn slice_rev(
        &mut self,
        name: &str,
    ) -> Result<Option<u64>, Box<dyn std::error::Error>> {
        let revs: ListSliceRevisionsResponse = self.call(
            "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
            &ListSliceRevisionsRequest {},
        )?;
        Ok(revs
            .revisions
            .iter()
            .find(|entry| entry.slice == name)
            .map(|entry| entry.revision))
    }
}

#[test]
fn proto_system_and_slice_services_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open()?;

    let version: GetVersionResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/GetVersion",
        &GetVersionRequest {},
    )?;
    assert_eq!(version.version, tearleads_core::CORE_VERSION);
    assert!(version.schema_version >= 1);
    assert!(version.table_count >= 70);
    assert!(version.registered_kinds.iter().any(|k| k == "note"));

    let migrated: MigrateSchemaResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;
    assert_eq!(migrated.schema_version, version.schema_version);
    assert_eq!(migrated.table_count, version.table_count);

    let slices: ListSliceRevisionsResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    assert_eq!(
        slices.revisions.len(),
        tearleads_viewmodels::slice::SliceId::ALL.len()
    );
    assert!(slices.revisions.iter().all(|entry| entry.revision == 1));

    let chars: GetDatabaseCharacteristicsResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/GetDatabaseCharacteristics",
        &GetDatabaseCharacteristicsRequest {},
    )?;
    assert_eq!(chars.table_count as usize, chars.tables.len());
    assert!(chars.table_count >= 50);

    let install_method = "tearleads.engine.v1.EngineSystemService/InstallBlobKey";
    let installed: InstallBlobKeyResponse = h.call(
        install_method,
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    assert!(installed.installed);
    assert!(!h.state.local_seeding_enabled());

    // Escalation from false -> true and short keys both fail closed.
    h.expect_err(
        install_method,
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: true,
        },
        ErrorCode::InvalidArgument,
    )?;
    h.expect_err(
        install_method,
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 16],
            blob_namespace: "proto-test-ns".to_owned(),
            allow_local_seeding: false,
        },
        ErrorCode::InvalidArgument,
    )?;

    let cleared: ClearSessionResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &ClearSessionRequest {},
    )?;
    assert!(cleared.cleared);
    assert_eq!(h.slice_rev("explorer")?, Some(2));
    assert!(!h.state.local_seeding_enabled());
    Ok(())
}

#[test]
fn proto_thumbnails_and_dispatch_errors() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let record_method = "tearleads.engine.v1.EngineThumbnailService/RecordBlobThumbnail";

    // Ready without mimeType fails validation.
    h.expect_err(
        record_method,
        &RecordBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
            status: BlobThumbnailStatus::Ready.into(),
            mime_type: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    // Record ready thumbnail and confirm Explorer + DocumentSession slices bump.
    let recorded: RecordBlobThumbnailResponse = h.call(
        record_method,
        &RecordBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
            status: BlobThumbnailStatus::Ready.into(),
            mime_type: Some("image/webp".to_owned()),
        },
    )?;
    assert_eq!(recorded.status, i32::from(BlobThumbnailStatus::Ready));
    assert_eq!(recorded.mime_type.as_deref(), Some("image/webp"));
    assert_eq!(h.slice_rev("explorer")?, Some(2));
    assert_eq!(h.slice_rev("document-session")?, Some(2));

    let fetched: GetBlobThumbnailResponse = h.call(
        "tearleads.engine.v1.EngineThumbnailService/GetBlobThumbnail",
        &GetBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
        },
    )?;
    let entry = fetched.thumbnail.ok_or("expected recorded thumbnail")?;
    assert_eq!(entry.storage_key, "thumb-1");
    assert_eq!(entry.mime_type.as_deref(), Some("image/webp"));

    let list_method = "tearleads.engine.v1.EngineThumbnailService/ListBlobsNeedingThumbnails";
    let candidates: ListBlobsNeedingThumbnailsResponse = h.call(
        list_method,
        &ListBlobsNeedingThumbnailsRequest {
            after: None,
            limit: Some(50),
        },
    )?;
    assert_eq!(candidates.total_count, 0);
    h.expect_err(
        list_method,
        &ListBlobsNeedingThumbnailsRequest {
            after: None,
            limit: Some(0),
        },
        ErrorCode::InvalidArgument,
    )?;

    let deleted: DeleteBlobThumbnailResponse = h.call(
        "tearleads.engine.v1.EngineThumbnailService/DeleteBlobThumbnail",
        &DeleteBlobThumbnailRequest {
            storage_key: "thumb-1".to_owned(),
        },
    )?;
    assert!(deleted.deleted);
    assert_eq!(h.slice_rev("explorer")?, Some(3));
    assert_eq!(h.slice_rev("document-session")?, Some(3));

    // Unknown method returns UNIMPLEMENTED; corrupt outer envelope returns DECODE_ERROR.
    h.expect_err(
        "tearleads.engine.v1.EngineSystemService/DoesNotExist",
        &GetVersionRequest {},
        ErrorCode::Unimplemented,
    )?;
    let resp_bytes = dispatch_engine_proto_with_state(&h.host, &mut h.state, &[0xff_u8; 12]);
    let resp = RpcResponse::decode(resp_bytes.as_slice())?;
    match &resp.result {
        Some(rpc_response::Result::Error(err)) => {
            assert_eq!(err.code, i32::from(ErrorCode::DecodeError));
        }
        other => return Err(format!("expected DecodeError, got {other:?}").into()),
    }
    Ok(())
}
