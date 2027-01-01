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

struct LeafReader<'a> {
    record: &'a CanonicalObject<'a>,
    label: &'static str,
}

impl<'a> LeafReader<'a> {
    #[inline(never)]
    fn begin(
        value: &'a CanonicalJson<'a>,
        extra_keys: &[&str],
        label: &'static str,
    ) -> KeyingResult<Self> {
        let mut keys = Vec::with_capacity(4 + extra_keys.len());
        keys.extend_from_slice(&["leafKind", "objectKey", "prevHash", "version"]);
        keys.extend_from_slice(extra_keys);
        let record = expect_exact_object(value, &keys, label)?;
        check_version(record, TRANSPARENCY_LEAF_VERSION, label)?;
        Ok(Self { record, label })
    }

    fn str(&self, key: &str) -> KeyingResult<String> {
        read_string(self.record, key, self.label)
    }

    fn opt_str(&self, key: &str) -> KeyingResult<Option<String>> {
        read_nullable_string(self.record, key, self.label)
    }

    fn hash(&self, key: &str) -> KeyingResult<String> {
        read_hash(self.record, key, self.label)
    }

    fn opt_hash(&self, key: &str) -> KeyingResult<Option<String>> {
        read_nullable_hash(self.record, key, self.label)
    }

    fn pos_u64(&self, key: &str) -> KeyingResult<u64> {
        read_positive_u64(self.record, key, self.label)
    }

    fn enum_val<T>(&self, key: &str, parse: fn(&str) -> Option<T>) -> KeyingResult<T> {
        read_enum(self.record, key, self.label, parse)
    }
}

#[inline(never)]
fn parse_root_identity_pop(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "identityBundleFingerprint",
            "rootRecoveryKeyFingerprint",
            "rootSigningKeyFingerprint",
            "statementHash",
            "userId",
        ],
        "root_identity_pop transparency leaf",
    )?;
    if r.opt_hash("prevHash")?.is_some() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "root_identity_pop transparency leaf.prevHash must be null",
        );
    }
    Ok(TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: r.str("userId")?,
        root_signing_key_fingerprint: r.hash("rootSigningKeyFingerprint")?,
        root_recovery_key_fingerprint: r.hash("rootRecoveryKeyFingerprint")?,
        identity_bundle_fingerprint: r.hash("identityBundleFingerprint")?,
        statement_hash: r.hash("statementHash")?,
    }))
}

#[inline(never)]
fn parse_user_device_state_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "deviceStateVersion",
            "keyEpoch",
            "stateHash",
            "userEncryptionKeyFingerprint",
            "userId",
        ],
        "user_device_state_head transparency leaf",
    )?;
    Ok(TransparencyLeaf::UserDeviceStateHead(
        UserDeviceStateHeadLeaf {
            user_id: r.str("userId")?,
            device_state_version: r.pos_u64("deviceStateVersion")?,
            prev_hash: r.opt_hash("prevHash")?,
            state_hash: r.hash("stateHash")?,
            key_epoch: r.pos_u64("keyEpoch")?,
            user_encryption_key_fingerprint: r.hash("userEncryptionKeyFingerprint")?,
        },
    ))
}

#[inline(never)]
fn parse_principal_policy_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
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
        "principal_policy_head transparency leaf",
    )?;
    Ok(TransparencyLeaf::PrincipalPolicyHead(
        PrincipalPolicyHeadLeaf {
            organization_id: r.str("organizationId")?,
            principal_type: r.enum_val("principalType", ManagedPrincipalKind::parse)?,
            principal_id: r.str("principalId")?,
            policy_version: r.pos_u64("policyVersion")?,
            prev_hash: r.opt_hash("prevHash")?,
            key_epoch: r.pos_u64("keyEpoch")?,
            state_hash: r.hash("stateHash")?,
            key_fingerprint: r.hash("keyFingerprint")?,
        },
    ))
}

#[inline(never)]
fn parse_access_manifest_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "epoch",
            "manifestHash",
            "objectId",
            "objectKind",
            "organizationId",
        ],
        "access_manifest_head transparency leaf",
    )?;
    Ok(TransparencyLeaf::AccessManifestHead(
        AccessManifestHeadLeaf {
            object_kind: r.enum_val("objectKind", TransparencyManifestObjectKind::parse)?,
            object_id: r.str("objectId")?,
            organization_id: r.str("organizationId")?,
            epoch: r.pos_u64("epoch")?,
            prev_hash: r.opt_hash("prevHash")?,
            manifest_hash: r.hash("manifestHash")?,
        },
    ))
}

#[inline(never)]
fn parse_document_content_key_bundle(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "bundleHash",
            "contentKeyCommitment",
            "contentKeyEpoch",
            "documentId",
            "linkSetManifestHash",
            "organizationId",
        ],
        "document_content_key_bundle transparency leaf",
    )?;
    Ok(TransparencyLeaf::DocumentContentKeyBundle(
        DocumentContentKeyBundleLeaf {
            document_id: r.str("documentId")?,
            organization_id: r.str("organizationId")?,
            content_key_epoch: r.pos_u64("contentKeyEpoch")?,
            prev_hash: r.opt_hash("prevHash")?,
            bundle_hash: r.hash("bundleHash")?,
            link_set_manifest_hash: r.hash("linkSetManifestHash")?,
            content_key_commitment: r.hash("contentKeyCommitment")?,
        },
    ))
}

#[inline(never)]
fn parse_attachment_binding_event(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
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
        "attachment_binding_event transparency leaf",
    )?;
    let event_type = r.enum_val("eventType", TransparencyAttachmentEventType::parse)?;
    Ok(TransparencyLeaf::AttachmentBindingEvent(
        AttachmentBindingEventLeaf {
            organization_id: r.str("organizationId")?,
            document_id: r.str("documentId")?,
            slot_id_hash: r.hash("slotIdHash")?,
            blob_id: r.str("blobId")?,
            binding_id: r.str("bindingId")?,
            previous_binding_id: r.opt_str("previousBindingId")?,
            event_type,
            prev_hash: r.opt_hash("prevHash")?,
            event_hash: r.hash("eventHash")?,
            document_manifest_hash: r.hash("documentManifestHash")?,
        },
    ))
}

#[inline(never)]
fn parse_purge_proof(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "eventHash",
            "objectId",
            "objectKind",
            "organizationId",
            "sourceContainerId",
        ],
        "purge_proof transparency leaf",
    )?;
    Ok(TransparencyLeaf::PurgeProof(PurgeProofLeaf {
        object_kind: r.enum_val("objectKind", TransparencyManifestObjectKind::parse)?,
        object_id: r.str("objectId")?,
        organization_id: r.str("organizationId")?,
        prev_hash: r.hash("prevHash")?,
        event_hash: r.hash("eventHash")?,
        source_container_id: r.opt_str("sourceContainerId")?,
    }))
}

#[inline(never)]
fn parse_document_content_head(value: &CanonicalJson<'_>) -> KeyingResult<TransparencyLeaf> {
    let r = LeafReader::begin(
        value,
        &[
            "committedVersionVectorHash",
            "documentId",
            "organizationId",
            "sequence",
            "writeHeaderHash",
        ],
        "document_content_head transparency leaf",
    )?;
    Ok(TransparencyLeaf::DocumentContentHead(
        DocumentContentHeadLeaf {
            document_id: r.str("documentId")?,
            organization_id: r.str("organizationId")?,
            sequence: r.pos_u64("sequence")?,
            prev_hash: r.opt_hash("prevHash")?,
            write_header_hash: r.hash("writeHeaderHash")?,
            committed_version_vector_hash: r.hash("committedVersionVectorHash")?,
        },
    ))
}
