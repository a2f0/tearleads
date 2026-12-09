//! Local document seeding, Loro text editing, and attachment queueing operations
//! on [`crate::device::SimDevice`].

use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::{
    initialize_document_kind, read_document_text, set_document_text,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_version_vector, export_updates_since,
};
use tearleads_engine::sync::attachments::DocumentAttachmentSlotIntent;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::device::SimDevice;
use crate::error::SimError;

impl SimDevice {
    /// Seeds root container & document link rows so pause attribution resolves locally.
    ///
    /// # Errors
    /// Returns [`SimError`] on SQLite error.
    pub fn seed_local_document_link(&mut self, document_id: &str) -> Result<(), SimError> {
        let now = self.clock.now_iso();
        let ctr_id = &self.executor.trust.container_id;
        upsert_container(
            &mut self.db,
            &ContainerRecord {
                id: ctr_id.clone(),
                organization_id: self.executor.trust.organization_id.clone(),
                parent_id: None,
                metadata_document_id: Some(format!("meta-{ctr_id}")),
                system_slot: None,
                display_name: None,
                icon: None,
                effective_access_level: "admin".to_owned(),
                root_lane_member: true,
                local_created_at: "2026-04-01T00:00:00.000Z".to_owned(),
                local_updated_at: now.clone(),
                server_created_at: None,
                server_updated_at: None,
            },
        )?;
        if get_document(&mut self.db, "notes", document_id)?.is_none() {
            let _ = upsert_document(
                &mut self.db,
                &DocumentRecord {
                    app_kind: "notes".to_owned(),
                    local_id: document_id.to_owned(),
                    document_id: Some(document_id.to_owned()),
                    access_epoch: 1,
                    access_state_hash: self
                        .executor
                        .trust
                        .doc_manifest_hashes
                        .get(document_id)
                        .cloned(),
                    effective_access_level: "write".to_owned(),
                    last_commit_lsn: None,
                    pending_base_version: None,
                    pull_continuation: None,
                    peer_salt: None,
                    committed_version: None,
                    recovery_generation: 0,
                    recovery_document_id: None,
                    snapshot_end_version: String::new(),
                    restored_from_backup: false,
                    sync_failure: DocumentSyncFailure::None,
                    updated_at: now.clone(),
                },
            )?;
        }
        replace_document_container_links(&mut self.db, document_id, &[ctr_id.as_str()], &now)?;
        Ok(())
    }

    /// Authors a real `LoroDoc` text edit on `document_id` and queues it in SQLite.
    ///
    /// # Errors
    /// Returns [`SimError`] on CRDT or SQLite failure.
    pub fn edit_document_text(
        &mut self,
        document_id: &str,
        append_text: &str,
    ) -> Result<String, SimError> {
        self.seed_local_document_link(document_id)?;
        let now = self.clock.now_iso();
        let recon = reconstruct_document_from_storage(
            &mut self.db,
            "notes",
            document_id,
            self.executor.peer_id,
        )?;
        let doc = if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
            let d = create_document_with_peer_id(self.executor.peer_id)
                .map_err(|e| SimError::Internal(format!("create_document failed: {e}")))?;
            initialize_document_kind(&d, "note")
                .map_err(|e| SimError::Internal(format!("init kind failed: {e}")))?;
            d
        } else {
            recon.doc
        };
        let before_vv = encode_version_vector(&doc);
        let cur = read_document_text(&doc);
        let next = if cur.is_empty() {
            append_text.to_owned()
        } else {
            format!("{cur}\n{append_text}")
        };
        set_document_text(&doc, &next)
            .map_err(|e| SimError::Internal(format!("set_document_text failed: {e}")))?;
        let delta = export_updates_since(&doc, Some(&before_vv))
            .map_err(|e| SimError::Internal(format!("export_updates_since failed: {e}")))?;
        Ok(self.engine.on_local_edit(
            &mut self.db,
            &mut self.rng,
            document_id,
            document_id,
            &delta,
            &now,
        )?)
    }

    /// Writes local plaintext bytes to `BlobStorePort`, inserts a pending attachment
    /// row, updates intent, and requests attachment sync.
    ///
    /// # Errors
    /// Returns [`SimError`] on blob store or SQLite error.
    pub fn queue_attachment(
        &mut self,
        document_id: &str,
        slot_id: &str,
        storage_key: &str,
        plaintext: &[u8],
    ) -> Result<String, SimError> {
        self.seed_local_document_link(document_id)?;
        let sha = hex_lower(&sha256_bytes(plaintext));
        self.blob_store
            .write_blob(storage_key, plaintext)
            .map_err(|e| SimError::Internal(format!("write_blob failed: {e}")))?;
        upsert_pending_attachment(
            &mut self.db,
            &PendingAttachmentRecord {
                local_id: document_id.to_owned(),
                slot_id: slot_id.to_owned(),
                name: format!("{slot_id}.bin"),
                mime_type: Some("application/octet-stream".to_owned()),
                storage_key: storage_key.to_owned(),
                byte_length: i64::try_from(plaintext.len()).unwrap_or(i64::MAX),
                content_sha256: sha.clone(),
                created_at: self.clock.now_iso(),
                requeued: false,
                upload: None,
            },
        )?;
        self.set_attachment_intent(document_id, slot_id, &sha);
        self.engine
            .request_attachment_sync(document_id.to_owned(), document_id.to_owned());
        Ok(sha)
    }

    /// Updates this device's expected plaintext SHA-256 intent for `(document_id, slot_id)`.
    pub fn set_attachment_intent(&mut self, document_id: &str, slot_id: &str, sha256: &str) {
        let slots = self
            .executor
            .attachment_intents
            .entry(document_id.to_owned())
            .or_default();
        if let Some(existing) = slots.iter_mut().find(|s| s.slot_id == slot_id) {
            sha256.clone_into(&mut existing.content_sha256);
        } else {
            slots.push(DocumentAttachmentSlotIntent {
                slot_id: slot_id.to_owned(),
                mime_type: Some("application/octet-stream".to_owned()),
                content_sha256: sha256.to_owned(),
                max_encrypted_bytes: None,
            });
        }
    }
}
