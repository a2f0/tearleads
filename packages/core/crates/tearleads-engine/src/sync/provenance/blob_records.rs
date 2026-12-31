//! Extraction of verified `attachment.bind` / `attachment.detach` and blob
//! `WriteHeader` uploader provenance records for `blob_verified_attribution`.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord, record_blob_verified_attribution,
};

use super::provenance_parse::{
    BlobRecordMeta, build_blob_record, extract_uploader_from_write_header, opt_nonempty,
};
use crate::sync::attachments::{
    BlobAttachmentBindAck, BlobAttachmentSummaryWire, PreparedBindEnvelope,
};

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
    let uploader = extract_uploader_from_write_header(&wire.write_header, write_header_hash);
    let previous_binding_id = body.map_or(wire.previous_binding_id.as_deref(), |b| {
        opt_nonempty(b, "previousBindingId")
    });
    let document_manifest_hash = body
        .and_then(|b| opt_nonempty(b, "documentManifestHash"))
        .unwrap_or(&wire.document_manifest_hash);
    build_blob_record(
        event,
        BlobRecordMeta {
            blob_id: &wire.blob_id,
            event_hash,
            document_id,
            local_id,
            slot_id: &wire.slot_id,
            binding_id: &wire.binding_id,
            previous_binding_id,
            event_type: BlobAttributionEventType::Bind,
            document_manifest_hash,
            uploader,
        },
    )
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
    let uploader = prepared
        .base_body
        .get("stagedBlob")
        .and_then(|s| s.get("writeHeader"))
        .and_then(|hdr| extract_uploader_from_write_header(hdr, Some(&ack.write_header_hash)));
    build_blob_record(
        event,
        BlobRecordMeta {
            blob_id: &ack.blob_id,
            event_hash: &ack.event_hash,
            document_id: &ack.document_id,
            local_id,
            slot_id: &ack.slot_id,
            binding_id: &ack.binding_id,
            previous_binding_id: ack.previous_binding_id.as_deref(),
            event_type: BlobAttributionEventType::Bind,
            document_manifest_hash: &ack.document_manifest_hash,
            uploader,
        },
    )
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
    build_blob_record(
        input.event_json,
        BlobRecordMeta {
            blob_id: input.blob_id,
            event_hash: input.event_hash,
            document_id: input.document_id,
            local_id: input.local_id,
            slot_id: input.slot_id,
            binding_id: input.binding_id,
            previous_binding_id: None,
            event_type: BlobAttributionEventType::Detach,
            document_manifest_hash: input.document_manifest_hash,
            uploader: None,
        },
    )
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
