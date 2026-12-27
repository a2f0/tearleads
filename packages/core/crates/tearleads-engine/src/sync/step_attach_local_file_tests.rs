//! Local attachment files are named after their content, so two notes with the
//! same file share one. These tests cover what a download may delete.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names
)]

#[path = "step_attach_lost_file_tests.rs"]
mod lost_file_tests;
#[path = "step_attach_overtaken_file_tests.rs"]
mod overtaken_file_tests;
#[path = "step_attach_removed_file_tests.rs"]
mod removed_file_tests;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpResponse, SqlQuery, StoragePort};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, upsert_attachment_blob_projection,
    upsert_pending_attachment,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::crdt::document_shape::DocumentAttachment;
use crate::sync_transport_tests::{ScriptedHttp, authed_client};
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TestRng, build_signed_attachment_summary_json, raw_resp,
};

use super::attachments::{
    AttachmentAccessMaterial, DocumentAttachmentSlotIntent, HydrateAttachmentsInput,
    delete_unnamed_local_file, hydrate_document_attachments, prepare_blob_encryption,
    store_downloaded_file,
};
use super::crypto_kek::compute_container_kek_material_id;
use super::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use super::executor::DefaultSyncLaneExecutor;
use super::hex_lower;
use super::projections_citations::HeldProjectionCitations;
use super::step_attach_hydrate::HydrateAttachmentsStep;
use super::step_attach_hydrate_download::HydrateDownloadLimits;
use super::step_attach_stage::{PreparedStageStart, prepare_pending_upload_start};
use super::step_http::SyncStepProgress;
use super::step_machine_attach_security_tests::{
    SEC_ENV, fixture_exec, sec_deps, sec_json_resp, seed_loro_doc,
};

pub(super) const SHARED: &[u8] = b"the same file in two notes";
const NEWER: &[u8] = b"the file that replaced it in note a";
const NEWER_BLOB: &str = "44444444-4444-4444-8444-4444444444aa";
pub(super) const SHARED_BLOB: &str = "44444444-4444-4444-8444-4444444444bb";

fn sha(bytes: &[u8]) -> String {
    hex_lower(&sha256_bytes(bytes))
}

pub(super) fn local_key(bytes: &[u8]) -> String {
    format!("blob-local-{}", sha(bytes))
}

pub(super) struct World {
    pub(super) db: NativeSqliteConnection,
    pub(super) blobs: MemoryBlobStore,
    pub(super) download_limits: HydrateDownloadLimits,
    rng: TestRng,
    fx: AttachmentTestFixture,
    exec: DefaultSyncLaneExecutor,
    kek_id: String,
}

impl World {
    pub(super) fn new(seed: u8) -> Self {
        let mut db = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut db, SEC_ENV.now_ms.try_into().unwrap()).unwrap();
        let mut rng = TestRng(seed);
        let fx = AttachmentTestFixture::new(&mut rng);
        let mut exec = fixture_exec(&fx);
        let kek_id = compute_container_kek_material_id("ctr-1", 1, &fx.container_kek).unwrap();
        let _ = exec
            .known_container_keks_mut()
            .insert(kek_id.clone(), Zeroizing::new(fx.container_kek));
        Self {
            db,
            blobs: MemoryBlobStore::new(),
            download_limits: HydrateDownloadLimits::default(),
            rng,
            fx,
            exec,
            kek_id,
        }
    }

    /// A note whose document records one attachment with `recorded` as content.
    pub(super) fn note(&mut self, name: &str, recorded: &[u8]) {
        self.note_slots(name, &[(&format!("slot-{name}"), recorded)]);
    }

    pub(super) fn note_slots(&mut self, name: &str, slots: &[(&str, &[u8])]) {
        let attachments: Vec<_> = slots
            .iter()
            .map(|(slot_id, bytes)| DocumentAttachment {
                slot_id: (*slot_id).to_owned(),
                name: format!("{slot_id}.pdf"),
                mime_type: Some("application/pdf".to_owned()),
                byte_length: bytes.len() as u64,
                content_sha256: sha(bytes),
            })
            .collect();
        let (loc, doc) = (format!("loc-{name}"), format!("doc-{name}"));
        seed_loro_doc(&mut self.db, &loc, &doc, &attachments);
    }

    /// The row that names the local file of a note's attachment.
    pub(super) fn row(
        &mut self,
        name: &str,
        held: &[u8],
        blob_id: Option<&str>,
        storage_key: &str,
    ) {
        upsert_attachment_blob_projection(
            &mut self.db,
            &AttachmentBlobProjectionRecord {
                local_id: format!("loc-{name}"),
                slot_id: format!("slot-{name}"),
                blob_id: blob_id.map(str::to_owned),
                storage_key: storage_key.to_owned(),
                mime_type: Some("application/pdf".to_owned()),
                byte_length: i64::try_from(held.len()).unwrap(),
                content_sha256: sha(held),
                updated_at: SEC_ENV.now_iso.to_owned(),
                detached_at: None,
            },
        )
        .unwrap();
    }

    fn pending(&mut self, name: &str, held: &[u8], storage_key: &str) -> PendingAttachmentRecord {
        let pending = PendingAttachmentRecord {
            local_id: format!("loc-{name}"),
            slot_id: format!("slot-{name}"),
            name: format!("{name}.pdf"),
            mime_type: Some("application/pdf".to_owned()),
            storage_key: storage_key.to_owned(),
            byte_length: i64::try_from(held.len()).unwrap(),
            content_sha256: sha(held),
            created_at: SEC_ENV.now_iso.to_owned(),
            requeued: false,
            upload: None,
        };
        upsert_pending_attachment(&mut self.db, &pending).unwrap();
        pending
    }

    fn projection(&self, name: &str) -> Value {
        let (doc_mh, ctr_mh) = ("a".repeat(64), "b".repeat(64));
        let doc_id = format!("doc-{name}");
        json!({
            "documentId": doc_id, "organizationId": "org-1",
            "documentManifest": {
                "manifestHash": doc_mh,
                "state": { "documentId": doc_id, "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
            },
            "documentKekTargets": {
                "documentId": doc_id, "linkSetManifestHash": doc_mh,
                "documentKeyTargetHash": "c".repeat(64), "targets": [],
            },
            "authorizingContainerPaths": [{
                "containerId": "ctr-1", "organizationId": "org-1",
                "path": [{
                    "manifestHash": ctr_mh,
                    "state": {
                        "containerId": "ctr-1", "organizationId": "org-1",
                        "containerKeyEpochId": self.kek_id,
                        "containerKeyPublicKey": encode_canonical_base64(&self.fx.kem_pk),
                        "parentContainerId": Value::Null, "parentManifestHash": Value::Null,
                        "directGrants": [{ "subjectType": "user", "subjectId": "user-test", "accessLevel": "write" }],
                        "referencedPrincipalHeads": [],
                    },
                }],
                "containerKeks": [{
                    "containerId": "ctr-1", "containerKeyEpoch": 1,
                    "containerKeyEpochId": self.kek_id, "keyring": Value::Null, "wraps": [],
                }],
            }],
        })
    }

    pub(super) fn served(&mut self, name: &str, blob_id: &str, bytes: &[u8]) -> Vec<HttpResponse> {
        let (slot, bind) = (format!("slot-{name}"), format!("bind-{name}"));
        let (summary, desc, body) = self.served_slot(name, &slot, &bind, blob_id, bytes);
        vec![sec_json_resp(200, &json!([summary])), desc, body]
    }

    pub(super) fn served_slot(
        &mut self,
        name: &str,
        slot_id: &str,
        binding_id: &str,
        blob_id: &str,
        bytes: &[u8],
    ) -> (Value, HttpResponse, HttpResponse) {
        let source = SliceBlobSource(bytes);
        let plan = prepare_blob_encryption(
            &PureRustBulkCrypto,
            "org-1",
            blob_id,
            1,
            &[0x61_u8; 32],
            &[0x42_u8; 12],
            &source,
        )
        .unwrap();
        let ciphertext = plan
            .encrypt_transport_part(&PureRustBulkCrypto, &source, 0)
            .unwrap();
        let listing = build_signed_attachment_summary_json(
            &self.fx,
            &mut self.rng,
            blob_id,
            binding_id,
            &format!("doc-{name}"),
            slot_id,
            &"a".repeat(64),
            &"b".repeat(64),
            &[0x61_u8; 32],
            &plan,
        );
        let desc = sec_json_resp(
            200,
            &json!({
                "blobId": blob_id, "byteLength": plan.encrypted_byte_length,
                "sha256": plan.encrypted_sha256, "source": { "kind": "api" },
            }),
        );
        (listing[0].clone(), desc, raw_resp(200, ciphertext))
    }

    /// Runs one download pass that works and returns the paths that it asked for.
    pub(super) fn download_pass(&mut self, name: &str, served: &[HttpResponse]) -> Vec<String> {
        let (asked, result) = self.try_download_pass(name, served);
        result.unwrap();
        asked
    }

    pub(super) fn try_download_pass(
        &mut self,
        name: &str,
        served: &[HttpResponse],
    ) -> (Vec<String>, Result<(), super::SyncError>) {
        let mut step = HydrateAttachmentsStep::new(
            format!("loc-{name}"),
            format!("doc-{name}"),
            self.projection(name),
            self.download_limits,
        );
        let mut held = HeldProjectionCitations::default();
        let mut deps = sec_deps(
            &mut self.exec,
            &mut self.db,
            Some(&mut self.blobs),
            &mut self.rng,
            &mut held,
        );
        let (mut warmed, mut incoming, mut asked) = (StringSet::new(), None, Vec::new());
        loop {
            match step.step(&mut deps, incoming.take(), &mut warmed) {
                Err(err) => return (asked, Err(err)),
                Ok(SyncStepProgress::Done(())) => return (asked, Ok(())),
                Ok(SyncStepProgress::NeedHttp(req)) => {
                    let answer = served
                        .get(asked.len())
                        .unwrap_or_else(|| panic!("unexpected request: {}", req.url));
                    asked.push(req.url.trim_start_matches(SEC_ENV.api_origin).to_owned());
                    incoming = Some(Ok(answer.clone()));
                }
            }
        }
    }

    fn start_upload(
        &mut self,
        name: &str,
        pending: PendingAttachmentRecord,
    ) -> Result<PreparedStageStart, super::SyncError> {
        let mut held = HeldProjectionCitations::default();
        let mut deps = sec_deps(
            &mut self.exec,
            &mut self.db,
            Some(&mut self.blobs),
            &mut self.rng,
            &mut held,
        );
        let access = AttachmentAccessMaterial {
            organization_id: "org-1".to_owned(),
            document_manifest_hash: "a".repeat(64),
            authorizing_container_path_refs: json!([]),
            authorizing_container_manifest_hashes: vec!["b".repeat(64)],
            wrap_targets: Vec::new(),
            container_public_keys_by_epoch_id: StringMap::new(),
        };
        prepare_pending_upload_start(
            &mut deps,
            &format!("loc-{name}"),
            &format!("doc-{name}"),
            &access,
            None,
            pending,
        )
    }
}

/// Notes a and b hold the same file. Note b never uploaded it.
fn two_notes_with_one_file(seed: u8) -> (World, PendingAttachmentRecord) {
    let mut world = World::new(seed);
    let shared_key = local_key(SHARED);
    world.blobs.write_blob(&shared_key, SHARED).unwrap();
    world.note("a", NEWER);
    world.row("a", SHARED, Some(SHARED_BLOB), &shared_key);
    world.note("b", SHARED);
    world.row("b", SHARED, None, &shared_key);
    let pending = world.pending("b", SHARED, &shared_key);
    (world, pending)
}

fn assert_note_b_can_upload(world: &mut World, pending: PendingAttachmentRecord) {
    assert_eq!(
        world
            .blobs
            .read_blob(&local_key(SHARED))
            .unwrap()
            .as_deref(),
        Some(SHARED),
        "the only copy of note b's file was deleted"
    );
    match world.start_upload("b", pending) {
        Ok(PreparedStageStart::InitiateStage { req, .. }) => {
            assert!(req.url.ends_with("/blobs/stages/multipart"), "{}", req.url);
        }
        Ok(_) => panic!("note b's upload was skipped"),
        Err(err) => panic!("note b's upload failed: {err}"),
    }
}

#[test]
fn a_replaced_file_stays_while_another_note_has_not_uploaded_it() {
    let (mut world, pending) = two_notes_with_one_file(0x31);
    let served = world.served("a", NEWER_BLOB, NEWER);
    let asked = world.download_pass("a", &served);
    assert_eq!(asked.len(), 3, "{asked:?}");
    assert_eq!(
        world
            .blobs
            .read_blob(&format!("blob-{NEWER_BLOB}"))
            .unwrap()
            .as_deref(),
        Some(NEWER)
    );
    assert_note_b_can_upload(&mut world, pending);
}

#[test]
fn the_blocking_download_keeps_a_file_that_another_note_names() {
    let (mut world, pending) = two_notes_with_one_file(0x32);
    let served = world.served("a", NEWER_BLOB, NEWER);
    let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_container(
        "doc-a",
        "org-1",
        &"a".repeat(64),
        &"c".repeat(64),
        "ctr-1",
        &"b".repeat(64),
        &[json!({ "subjectType": "user", "subjectId": "user-test", "accessLevel": "write" })],
        false,
    );
    let mut signers = WriterKeyMap::new();
    signers.insert(
        WriterKeyIdentity::new("user-test", "dev-test", &world.fx.dsa_fp),
        world.fx.dsa_pk.clone(),
    );
    let mut keks = StringMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new(world.fx.container_kek));
    let mut held_slots = StringMap::new();
    held_slots.insert(
        "slot-a".to_owned(),
        (local_key(SHARED), Some(SHARED_BLOB.to_owned())),
    );
    let clock = FixedClock(SEC_ENV.now_ms);
    let mut http = ScriptedHttp::new(served);
    let results = hydrate_document_attachments(
        &mut world.db,
        &mut authed_client(&mut http, &clock),
        &mut world.blobs,
        &PureRustBulkCrypto,
        HydrateAttachmentsInput {
            local_id: "loc-a",
            document_id: "doc-a",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-a".to_owned(),
                mime_type: None,
                content_sha256: sha(NEWER),
                max_encrypted_bytes: None,
            }],
            held_slots: &held_slots,
            document_authorization: &doc_auth,
            signer_public_keys: &signers,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut StringSet::new(),
            now_iso: SEC_ENV.now_iso,
        },
    )
    .unwrap();
    assert_eq!(results.len(), 1);
    assert_note_b_can_upload(&mut world, pending);
}

/// The row of note a when the download replaces `held_key`, and the key it names.
fn downloaded_row() -> AttachmentBlobProjectionRecord {
    AttachmentBlobProjectionRecord {
        local_id: "loc-a".to_owned(),
        slot_id: "slot-a".to_owned(),
        blob_id: Some(NEWER_BLOB.to_owned()),
        storage_key: format!("blob-{NEWER_BLOB}"),
        mime_type: None,
        byte_length: i64::try_from(NEWER.len()).unwrap(),
        content_sha256: sha(NEWER),
        updated_at: SEC_ENV.now_iso.to_owned(),
        detached_at: None,
    }
}

/// Stores note a's download while its row cannot be written, and tells whether
/// the new file is still there.
fn file_after_a_failed_row(world: &mut World) -> bool {
    world
        .db
        .exec(&SqlQuery {
            sql: r#"CREATE TRIGGER "refuse_note_a" BEFORE INSERT ON "document_attachment_blob_projection"
                    WHEN NEW.local_id = 'loc-a' BEGIN SELECT RAISE(ABORT, 'refused'); END"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let row = downloaded_row();
    store_downloaded_file(&mut world.db, &mut world.blobs, None, &row, NEWER).unwrap_err();
    world.blobs.read_blob(&row.storage_key).unwrap().is_some()
}

#[test]
fn a_download_without_its_row_takes_its_file_back() {
    assert!(!file_after_a_failed_row(&mut World::new(0x36)));
}

#[test]
fn a_download_without_its_row_keeps_a_file_that_another_note_names() {
    let mut world = World::new(0x37);
    world.row("b", NEWER, Some(NEWER_BLOB), &format!("blob-{NEWER_BLOB}"));
    assert!(file_after_a_failed_row(&mut world));
}

#[test]
fn a_replaced_file_that_no_row_names_is_deleted() {
    let mut world = World::new(0x38);
    let old_key = local_key(SHARED);
    world.blobs.write_blob(&old_key, SHARED).unwrap();
    world.row("a", SHARED, Some(SHARED_BLOB), &old_key);
    store_downloaded_file(
        &mut world.db,
        &mut world.blobs,
        Some(&old_key),
        &downloaded_row(),
        NEWER,
    )
    .unwrap();
    assert_eq!(world.blobs.read_blob(&old_key).unwrap(), None);
}

#[test]
fn a_file_stays_if_the_rows_cannot_be_read() {
    let mut blobs = MemoryBlobStore::new();
    let key = local_key(SHARED);
    blobs.write_blob(&key, SHARED).unwrap();
    // A database without tables: the question fails.
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    delete_unnamed_local_file(&mut db, &mut blobs, &key);
    assert_eq!(blobs.read_blob(&key).unwrap().as_deref(), Some(SHARED));
}
#[path = "step_attach_missing_blob_tests.rs"]
mod missing_blob_tests;
