//! Per-kind structural validation and canonical [`Draft`] serialization for
//! `v1` transparency leaves.

use super::frame::digest_from_hex;
use super::leaf::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentHeadLeaf,
    DocumentContentKeyBundleLeaf, MAX_TRANSPARENCY_SAFE_INT, PrincipalPolicyHeadLeaf,
    PurgeProofLeaf, RootIdentityPopLeaf, TRANSPARENCY_LEAF_VERSION,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyManifestObjectKind,
    UserDeviceStateHeadLeaf,
};
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, refuse};

#[allow(clippy::cast_precision_loss)]
const fn safe_u64_to_f64(value: u64) -> f64 {
    value as f64
}

pub(super) fn validate_non_empty(value: &str, label: &str) -> KeyingResult<()> {
    if value.is_empty() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a non-empty string"),
        );
    }
    Ok(())
}

pub(super) fn validate_key_segment(value: &str, label: &str) -> KeyingResult<()> {
    validate_non_empty(value, label)?;
    if value.contains(':') {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must not contain ':'"),
        );
    }
    Ok(())
}

pub(super) fn validate_hex_digest(value: &str, label: &str) -> KeyingResult<()> {
    if digest_from_hex(value).is_none() {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            format!("{label} must be a 64-character lowercase hex hash"),
        );
    }
    Ok(())
}

fn validate_positive_safe_u64(value: u64, label: &str) -> KeyingResult<()> {
    if value == 0 || value > MAX_TRANSPARENCY_SAFE_INT {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a positive safe integer"),
        );
    }
    Ok(())
}

fn validate_counter_prev_hash(
    counter: u64,
    prev_hash: Option<&str>,
    counter_label: &str,
    prev_label: &str,
) -> KeyingResult<()> {
    validate_positive_safe_u64(counter, counter_label)?;
    match (counter, prev_hash) {
        (1, None) => Ok(()),
        (1, Some(_)) => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{prev_label} must be null when {counter_label} is 1"),
        ),
        (_, None) => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{prev_label} must be present when {counter_label} is greater than 1"),
        ),
        (_, Some(hash)) => validate_hex_digest(hash, prev_label),
    }
}

pub(super) fn validate_leaf(leaf: &TransparencyLeaf) -> KeyingResult<()> {
    match leaf {
        TransparencyLeaf::RootIdentityPop(v) => validate_root_identity_pop(v),
        TransparencyLeaf::UserDeviceStateHead(v) => validate_user_device_state_head(v),
        TransparencyLeaf::PrincipalPolicyHead(v) => validate_principal_policy_head(v),
        TransparencyLeaf::AccessManifestHead(v) => validate_access_manifest_head(v),
        TransparencyLeaf::DocumentContentKeyBundle(v) => validate_document_content_key_bundle(v),
        TransparencyLeaf::AttachmentBindingEvent(v) => validate_attachment_binding_event(v),
        TransparencyLeaf::PurgeProof(v) => validate_purge_proof(v),
        TransparencyLeaf::DocumentContentHead(v) => validate_document_content_head(v),
    }
}

fn leaf_draft<'a, const N: usize>(
    leaf: &'a TransparencyLeaf,
    extra: [(&'static str, Draft<'a>); N],
) -> Draft<'a> {
    let mut entries = Vec::with_capacity(4 + N);
    entries.push((
        std::borrow::Cow::Borrowed("version"),
        f64::from(TRANSPARENCY_LEAF_VERSION).into(),
    ));
    entries.push((
        std::borrow::Cow::Borrowed("leafKind"),
        leaf.kind().as_str().into(),
    ));
    entries.push((
        std::borrow::Cow::Borrowed("objectKey"),
        leaf.object_key().into(),
    ));
    entries.push((
        std::borrow::Cow::Borrowed("prevHash"),
        leaf.prev_hash().map(str::to_owned).into(),
    ));
    for (name, val) in extra {
        entries.push((std::borrow::Cow::Borrowed(name), val));
    }
    Draft::Object(entries)
}

pub(super) fn draft_leaf(leaf: &TransparencyLeaf) -> Draft<'_> {
    match leaf {
        TransparencyLeaf::RootIdentityPop(v) => draft_root_identity_pop(leaf, v),
        TransparencyLeaf::UserDeviceStateHead(v) => draft_user_device_state_head(leaf, v),
        TransparencyLeaf::PrincipalPolicyHead(v) => draft_principal_policy_head(leaf, v),
        TransparencyLeaf::AccessManifestHead(v) => draft_access_manifest_head(leaf, v),
        TransparencyLeaf::DocumentContentKeyBundle(v) => draft_document_content_key_bundle(leaf, v),
        TransparencyLeaf::AttachmentBindingEvent(v) => draft_attachment_binding_event(leaf, v),
        TransparencyLeaf::PurgeProof(v) => draft_purge_proof(leaf, v),
        TransparencyLeaf::DocumentContentHead(v) => draft_document_content_head(leaf, v),
    }
}

fn draft_root_identity_pop<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a RootIdentityPopLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("userId", v.user_id.as_str().into()),
            (
                "rootSigningKeyFingerprint",
                v.root_signing_key_fingerprint.as_str().into(),
            ),
            (
                "rootRecoveryKeyFingerprint",
                v.root_recovery_key_fingerprint.as_str().into(),
            ),
            (
                "identityBundleFingerprint",
                v.identity_bundle_fingerprint.as_str().into(),
            ),
            ("statementHash", v.statement_hash.as_str().into()),
        ],
    )
}

fn draft_user_device_state_head<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a UserDeviceStateHeadLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("userId", v.user_id.as_str().into()),
            (
                "deviceStateVersion",
                safe_u64_to_f64(v.device_state_version).into(),
            ),
            ("stateHash", v.state_hash.as_str().into()),
            ("keyEpoch", safe_u64_to_f64(v.key_epoch).into()),
            (
                "userEncryptionKeyFingerprint",
                v.user_encryption_key_fingerprint.as_str().into(),
            ),
        ],
    )
}

fn draft_principal_policy_head<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a PrincipalPolicyHeadLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("organizationId", v.organization_id.as_str().into()),
            ("principalType", v.principal_type.as_str().into()),
            ("principalId", v.principal_id.as_str().into()),
            ("policyVersion", safe_u64_to_f64(v.policy_version).into()),
            ("keyEpoch", safe_u64_to_f64(v.key_epoch).into()),
            ("stateHash", v.state_hash.as_str().into()),
            ("keyFingerprint", v.key_fingerprint.as_str().into()),
        ],
    )
}

fn draft_access_manifest_head<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a AccessManifestHeadLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("objectKind", v.object_kind.as_str().into()),
            ("objectId", v.object_id.as_str().into()),
            ("organizationId", v.organization_id.as_str().into()),
            ("epoch", safe_u64_to_f64(v.epoch).into()),
            ("manifestHash", v.manifest_hash.as_str().into()),
        ],
    )
}

fn draft_document_content_key_bundle<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a DocumentContentKeyBundleLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("documentId", v.document_id.as_str().into()),
            ("organizationId", v.organization_id.as_str().into()),
            (
                "contentKeyEpoch",
                safe_u64_to_f64(v.content_key_epoch).into(),
            ),
            ("bundleHash", v.bundle_hash.as_str().into()),
            (
                "linkSetManifestHash",
                v.link_set_manifest_hash.as_str().into(),
            ),
            (
                "contentKeyCommitment",
                v.content_key_commitment.as_str().into(),
            ),
        ],
    )
}

fn draft_attachment_binding_event<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a AttachmentBindingEventLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("organizationId", v.organization_id.as_str().into()),
            ("documentId", v.document_id.as_str().into()),
            ("slotIdHash", v.slot_id_hash.as_str().into()),
            ("blobId", v.blob_id.as_str().into()),
            ("bindingId", v.binding_id.as_str().into()),
            ("previousBindingId", v.previous_binding_id.clone().into()),
            ("eventType", v.event_type.as_str().into()),
            ("eventHash", v.event_hash.as_str().into()),
            (
                "documentManifestHash",
                v.document_manifest_hash.as_str().into(),
            ),
        ],
    )
}

fn draft_purge_proof<'a>(leaf: &'a TransparencyLeaf, v: &'a PurgeProofLeaf) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("objectKind", v.object_kind.as_str().into()),
            ("objectId", v.object_id.as_str().into()),
            ("organizationId", v.organization_id.as_str().into()),
            ("eventHash", v.event_hash.as_str().into()),
            ("sourceContainerId", v.source_container_id.clone().into()),
        ],
    )
}

fn draft_document_content_head<'a>(
    leaf: &'a TransparencyLeaf,
    v: &'a DocumentContentHeadLeaf,
) -> Draft<'a> {
    leaf_draft(
        leaf,
        [
            ("documentId", v.document_id.as_str().into()),
            ("organizationId", v.organization_id.as_str().into()),
            ("sequence", safe_u64_to_f64(v.sequence).into()),
            ("writeHeaderHash", v.write_header_hash.as_str().into()),
            (
                "committedVersionVectorHash",
                v.committed_version_vector_hash.as_str().into(),
            ),
        ],
    )
}

fn validate_root_identity_pop(leaf: &RootIdentityPopLeaf) -> KeyingResult<()> {
    validate_key_segment(&leaf.user_id, "root_identity_pop.userId")?;
    for (val, name) in [
        (
            &leaf.root_signing_key_fingerprint,
            "root_identity_pop.rootSigningKeyFingerprint",
        ),
        (
            &leaf.root_recovery_key_fingerprint,
            "root_identity_pop.rootRecoveryKeyFingerprint",
        ),
        (
            &leaf.identity_bundle_fingerprint,
            "root_identity_pop.identityBundleFingerprint",
        ),
        (&leaf.statement_hash, "root_identity_pop.statementHash"),
    ] {
        validate_hex_digest(val, name)?;
    }
    Ok(())
}

fn validate_user_device_state_head(leaf: &UserDeviceStateHeadLeaf) -> KeyingResult<()> {
    validate_key_segment(&leaf.user_id, "user_device_state_head.userId")?;
    validate_counter_prev_hash(
        leaf.device_state_version,
        leaf.prev_hash.as_deref(),
        "user_device_state_head.deviceStateVersion",
        "user_device_state_head.prevHash",
    )?;
    validate_positive_safe_u64(leaf.key_epoch, "user_device_state_head.keyEpoch")?;
    validate_hex_digest(&leaf.state_hash, "user_device_state_head.stateHash")?;
    validate_hex_digest(
        &leaf.user_encryption_key_fingerprint,
        "user_device_state_head.userEncryptionKeyFingerprint",
    )
}

fn validate_principal_policy_head(leaf: &PrincipalPolicyHeadLeaf) -> KeyingResult<()> {
    validate_key_segment(
        &leaf.organization_id,
        "principal_policy_head.organizationId",
    )?;
    validate_key_segment(&leaf.principal_id, "principal_policy_head.principalId")?;
    if leaf.principal_type == ManagedPrincipalKind::Organization
        && leaf.organization_id != leaf.principal_id
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "principal_policy_head.organizationId must equal principalId for organization principals",
        );
    }
    validate_counter_prev_hash(
        leaf.policy_version,
        leaf.prev_hash.as_deref(),
        "principal_policy_head.policyVersion",
        "principal_policy_head.prevHash",
    )?;
    validate_positive_safe_u64(leaf.key_epoch, "principal_policy_head.keyEpoch")?;
    validate_hex_digest(&leaf.state_hash, "principal_policy_head.stateHash")?;
    validate_hex_digest(
        &leaf.key_fingerprint,
        "principal_policy_head.keyFingerprint",
    )
}

fn validate_access_manifest_head(leaf: &AccessManifestHeadLeaf) -> KeyingResult<()> {
    validate_key_segment(&leaf.organization_id, "access_manifest_head.organizationId")?;
    validate_key_segment(&leaf.object_id, "access_manifest_head.objectId")?;
    validate_counter_prev_hash(
        leaf.epoch,
        leaf.prev_hash.as_deref(),
        "access_manifest_head.epoch",
        "access_manifest_head.prevHash",
    )?;
    validate_hex_digest(&leaf.manifest_hash, "access_manifest_head.manifestHash")
}

fn validate_document_content_key_bundle(leaf: &DocumentContentKeyBundleLeaf) -> KeyingResult<()> {
    validate_key_segment(
        &leaf.organization_id,
        "document_content_key_bundle.organizationId",
    )?;
    validate_key_segment(&leaf.document_id, "document_content_key_bundle.documentId")?;
    validate_counter_prev_hash(
        leaf.content_key_epoch,
        leaf.prev_hash.as_deref(),
        "document_content_key_bundle.contentKeyEpoch",
        "document_content_key_bundle.prevHash",
    )?;
    for (val, name) in [
        (&leaf.bundle_hash, "document_content_key_bundle.bundleHash"),
        (
            &leaf.link_set_manifest_hash,
            "document_content_key_bundle.linkSetManifestHash",
        ),
        (
            &leaf.content_key_commitment,
            "document_content_key_bundle.contentKeyCommitment",
        ),
    ] {
        validate_hex_digest(val, name)?;
    }
    Ok(())
}

fn validate_attachment_binding_event(leaf: &AttachmentBindingEventLeaf) -> KeyingResult<()> {
    validate_key_segment(
        &leaf.organization_id,
        "attachment_binding_event.organizationId",
    )?;
    validate_key_segment(&leaf.document_id, "attachment_binding_event.documentId")?;
    validate_hex_digest(&leaf.slot_id_hash, "attachment_binding_event.slotIdHash")?;
    validate_non_empty(&leaf.blob_id, "attachment_binding_event.blobId")?;
    validate_non_empty(&leaf.binding_id, "attachment_binding_event.bindingId")?;
    if let Some(prev_hash) = leaf.prev_hash.as_deref() {
        validate_hex_digest(prev_hash, "attachment_binding_event.prevHash")?;
    }
    if let Some(prev_id) = leaf.previous_binding_id.as_deref() {
        validate_non_empty(prev_id, "attachment_binding_event.previousBindingId")?;
        if prev_id == leaf.binding_id {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "attachment_binding_event.previousBindingId must differ from bindingId",
            );
        }
    }
    match leaf.event_type {
        TransparencyAttachmentEventType::Detach => {
            if leaf.prev_hash.is_none() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "attachment_binding_event.prevHash must be present for attachment.detach",
                );
            }
            if leaf.previous_binding_id.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "attachment_binding_event.previousBindingId must be null for attachment.detach",
                );
            }
        }
        TransparencyAttachmentEventType::Bind => {
            if leaf.prev_hash.is_none() && leaf.previous_binding_id.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "attachment_binding_event.previousBindingId must be null on initial bind",
                );
            }
        }
    }
    validate_hex_digest(&leaf.event_hash, "attachment_binding_event.eventHash")?;
    validate_hex_digest(
        &leaf.document_manifest_hash,
        "attachment_binding_event.documentManifestHash",
    )
}

fn validate_purge_proof(leaf: &PurgeProofLeaf) -> KeyingResult<()> {
    validate_key_segment(&leaf.organization_id, "purge_proof.organizationId")?;
    validate_key_segment(&leaf.object_id, "purge_proof.objectId")?;
    validate_hex_digest(&leaf.prev_hash, "purge_proof.prevHash")?;
    validate_hex_digest(&leaf.event_hash, "purge_proof.eventHash")?;
    match (leaf.object_kind, leaf.source_container_id.as_deref()) {
        (TransparencyManifestObjectKind::Container, Some(_)) => refuse(
            KeyingVerificationCode::InvalidShape,
            "purge_proof.sourceContainerId must be null when objectKind is container",
        ),
        (TransparencyManifestObjectKind::Document, Some(container_id)) => {
            validate_key_segment(container_id, "purge_proof.sourceContainerId")
        }
        (_, None) => Ok(()),
    }
}

fn validate_document_content_head(leaf: &DocumentContentHeadLeaf) -> KeyingResult<()> {
    validate_key_segment(
        &leaf.organization_id,
        "document_content_head.organizationId",
    )?;
    validate_key_segment(&leaf.document_id, "document_content_head.documentId")?;
    validate_positive_safe_u64(leaf.sequence, "document_content_head.sequence")?;
    if let Some(prev_hash) = leaf.prev_hash.as_deref() {
        validate_hex_digest(prev_hash, "document_content_head.prevHash")?;
    }
    validate_hex_digest(
        &leaf.write_header_hash,
        "document_content_head.writeHeaderHash",
    )?;
    validate_hex_digest(
        &leaf.committed_version_vector_hash,
        "document_content_head.committedVersionVectorHash",
    )
}
