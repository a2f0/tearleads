//! Signed attachment bind envelope assembly, `409 attachment_document_changed`
//! version-refresh retries, carried `documentSync` fallback, and hash-only ack
//! verification (`bindAtDocumentVersion.ts` + `responses.ts`).

use serde_json::{Map, Value};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;

use crate::blobs::BlobStorePort;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::ids::{BlobId, DocumentId, OrganizationId};
use super::envelope::BlobEncryptionPlan;
use super::keys::{
    BlobAccessManifestInput, BlobContentKeyTargetRef, compute_blob_access_manifest_hash,
    compute_blob_target_hash, wrap_blob_content_key_targets,
};
use super::sign::{
    AttachmentEventSignInput, AttachmentEventSigner, BlobWriteHeaderSignInput,
    sign_blob_attachment_bind_event, sign_blob_attachment_write_header,
};
use super::upload::{
    AttachmentAccessMaterial, MAX_DOCUMENT_VERSION_REFRESHES, VerifiedDocumentBindVersion,
};
use super::wire_http::post_blob_attachment_bind;
use super::wire_types::{
    BlobAttachmentBindAck, CarriedDocumentSyncRef, is_attachment_access_state_stale,
    is_attachment_document_changed, is_refused_carried_bind,
};

/// I/O ports required by [`super::upload::upload_and_bind_document_attachment`].
pub struct AttachmentUploadPorts<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> {
    /// Local SQLite storage port.
    pub storage: &'a mut S,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, H, K>,
    /// Local encrypted blob store port.
    pub blob_store: &'a mut B,
    /// Bulk AEAD/hash crypto port.
    pub crypto: &'a C,
    /// CSPRNG port for IDs and ML-KEM/ML-DSA randomness.
    pub rng: &'a mut R,
}

impl<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> std::fmt::Debug for AttachmentUploadPorts<'_, '_, S, H, K, B, C, R>
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AttachmentUploadPorts")
            .finish_non_exhaustive()
    }
}

impl<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> AttachmentUploadPorts<'a, 'c, S, H, K, B, C, R>
{
    /// Bundles the I/O ports for an attachment upload and bind pass.
    pub fn new(
        storage: &'a mut S,
        client: &'a mut SyncHttpClient<'c, H, K>,
        blob_store: &'a mut B,
        crypto: &'a C,
        rng: &'a mut R,
    ) -> Self {
        Self {
            storage,
            client,
            blob_store,
            crypto,
            rng,
        }
    }
}

#[derive(Debug)]
pub(crate) struct PreparedBindEnvelope {
    pub(crate) base_body: Map<String, Value>,
    pub(crate) binding_id: String,
    pub(crate) blob_id: String,
    pub(crate) document_id: String,
    pub(crate) slot_id: String,
    pub(crate) expected_binding_id: Option<String>,
    pub(crate) document_manifest_hash: String,
    pub(crate) blob_access_manifest_hash: String,
    pub(crate) target_hash: String,
    pub(crate) content_key_epoch: u32,
    pub(crate) event_hash: String,
    pub(crate) write_header_hash: String,
}

fn prepare_bind_targets_and_manifest(
    access: &AttachmentAccessMaterial,
    blob_id: BlobId<'_>,
    binding_id: &str,
    document_id: DocumentId<'_>,
) -> Result<(Vec<BlobContentKeyTargetRef>, String, String), SyncError> {
    let targets: Vec<BlobContentKeyTargetRef> = access
        .wrap_targets
        .iter()
        .map(|t| BlobContentKeyTargetRef {
            binding_id: binding_id.to_owned(),
            document_id: document_id.as_str().to_owned(),
            container_id: t.container_id.clone(),
            container_manifest_hash: t.container_manifest_hash.clone(),
            container_key_epoch_id: t.container_key_epoch_id.clone(),
            container_key_epoch: t.container_key_epoch,
        })
        .collect();
    let target_hash = compute_blob_target_hash(&targets)?;
    let mut linked_cm: Vec<String> = targets
        .iter()
        .map(|t| t.container_manifest_hash.clone())
        .collect();
    tearleads_core::canonical::sort_stable(&mut linked_cm);
    linked_cm.dedup();
    let mut linked_ke: Vec<String> = targets
        .iter()
        .map(|t| t.container_key_epoch_id.clone())
        .collect();
    tearleads_core::canonical::sort_stable(&mut linked_ke);
    linked_ke.dedup();
    let active_bindings = [binding_id.to_owned()];
    let manifest_hash = compute_blob_access_manifest_hash(&BlobAccessManifestInput {
        blob_id,
        organization_id: OrganizationId::new(&access.organization_id),
        active_binding_ids: &active_bindings,
        document_manifest_hashes: std::slice::from_ref(&access.document_manifest_hash),
        linked_container_manifest_hashes: &linked_cm,
        linked_container_key_epoch_ids: &linked_ke,
        blob_key_target_hash: &target_hash,
    })?;
    Ok((targets, target_hash, manifest_hash))
}

/// The folder keys to wrap a blob's key for. Refuses if one is outdated.
fn wrapping_keys(access: &AttachmentAccessMaterial) -> Result<StringMap<Vec<u8>>, SyncError> {
    let mut keys = StringMap::new();
    for (epoch_id, key) in &access.container_public_keys_by_epoch_id {
        let key = decode_canonical_base64(key.for_wrapping()?).ok_or_else(|| {
            SyncError::Crypto(format!(
                "invalid base64 containerKeyPublicKey for {epoch_id}"
            ))
        })?;
        let _ = keys.insert(epoch_id.clone(), key);
    }
    Ok(keys)
}

pub(crate) struct BindEnvelopeInput<'a> {
    pub(crate) signer: &'a AttachmentEventSigner<'a>,
    pub(crate) access: &'a AttachmentAccessMaterial,
    pub(crate) plan: &'a BlobEncryptionPlan,
    pub(crate) content_key: &'a [u8; 32],
    pub(crate) binding_id: &'a str,
    pub(crate) event_id: &'a str,
    pub(crate) document_id: DocumentId<'a>,
    pub(crate) slot_id: &'a str,
    pub(crate) expected_binding_id: Option<&'a str>,
    pub(crate) stage_id: &'a str,
    pub(crate) signed_at: &'a str,
}

pub(crate) fn build_signed_bind_envelope<R: RngPort + ?Sized>(
    rng: &mut R,
    input: &BindEnvelopeInput<'_>,
) -> Result<PreparedBindEnvelope, SyncError> {
    let BindEnvelopeInput {
        signer,
        access,
        plan,
        content_key,
        binding_id,
        event_id,
        document_id,
        slot_id,
        expected_binding_id,
        stage_id,
        signed_at,
    } = *input;
    let (targets, target_hash, blob_access_manifest_hash) = prepare_bind_targets_and_manifest(
        access,
        BlobId::new(&plan.blob_id),
        binding_id,
        document_id,
    )?;
    let wrapped_targets = wrap_blob_content_key_targets(
        rng,
        &plan.blob_id,
        plan.content_key_epoch,
        content_key,
        &targets,
        &wrapping_keys(access)?,
    )?;
    let signed_ev = sign_blob_attachment_bind_event(
        rng,
        signer,
        &AttachmentEventSignInput {
            event_id,
            organization_id: &access.organization_id,
            binding_id,
            blob_id: &plan.blob_id,
            document_id: document_id.as_str(),
            slot_id,
            document_manifest_hash: &access.document_manifest_hash,
            authorizing_container_manifest_hashes: &access.authorizing_container_manifest_hashes,
            signed_at,
        },
        expected_binding_id,
    )?;
    let signed_hdr = sign_blob_attachment_write_header(
        rng,
        signer,
        &BlobWriteHeaderSignInput {
            organization_id: &access.organization_id,
            blob_id: &plan.blob_id,
            blob_access_manifest_hash: &blob_access_manifest_hash,
            content_key_epoch: plan.content_key_epoch,
            target_hash: &target_hash,
            nonce_domain_hash: &plan.nonce_domain_hash,
            metadata_hash: &plan.metadata_hash,
            encrypted_sha256: &plan.encrypted_sha256,
            authorizing_container_manifest_hashes: &access.authorizing_container_manifest_hashes,
            signed_at,
        },
    )?;
    let mut base_body = Map::new();
    base_body.insert("event".to_owned(), signed_ev.event_json);
    base_body.insert("body".to_owned(), signed_ev.body_json);
    base_body.insert(
        "authorizingContainerPathRefs".to_owned(),
        access.authorizing_container_path_refs.clone(),
    );
    base_body.insert(
        "contentKeyBundle".to_owned(),
        crate::json_obj! {
            "contentKeyEpoch": plan.content_key_epoch,
            "targetHash": &target_hash,
            "targets": wrapped_targets,
        },
    );
    base_body.insert(
        "stagedBlob".to_owned(),
        crate::json_obj! {
            "stageId": stage_id,
            "writeHeader": signed_hdr.header_json,
        },
    );
    Ok(PreparedBindEnvelope {
        base_body,
        binding_id: binding_id.to_owned(),
        blob_id: plan.blob_id.clone(),
        document_id: document_id.as_str().to_owned(),
        slot_id: slot_id.to_owned(),
        expected_binding_id: expected_binding_id.map(str::to_owned),
        document_manifest_hash: access.document_manifest_hash.clone(),
        blob_access_manifest_hash,
        target_hash,
        content_key_epoch: plan.content_key_epoch,
        event_hash: signed_ev.event_hash,
        write_header_hash: signed_hdr.header_hash,
    })
}

pub(super) enum BindLoopOutcome {
    Bound {
        ack: Box<BlobAttachmentBindAck>,
        doc_refreshes: u32,
    },
    Abandoned,
    AccessStateStale,
    DocumentChangedExhausted,
}

pub(super) fn bind_with_document_version_retries<S, H, K, FVer>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_id: &str,
    env: &PreparedBindEnvelope,
    carried_doc_sync: Option<CarriedDocumentSyncRef<'_>>,
    resolve_version: &mut FVer,
) -> Result<BindLoopOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    FVer: FnMut(
        &mut SyncHttpClient<'_, H, K>,
        bool,
    ) -> Result<Option<VerifiedDocumentBindVersion>, SyncError>,
{
    let mut carried = carried_doc_sync;
    for refreshes in 0..=MAX_DOCUMENT_VERSION_REFRESHES {
        let Some(ver) = resolve_version(client, refreshes > 0)? else {
            return Ok(BindLoopOutcome::Abandoned);
        };
        let mut req_map = env.base_body.clone();
        req_map.insert(
            "documentVersionVector".to_owned(),
            Value::String(ver.document_version_vector),
        );
        if let Some(cursor) = ver.processed_through_update_id {
            req_map.insert("processedThroughUpdateId".to_owned(), Value::String(cursor));
        }
        let attempt = if let Some(sync_val) = carried {
            let mut carried_map = req_map.clone();
            carried_map.insert("documentSync".to_owned(), sync_val.to_owned_value());
            match post_blob_attachment_bind(storage, client, blob_id, &Value::Object(carried_map)) {
                Ok(ack) => Ok(ack),
                Err(ref err) if is_refused_carried_bind(err) => {
                    carried = None;
                    post_blob_attachment_bind(storage, client, blob_id, &Value::Object(req_map))
                }
                Err(err) => Err(err),
            }
        } else {
            post_blob_attachment_bind(storage, client, blob_id, &Value::Object(req_map))
        };
        match attempt {
            Ok(ack) => {
                assert_bind_ack_matches(&ack, env)?;
                return Ok(BindLoopOutcome::Bound {
                    ack: Box::new(ack),
                    doc_refreshes: refreshes,
                });
            }
            Err(ref err) if is_attachment_access_state_stale(err) => {
                return Ok(BindLoopOutcome::AccessStateStale);
            }
            Err(ref err) if is_attachment_document_changed(err) => {
                if refreshes >= MAX_DOCUMENT_VERSION_REFRESHES {
                    return Ok(BindLoopOutcome::DocumentChangedExhausted);
                }
            }
            Err(err) => return Err(err),
        }
    }
    Ok(BindLoopOutcome::DocumentChangedExhausted)
}

pub(crate) fn assert_bind_ack_matches(
    ack: &BlobAttachmentBindAck,
    env: &PreparedBindEnvelope,
) -> Result<(), SyncError> {
    if ack.binding_id != env.binding_id
        || ack.blob_id != env.blob_id
        || ack.document_id != env.document_id
        || ack.slot_id != env.slot_id
        || ack.previous_binding_id != env.expected_binding_id
        || ack.document_manifest_hash != env.document_manifest_hash
        || ack.blob_access_manifest_hash != env.blob_access_manifest_hash
        || ack.blob_key_target_hash != env.target_hash
        || ack.content_key_epoch != env.content_key_epoch
        || ack.event_hash != env.event_hash
        || ack.write_header_hash != env.write_header_hash
    {
        return Err(SyncError::crypto(
            "blob attachment bind ack did not match signed request",
        ));
    }
    Ok(())
}
