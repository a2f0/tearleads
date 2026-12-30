//! `CopyDocument`: what a copy takes over, where it goes, and which files it
//! has to do without.

use std::collections::HashMap;

use tearleads_client::ports::{BulkCryptoPort as _, SqlQuery, StoragePort as _};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    CopyDocumentRequest, CopyDocumentResponse, DeleteBlobRequest, DeleteBlobResponse,
    DocumentAttachmentInput, DocumentRowInput, InstallBlobKeyRequest, InstallBlobKeyResponse,
    ListDocumentsRequest, ListDocumentsResponse, NullableStringValue, ReadDocumentRequest,
    ReadDocumentResponse, SaveDocumentRequest, SaveDocumentResponse, WriteBlobRequest,
    WriteBlobResponse, document_raw_field_value,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const PLAN: &[u8] = b"the plan";
const PHOTO: &[u8] = b"the photo";
/// A key that is not made from the file's content, as the demo data has them.
const PHOTO_KEY: &str = "blob-seed-photo";

fn sha(bytes: &[u8]) -> String {
    hex_lower(&PureRustBulkCrypto.sha256(bytes))
}

fn plan_key() -> String {
    format!("blob-local-{}", sha(PLAN))
}

fn install_key(h: &mut ProtoHarness) -> TestRes {
    let _: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x42_u8; 32],
            blob_namespace: "ns-copy".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    Ok(())
}

fn write_file(h: &mut ProtoHarness, storage_key: &str, bytes: &[u8]) -> TestRes {
    let _: WriteBlobResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/WriteBlob",
        &WriteBlobRequest {
            storage_key: storage_key.to_owned(),
            data: bytes.to_vec(),
            encryption: None,
        },
    )?;
    Ok(())
}

fn delete_file(h: &mut ProtoHarness, storage_key: &str) -> TestRes {
    let _: DeleteBlobResponse = h.call(
        "tearleads.engine.v1.EngineBlobService/DeleteBlob",
        &DeleteBlobRequest {
            storage_key: storage_key.to_owned(),
            encryption: None,
        },
    )?;
    Ok(())
}

fn attachment(slot: &str, name: &str, key: &str, bytes: &[u8]) -> TestRes<DocumentAttachmentInput> {
    Ok(DocumentAttachmentInput {
        slot_id: slot.to_owned(),
        storage_key: Some(key.to_owned()),
        blob_id: Some(format!("server-{slot}")),
        name: name.to_owned(),
        mime_type: Some("text/plain".to_owned()),
        byte_length: u64::try_from(bytes.len())?,
        content_sha256: sha(bytes),
    })
}

/// A contact with a row and two files in the folder `from`, which the server has,
/// and an empty folder `to` in the same organization.
fn world() -> TestRes<ProtoHarness> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root", "org-1")?;
    for id in ["from", "to"] {
        let _ = create_child(&mut h, "root", "org-1", id, id, true)?;
    }
    install_key(&mut h)?;
    write_file(&mut h, &plan_key(), PLAN)?;
    write_file(&mut h, PHOTO_KEY, PHOTO)?;
    let first_name = NullableStringValue {
        value: Some("Ada".to_owned()),
    };
    let mut request = SaveDocumentRequest::default();
    request.local_id = "source".to_owned();
    request.document_id = Some("server-source".to_owned());
    request.container_id = Some("from".to_owned());
    request.document_kind = Some("contact".to_owned());
    request.text = Some("Met in London".to_owned());
    request.fields = HashMap::from([("firstName".to_owned(), first_name)]);
    request.rows = vec![DocumentRowInput {
        id: "row-1".to_owned(),
        fields: HashMap::from([("cell".to_owned(), "value".to_owned())]),
    }];
    request.attachments = vec![
        attachment("slot-plan", "plan.txt", &plan_key(), PLAN)?,
        attachment("slot-photo", "photo.txt", PHOTO_KEY, PHOTO)?,
    ];
    request.runtime_peer_seed = "seed".to_owned();
    request.user_id = Some("user-1".to_owned());
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &request)?;
    Ok(h)
}

fn copy_to(container_id: &str) -> CopyDocumentRequest {
    CopyDocumentRequest {
        source_local_id: "source".to_owned(),
        container_id: container_id.to_owned(),
        runtime_peer_seed: "seed".to_owned(),
        user_id: Some("user-2".to_owned()),
    }
}

/// The ID of the copy, and the names of the files that it lacks.
fn copy(h: &mut ProtoHarness) -> TestRes<(String, Vec<String>)> {
    let copied: CopyDocumentResponse = h.call(&doc_rpc("CopyDocument"), &copy_to("to"))?;
    let saved = copied.saved.ok_or("the engine did not say what it saved")?;
    Ok((saved.local_id, copied.skipped_attachment_names))
}

fn read(h: &mut ProtoHarness, local_id: &str) -> TestRes<ReadDocumentResponse> {
    h.call(
        &doc_rpc("ReadDocument"),
        &ReadDocumentRequest {
            local_id: local_id.to_owned(),
        },
    )
}

/// The storage key of each file of `local_id`, by name.
fn files_of(h: &mut ProtoHarness, local_id: &str) -> TestRes<Vec<(String, String)>> {
    let document = read(h, local_id)?;
    let rows = list_attachment_blob_projections(&mut HostStoragePort::new(&h.host), local_id)?;
    let mut files = Vec::new();
    for entry in &document.attachments {
        let row = rows
            .iter()
            .find(|row| row.slot_id == entry.slot_id)
            .ok_or("an attachment without a file")?;
        assert_eq!(row.content_sha256, entry.content_sha256);
        assert_eq!(u64::try_from(row.byte_length)?, entry.byte_length);
        files.push((entry.name.clone(), row.storage_key.clone()));
    }
    files.sort();
    Ok(files)
}

fn change_rows(h: &ProtoHarness, sql: &str) -> TestRes {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let _ = h.host.db.borrow_mut().exec(&query)?;
    Ok(())
}

#[test]
fn a_copy_has_the_content_and_is_a_document_of_its_own() -> TestRes {
    let mut h = world()?;
    let before = (h.slice_rev("explorer")?, h.slice_rev("contacts")?);
    let source = read(&mut h, "source")?;

    let (local_id, skipped) = copy(&mut h)?;

    assert_ne!(local_id, "source");
    assert_eq!(skipped, Vec::<String>::new());
    let copied = read(&mut h, &local_id)?;
    assert_eq!(copied.document_kind, "contact");
    assert_eq!(copied.text, "Met in London");
    assert!(matches!(
        copied.fields.get("firstName").and_then(|field| field.value.as_ref()),
        Some(document_raw_field_value::Value::StringValue(name)) if name == "Ada"
    ));
    assert_eq!(copied.rows.len(), 1);
    assert_eq!(copied.rows[0].id, "row-1");
    assert_eq!(copied.rows[0].fields, source.rows[0].fields);
    assert_eq!(copied.rows[0].created_by.as_deref(), Some("user-2"));

    let listed: ListDocumentsResponse = h.call(
        &doc_rpc("ListDocuments"),
        &ListDocumentsRequest {
            container_id: "to".to_owned(),
        },
    )?;
    assert_eq!(listed.documents.len(), 1);
    let summary = &listed.documents[0];
    assert_eq!(summary.local_id, local_id);
    assert_eq!(summary.document_id, None);
    assert_eq!(summary.organization_id.as_deref(), Some("org-1"));

    assert_eq!(read(&mut h, "source")?, source);
    assert_ne!(h.slice_rev("explorer")?, before.0);
    assert_ne!(h.slice_rev("contacts")?, before.1);
    Ok(())
}

#[test]
fn a_copy_names_the_same_files_and_uploads_them_itself() -> TestRes {
    let mut h = world()?;
    let (local_id, _) = copy(&mut h)?;
    let expected = vec![
        ("photo.txt".to_owned(), PHOTO_KEY.to_owned()),
        ("plan.txt".to_owned(), plan_key()),
    ];
    assert_eq!(files_of(&mut h, &local_id)?, expected);
    let rows = list_attachment_blob_projections(&mut HostStoragePort::new(&h.host), &local_id)?;
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert!(!row.slot_id.starts_with("slot-"), "{}", row.slot_id);
        assert_eq!(row.blob_id, None, "the server does not have it yet");
    }
    Ok(())
}

#[test]
fn a_copy_goes_without_a_file_that_is_missing_or_damaged() -> TestRes {
    let mut h = world()?;
    delete_file(&mut h, &plan_key())?;
    let (local_id, skipped) = copy(&mut h)?;
    assert_eq!(skipped, ["plan.txt"]);
    let photo = vec![("photo.txt".to_owned(), PHOTO_KEY.to_owned())];
    assert_eq!(files_of(&mut h, &local_id)?, photo);

    write_file(&mut h, &plan_key(), PLAN)?;
    write_file(&mut h, PHOTO_KEY, b"not the photo")?;
    let (local_id, skipped) = copy(&mut h)?;
    assert_eq!(skipped, ["photo.txt"]);
    let plan = vec![("plan.txt".to_owned(), plan_key())];
    assert_eq!(files_of(&mut h, &local_id)?, plan);
    Ok(())
}

/// The row of a slot follows the server, and can name a file that replaced this one.
#[test]
fn a_copy_finds_a_file_that_the_row_does_not_name() -> TestRes {
    let mut h = world()?;
    change_rows(
        &h,
        "UPDATE document_attachment_blob_projection \
         SET content_sha256 = 'another', storage_key = 'another' WHERE slot_id = 'slot-plan'",
    )?;
    let (local_id, skipped) = copy(&mut h)?;
    assert_eq!(skipped, Vec::<String>::new());
    assert_eq!(files_of(&mut h, &local_id)?.len(), 2);
    Ok(())
}

/// The fields of an attachment merge one by one, so its length can be another file's.
#[test]
fn a_copy_takes_the_length_from_the_file() -> TestRes {
    let mut h = world()?;
    let mut request = SaveDocumentRequest::default();
    request.local_id = "source".to_owned();
    request.attachments = vec![DocumentAttachmentInput {
        slot_id: "slot-wrong".to_owned(),
        storage_key: None,
        byte_length: 1,
        ..attachment("slot-wrong", "wrong.txt", &plan_key(), PLAN)?
    }];
    request.runtime_peer_seed = "seed".to_owned();
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &request)?;

    let (local_id, skipped) = copy(&mut h)?;

    assert_eq!(skipped, Vec::<String>::new());
    let copied = read(&mut h, &local_id)?;
    let wrong = copied
        .attachments
        .iter()
        .find(|entry| entry.name == "wrong.txt")
        .ok_or("the copy lacks the file")?;
    assert_eq!(wrong.byte_length, u64::try_from(PLAN.len())?);
    Ok(())
}

#[test]
fn a_copy_without_the_key_to_the_files_keeps_the_rest() -> TestRes {
    let mut h = world()?;
    h.state.blob_encryption = None;
    let (local_id, skipped) = copy(&mut h)?;
    assert_eq!(skipped, ["plan.txt", "photo.txt"]);
    let copied = read(&mut h, &local_id)?;
    assert_eq!(copied.text, "Met in London");
    assert_eq!(copied.attachments.len(), 0);
    Ok(())
}

#[test]
fn a_copy_needs_a_source_and_a_folder_that_the_user_may_write_to() -> TestRes {
    let mut h = world()?;
    let count = "SELECT COUNT(*) AS n FROM documents";
    let documents = |h: &ProtoHarness| {
        let query = SqlQuery {
            sql: count.to_owned(),
            bindings: Vec::new(),
        };
        h.host.db.borrow_mut().exec(&query).map(|res| res.rows)
    };
    let before = documents(&h)?;
    let refused = |h: &mut ProtoHarness, request: &CopyDocumentRequest, code: ErrorCode| {
        h.expect_err_message(&doc_rpc("CopyDocument"), request, code)
    };

    let unknown = refused(&mut h, &copy_to("nowhere"), ErrorCode::NotFound)?;
    assert!(unknown.contains("nowhere"), "{unknown}");
    let mut no_source = copy_to("to");
    no_source.source_local_id = "gone".to_owned();
    let missing = refused(&mut h, &no_source, ErrorCode::NotFound)?;
    assert!(missing.contains("gone"), "{missing}");
    change_rows(
        &h,
        "UPDATE containers SET effective_access_level = 'read' WHERE id = 'to'",
    )?;
    let read_only = refused(&mut h, &copy_to("to"), ErrorCode::InvalidArgument)?;
    assert!(read_only.contains("read_only"), "{read_only}");

    assert_eq!(documents(&h)?, before);
    Ok(())
}
