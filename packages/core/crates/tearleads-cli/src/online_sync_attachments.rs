//! Verified attachment hydration for [`crate::online_sync`].

use std::collections::BTreeMap;

use loro::PeerID;
use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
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
use crate::online_sync_docs::{
    PullVerifiedDocumentInput, read_container_metadata_from_doc, verify_and_pull_document,
};
use crate::online_sync_graph::verify_raw_manifest_path;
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
    append_doc_manifest_container_paths(
        keys,
        store.db_mut(),
        client,
        input.projection,
        input.now_iso,
        &mut verified_paths,
    )?;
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
            doc_projection: input.projection,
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

const CONTAINER_METADATA_APP_KIND: &str = "container-metadata";

/// Parameters for pulling a container's verified metadata Loro document.
pub(crate) struct PullContainerMetadataInput<'a> {
    pub(crate) meta_doc_id: &'a str,
    pub(crate) meta_doc: &'a Value,
    pub(crate) container_projection: &'a Value,
    pub(crate) verified_paths: &'a [Vec<Value>],
    pub(crate) own_peer_id: u64,
    pub(crate) now_iso: &'a str,
}

/// Pulls, decrypts, and applies a container's metadata Loro document (`name`, `icon`).
pub(crate) fn pull_container_metadata_doc<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    ctr: &mut ContainerRecord,
    input: &PullContainerMetadataInput<'_>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let doc_manifest = input.meta_doc.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing documentManifest".to_owned())
    })?;
    let doc_kek_targets = input.meta_doc.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing documentKekTargets".to_owned())
    })?;
    let content_key_bundle = input.meta_doc.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("metadataDocument missing contentKeyBundle".to_owned())
    })?;
    let history: &[Value] = input
        .meta_doc
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let mut all_paths = input.verified_paths.to_vec();
    append_doc_manifest_container_paths(
        keys,
        storage,
        client,
        input.meta_doc,
        input.now_iso,
        &mut all_paths,
    )?;
    let mut meta_doc_with_paths = input.meta_doc.clone();
    if let Some(obj) = meta_doc_with_paths.as_object_mut()
        && obj
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
            .is_none_or(Vec::is_empty)
    {
        let _ = obj.insert(
            "authorizingContainerPaths".to_owned(),
            Value::Array(vec![input.container_projection.clone()]),
        );
    }
    let _ = verify_and_pull_document(
        keys,
        storage,
        client,
        &crypto,
        &PullVerifiedDocumentInput {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: &ctr.id,
            document_id: input.meta_doc_id,
            organization_id: &ctr.organization_id,
            primary_container_id: &ctr.id,
            own_peer_id: input.own_peer_id,
            doc_manifest,
            doc_manifest_history: history,
            doc_kek_targets,
            content_key_bundle,
            doc_projection: &meta_doc_with_paths,
            verified_paths: &all_paths,
            materialize: false,
            now_iso: input.now_iso,
        },
    )?;
    let recon = reconstruct_document_from_storage(
        storage,
        CONTAINER_METADATA_APP_KIND,
        &ctr.id,
        input.own_peer_id,
    )?;
    let (name, icon) = read_container_metadata_from_doc(&recon.doc);
    if name.is_some() || icon.is_some() {
        if name.is_some() {
            ctr.display_name = name;
        }
        if icon.is_some() {
            ctr.icon = icon;
        }
        input.now_iso.clone_into(&mut ctr.local_updated_at);
        upsert_container(storage, ctr)?;
    }
    Ok(())
}

pub(crate) fn append_doc_manifest_container_paths<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    doc_projection: &Value,
    now_iso: &str,
    verified_paths: &mut Vec<Vec<Value>>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let Some(raw_paths) = doc_projection
        .get("documentManifestContainerPaths")
        .and_then(Value::as_array)
    else {
        return Ok(());
    };
    let history: &[Value] = doc_projection
        .get("documentContainerManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    for raw_path in raw_paths {
        if let Some(arr) = raw_path.as_array()
            && !arr.is_empty()
        {
            verified_paths.push(verify_raw_manifest_path(
                keys, storage, client, arr, history, now_iso,
            )?);
        }
    }
    Ok(())
}
