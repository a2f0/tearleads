//! Attachment blob v2 encryption, R2 multipart staging, ML-DSA-87 binding &
//! detach events, verified hydration, and removed-slot detach reconciliation.

mod detach;
mod envelope;
mod hydrate;
mod keys;
mod local_files;
mod parts;
mod sign;
mod unused_files;
mod upload;
mod upload_bind;
mod upload_stage;
mod verify;
mod verify_anchor;
mod wire_http;
mod wire_parse;
mod wire_types;

pub(crate) use self::hydrate::{
    decrypt_verified_binding_bytes, rejected_binding_key, slots_to_hydrate,
};
pub(crate) use self::local_files::{
    HeldSlots, cleanup_prior_thumbnails, delete_unnamed_local_file, forget_fetched_again,
    holds_every_attachment, list_held_slots, map_blob_persist_err, missing_blob_binding_key,
    repair_attempted_binding_key, store_downloaded_file,
};
pub(crate) use self::upload::persist_bound_attachment;
pub(crate) use self::upload_bind::{
    BindEnvelopeInput, PreparedBindEnvelope, assert_bind_ack_matches, build_signed_bind_envelope,
};
pub(crate) use self::upload_stage::{
    create_fresh_upload_identity, ensure_persisted_upload_identity, is_part_grant_fresh,
    persist_stage_id, prepare_first_stage_parts,
};
#[cfg(test)]
pub(in crate::sync) use self::verify::resolve_identity_pk;
pub(crate) use self::verify_anchor::verify_self_authored_adopted_binding;
pub(crate) use self::wire_http::{
    parse_blob_attachment_bind_ack, parse_document_attachments_list,
    verify_blob_attachment_detach_ack,
};
#[cfg(test)]
pub(in crate::sync) use self::wire_parse::parse_signer_identity_from_json;
pub(crate) use self::wire_parse::{
    parse_download_descriptor, parse_multipart_stage, parse_part_grant,
    parse_recoverable_document_attachments_list,
};

pub use self::detach::{
    DetachReconcileInput, DetachReconcileReport, reconcile_removed_attachment_slots,
};
pub(crate) use self::envelope::open_blob_v2_chunks;
pub use self::envelope::{
    BlobEncryptionPlan, ParsedBlobV2Envelope, decrypt_blob_v2_bytes, parse_blob_v2_envelope,
    prepare_blob_encryption,
};
pub use self::hydrate::{
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, HydratedAttachmentResult,
    hydrate_document_attachments, hydrate_document_attachments_with_authorizations,
};
pub use self::keys::{
    BLOB_CONTENT_KEY_KEM_WRAP_SUITE, BlobAccessManifestInput, BlobContentKeyTargetRef,
    compute_blob_access_manifest_hash, compute_blob_target_hash,
    unwrap_blob_content_key_from_targets, wrap_blob_content_key_targets,
};
pub use self::local_files::{
    intact_file_length, local_file_key, purge_blob_thumbnails, seed_file_key,
};

pub use self::parts::{
    EncryptedUploadPartsLayout, MAX_MULTIPART_BLOB_PART_BYTES, compute_blob_chunk_count,
    compute_blob_content_metadata_hash, compute_blob_encrypted_byte_length,
};
pub use self::sign::{
    AttachmentEventSignInput, AttachmentEventSigner, BlobWriteHeaderSignInput,
    SignedAttachmentAccessEvent, sign_blob_attachment_bind_event,
    sign_blob_attachment_detach_event, sign_blob_attachment_write_header,
};
pub use self::unused_files::{delete_unused_files, queue_file_before_storing};
pub(crate) use self::upload::stale_access_exhausted;
pub use self::upload::{
    AttachmentAccessMaterial, AttachmentUploadInput, AttachmentUploadOutcome,
    MAX_ACCESS_STATE_REFRESHES, MAX_DOCUMENT_VERSION_REFRESHES, VerifiedDocumentBindVersion,
    upload_and_bind_document_attachment,
};
pub use self::upload_bind::AttachmentUploadPorts;
pub use self::verify::{
    AttachmentBindingVerifyInput, VerifiedBlobKekProjection,
    verify_attachment_binding_and_write_header, verify_blob_kek_targets_projection,
};
pub use self::wire_http::{
    download_encrypted_blob_bytes, get_multipart_blob_stage, initiate_multipart_blob_stage,
    list_document_attachments, post_blob_attachment_bind, post_blob_attachment_detach,
    request_multipart_part_upload_grant, upload_multipart_part_to_signed_url,
};
pub use self::wire_parse::{parse_blob_kek_targets_wire, parse_blob_wrapped_key_targets};
pub use self::wire_types::{
    BlobAttachmentBindAck, BlobAttachmentDetachAck, BlobAttachmentSummaryWire,
    BlobDownloadDescriptorWire, BlobDownloadSourceWire, BlobKekTargetsWire, BlobWrappedKeyTarget,
    MAX_MULTIPART_FIRST_PARTS, MultipartFirstPartRequest, MultipartPartUploadGrantWire,
    MultipartStageStatusWire, MultipartUploadedPartWire, RecoverableBlobAttachmentSummaryWire,
    is_attachment_access_state_stale, is_attachment_document_changed,
    is_multipart_stage_replaceable, is_refused_carried_bind,
};
