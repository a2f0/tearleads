//! Strict canonical JSON parsing for `v1` transparency leaves and framed leaf
//! bytes.

use super::json_read::{
    check_version, expect_exact_object, read_hash, read_nullable_hash, read_nullable_string,
    read_positive_u64, read_str_field, read_string,
};
use super::leaf::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentHeadLeaf,
    DocumentContentKeyBundleLeaf, PrincipalPolicyHeadLeaf, PurgeProofLeaf, RootIdentityPopLeaf,
    TRANSPARENCY_LEAF_VERSION, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyLeafKind, TransparencyManifestObjectKind, UserDeviceStateHeadLeaf,
};
use crate::canonical::{
    CanonicalJson, CanonicalObject, KeyingHashDomain, parse_canonical_json_within,
};
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};

const LABEL: &str = "transparency leaf";

/// Parses and validates a `v1` transparency leaf payload from JSON text.
///
/// Enforces exact keys, `version == 1`, valid `leafKind`, exact match between
/// the carried `objectKey` and the derived canonical `objectKey`, and all
/// per-kind invariants.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `object_mismatch` if the JSON is malformed or violates the leaf contract.
pub fn parse_transparency_leaf(json: &str) -> KeyingResult<TransparencyLeaf> {
    let value = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
    parse_leaf_value(&value)
}

/// Parses and validates a complete domain-framed transparency leaf byte slice
/// (`{"domain":"tearleads.keying.transparency-leaf","payload":{...}}`),
/// additionally verifying exact canonical byte equivalence.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `invalid_domain`, `hash_mismatch`, or
/// `object_mismatch` if the frame is not canonical or violates the contract.
pub fn parse_transparency_leaf_frame(frame_bytes: &[u8]) -> KeyingResult<TransparencyLeaf> {
    let text = std::str::from_utf8(frame_bytes).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "transparency leaf frame must be valid UTF-8",
        )
    })?;
    let value = parse_canonical_json_within(text, MAX_KEYING_ARTIFACT_VALUES)?;
    let record = expect_exact_object(&value, &["domain", "payload"], "transparency leaf frame")?;
    if read_string(record, "domain", "transparency leaf frame")?
        != KeyingHashDomain::TransparencyLeaf.as_str()
    {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "transparency leaf frame.domain is unsupported",
        );
    }
    let payload = record.get("payload").ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "transparency leaf frame.payload is missing",
        )
    })?;
    let leaf = parse_leaf_value(payload)?;
    if leaf.canonical_frame_bytes()?.as_slice() != frame_bytes {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency leaf frame is not in canonical JSON form",
        );
    }
    Ok(leaf)
}

fn parse_leaf_value(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let CanonicalJson::Object(record) = value else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency leaf must be an object",
        );
    };
    let kind = read_enum(record, "leafKind", LABEL, TransparencyLeafKind::parse)?;

    let leaf = match kind {
        TransparencyLeafKind::RootIdentityPop => parse_root_identity_pop(value)?,
        TransparencyLeafKind::UserDeviceStateHead => parse_user_device_state_head(value)?,
        TransparencyLeafKind::PrincipalPolicyHead => parse_principal_policy_head(value)?,
        TransparencyLeafKind::AccessManifestHead => parse_access_manifest_head(value)?,
        TransparencyLeafKind::DocumentContentKeyBundle => parse_document_content_key_bundle(value)?,
        TransparencyLeafKind::AttachmentBindingEvent => parse_attachment_binding_event(value)?,
        TransparencyLeafKind::PurgeProof => parse_purge_proof(value)?,
        TransparencyLeafKind::DocumentContentHead => parse_document_content_head(value)?,
    };
    leaf.validate()?;
    if read_string(record, "objectKey", LABEL)? != leaf.object_key() {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "transparency leaf.objectKey does not match canonical object key",
        );
    }
    Ok(leaf)
}

#[inline(never)]
fn unsupported_enum_error(label: &str, key: &str) -> KeyingRefusal {
    KeyingRefusal::verification(
        KeyingVerificationCode::InvalidDomain,
        format!("{label}.{key} is unsupported"),
    )
}

fn read_enum<T>(
    record: &CanonicalObject<'_>,
    key: &str,
    label: &str,
    parse: fn(&str) -> Option<T>,
) -> KeyingResult<T> {
    parse(read_str_field(record, key)).ok_or_else(|| unsupported_enum_error(label, key))
}

#[inline(never)]
fn begin_leaf<'a>(
    value: &'a CanonicalJson<'a>,
    extra_keys: &[&str],
    label: &str,
) -> KeyingResult<&'a CanonicalObject<'a>> {
    let mut keys = Vec::with_capacity(4 + extra_keys.len());
    keys.extend_from_slice(&["leafKind", "objectKey", "prevHash", "version"]);
    keys.extend_from_slice(extra_keys);
    let record = expect_exact_object(value, &keys, label)?;
    check_version(record, TRANSPARENCY_LEAF_VERSION, label)?;
    Ok(record)
}

#[inline(never)]
fn parse_root_identity_pop(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "root_identity_pop transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "identityBundleFingerprint",
            "rootRecoveryKeyFingerprint",
            "rootSigningKeyFingerprint",
            "statementHash",
            "userId",
        ],
        label,
    )?;
    if read_nullable_hash(r, "prevHash", label)?.is_some() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "root_identity_pop transparency leaf.prevHash must be null",
        );
    }
    Ok(TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: read_string(r, "userId", label)?,
        root_signing_key_fingerprint: read_hash(r, "rootSigningKeyFingerprint", label)?,
        root_recovery_key_fingerprint: read_hash(r, "rootRecoveryKeyFingerprint", label)?,
        identity_bundle_fingerprint: read_hash(r, "identityBundleFingerprint", label)?,
        statement_hash: read_hash(r, "statementHash", label)?,
    }))
}

#[inline(never)]
fn parse_user_device_state_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "user_device_state_head transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "deviceStateVersion",
            "keyEpoch",
            "stateHash",
            "userEncryptionKeyFingerprint",
            "userId",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::UserDeviceStateHead(
        UserDeviceStateHeadLeaf {
            user_id: read_string(r, "userId", label)?,
            device_state_version: read_positive_u64(r, "deviceStateVersion", label)?,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            state_hash: read_hash(r, "stateHash", label)?,
            key_epoch: read_positive_u64(r, "keyEpoch", label)?,
            user_encryption_key_fingerprint: read_hash(r, "userEncryptionKeyFingerprint", label)?,
        },
    ))
}

#[inline(never)]
fn parse_principal_policy_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "principal_policy_head transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "keyEpoch",
            "keyFingerprint",
            "organizationId",
            "policyVersion",
            "principalId",
            "principalType",
            "stateHash",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: read_string(r, "organizationId", label)?,
            principal_type: read_enum(r, "principalType", label, ManagedPrincipalKind::parse)?,
            principal_id: read_string(r, "principalId", label)?,
            policy_version: read_positive_u64(r, "policyVersion", label)?,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            key_epoch: read_positive_u64(r, "keyEpoch", label)?,
            state_hash: read_hash(r, "stateHash", label)?,
            key_fingerprint: read_hash(r, "keyFingerprint", label)?,
        },
    ))
}

#[inline(never)]
fn parse_access_manifest_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "access_manifest_head transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "epoch",
            "manifestHash",
            "objectId",
            "objectKind",
            "organizationId",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: read_enum(
                r,
                "objectKind",
                label,
                TransparencyManifestObjectKind::parse,
            )?,
            object_id: read_string(r, "objectId", label)?,
            organization_id: read_string(r, "organizationId", label)?,
            epoch: read_positive_u64(r, "epoch", label)?,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            manifest_hash: read_hash(r, "manifestHash", label)?,
        },
    ))
}

#[inline(never)]
fn parse_document_content_key_bundle(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "document_content_key_bundle transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "bundleHash",
            "contentKeyCommitment",
            "contentKeyEpoch",
            "documentId",
            "linkSetManifestHash",
            "organizationId",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: read_string(r, "documentId", label)?,
            organization_id: read_string(r, "organizationId", label)?,
            content_key_epoch: read_positive_u64(r, "contentKeyEpoch", label)?,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            bundle_hash: read_hash(r, "bundleHash", label)?,
            link_set_manifest_hash: read_hash(r, "linkSetManifestHash", label)?,
            content_key_commitment: read_hash(r, "contentKeyCommitment", label)?,
        },
    ))
}

#[inline(never)]
fn parse_attachment_binding_event(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "attachment_binding_event transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "bindingId",
            "blobId",
            "documentId",
            "documentManifestHash",
            "eventHash",
            "eventType",
            "organizationId",
            "previousBindingId",
            "slotIdHash",
        ],
        label,
    )?;
    let event_type = read_enum(
        r,
        "eventType",
        label,
        TransparencyAttachmentEventType::parse,
    )?;
    Ok(TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: read_string(r, "organizationId", label)?,
            document_id: read_string(r, "documentId", label)?,
            slot_id_hash: read_hash(r, "slotIdHash", label)?,
            blob_id: read_string(r, "blobId", label)?,
            binding_id: read_string(r, "bindingId", label)?,
            previous_binding_id: read_nullable_string(r, "previousBindingId", label)?,
            event_type,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            event_hash: read_hash(r, "eventHash", label)?,
            document_manifest_hash: read_hash(r, "documentManifestHash", label)?,
        },
    ))
}

#[inline(never)]
fn parse_purge_proof(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "purge_proof transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "eventHash",
            "objectId",
            "objectKind",
            "organizationId",
            "sourceContainerId",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: read_enum(
            r,
            "objectKind",
            label,
            TransparencyManifestObjectKind::parse,
        )?,
        object_id: read_string(r, "objectId", label)?,
        organization_id: read_string(r, "organizationId", label)?,
        prev_hash: read_hash(r, "prevHash", label)?,
        event_hash: read_hash(r, "eventHash", label)?,
        source_container_id: read_nullable_string(r, "sourceContainerId", label)?,
    }))
}

#[inline(never)]
fn parse_document_content_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let label = "document_content_head transparency leaf";
    let r = begin_leaf(
        value,
        &[
            "committedVersionVectorHash",
            "documentId",
            "organizationId",
            "sequence",
            "writeHeaderHash",
        ],
        label,
    )?;
    Ok(TransparencyLeaf::DocumentContentHead(
        DocumentContentHeadLeaf {
            document_id: read_string(r, "documentId", label)?,
            organization_id: read_string(r, "organizationId", label)?,
            sequence: read_positive_u64(r, "sequence", label)?,
            prev_hash: read_nullable_hash(r, "prevHash", label)?,
            write_header_hash: read_hash(r, "writeHeaderHash", label)?,
            committed_version_vector_hash: read_hash(r, "committedVersionVectorHash", label)?,
        },
    ))
}
