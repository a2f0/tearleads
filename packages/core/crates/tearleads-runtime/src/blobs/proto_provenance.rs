//! Shared Protobuf encoders for verified blob/attachment and container/document
//! access-event provenance (`#4643` Phase 4b).

use tearleads_client::repos::blob_attribution::{
    BlobAttributionEventType, BlobVerifiedAttributionRecord,
};
use tearleads_client::repos::container_attribution::VerifiedAccessEventAttributionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_proto::engine::v1::{BlobVerifiedAttributionEvent, VerifiedAccessEventAttribution};

use crate::documents::proto_documents_attribution::resolve_device_label;

/// Encodes one [`BlobVerifiedAttributionRecord`] into its Protobuf wire form,
/// resolving own-device labels for both binder and uploader when applicable.
#[must_use]
pub(crate) fn encode_blob_attribution_event_proto(
    rec: &BlobVerifiedAttributionRecord,
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> BlobVerifiedAttributionEvent {
    let binder_device_label = resolve_device_label(
        &rec.binder_user_id,
        &rec.binder_device_id,
        own_user_id,
        device_labels,
    );
    let (
        uploader_user_id,
        uploader_device_id,
        uploader_device_label,
        uploader_key_fingerprint,
        uploader_signed_at,
        write_header_hash,
    ) = match rec.uploader.as_ref() {
        Some(up) => (
            Some(up.user_id.clone()),
            Some(up.device_id.clone()),
            resolve_device_label(&up.user_id, &up.device_id, own_user_id, device_labels),
            Some(up.key_fingerprint.clone()),
            Some(up.signed_at.clone()),
            up.write_header_hash.clone(),
        ),
        None => (None, None, None, None, None, None),
    };
    BlobVerifiedAttributionEvent {
        blob_id: rec.blob_id.clone(),
        event_hash: rec.event_hash.clone(),
        document_id: rec.document_id.clone(),
        local_id: rec.local_id.clone(),
        slot_id: rec.slot_id.clone(),
        binding_id: rec.binding_id.clone(),
        previous_binding_id: rec.previous_binding_id.clone(),
        event_type: rec.event_type.as_str().to_owned(),
        binder_user_id: rec.binder_user_id.clone(),
        binder_device_id: rec.binder_device_id.clone(),
        binder_device_label,
        binder_key_fingerprint: rec.binder_key_fingerprint.clone(),
        binder_signed_at: rec.binder_signed_at.clone(),
        uploader_user_id,
        uploader_device_id,
        uploader_device_label,
        uploader_key_fingerprint,
        uploader_signed_at,
        write_header_hash,
        document_manifest_hash: rec.document_manifest_hash.clone(),
        transparency_log_id: rec.transparency.log_id.clone(),
        transparency_tree_size: rec.transparency.tree_size,
        transparency_leaf_index: rec.transparency.leaf_index,
    }
}

/// Picks the latest verified `attachment.bind` provenance row matching a
/// `(local_id | document_id, slot_id)` reference within one blob's history.
#[must_use]
pub(crate) fn find_latest_bind_for_reference<'a>(
    events: &'a [BlobVerifiedAttributionRecord],
    document_id: Option<&str>,
    local_id: &str,
    slot_id: &str,
) -> Option<&'a BlobVerifiedAttributionRecord> {
    events.iter().rev().find(|ev| {
        ev.event_type == BlobAttributionEventType::Bind
            && ev.slot_id == slot_id
            && (document_id.is_some_and(|did| !did.is_empty() && ev.document_id == did)
                || ev.local_id.as_deref() == Some(local_id))
    })
}

/// Encodes one [`VerifiedAccessEventAttributionRecord`] into its Protobuf wire form.
#[must_use]
pub(crate) fn encode_access_event_attribution_proto(
    rec: VerifiedAccessEventAttributionRecord,
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> VerifiedAccessEventAttribution {
    let signer_device_label = resolve_device_label(
        &rec.signer_user_id,
        &rec.signer_device_id,
        own_user_id,
        device_labels,
    );
    VerifiedAccessEventAttribution {
        object_kind: rec.object_kind.as_str().to_owned(),
        object_id: rec.object_id,
        event_hash: rec.event_hash,
        organization_id: rec.organization_id,
        epoch: rec.epoch,
        manifest_hash: rec.manifest_hash,
        previous_manifest_hash: rec.previous_manifest_hash,
        event_id: rec.event_id,
        event_type: rec.event_type,
        signer_user_id: rec.signer_user_id,
        signer_device_id: rec.signer_device_id,
        signer_device_label,
        signer_key_fingerprint: rec.signer_key_fingerprint,
        signed_at: rec.signed_at,
        detail_json: rec.detail_json,
        transparency_log_id: rec.transparency.log_id,
        transparency_tree_size: rec.transparency.tree_size,
        transparency_leaf_index: rec.transparency.leaf_index,
    }
}
