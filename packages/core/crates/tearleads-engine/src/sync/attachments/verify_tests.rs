//! A binding that the server lists counts only as its author signed it.

use serde_json::{Value, json};

use super::super::keys::{BlobAccessManifestInput, compute_blob_access_manifest_hash};
use super::super::wire_parse::{parse_blob_kek_targets_wire, parse_document_attachments_list};
use crate::blobs::{PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::{BlobAttachmentSummaryWire, prepare_blob_encryption};
use crate::sync::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use crate::sync::ids::{BlobId, OrganizationId};
use crate::sync::{SyncError, WriterKeyMap};
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, TestRng, build_signed_attachment_summary_json,
};

const BLOB: &str = "11111111-1111-4111-8111-111111111111";

/// A signed binding of a file to `slot-1`, and who may be its author.
struct Listed {
    binding: BlobAttachmentSummaryWire,
    document: DocumentWriteAuthorizationEvidence,
    keys: WriterKeyMap,
}

impl Listed {
    fn new() -> Self {
        let mut rng = TestRng(5);
        let author = AttachmentTestFixture::new(&mut rng);
        let (document, folder) = ("a".repeat(64), "b".repeat(64));
        let (crypto, source) = (&PureRustBulkCrypto, &SliceBlobSource(b"file"));
        let key = [7; 32];
        let plan =
            prepare_blob_encryption(crypto, "org-1", BLOB, 1, &key, &[8; 12], source).unwrap();
        let listing = build_signed_attachment_summary_json(
            &author,
            &mut rng,
            AttachmentBindingIds::new(BLOB, "binding-1", "doc-1", "slot-1"),
            (&document, &folder),
            (&key, &plan),
        );
        let mut keys = WriterKeyMap::new();
        let identity = WriterKeyIdentity::new("user-test", "dev-test", &author.dsa_fp);
        let _ = keys.insert(identity, author.dsa_pk.clone());
        Self {
            binding: parse_document_attachments_list(&listing).unwrap().remove(0),
            document: DocumentWriteAuthorizationEvidence::single_direct_write_user(
                "doc-1",
                "org-1",
                &document,
                &"c".repeat(64),
                "ctr-1",
                &folder,
                "user-test",
            ),
            keys,
        }
    }

    fn verify_in(&self, slot_id: &str) -> Result<(), SyncError> {
        let (document, keys) = (&self.document, &self.keys);
        let binding = &self.binding;
        binding
            .verify_binding_and_write_header("doc-1", slot_id, "org-1", document, keys)
            .map(drop)
    }

    fn refusal(&self) -> String {
        self.verify_in("slot-1").unwrap_err().to_string()
    }
}

#[test]
fn a_binding_counts_only_for_the_slot_that_was_signed() {
    let listed = Listed::new();
    listed.verify_in("slot-1").unwrap();
    let err = listed.verify_in("slot-2").unwrap_err().to_string();
    assert!(err.contains("slotId or eventHash disagreed"), "{err}");
}

#[test]
fn the_hash_of_a_binding_event_has_to_be_the_signed_one() {
    let mut listed = Listed::new();
    for other in [json!("f".repeat(64)), Value::Null] {
        listed.binding.binding_event["eventHash"] = other;
        let err = listed.refusal();
        assert!(err.contains("slotId or eventHash disagreed"), "{err}");
    }
}

/// Lists one more entry in `field`, with the manifest hash that belongs to it.
fn with_one_more(targets: &Value, field: &str, entry: &str) -> Value {
    let mut targets = targets.clone();
    targets[field].as_array_mut().unwrap().push(json!(entry));
    let read = parse_blob_kek_targets_wire(&targets).unwrap();
    let hash = compute_blob_access_manifest_hash(&BlobAccessManifestInput {
        blob_id: BlobId::new(&read.blob_id),
        organization_id: OrganizationId::new(&read.organization_id),
        active_binding_ids: &read.active_binding_ids,
        document_manifest_hashes: &read.document_manifest_hashes,
        linked_container_manifest_hashes: &read.linked_container_manifest_hashes,
        linked_container_key_epoch_ids: &read.linked_container_key_epoch_ids,
        blob_key_target_hash: &read.blob_key_target_hash,
    });
    targets["blobAccessManifestHash"] = json!(hash.unwrap());
    targets
}

#[test]
fn the_linked_folders_have_to_be_those_that_the_key_is_sealed_for() {
    let served = Listed::new().binding.blob_kek_targets;
    for (field, entry) in [
        ("linkedContainerManifestHashes", "d".repeat(64)),
        ("linkedContainerKeyEpochIds", "cke-2".to_owned()),
    ] {
        let mut listed = Listed::new();
        listed.binding.blob_kek_targets = with_one_more(&served, field, &entry);
        let err = listed.refusal();
        assert!(err.contains("sets are inconsistent"), "{field}: {err}");
    }
}
