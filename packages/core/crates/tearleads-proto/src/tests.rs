use std::collections::HashMap;

use prost::Message as _;
use zeroize::{Zeroize as _, ZeroizeOnDrop};

use super::client::v1 as client_v1;
use super::engine::v1::{
    self as engine_v1, DocumentRawFieldValue, DocumentSessionSnapshot, EngineSliceServiceHandler,
    ExportBackupRequest, GetSliceSnapshotRequest, GetSliceSnapshotResponse,
    ListSliceRevisionsRequest, ListSliceRevisionsResponse, ReadBlobResponse, SendWebSocketEffect,
    SliceRevisionEntry, SyncCallerUnwrapKeys, SyncHttpHeader, dispatch_engine_slice_service,
    document_raw_field_value, send_web_socket_effect,
};
use super::v1::{self as core_v1, CreateSeedPhraseResponse, RpcRequest, RpcResponse};

struct CountingSliceHandler {
    calls: u64,
}

impl EngineSliceServiceHandler for CountingSliceHandler {
    type Error = String;

    fn list_slice_revisions(
        &mut self,
        _request: ListSliceRevisionsRequest,
    ) -> Result<ListSliceRevisionsResponse, Self::Error> {
        self.calls += 1;
        Ok(ListSliceRevisionsResponse {
            revisions: vec![SliceRevisionEntry {
                slice: "runtime".to_owned(),
                revision: self.calls,
            }],
        })
    }

    fn get_slice_snapshot(
        &mut self,
        _request: GetSliceSnapshotRequest,
    ) -> Result<GetSliceSnapshotResponse, Self::Error> {
        self.calls += 1;
        Ok(GetSliceSnapshotResponse {
            slice: "runtime".to_owned(),
            revision: self.calls,
            state: None,
        })
    }
}

#[test]
fn engine_service_codegen_dispatches_mutably() -> Result<(), Box<dyn std::error::Error>> {
    let mut handler = CountingSliceHandler { calls: 0 };
    let req = ListSliceRevisionsRequest {}.encode_to_vec();

    let first_bytes = dispatch_engine_slice_service(
        &mut handler,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &req,
        |err| err.to_string(),
    )
    .ok_or("expected first dispatch match")??;
    let second_bytes = dispatch_engine_slice_service(
        &mut handler,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &req,
        |err| err.to_string(),
    )
    .ok_or("expected second dispatch match")??;

    let first = ListSliceRevisionsResponse::decode(first_bytes.as_slice())?;
    let second = ListSliceRevisionsResponse::decode(second_bytes.as_slice())?;
    assert_eq!(first.revisions.len(), 1);
    assert_eq!(first.revisions.first().map(|r| r.revision), Some(1));
    assert_eq!(second.revisions.first().map(|r| r.revision), Some(2));
    assert_eq!(handler.calls, 2);

    let unknown = dispatch_engine_slice_service(
        &mut handler,
        "tearleads.engine.v1.EngineSliceService/Unknown",
        &req,
        |err| err.to_string(),
    );
    assert!(unknown.is_none());

    let invalid_wire = [
        0xff_u8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
    ];
    let decode_err = dispatch_engine_slice_service(
        &mut handler,
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &invalid_wire,
        |err| err.to_string(),
    );
    assert!(matches!(decode_err, Some(Err(_))));
    Ok(())
}

fn assert_zeroize_on_drop<T: zeroize::Zeroize + ZeroizeOnDrop>() {}

#[test]
fn proto_zeroize_option_generates_zeroize_on_drop_for_core_and_client_messages() {
    assert_zeroize_on_drop::<core_v1::RpcRequest>();
    assert_zeroize_on_drop::<core_v1::RpcResponse>();
    assert_zeroize_on_drop::<core_v1::Sha256Request>();
    assert_zeroize_on_drop::<core_v1::Sha256StreamUpdateRequest>();
    assert_zeroize_on_drop::<core_v1::Sha256StreamUpdateResponse>();
    assert_zeroize_on_drop::<core_v1::Sha256StreamFinalizeRequest>();
    assert_zeroize_on_drop::<core_v1::HmacSha256Request>();
    assert_zeroize_on_drop::<core_v1::HmacSha256Response>();
    assert_zeroize_on_drop::<core_v1::HkdfSha256Request>();
    assert_zeroize_on_drop::<core_v1::HkdfSha256Response>();
    assert_zeroize_on_drop::<core_v1::MlDsa87KeygenRequest>();
    assert_zeroize_on_drop::<core_v1::MlDsa87KeygenResponse>();
    assert_zeroize_on_drop::<core_v1::MlDsa87SignRequest>();
    assert_zeroize_on_drop::<core_v1::MlKem1024KeygenRequest>();
    assert_zeroize_on_drop::<core_v1::MlKem1024KeygenResponse>();
    assert_zeroize_on_drop::<core_v1::MlKem1024EncapsulateRequest>();
    assert_zeroize_on_drop::<core_v1::MlKem1024EncapsulateResponse>();
    assert_zeroize_on_drop::<core_v1::MlKem1024DecapsulateRequest>();
    assert_zeroize_on_drop::<core_v1::MlKem1024DecapsulateResponse>();
    assert_zeroize_on_drop::<core_v1::AesGcmSealRequest>();
    assert_zeroize_on_drop::<core_v1::AesGcmOpenRequest>();
    assert_zeroize_on_drop::<core_v1::AesGcmOpenResponse>();
    assert_zeroize_on_drop::<core_v1::DekRecipient>();
    assert_zeroize_on_drop::<core_v1::WrapDekRequest>();
    assert_zeroize_on_drop::<core_v1::UnwrapDekRequest>();
    assert_zeroize_on_drop::<core_v1::UnwrapDekResponse>();
    assert_zeroize_on_drop::<core_v1::WrapContentKeyRequest>();
    assert_zeroize_on_drop::<core_v1::UnwrapContentKeyRequest>();
    assert_zeroize_on_drop::<core_v1::UnwrapContentKeyResponse>();
    assert_zeroize_on_drop::<core_v1::CreateSeedPhraseRequest>();
    assert_zeroize_on_drop::<core_v1::CreateSeedPhraseResponse>();
    assert_zeroize_on_drop::<core_v1::NormalizeSeedPhraseRequest>();
    assert_zeroize_on_drop::<core_v1::NormalizeSeedPhraseResponse>();
    assert_zeroize_on_drop::<core_v1::ValidateSeedPhraseRequest>();
    assert_zeroize_on_drop::<core_v1::DeriveIdentityKeyPairsRequest>();
    assert_zeroize_on_drop::<core_v1::DeriveIdentityKeyPairsResponse>();
    assert_zeroize_on_drop::<core_v1::IdentityKeyPairs>();
    assert_zeroize_on_drop::<core_v1::DevicePairingTokenValue>();
    assert_zeroize_on_drop::<core_v1::ParseDevicePairingTokenRequest>();
    assert_zeroize_on_drop::<core_v1::FormatDevicePairingTokenResponse>();
    assert_zeroize_on_drop::<core_v1::DevicePairingApprovalTagRequest>();
    assert_zeroize_on_drop::<core_v1::SignRootIdentityPopRequest>();
    assert_zeroize_on_drop::<core_v1::SignTransparencyCheckpointRequest>();

    assert_zeroize_on_drop::<client_v1::DerivePurgeReplacementIdRequest>();
    assert_zeroize_on_drop::<client_v1::DerivePurgeReplacementIdsBatchRequest>();
}

#[test]
fn proto_zeroize_option_generates_zeroize_on_drop_for_engine_messages() {
    assert_zeroize_on_drop::<engine_v1::InstallBlobKeyRequest>();
    assert_zeroize_on_drop::<engine_v1::BlobEncryptionOverride>();
    assert_zeroize_on_drop::<engine_v1::WriteBlobRequest>();
    assert_zeroize_on_drop::<engine_v1::ReadBlobResponse>();
    assert_zeroize_on_drop::<engine_v1::ExportBackupRequest>();
    assert_zeroize_on_drop::<engine_v1::ExportBackupResponse>();
    assert_zeroize_on_drop::<engine_v1::InspectBackupRequest>();
    assert_zeroize_on_drop::<engine_v1::RestoreBackupRequest>();
    assert_zeroize_on_drop::<engine_v1::BeginBackupExportRequest>();
    assert_zeroize_on_drop::<engine_v1::ReadBackupExportChunkResponse>();
    assert_zeroize_on_drop::<engine_v1::BeginBackupRestoreRequest>();
    assert_zeroize_on_drop::<engine_v1::AppendBackupRestoreChunkRequest>();
    assert_zeroize_on_drop::<engine_v1::FinishBackupRestoreRequest>();
    assert_zeroize_on_drop::<engine_v1::VfsReadFileResponse>();
    assert_zeroize_on_drop::<engine_v1::VfsUpdateNoteRequest>();
    assert_zeroize_on_drop::<engine_v1::BootstrapLocalRootContainerRequest>();
    assert_zeroize_on_drop::<engine_v1::SetContainerPrimaryDocumentRequest>();
    assert_zeroize_on_drop::<engine_v1::CreateChildContainerRequest>();
    assert_zeroize_on_drop::<engine_v1::EnsureSystemContainerRequest>();
    assert_zeroize_on_drop::<engine_v1::RenameContainerRequest>();
    assert_zeroize_on_drop::<engine_v1::SetContainerIconRequest>();
    assert_zeroize_on_drop::<engine_v1::SyncHttpHeader>();
    assert_zeroize_on_drop::<engine_v1::SendHttpEffect>();
    assert_zeroize_on_drop::<engine_v1::ConnectWebSocketEffect>();
    assert_zeroize_on_drop::<engine_v1::SendWebSocketEffect>();
    assert_zeroize_on_drop::<engine_v1::RemoteWorkflowResult>();
    assert_zeroize_on_drop::<engine_v1::SaveDocumentRequest>();
    assert_zeroize_on_drop::<engine_v1::ReadDocumentResponse>();
    assert_zeroize_on_drop::<engine_v1::NullableStringValue>();
    assert_zeroize_on_drop::<engine_v1::DocumentRawFieldValue>();
    assert_zeroize_on_drop::<engine_v1::DocumentRowInput>();
    assert_zeroize_on_drop::<engine_v1::DocumentRowData>();
    assert_zeroize_on_drop::<engine_v1::DocumentHistoryItem>();
    assert_zeroize_on_drop::<engine_v1::DocumentSummary>();
    assert_zeroize_on_drop::<engine_v1::RestoreDocumentRowInput>();
    assert_zeroize_on_drop::<engine_v1::RestoreDocumentPayload>();
    assert_zeroize_on_drop::<engine_v1::RestoreDocumentContentRequest>();
    assert_zeroize_on_drop::<engine_v1::TextBlameRange>();
    assert_zeroize_on_drop::<engine_v1::OpenDocumentSessionRequest>();
    assert_zeroize_on_drop::<engine_v1::DocumentSessionSnapshot>();
    assert_zeroize_on_drop::<engine_v1::DocumentHistoryView>();
    assert_zeroize_on_drop::<engine_v1::SetTextSessionEdit>();
    assert_zeroize_on_drop::<engine_v1::SpliceTextSessionEdit>();
    assert_zeroize_on_drop::<engine_v1::SetFieldSessionEdit>();
    assert_zeroize_on_drop::<engine_v1::UpsertRowSessionEdit>();
    assert_zeroize_on_drop::<engine_v1::InspectDocumentHistoryRequest>();
    assert_zeroize_on_drop::<engine_v1::AuthoredPrincipalMutation>();
    assert_zeroize_on_drop::<engine_v1::SearchDocumentsRequest>();
    assert_zeroize_on_drop::<engine_v1::ExplorerSliceParams>();
    assert_zeroize_on_drop::<engine_v1::ContainerSearchItem>();
    assert_zeroize_on_drop::<engine_v1::CalendarItem>();
    assert_zeroize_on_drop::<engine_v1::CalendarSourceSummary>();
    assert_zeroize_on_drop::<engine_v1::ContactSummary>();
    assert_zeroize_on_drop::<engine_v1::ContactIdentityCandidate>();
    assert_zeroize_on_drop::<engine_v1::PendingLeaver>();
    assert_zeroize_on_drop::<engine_v1::PendingHeldPlace>();
    assert_zeroize_on_drop::<engine_v1::PendingWriteItem>();
    assert_zeroize_on_drop::<engine_v1::PendingContentDownloadItem>();
    assert_zeroize_on_drop::<engine_v1::PendingAttachmentDownloadItem>();
    assert_zeroize_on_drop::<engine_v1::CompletedDocumentDownloadItem>();
    assert_zeroize_on_drop::<engine_v1::CompletedContainerDownloadItem>();
    assert_zeroize_on_drop::<engine_v1::CompletedAttachmentDownloadItem>();
    assert_zeroize_on_drop::<engine_v1::SyncLoginWsTicket>();
    assert_zeroize_on_drop::<engine_v1::SyncSetSessionRequest>();
    assert_zeroize_on_drop::<engine_v1::SyncAuthorCredentials>();
    assert_zeroize_on_drop::<engine_v1::SyncCallerUnwrapKeys>();
    assert_zeroize_on_drop::<engine_v1::SyncInstallCredentialsRequest>();
    assert_zeroize_on_drop::<engine_v1::SyncDeliverHttpResponseRequest>();
    assert_zeroize_on_drop::<engine_v1::SyncOnWsFrameRequest>();
    assert_zeroize_on_drop::<engine_v1::RemoteContainerMutationRequest>();
    assert_zeroize_on_drop::<engine_v1::RemoteDeviceActor>();
    assert_zeroize_on_drop::<engine_v1::RemoteTwoFactorInput>();
    assert_zeroize_on_drop::<engine_v1::RemoteAuthWorkflowRequest>();
    assert_zeroize_on_drop::<engine_v1::RemoteGroupCommit>();
    assert_zeroize_on_drop::<engine_v1::RemoteOrgWorkflowRequest>();
    assert_zeroize_on_drop::<engine_v1::RemoteRootAdminRequest>();
    assert_zeroize_on_drop::<engine_v1::TakeRemoteWorkflowResultRequest>();
    assert_zeroize_on_drop::<engine_v1::TakeRemoteWorkflowResultResponse>();
    assert_zeroize_on_drop::<engine_v1::SeedLocalContinuityRequest>();
    assert_zeroize_on_drop::<engine_v1::SeedLocalSyncRefusalsRequest>();
    assert_zeroize_on_drop::<engine_v1::SeedVerifyLocalRequest>();
    assert_zeroize_on_drop::<engine_v1::CreateIdentityResponse>();
    assert_zeroize_on_drop::<engine_v1::DeriveIdentityRequest>();
    assert_zeroize_on_drop::<engine_v1::DeriveIdentityResponse>();
    assert_zeroize_on_drop::<engine_v1::CheckIdentityRequest>();
    assert_zeroize_on_drop::<engine_v1::CheckIdentityResponse>();
    #[cfg(feature = "billing")]
    {
        assert_zeroize_on_drop::<super::engine::billing::v1::RemoteBillingWorkflowRequest>();
        assert_zeroize_on_drop::<super::engine::billing::v1::RemoteRootBillingAdminRequest>();
    }
}

#[test]
fn generated_zeroize_clears_scalars_optionals_and_maps() {
    let mut rpc_req = RpcRequest {
        method: "tearleads.core.v1.HashService/Sha256".to_owned(),
        payload: vec![1, 2, 3, 4],
    };
    rpc_req.zeroize();
    assert_eq!(rpc_req.method, "tearleads.core.v1.HashService/Sha256");
    assert_eq!(rpc_req.payload, Vec::<u8>::new());

    let mut seed_resp = CreateSeedPhraseResponse {
        seed_phrase: "abandon ability able".to_owned(),
    };
    seed_resp.zeroize();
    assert_eq!(seed_resp.seed_phrase, "");

    let mut read_blob = ReadBlobResponse {
        storage_key: "blob/1".to_owned(),
        data: Some(vec![9, 8, 7]),
    };
    read_blob.zeroize();
    assert_eq!(read_blob.storage_key, "blob/1");
    assert_eq!(read_blob.data.as_deref(), Some(&[][..]));

    let mut export_req = ExportBackupRequest::default();
    export_req.password = Some("correct-horse".to_owned());
    export_req.zeroize();
    assert_eq!(export_req.password.as_deref(), Some(""));

    let mut snapshot = DocumentSessionSnapshot::default();
    snapshot.local_id = "doc-1".to_owned();
    snapshot.title = "Secret Title".to_owned();
    snapshot.text = "Secret Body".to_owned();
    snapshot.structured_fields = HashMap::from([("pin".to_owned(), "9999".to_owned())]);
    snapshot.zeroize();
    assert_eq!(snapshot.local_id, "doc-1");
    assert_eq!(snapshot.title, "");
    assert_eq!(snapshot.text, "");
    assert_eq!(
        snapshot.structured_fields.get("pin").map(String::as_str),
        Some("")
    );

    let mut unwrap_keys = SyncCallerUnwrapKeys {
        user_secret_keys_by_fingerprint: HashMap::from([("fp1".to_owned(), vec![0xaa; 32])]),
        group_secret_keys_by_epoch_id: HashMap::from([("ep1".to_owned(), vec![0xbb; 32])]),
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    };
    unwrap_keys.zeroize();
    assert_eq!(
        unwrap_keys
            .user_secret_keys_by_fingerprint
            .get("fp1")
            .map(Vec::as_slice),
        Some(&[][..])
    );
    assert_eq!(
        unwrap_keys
            .group_secret_keys_by_epoch_id
            .get("ep1")
            .map(Vec::as_slice),
        Some(&[][..])
    );
}

#[test]
fn generated_zeroize_clears_oneofs_and_headers() {
    let mut rpc_resp = RpcResponse {
        result: Some(core_v1::rpc_response::Result::Payload(vec![0xde, 0xad])),
    };
    rpc_resp.zeroize();
    assert_eq!(
        rpc_resp.result,
        Some(core_v1::rpc_response::Result::Payload(Vec::new()))
    );

    let mut ws_text = SendWebSocketEffect {
        frame: Some(send_web_socket_effect::Frame::Text(
            "secret-frame".to_owned(),
        )),
    };
    ws_text.zeroize();
    assert_eq!(
        ws_text.frame,
        Some(send_web_socket_effect::Frame::Text(String::new()))
    );

    let mut ws_bin = SendWebSocketEffect {
        frame: Some(send_web_socket_effect::Frame::Binary(vec![0xfe, 0xed])),
    };
    ws_bin.zeroize();
    assert_eq!(
        ws_bin.frame,
        Some(send_web_socket_effect::Frame::Binary(Vec::new()))
    );

    let mut raw_str = DocumentRawFieldValue {
        value: Some(document_raw_field_value::Value::StringValue(
            "private".to_owned(),
        )),
    };
    raw_str.zeroize();
    assert_eq!(
        raw_str.value,
        Some(document_raw_field_value::Value::StringValue(String::new()))
    );

    let mut raw_int = DocumentRawFieldValue {
        value: Some(document_raw_field_value::Value::IntValue(42)),
    };
    raw_int.zeroize();
    assert_eq!(
        raw_int.value,
        Some(document_raw_field_value::Value::IntValue(42))
    );

    let mut header = SyncHttpHeader {
        name: "Authorization".to_owned(),
        value: "Bearer top-secret".to_owned(),
    };
    header.zeroize();
    assert_eq!(header.name, "Authorization");
    assert_eq!(header.value, "");
}

#[test]
fn generated_zeroize_cascades_into_nested_zeroizable_messages() {
    let mut http_effect = engine_v1::SendHttpEffect {
        request_id: 7,
        method: 1,
        url: "https://api.example/sync".to_owned(),
        headers: vec![SyncHttpHeader {
            name: "Authorization".to_owned(),
            value: "Bearer live-secret".to_owned(),
        }],
        body: Some(vec![1, 2, 3]),
    };
    http_effect.zeroize();
    assert_eq!(http_effect.body.as_deref(), Some(&[][..]));
    assert_eq!(
        http_effect.headers.first().map(|h| h.name.as_str()),
        Some("Authorization")
    );
    assert_eq!(
        http_effect.headers.first().map(|h| h.value.as_str()),
        Some("")
    );

    let mut derived = core_v1::DeriveIdentityKeyPairsResponse {
        status: 1,
        seed_phrase: "abandon ability".to_owned(),
        key_pairs: Some(core_v1::IdentityKeyPairs {
            signing_public_key: vec![1, 2],
            signing_secret_key: vec![9, 9],
            encapsulation_public_key: vec![3, 4],
            encapsulation_secret_key: vec![8, 8],
        }),
    };
    derived.zeroize();
    assert_eq!(derived.seed_phrase, "");
    assert_eq!(
        derived
            .key_pairs
            .as_ref()
            .map(|kp| kp.signing_secret_key.as_slice()),
        Some(&[][..])
    );
    assert_eq!(
        derived
            .key_pairs
            .as_ref()
            .map(|kp| kp.encapsulation_secret_key.as_slice()),
        Some(&[][..])
    );
    assert_eq!(
        derived
            .key_pairs
            .as_ref()
            .map(|kp| kp.signing_public_key.as_slice()),
        Some(&[1_u8, 2][..])
    );

    let mut wrap_dek = core_v1::WrapDekRequest {
        dek: vec![0xaa; 32],
        recipients: vec![core_v1::DekRecipient {
            public_key: vec![0x11; 4],
            encapsulation_seed: vec![0xbb; 32],
        }],
    };
    wrap_dek.zeroize();
    assert_eq!(wrap_dek.dek, Vec::<u8>::new());
    assert_eq!(
        wrap_dek
            .recipients
            .first()
            .map(|r| r.encapsulation_seed.as_slice()),
        Some(&[][..])
    );
    assert_eq!(
        wrap_dek.recipients.first().map(|r| r.public_key.as_slice()),
        Some(&[0x11_u8; 4][..])
    );
}
