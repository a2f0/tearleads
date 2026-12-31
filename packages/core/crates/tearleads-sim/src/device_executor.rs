//! Production [`SyncLaneExecutor`] implementation for simulated devices,
//! wiring real document push/pull, `409` rekey & peer-refusal rebase recovery,
//! and attachment upload/detach/hydration.

use std::collections::BTreeMap;

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::encode_version_vector;
use tearleads_engine::materializer::DocumentMaterializationInput;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadOutcome, AttachmentUploadPorts, DetachReconcileInput,
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, VerifiedDocumentBindVersion,
    hydrate_document_attachments, reconcile_removed_attachment_slots,
    upload_and_bind_document_attachment,
};
use tearleads_engine::sync::coordinator::{
    AttachmentSyncTarget, DocumentSyncTarget, SyncLaneExecutor, SyncLanePorts,
};
use tearleads_engine::sync::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
    read_sendable_processed_cursor,
};
use tearleads_engine::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use tearleads_engine::sync::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncResponseWire, DocumentWriteAuthorizationEvidence,
};
use tearleads_engine::sync::projections_logs::RecoveredDocumentDeks;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use zeroize::Zeroizing;

use crate::device_crypto::{ClusterTrustPlane, DeviceIdentityKeys};
use crate::device_rebase::{PeerRefusalRebaseTarget, apply_peer_refusal_rebase};

/// Real production [`SyncLaneExecutor`] driving document pull/push/rebase
/// and attachment upload/hydration/detach inside one simulated device.
#[derive(Debug)]
pub struct SimLaneExecutor {
    /// Device identity keys for ML-DSA-87 signing.
    pub identity: DeviceIdentityKeys,
    /// Shared trust plane for DEKs, KEKs, and verified writer/container evidence.
    pub trust: ClusterTrustPlane,
    /// Local Loro peer ID (rotates deterministically after peer-refusal rebases).
    pub peer_id: u64,
    /// Desired attachment slot intents per document (`doc_id -> intents`).
    pub attachment_intents: BTreeMap<String, Vec<DocumentAttachmentSlotIntent>>,
    /// Removed slots tracked for detach reconciliation (`doc_id -> (slot_id -> state)`).
    pub removed_slot_states:
        BTreeMap<String, tearleads_core::canonical::StringMap<RemovedSlotDetachState>>,
    /// Rejected served attachment bindings (`AttachmentContentIdentity.tla`).
    pub rejected_served_bindings: tearleads_core::canonical::StringSet,
    /// Counter of document sync passes completed.
    pub document_syncs_run: u64,
    /// Counter of attachment sync passes completed.
    pub attachment_syncs_run: u64,
    /// Counter of `409` rekey retries executed.
    pub rekey_retries_run: u64,
    /// Counter of `409` peer-refusal rebases executed.
    pub peer_rebases_run: u64,
    /// Last upload outcome observed for diagnostics.
    pub last_upload_outcome: Option<String>,
    /// Last sync error observed on any lane for diagnostics.
    pub last_lane_error: Option<String>,
    /// Voided remote update IDs recorded on pulls for diagnostics.
    pub observed_voided_ids: Vec<String>,
}

struct ResolvedDocSyncMaterial {
    deks: RecoveredDocumentDeks,
    current_dek: Zeroizing<[u8; 32]>,
    manifest_hash: String,
    target_hash: String,
    auths: tearleads_core::canonical::StringMap<DocumentWriteAuthorizationEvidence>,
}

impl SimLaneExecutor {
    fn resolve_doc_sync_material(
        &self,
        document_id: &str,
    ) -> Result<ResolvedDocSyncMaterial, SyncError> {
        let deks = self
            .trust
            .doc_deks
            .get(document_id)
            .cloned()
            .ok_or_else(|| SyncError::Crypto(format!("missing DEK for {document_id}")))?;
        let current_dek = deks
            .by_epoch
            .get(&1)
            .cloned()
            .ok_or_else(|| SyncError::Crypto("missing epoch-1 DEK".to_owned()))?;
        let manifest_hash = self
            .trust
            .doc_manifest_hashes
            .get(document_id)
            .cloned()
            .ok_or_else(|| SyncError::Crypto("missing doc manifest hash".to_owned()))?;
        let target_hash = self
            .trust
            .doc_target_hashes
            .get(document_id)
            .cloned()
            .ok_or_else(|| SyncError::Crypto("missing doc target hash".to_owned()))?;
        let doc_auth = self
            .trust
            .doc_authorization_evidence(document_id)
            .ok_or_else(|| SyncError::Crypto("missing doc auth evidence".to_owned()))?;
        let mut auths = tearleads_core::canonical::StringMap::new();
        auths.insert(
            tearleads_engine::sync::document_pull::document_authorization_key(
                &manifest_hash,
                &target_hash,
            ),
            doc_auth,
        );
        Ok(ResolvedDocSyncMaterial {
            deks,
            current_dek,
            manifest_hash,
            target_hash,
            auths,
        })
    }

    fn push_or_pull_document<S, H, K, C, R>(
        &mut self,
        ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: &DocumentSyncTarget<'_>,
        frontier: &DocumentPullFrontier,
        current_dek: &Zeroizing<[u8; 32]>,
    ) -> Result<Option<DocumentSyncResponseWire>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let auth_refs = serde_json::json!([[self.trust.container_manifest_hash]]);
        let dep_hashes = vec![self.trust.container_manifest_hash.clone()];
        let mut rekey_passes = 0_u32;
        loop {
            let push_out = push_queued_document_updates(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                &DocumentPushRequest {
                    app_kind: target.app_kind,
                    local_id: target.local_id,
                    organization_id: &self.trust.organization_id,
                    frontier,
                    current_dek: current_dek.clone(),
                    authorizing_container_path_refs: &auth_refs,
                    dependency_manifest_hashes: &dep_hashes,
                    writer_user_id: &self.identity.user_id,
                    writer_device_id: &self.identity.device_id,
                    writer_public_key: &self.identity.signing_public_key,
                    writer_secret_key: self.identity.signing_secret_key.clone(),
                    content_key_bundle: None,
                    peer_signer_keys: Some(&self.trust.writer_public_keys),
                    rekey_only_pass_count: rekey_passes,
                    now_iso: target.now_iso,
                },
            )?;
            match push_out {
                DocumentPushOutcome::Synced { response, .. } => return Ok(Some(*response)),
                DocumentPushOutcome::NothingQueued => {
                    return Ok(Some(pull_document_page(
                        ports.storage,
                        ports.client,
                        frontier,
                    )?));
                }
                DocumentPushOutcome::RekeyedForRetry { settlement, .. } => {
                    self.rekey_retries_run = self.rekey_retries_run.saturating_add(1);
                    rekey_passes = settlement.next_rekey_only_pass_count;
                    if !settlement.should_rearm {
                        return Ok(Some(pull_document_page(
                            ports.storage,
                            ports.client,
                            frontier,
                        )?));
                    }
                }
                DocumentPushOutcome::PeerRefusal {
                    kind,
                    peer_frontiers,
                } => {
                    if apply_peer_refusal_rebase(
                        ports.storage,
                        ports.rng,
                        &mut self.peer_id,
                        &PeerRefusalRebaseTarget {
                            app_kind: target.app_kind,
                            local_id: target.local_id,
                            kind,
                            frontiers: &peer_frontiers,
                            now_iso: target.now_iso,
                        },
                    )? {
                        self.peer_rebases_run = self.peer_rebases_run.saturating_add(1);
                    } else {
                        return Ok(Some(pull_document_page(
                            ports.storage,
                            ports.client,
                            frontier,
                        )?));
                    }
                }
                DocumentPushOutcome::AuthoritativeNotFound => return Ok(None),
                other => {
                    return Err(SyncError::Protocol(format!(
                        "document push stopped with {other:?}"
                    )));
                }
            }
        }
    }
}

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for SimLaneExecutor
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn sync_document(
        &mut self,
        mut ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: DocumentSyncTarget<'_>,
    ) -> Result<(), SyncError> {
        let document_id = target.document_id.as_str();
        let ResolvedDocSyncMaterial {
            deks,
            current_dek,
            manifest_hash,
            target_hash,
            auths,
        } = self.resolve_doc_sync_material(document_id)?;

        let recon_vv = reconstruct_document_from_storage(
            ports.storage,
            target.app_kind,
            target.local_id,
            self.peer_id,
        )
        .map(|r| encode_version_vector(&r.doc))
        .unwrap_or_default();
        let cursor = read_sendable_processed_cursor(
            ports.storage,
            target.app_kind,
            target.local_id,
            document_id,
            &recon_vv,
        )?;
        let frontier = DocumentPullFrontier {
            document_id: document_id.to_owned(),
            content_key_epoch: 1,
            expected_link_set_manifest_hash: manifest_hash,
            expected_target_hash: target_hash,
            local_version_vector: Some(recon_vv),
            max_page_updates: None,
            min_lsn: None,
            processed_through_update_id: cursor.clone(),
            pull_cursor: None,
        };
        let Some(pulled) =
            (match self.push_or_pull_document(&mut ports, &target, &frontier, &current_dek) {
                Ok(v) => v,
                Err(err) => {
                    self.last_lane_error = Some(err.to_string());
                    return Err(err);
                }
            })
        else {
            return Ok(());
        };

        let proj_meta = DocumentMaterializationInput {
            local_id: target.local_id,
            document_id: Some(document_id),
            container_id: Some(&self.trust.container_id),
            organization_id: Some(&self.trust.organization_id),
            icon: None,
            updated_at: target.now_iso,
        };
        let applied = match judge_and_apply_pulled_document_page(
            ports.storage,
            ports.crypto,
            &pulled,
            &ApplyPulledPageInput {
                app_kind: target.app_kind,
                local_id: target.local_id,
                organization_id: &self.trust.organization_id,
                own_peer_id: self.peer_id,
                deks: &deks,
                writer_public_keys: &self.trust.writer_public_keys,
                document_authorizations: &auths,
                is_first_page: true,
                sent_processed_cursor: cursor.as_deref(),
                rebuild_budget_bytes: None,
                new_row_salt: None,
                projection_metadata: Some(&proj_meta),
                now_iso: target.now_iso,
            },
        ) {
            Ok(res) => res,
            Err(err) => {
                self.last_lane_error = Some(err.to_string());
                return Err(err);
            }
        };
        self.observed_voided_ids.extend(applied.voided_update_ids);
        self.document_syncs_run = self.document_syncs_run.saturating_add(1);
        Ok(())
    }

    fn sync_attachments(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        blob_store: &mut B,
        target: AttachmentSyncTarget<'_>,
    ) -> Result<(), SyncError> {
        let document_id = target.document_id.as_str();
        let Some(access) = self.trust.attachment_access_material(document_id) else {
            return Err(SyncError::Crypto("missing attachment access".to_owned()));
        };
        let Some(doc_auth) = self.trust.doc_authorization_evidence(document_id) else {
            return Err(SyncError::Crypto("missing doc auth".to_owned()));
        };

        let pending_rows = list_pending_attachments(ports.storage, target.local_id)?;
        for pending in pending_rows {
            let outcome = match upload_and_bind_document_attachment(
                AttachmentUploadPorts::new(
                    ports.storage,
                    ports.client,
                    blob_store,
                    ports.crypto,
                    ports.rng,
                ),
                AttachmentUploadInput {
                    pending,
                    document_id,
                    expected_binding_id: None,
                    initial_access: access.clone(),
                    signer: self.identity.attachment_signer(),
                    carried_document_sync: None,
                    now_iso: target.now_iso,
                },
                |_c| Ok(access.clone()),
                |_c, _force| {
                    Ok(Some(VerifiedDocumentBindVersion {
                        document_version_vector: "vv-sim".to_owned(),
                        processed_through_update_id: None,
                    }))
                },
            ) {
                Ok(out) => out,
                Err(err) => {
                    self.last_lane_error = Some(err.to_string());
                    return Err(err);
                }
            };
            self.last_upload_outcome = Some(format!("{outcome:?}"));
            if matches!(outcome, AttachmentUploadOutcome::StageUnavailableRecovered) {
                return Err(SyncError::Protocol(
                    "stage recovered, retry next tick".to_owned(),
                ));
            }
        }

        if let Some(states) = self.removed_slot_states.get_mut(document_id) {
            let signer = self.identity.attachment_signer();
            let _rep = reconcile_removed_attachment_slots(
                ports.storage,
                ports.client,
                ports.rng,
                DetachReconcileInput {
                    document_id: target.document_id,
                    document_version_vector: "vv-sim",
                    processed_through_update_id: None,
                    signer: &signer,
                    initial_access: access.clone(),
                    now_iso: target.now_iso,
                },
                states,
                |_c| Ok(access.clone()),
            )?;
        }

        if let Some(slots) = self.attachment_intents.get(document_id) {
            let projections = list_attachment_blob_projections(ports.storage, target.local_id)?;
            let held: tearleads_core::canonical::StringMap<(String, Option<String>)> = projections
                .into_iter()
                .map(|p| (p.slot_id, (p.storage_key, p.blob_id)))
                .collect();
            let mut keks = tearleads_core::canonical::StringMap::new();
            keks.insert(
                self.trust.container_key_epoch_id.clone(),
                self.trust.container_kek.clone(),
            );
            let _hydrated = hydrate_document_attachments(
                ports.storage,
                ports.client,
                blob_store,
                ports.crypto,
                HydrateAttachmentsInput {
                    local_id: target.local_id,
                    document_id,
                    organization_id: &self.trust.organization_id,
                    slots,
                    held_slots: &held,
                    document_authorization: &doc_auth,
                    signer_public_keys: &self.trust.writer_public_keys,
                    container_keks_by_epoch_id: &keks,
                    rejected_served_bindings: &mut self.rejected_served_bindings,
                    now_iso: target.now_iso,
                },
            )?;
        }
        self.attachment_syncs_run = self.attachment_syncs_run.saturating_add(1);
        Ok(())
    }
}
