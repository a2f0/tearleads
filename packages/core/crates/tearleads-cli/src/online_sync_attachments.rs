//! Verified attachment hydration for [`crate::online_sync`].

use std::collections::BTreeMap;

use loro::PeerID;
use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::list_document_attachments;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::{
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, hydrate_document_attachments,
};
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::online_sync_containers::verify_and_unwrap_container_path;
use crate::online_sync_docs::{PullVerifiedDocumentInput, verify_and_pull_document};
use crate::online_sync_keys::SyncKeyContext;
use crate::trace::Tracer;

/// Parameters for [`sync_single_document_projection`].
pub(crate) struct SyncSingleDocInput<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) primary_container_id: &'a str,
    pub(crate) own_peer_id: PeerID,
    pub(crate) projection: &'a Value,
    pub(crate) include_blobs: bool,
    pub(crate) now_iso: &'a str,
    pub(crate) doc_index: usize,
}

/// Verifies one decoded document projection, pulls its CRDT updates, and
/// optionally hydrates referenced attachment blobs.
pub(crate) fn sync_single_document_projection<H, K>(
    keys: &mut SyncKeyContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    input: &SyncSingleDocInput<'_>,
    tracer: &Tracer,
) -> Result<usize, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let auth_paths_raw = input
        .projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("document projection missing authorizingContainerPaths".to_owned())
        })?;
    let mut verified_paths = Vec::with_capacity(auth_paths_raw.len());
    for path_proj in auth_paths_raw {
        verified_paths.push(verify_and_unwrap_container_path(
            keys,
            store.db_mut(),
            client,
            &crypto,
            path_proj,
            input.now_iso,
        )?);
    }
    let doc_manifest = input.projection.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentManifest".to_owned())
    })?;
    let doc_kek_targets = input.projection.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentKekTargets".to_owned())
    })?;
    let content_key_bundle = input.projection.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
    })?;
    let history: &[Value] = input
        .projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);

    let doc_auth = verify_and_pull_document(
        keys,
        store.db_mut(),
        client,
        &crypto,
        &PullVerifiedDocumentInput {
            app_kind: input.app_kind,
            local_id: input.local_id,
            document_id: input.document_id,
            organization_id: input.organization_id,
            primary_container_id: input.primary_container_id,
            own_peer_id: input.own_peer_id,
            doc_manifest,
            doc_manifest_history: history,
            doc_kek_targets,
            content_key_bundle,
            verified_paths: &verified_paths,
            materialize: true,
            now_iso: input.now_iso,
        },
    )?;

    if !input.include_blobs {
        return Ok(0);
    }
    hydrate_pulled_document_attachments(
        keys,
        store,
        client,
        crypto,
        &HydratePulledDocInput {
            app_kind: input.app_kind,
            local_id: input.local_id,
            document_id: input.document_id,
            organization_id: input.organization_id,
            own_peer_id: input.own_peer_id,
            doc_auth: &doc_auth,
            now_iso: input.now_iso,
            doc_index: input.doc_index,
        },
        tracer,
    )
}

/// Parameters for [`hydrate_pulled_document_attachments`].
pub(crate) struct HydratePulledDocInput<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) organization_id: &'a str,
    pub(crate) own_peer_id: PeerID,
    pub(crate) doc_auth: &'a DocumentWriteAuthorizationEvidence,
    pub(crate) now_iso: &'a str,
    pub(crate) doc_index: usize,
}

/// Hydrates all missing or updated attachment blobs referenced by a pulled
/// document into `store` (verifying signatures, `ciphertextHash`, and intent).
pub(crate) fn hydrate_pulled_document_attachments<H, K>(
    keys: &mut SyncKeyContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    input: &HydratePulledDocInput<'_>,
    tracer: &Tracer,
) -> Result<usize, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let recon = reconstruct_document_from_storage(
        store.db_mut(),
        input.app_kind,
        input.local_id,
        input.own_peer_id,
    )?;
    let attachments = list_document_attachments(&recon.doc);
    if attachments.is_empty() {
        return Ok(0);
    }
    let slots: Vec<DocumentAttachmentSlotIntent> = attachments
        .into_iter()
        .map(|att| DocumentAttachmentSlotIntent {
            slot_id: att.slot_id,
            mime_type: att.mime_type,
            content_sha256: att.content_sha256,
            max_encrypted_bytes: None,
        })
        .collect();
    let projections = list_attachment_blob_projections(store.db_mut(), input.local_id)?;
    let held_slots: BTreeMap<String, (String, Option<String>)> = projections
        .into_iter()
        .map(|p| (p.slot_id, (p.storage_key, p.blob_id)))
        .collect();
    let keks_flat = keys.flat_container_keks();
    let (db, blobs) = store.split_mut();
    let hydrated = hydrate_document_attachments(
        db,
        client,
        blobs,
        &crypto,
        HydrateAttachmentsInput {
            local_id: input.local_id,
            document_id: input.document_id,
            organization_id: input.organization_id,
            slots: &slots,
            held_slots: &held_slots,
            document_authorization: input.doc_auth,
            signer_public_keys: &keys.writer_public_keys,
            container_keks_by_epoch_id: &keks_flat,
            rejected_served_bindings: &mut keys.rejected_served_bindings,
            now_iso: input.now_iso,
        },
    )?;
    tracer.event(&format!(
        "hydrated {} attachment(s) for document {}",
        hydrated.len(),
        input.doc_index
    ));
    Ok(hydrated.len())
}
