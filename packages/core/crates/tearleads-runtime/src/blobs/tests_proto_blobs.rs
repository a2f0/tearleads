//! End-to-end Rust tests for stateful `EngineBlobService` binary Protobuf RPCs.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoSort, BlobInfoSortDirection,
    BlobInfoSortKey, ClearSessionRequest, ClearSessionResponse, DeleteBlobRequest,
    DeleteBlobResponse, InstallBlobKeyRequest, InstallBlobKeyResponse, ListBlobInfoRequest,
    ListBlobInfoResponse, ReadBlobRequest, ReadBlobResponse, WriteBlobRequest, WriteBlobResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::tests_proto_dispatch::ProtoHarness;

const WRITE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/WriteBlob";
const READ_BLOB: &str = "tearleads.engine.v1.EngineBlobService/ReadBlob";
const DELETE_BLOB: &str = "tearleads.engine.v1.EngineBlobService/DeleteBlob";
const LIST_BLOB_INFO: &str = "tearleads.engine.v1.EngineBlobService/ListBlobInfo";

#[test]
fn proto_blob_io_round_trip() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;

    h.expect_err(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "blob-a".to_owned(),
            data: b"secret-bytes".to_vec(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;

    let override_enc = Some(BlobEncryptionOverride {
        blob_key: vec![0x77_u8; 32],
        blob_namespace: "proto-blobs-ns".to_owned(),
    });
    let payload = b"\x00binary\xffpayload\x01".to_vec();
    let written: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "blob-a".to_owned(),
            data: payload.clone(),
            encryption: override_enc.clone(),
        },
    )?;
    assert_eq!(written.storage_key, "blob-a");
    assert_eq!(written.byte_length, payload.len() as u64);

    let read_back: ReadBlobResponse = h.call(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc.clone(),
        },
    )?;
    assert_eq!(read_back.data, Some(payload));

    let deleted: DeleteBlobResponse = h.call(
        DELETE_BLOB,
        &DeleteBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc.clone(),
        },
    )?;
    assert!(deleted.deleted);

    let missing: ReadBlobResponse = h.call(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "blob-a".to_owned(),
            encryption: override_enc,
        },
    )?;
    assert_eq!(missing.data, None);
    Ok(())
}

#[test]
fn proto_list_blob_info_sorting() -> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = h.host.db.borrow_mut().exec(&SqlQuery {
        sql: "INSERT INTO document_pending_attachments \
              (local_id, slot_id, content_sha256, mime_type, byte_length, storage_key, name, created_at) \
              VALUES ('doc-1', 'slot-1', 'abc123', 'image/png', 1024, 'blob-local-abc123', 'photo.png', '2026-12-15T10:00:00.000Z'), \
                     ('doc-2', 'slot-2', 'def456', 'application/pdf', 4096, 'blob-local-def456', 'photo-report.pdf', '2026-12-15T11:00:00.000Z')"
            .to_owned(),
        bindings: Vec::new(),
    })?;

    let cases = [
        (
            Some("photo"),
            BlobInfoSortKey::ByteLength,
            BlobInfoSortDirection::Asc,
            ["blob-local-abc123", "blob-local-def456"],
        ),
        (
            Some("photo"),
            BlobInfoSortKey::ByteLength,
            BlobInfoSortDirection::Desc,
            ["blob-local-def456", "blob-local-abc123"],
        ),
        (
            None,
            BlobInfoSortKey::MimeType,
            BlobInfoSortDirection::Asc,
            ["blob-local-def456", "blob-local-abc123"],
        ),
        (
            None,
            BlobInfoSortKey::MimeType,
            BlobInfoSortDirection::Desc,
            ["blob-local-abc123", "blob-local-def456"],
        ),
    ];
    let mut first_size_asc = None;
    for (idx, (query, key, direction, expected)) in cases.into_iter().enumerate() {
        let resp: ListBlobInfoResponse = h.call(
            LIST_BLOB_INFO,
            &ListBlobInfoRequest {
                query: query.map(str::to_owned),
                limit: Some(10),
                offset: Some(0),
                sort: Some(BlobInfoSort {
                    key: key.into(),
                    direction: direction.into(),
                }),
            },
        )?;
        assert_eq!(resp.total_count, 2);
        let actual: Vec<&str> = resp.rows.iter().map(|r| r.storage_key.as_str()).collect();
        assert_eq!(actual, expected);
        if idx == 0 {
            first_size_asc = Some(resp);
        }
    }

    let first_page = first_size_asc.ok_or("missing first page")?;
    let row = first_page.rows.first().ok_or("expected first row")?;
    assert_eq!(row.byte_length, 1024);
    assert_eq!(row.reference_count, 1);
    let first_ref = row.references.first().ok_or("expected one reference")?;
    assert_eq!(
        first_ref.attachment_kind,
        i32::from(BlobInfoAttachmentKind::Pending)
    );
    assert_eq!(first_ref.local_id, "doc-1");
    Ok(())
}

#[test]
fn proto_installed_blob_key_takes_precedence_and_clears_on_session_reset()
-> Result<(), Box<dyn std::error::Error>> {
    let mut h = ProtoHarness::open_migrated()?;

    let installed: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x33_u8; 32],
            blob_namespace: "session-ns".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    assert!(installed.installed);

    let payload = b"installed-session-secret".to_vec();
    let _: WriteBlobResponse = h.call(
        WRITE_BLOB,
        &WriteBlobRequest {
            storage_key: "session-blob".to_owned(),
            data: payload.clone(),
            encryption: None,
        },
    )?;

    // Installed key wins even when a conflicting override is supplied.
    let read_back: ReadBlobResponse = h.call(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "session-blob".to_owned(),
            encryption: Some(BlobEncryptionOverride {
                blob_key: vec![0x99_u8; 32],
                blob_namespace: "other-ns".to_owned(),
            }),
        },
    )?;
    assert_eq!(read_back.data, Some(payload));

    // After ClearSession, stateless ReadBlob without override fails closed.
    let _: ClearSessionResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &ClearSessionRequest {},
    )?;
    h.expect_err(
        READ_BLOB,
        &ReadBlobRequest {
            storage_key: "session-blob".to_owned(),
            encryption: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}

fn seed_provenance_access_rows(
    storage: &mut impl tearleads_client::ports::StoragePort,
) -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_client::repos::container_attribution::{
        VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
        record_container_verified_attribution,
    };
    use tearleads_client::repos::document_attribution::{
        AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
        TransparencyProofCoords, record_document_verified_attribution,
    };

    record_container_verified_attribution(
        storage,
        &[
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Container,
                object_id: "ctr-1".to_owned(),
                event_hash: "c1".repeat(32),
                organization_id: "org-1".to_owned(),
                epoch: 1,
                manifest_hash: Some("cm-1".to_owned()),
                previous_manifest_hash: None,
                event_id: "ev-c1".to_owned(),
                event_type: "container.create".to_owned(),
                signer_user_id: "alice".to_owned(),
                signer_device_id: "root".to_owned(),
                signer_key_fingerprint: "fp-root".to_owned(),
                signed_at: "2026-04-10T00:00:00Z".to_owned(),
                detail_json: "{}".to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
            VerifiedAccessEventAttributionRecord {
                object_kind: VerifiedAccessObjectKind::Document,
                object_id: "doc-srv-1".to_owned(),
                event_hash: "d1".repeat(32),
                organization_id: "org-1".to_owned(),
                epoch: 1,
                manifest_hash: Some("dm-1".to_owned()),
                previous_manifest_hash: None,
                event_id: "ev-d1".to_owned(),
                event_type: "document.link".to_owned(),
                signer_user_id: "alice".to_owned(),
                signer_device_id: "dev-alice".to_owned(),
                signer_key_fingerprint: "fp-alice".to_owned(),
                signed_at: "2026-04-10T00:10:00Z".to_owned(),
                detail_json: r#"{"containerId":"ctr-1"}"#.to_owned(),
                transparency: TransparencyProofCoords::default(),
            },
        ],
    )?;
    let _ = record_document_verified_attribution(
        storage,
        "container-metadata",
        "ctr-1",
        &[IncomingAttributionUpdate {
            update_id: "meta-u1".to_owned(),
            writer_user_id: "alice".to_owned(),
            writer_device_id: "dev-alice".to_owned(),
            writer_key_fingerprint: "fp-alice".to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-10T00:05:00Z".to_owned(),
            server_created_at: "2026-04-10T00:05:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan::plain("99".to_owned(), 0, 3)],
        }],
    )?;
    Ok(())
}

fn seed_provenance_roundtrip_rows(h: &ProtoHarness) -> Result<(), Box<dyn std::error::Error>> {
    use tearleads_client::ports::{SqlQuery, StoragePort as _};
    use tearleads_client::repos::blob_attribution::{
        BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
        record_blob_verified_attribution,
    };
    use tearleads_client::repos::document_attribution::TransparencyProofCoords;

    let mut storage = crate::host_bridge::HostStoragePort::new(&h.host);
    let _ = storage.exec(&SqlQuery {
        sql: r#"INSERT INTO "documents" (
             app_kind, local_id, document_id, effective_access_level, snapshot_end_version, updated_at
           ) VALUES ('documents', 'doc-local-1', 'doc-srv-1', 'write', '', '2026-04-10T00:00:00Z')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = storage.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_attachment_blob_projection" (
             local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256, updated_at
           ) VALUES ('doc-local-1', 'slot-1', 'blob-srv-1', 'blob-blob-srv-1', 'image/png', 512, 'sha1', '2026-04-10T00:00:00Z')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    record_blob_verified_attribution(
        &mut storage,
        &[BlobVerifiedAttributionRecord {
            blob_id: "blob-srv-1".to_owned(),
            event_hash: "b1".repeat(32),
            document_id: "doc-srv-1".to_owned(),
            local_id: Some("doc-local-1".to_owned()),
            slot_id: "slot-1".to_owned(),
            binding_id: "bind-1".to_owned(),
            previous_binding_id: None,
            event_type: BlobAttributionEventType::Bind,
            binder_user_id: "alice".to_owned(),
            binder_device_id: "dev-alice".to_owned(),
            binder_key_fingerprint: "fp-alice".to_owned(),
            binder_signed_at: "2026-04-10T01:00:00Z".to_owned(),
            uploader: Some(VerifiedBlobUploader {
                user_id: "bob".to_owned(),
                device_id: "dev-bob".to_owned(),
                key_fingerprint: "fp-bob".to_owned(),
                signed_at: "2026-04-10T00:55:00Z".to_owned(),
                write_header_hash: Some("wh-1".to_owned()),
            }),
            document_manifest_hash: "dm-1".to_owned(),
            transparency: TransparencyProofCoords::default(),
        }],
    )?;
    seed_provenance_access_rows(&mut storage)
}

#[test]
fn proto_blob_container_and_document_provenance_rpcs_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    use tearleads_proto::engine::v1::{
        ListBlobAttributionRequest, ListBlobAttributionResponse, ListContainerAttributionRequest,
        ListContainerAttributionResponse, ListDocumentAttributionRequest,
        ListDocumentAttributionResponse,
    };

    let mut h = ProtoHarness::open_migrated()?;
    seed_provenance_roundtrip_rows(&h)?;

    let info: ListBlobInfoResponse = h.call(LIST_BLOB_INFO, &ListBlobInfoRequest::default())?;
    assert_eq!(info.rows.len(), 1);
    assert_eq!(info.rows[0].uploader_user_id.as_deref(), Some("bob"));
    assert_eq!(info.rows[0].attribution_events.len(), 1);
    assert_eq!(
        info.rows[0].references[0].binder_user_id.as_deref(),
        Some("alice")
    );
    assert_eq!(
        info.rows[0].references[0].uploader_user_id.as_deref(),
        Some("bob")
    );

    let blob_attr: ListBlobAttributionResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/ListBlobAttribution",
        &ListBlobAttributionRequest {
            blob_id: Some("blob-srv-1".to_owned()),
            document_id: None,
            local_id: None,
        },
    )?;
    assert_eq!(blob_attr.events.len(), 1);
    assert_eq!(blob_attr.events[0].binding_id, "bind-1");

    // Combined blobId + documentId/localId filters must intersect all predicates.
    let blob_attr_match: ListBlobAttributionResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/ListBlobAttribution",
        &ListBlobAttributionRequest {
            blob_id: Some("blob-srv-1".to_owned()),
            document_id: Some("doc-srv-1".to_owned()),
            local_id: Some("doc-local-1".to_owned()),
        },
    )?;
    assert_eq!(blob_attr_match.events.len(), 1);
    let blob_attr_other_doc: ListBlobAttributionResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/ListBlobAttribution",
        &ListBlobAttributionRequest {
            blob_id: Some("blob-srv-1".to_owned()),
            document_id: Some("doc-other".to_owned()),
            local_id: None,
        },
    )?;
    assert_eq!(blob_attr_other_doc.events.len(), 0);
    let blob_attr_other_local: ListBlobAttributionResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/ListBlobAttribution",
        &ListBlobAttributionRequest {
            blob_id: Some("blob-srv-1".to_owned()),
            document_id: None,
            local_id: Some("doc-local-other".to_owned()),
        },
    )?;
    assert_eq!(blob_attr_other_local.events.len(), 0);

    let ctr_attr: ListContainerAttributionResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/ListContainerAttribution",
        &ListContainerAttributionRequest {
            container_id: "ctr-1".to_owned(),
        },
    )?;
    assert_eq!(ctr_attr.access_events.len(), 1);
    assert_eq!(ctr_attr.access_events[0].event_type, "container.create");
    assert_eq!(ctr_attr.metadata_spans.len(), 1);
    assert_eq!(ctr_attr.metadata_contributors.len(), 1);

    let doc_attr: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: "doc-local-1".to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(doc_attr.link_events.len(), 1);
    assert_eq!(doc_attr.link_events[0].event_type, "document.link");
    assert_eq!(doc_attr.attachment_events.len(), 1);
    assert_eq!(doc_attr.attachment_events[0].binder_user_id, "alice");
    Ok(())
}
