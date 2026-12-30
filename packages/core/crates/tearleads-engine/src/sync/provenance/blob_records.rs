//! Extraction of verified `attachment.bind` / `attachment.detach` and blob
//! `WriteHeader` uploader provenance records for `blob_verified_attribution`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, VerifiedBlobUploader,
    record_blob_verified_attribution,
};
use tearleads_client::repos::document_attribution::TransparencyProofCoords;

use crate::sync::attachments::{
    BlobAttachmentBindAck, BlobAttachmentSummaryWire, PreparedBindEnvelope,
};

use super::opt_nonempty;

fn extract_uploader_from_write_header(
    write_header: &Value,
    write_header_hash: Option<&str>,
) -> Option<VerifiedBlobUploader> {
    let user_id = opt_nonempty(write_header, "writerUserId")?;
    let device_id = opt_nonempty(write_header, "writerDeviceId")?;
    let key_fingerprint = opt_nonempty(write_header, "writerKeyFingerprint")?;
    let signed_at = opt_nonempty(write_header, "signedAt")?;
    Some(VerifiedBlobUploader {
        user_id: user_id.to_owned(),
        device_id: device_id.to_owned(),
        key_fingerprint: key_fingerprint.to_owned(),
        signed_at: signed_at.to_owned(),
        write_header_hash: write_header_hash
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    })
}

/// Extracts a verified [`BlobVerifiedAttributionRecord`] from a verified
/// [`BlobAttachmentSummaryWire`] (`attachment.bind` event + blob `WriteHeader`).
#[must_use]
pub(crate) fn extract_blob_bind_record_from_wire(
    wire: &BlobAttachmentSummaryWire,
    document_id: &str,
    local_id: Option<&str>,
    write_header_hash: Option<&str>,
) -> Option<BlobVerifiedAttributionRecord> {
    let event_hash = opt_nonempty(&wire.binding_event, "eventHash")?;
    let event = wire.binding_event.get("event")?;
    let body = wire.binding_event.get("body");
    let binder_user_id = opt_nonempty(event, "signerUserId")?;
    let binder_device_id = opt_nonempty(event, "signerDeviceId")?;
    let binder_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let binder_signed_at = opt_nonempty(event, "signedAt")?;
    let uploader = extract_uploader_from_write_header(&wire.write_header, write_header_hash);
    let previous_binding_id = body.map_or_else(
        || wire.previous_binding_id.clone(),
        |b| opt_nonempty(b, "previousBindingId").map(str::to_owned),
    );
    let document_manifest_hash = body
        .and_then(|b| opt_nonempty(b, "documentManifestHash"))
        .unwrap_or(&wire.document_manifest_hash)
        .to_owned();

    Some(BlobVerifiedAttributionRecord {
        blob_id: wire.blob_id.clone(),
        event_hash: event_hash.to_owned(),
        document_id: document_id.to_owned(),
        local_id: local_id.filter(|s| !s.is_empty()).map(str::to_owned),
        slot_id: wire.slot_id.clone(),
        binding_id: wire.binding_id.clone(),
        previous_binding_id,
        event_type: BlobAttributionEventType::Bind,
        binder_user_id: binder_user_id.to_owned(),
        binder_device_id: binder_device_id.to_owned(),
        binder_key_fingerprint: binder_key_fingerprint.to_owned(),
        binder_signed_at: binder_signed_at.to_owned(),
        uploader,
        document_manifest_hash,
        transparency: TransparencyProofCoords::default(),
    })
}

/// Extracts a verified [`BlobVerifiedAttributionRecord`] from an own-device
/// acknowledged bind (`PreparedBindEnvelope` + `BlobAttachmentBindAck`).
#[must_use]
pub(crate) fn extract_blob_bind_record_from_prepared(
    prepared: &PreparedBindEnvelope,
    ack: &BlobAttachmentBindAck,
    local_id: Option<&str>,
) -> Option<BlobVerifiedAttributionRecord> {
    let event = prepared.base_body.get("event")?;
    let binder_user_id = opt_nonempty(event, "signerUserId")?;
    let binder_device_id = opt_nonempty(event, "signerDeviceId")?;
    let binder_key_fingerprint = opt_nonempty(event, "signerKeyFingerprint")?;
    let binder_signed_at = opt_nonempty(event, "signedAt")?;
    let uploader = prepared
        .base_body
        .get("stagedBlob")
        .and_then(|s| s.get("writeHeader"))
        .and_then(|hdr| extract_uploader_from_write_header(hdr, Some(&ack.write_header_hash)));

    Some(BlobVerifiedAttributionRecord {
        blob_id: ack.blob_id.clone(),
        event_hash: ack.event_hash.clone(),
        document_id: ack.document_id.clone(),
        local_id: local_id.filter(|s| !s.is_empty()).map(str::to_owned),
        slot_id: ack.slot_id.clone(),
        binding_id: ack.binding_id.clone(),
        previous_binding_id: ack.previous_binding_id.clone(),
        event_type: BlobAttributionEventType::Bind,
        binder_user_id: binder_user_id.to_owned(),
        binder_device_id: binder_device_id.to_owned(),
        binder_key_fingerprint: binder_key_fingerprint.to_owned(),
        binder_signed_at: binder_signed_at.to_owned(),
        uploader,
        document_manifest_hash: ack.document_manifest_hash.clone(),
        transparency: TransparencyProofCoords::default(),
    })
}

/// Borrowed fields for extracting an own-device verified `attachment.detach`
/// provenance record.
pub(crate) struct BlobDetachEventRef<'a> {
    pub(crate) blob_id: &'a str,
    pub(crate) document_id: &'a str,
    pub(crate) local_id: Option<&'a str>,
    pub(crate) slot_id: &'a str,
    pub(crate) binding_id: &'a str,
    pub(crate) document_manifest_hash: &'a str,
    pub(crate) event_hash: &'a str,
    pub(crate) event_json: &'a Value,
}

/// Extracts a verified `attachment.detach` provenance record from an own-device
/// acknowledged detach event.
#[must_use]
pub(crate) fn extract_blob_detach_record(
    input: &BlobDetachEventRef<'_>,
) -> Option<BlobVerifiedAttributionRecord> {
    let binder_user_id = opt_nonempty(input.event_json, "signerUserId")?;
    let binder_device_id = opt_nonempty(input.event_json, "signerDeviceId")?;
    let binder_key_fingerprint = opt_nonempty(input.event_json, "signerKeyFingerprint")?;
    let binder_signed_at = opt_nonempty(input.event_json, "signedAt")?;
    Some(BlobVerifiedAttributionRecord {
        blob_id: input.blob_id.to_owned(),
        event_hash: input.event_hash.to_owned(),
        document_id: input.document_id.to_owned(),
        local_id: input.local_id.filter(|s| !s.is_empty()).map(str::to_owned),
        slot_id: input.slot_id.to_owned(),
        binding_id: input.binding_id.to_owned(),
        previous_binding_id: None,
        event_type: BlobAttributionEventType::Detach,
        binder_user_id: binder_user_id.to_owned(),
        binder_device_id: binder_device_id.to_owned(),
        binder_key_fingerprint: binder_key_fingerprint.to_owned(),
        binder_signed_at: binder_signed_at.to_owned(),
        uploader: None,
        document_manifest_hash: input.document_manifest_hash.to_owned(),
        transparency: TransparencyProofCoords::default(),
    })
}

/// Records one verified attachment wire summary into `blob_verified_attribution`.
pub(crate) fn record_verified_wire_binding<S: StoragePort + ?Sized>(
    storage: &mut S,
    wire: &BlobAttachmentSummaryWire,
    document_id: &str,
    local_id: Option<&str>,
) -> Result<(), RepoError> {
    let Some(rec) = extract_blob_bind_record_from_wire(wire, document_id, local_id, None) else {
        return Ok(());
    };
    record_blob_verified_attribution(storage, &[rec])
}
