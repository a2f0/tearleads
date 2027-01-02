//! What a server may answer while a file is staged, and which grants are used.

use serde_json::{Map, Value, json};

use super::super::parts::EncryptedUploadPartsLayout;
use super::super::upload_stage::StagePartCache;
use super::{
    PartUpload, insert_document_version, part_put_headers, read_opened_stage, read_resumed_stage,
};
use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobEncryptionPlan, MultipartStageStatusWire,
    prepare_blob_encryption, verify_blob_attachment_detach_ack,
};

const BYTES: [u8; 150] = [9; 150];
const MD5: &str = "AAAAAAAAAAAAAAAAAAAAAA==";
const NOW_MS: u64 = 1_775_000_000_000;

/// A file in two parts. The chunks are small, so that it takes few bytes.
fn plan() -> BlobEncryptionPlan {
    let source = SliceBlobSource(&BYTES);
    let blob_id = "11111111-1111-4111-8111-111111111111";
    let crypto = &PureRustBulkCrypto;
    let mut plan =
        prepare_blob_encryption(crypto, "org-1", blob_id, 1, &[7; 32], &[8; 12], &source).unwrap();
    (plan.chunk_size, plan.chunk_count) = (64, 3);
    let header = plan.layout.header_bytes.clone();
    let length = header.len() + BYTES.len() + 3 * 16;
    plan.encrypted_byte_length = length as u64;
    plan.layout = EncryptedUploadPartsLayout::new(length as u64, 64 + 16, header).unwrap();
    assert_eq!(plan.layout.part_count, 2);
    plan
}

fn stage_json(plan: &BlobEncryptionPlan) -> Value {
    json!({
        "stageId": "stage-1",
        "uploadId": "upload-1",
        "organizationId": "org-1",
        "byteLength": plan.encrypted_byte_length,
        "sha256": &plan.encrypted_sha256,
        "completed": false,
        "expiresAt": "2099-01-01T00:00:00.000Z",
        "uploadedParts": [{ "partNumber": 1, "byteLength": 50, "etag": "e" }],
    })
}

fn stage(plan: &BlobEncryptionPlan) -> MultipartStageStatusWire {
    read_opened_stage(&stage_json(plan), plan).unwrap()
}

fn grant_json() -> Value {
    json!({
        "stageId": "stage-1",
        "uploadId": "upload-1",
        "partNumber": 2,
        "byteLength": 60,
        "contentMd5": MD5,
        "source": {
            "kind": "signed-url",
            "url": "https://store.example/2",
            "expiresAt": "2099-01-01T00:00:00.000Z",
        },
    })
}

fn part(stage: &MultipartStageStatusWire) -> PartUpload<'_> {
    PartUpload {
        stage,
        part_number: 2,
        byte_length: 60,
        content_md5: MD5,
    }
}

/// `value` once for each of the `fields`, with something else in it.
fn with_each_changed<'a>(
    value: &Value,
    fields: &'a [(&'a str, Value)],
) -> impl Iterator<Item = (&'a str, Value)> {
    fields.iter().map(move |(field, other)| {
        let mut changed = value.clone();
        assert_ne!(&changed[field], other);
        changed[field] = other.clone();
        (*field, changed)
    })
}

#[test]
fn a_stage_counts_only_for_the_file_that_it_was_opened_for() {
    let plan = plan();
    let served = stage_json(&plan);
    assert!(read_resumed_stage(&served, "stage-1", &plan).is_ok());
    assert!(read_resumed_stage(&served, "stage-2", &plan).is_err());
    let others = [
        ("organizationId", json!("org-2")),
        ("byteLength", json!(plan.encrypted_byte_length + 1)),
        ("sha256", json!("e".repeat(64))),
    ];
    for (field, changed) in with_each_changed(&served, &others) {
        assert!(read_opened_stage(&changed, &plan).is_err(), "{field}");
        let resumed = read_resumed_stage(&changed, "stage-1", &plan);
        assert!(resumed.is_err(), "{field}");
    }
}

#[test]
fn a_part_is_there_only_in_its_full_length() {
    let plan = plan();
    let stage = stage(&plan);
    assert!(stage.has_part(1, 50));
    assert!(!stage.has_part(1, 51));
    assert!(!stage.has_part(2, 50));
}

#[test]
fn a_grant_counts_only_for_the_part_that_it_names() {
    let plan = plan();
    let stage = stage(&plan);
    assert!(part(&stage).read_grant(&grant_json()).is_ok());
    let others = [
        ("stageId", json!("stage-2")),
        ("uploadId", json!("upload-2")),
        ("partNumber", json!(1)),
        ("byteLength", json!(61)),
        ("contentMd5", json!("BBBBBBBBBBBBBBBBBBBBBB==")),
    ];
    for (field, changed) in with_each_changed(&grant_json(), &others) {
        assert!(part(&stage).read_grant(&changed).is_err(), "{field}");
    }
}

#[test]
fn an_early_grant_is_used_for_its_part_until_it_expires() {
    let plan = plan();
    let early = |grant: Value| {
        let mut served = stage_json(&plan);
        served["partUploads"] = json!([grant]);
        let stage = read_opened_stage(&served, &plan).unwrap();
        part(&stage).early_grant(NOW_MS).is_some()
    };
    assert!(early(grant_json()));
    let others = [
        ("partNumber", json!(1)),
        ("byteLength", json!(61)),
        ("contentMd5", json!("BBBBBBBBBBBBBBBBBBBBBB==")),
    ];
    for (field, changed) in with_each_changed(&grant_json(), &others) {
        assert!(!early(changed), "{field}");
    }
    let mut expired = grant_json();
    expired["source"]["expiresAt"] = json!("2020-01-01T00:00:00.000Z");
    assert!(!early(expired));
}

#[test]
fn a_part_is_sent_only_in_the_length_that_was_granted() {
    let plan = plan();
    let grant = part(&stage(&plan)).read_grant(&grant_json()).unwrap();
    let [header] = part_put_headers(&grant, &[0; 60]).unwrap();
    assert_eq!((header.name.as_str(), &*header.value), ("Content-MD5", MD5));
    assert!(part_put_headers(&grant, &[0; 59]).is_err());
}

#[test]
fn the_parts_that_a_stage_describes_are_the_ones_that_are_sent() {
    let (plan, source, crypto) = (plan(), SliceBlobSource(&BYTES), &PureRustBulkCrypto);
    let mut kept = StagePartCache::default();
    let described = kept.encrypt_first_parts(crypto, &plan, &source).unwrap();
    assert_eq!(described.len(), 2);
    for index in [1, 0] {
        let fresh = StagePartCache::default()
            .take_part(crypto, &plan, &source, index)
            .unwrap();
        let taken = kept.take_part(crypto, &plan, &source, index).unwrap();
        assert_eq!(taken, fresh);
        let described = &described[index];
        assert_eq!(described.part_number as usize, index + 1);
        assert_eq!(
            (described.byte_length, &described.content_md5),
            (taken.0.len(), &taken.1)
        );
    }
}

#[test]
fn a_request_names_the_document_version_that_it_relies_on() {
    let request = |processed_through| {
        let mut request = Map::new();
        insert_document_version(&mut request, "version", processed_through);
        Value::Object(request)
    };
    let version = json!({ "documentVersionVector": "version" });
    assert_eq!(request(None), version);
    let both = json!({ "documentVersionVector": "version", "processedThroughUpdateId": "u-1" });
    assert_eq!(request(Some("u-1")), both);
}

#[test]
fn a_detach_counts_only_for_the_binding_that_was_detached() {
    let text = str::to_owned;
    let binding = BlobAttachmentSummaryWire {
        binding_id: text("binding-1"),
        blob_id: text("blob-1"),
        slot_id: text("slot-1"),
        previous_binding_id: None,
        document_manifest_hash: text("doc-hash"),
        binding_event: Value::Null,
        write_header: Value::Null,
        blob_kek_targets: Value::Null,
        write_authorization: Value::Null,
        content_key_bundle: Value::Null,
        content_key_epoch: 1,
        bytes_missing: false,
    };
    let ack = json!({
        "bindingId": "binding-1",
        "blobId": "blob-1",
        "documentId": "doc-1",
        "slotId": "slot-1",
    });
    assert!(verify_blob_attachment_detach_ack(&ack, &binding, "doc-1").is_ok());
    for other in [json!("another"), Value::Null] {
        let fields = ["bindingId", "blobId", "documentId", "slotId"];
        let fields = fields.map(|field| (field, other.clone()));
        for (field, changed) in with_each_changed(&ack, &fields) {
            let refused = verify_blob_attachment_detach_ack(&changed, &binding, "doc-1");
            assert!(refused.is_err(), "{field} {other}");
        }
    }
}
