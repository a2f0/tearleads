//! Per-kind structural validation of `v1` transparency leaves, and the checks
//! of one field that the other artifacts of this module share.

use std::fmt::{self, Display, Formatter};

use super::frame::digest_from_hex;
use super::leaf::{
    AttachmentBindingEventLeaf, MAX_TRANSPARENCY_SAFE_INT, PrincipalPolicyHeadLeaf, PurgeProofLeaf,
    TransparencyAttachmentEventType, TransparencyLeaf, TransparencyLeafKind,
    TransparencyManifestObjectKind,
};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{KeyingResult, KeyingVerificationCode, refuse};

#[allow(clippy::cast_precision_loss)]
pub(super) const fn safe_u64_to_f64(value: u64) -> f64 {
    value as f64
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    encode_lower_hex(&sha256_bytes(bytes))
}

pub(super) fn validate_non_empty(value: &str, label: impl Display) -> KeyingResult<()> {
    if value.is_empty() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a non-empty string"),
        );
    }
    Ok(())
}

pub(super) fn validate_key_segment(value: &str, label: impl Display) -> KeyingResult<()> {
    validate_non_empty(value, &label)?;
    if value.contains(':') {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must not contain ':'"),
        );
    }
    Ok(())
}

pub(super) fn validate_hex_digest(value: &str, label: impl Display) -> KeyingResult<()> {
    if digest_from_hex(value).is_none() {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            format!("{label} must be a 64-character lowercase hex hash"),
        );
    }
    Ok(())
}

/// The checks of one leaf's fields, which a refusal names `<leafKind>.<key>`.
#[derive(Clone, Copy)]
struct LeafChecks(TransparencyLeafKind);

/// The name of a leaf's field in a refusal.
struct LeafField<'a>(LeafChecks, &'a str);

impl Display for LeafField<'_> {
    fn fmt(&self, out: &mut Formatter<'_>) -> fmt::Result {
        let Self(LeafChecks(kind), key) = self;
        write!(out, "{}.{key}", kind.as_str())
    }
}

impl LeafChecks {
    fn refuse<T>(self, key: &str, problem: &str) -> KeyingResult<T> {
        let field = LeafField(self, key);
        refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{field} {problem}"),
        )
    }

    fn key_segment(self, key: &str, value: &str) -> KeyingResult<()> {
        validate_key_segment(value, LeafField(self, key))
    }

    fn non_empty(self, key: &str, value: &str) -> KeyingResult<()> {
        validate_non_empty(value, LeafField(self, key))
    }

    /// The fields that hold a hash, in the order they are checked.
    fn hashes(self, fields: &[(&str, &str)]) -> KeyingResult<()> {
        for &(key, value) in fields {
            validate_hex_digest(value, LeafField(self, key))?;
        }
        Ok(())
    }

    fn prev_hash(self, prev_hash: Option<&str>) -> KeyingResult<()> {
        prev_hash.map_or(Ok(()), |hash| self.hashes(&[("prevHash", hash)]))
    }

    fn positive(self, key: &str, value: u64) -> KeyingResult<()> {
        if value == 0 || value > MAX_TRANSPARENCY_SAFE_INT {
            return self.refuse(key, "must be a positive safe integer");
        }
        Ok(())
    }

    /// A counter that starts at 1, where no leaf came before.
    fn counter(self, key: &str, counter: u64, prev_hash: Option<&str>) -> KeyingResult<()> {
        self.positive(key, counter)?;
        let field = LeafField(self, key);
        match (counter, prev_hash) {
            (1, Some(_)) => self.refuse("prevHash", &format!("must be null when {field} is 1")),
            (2.., None) => self.refuse(
                "prevHash",
                &format!("must be present when {field} is greater than 1"),
            ),
            _ => self.prev_hash(prev_hash),
        }
    }

    /// A key epoch of a state that is at `version`.
    fn key_epoch(self, epoch: u64, version: u64) -> KeyingResult<()> {
        self.positive("keyEpoch", epoch)?;
        if epoch > version {
            return self.refuse("keyEpoch", "cannot exceed version");
        }
        Ok(())
    }
}

pub(super) fn validate_leaf(leaf: &TransparencyLeaf) -> KeyingResult<()> {
    let checks = LeafChecks(leaf.kind());
    match leaf {
        TransparencyLeaf::RootIdentityPop(leaf) => {
            checks.key_segment("userId", &leaf.user_id)?;
            checks.hashes(&[
                (
                    "rootSigningKeyFingerprint",
                    &leaf.root_signing_key_fingerprint,
                ),
                (
                    "rootRecoveryKeyFingerprint",
                    &leaf.root_recovery_key_fingerprint,
                ),
                (
                    "identityBundleFingerprint",
                    &leaf.identity_bundle_fingerprint,
                ),
                ("statementHash", &leaf.statement_hash),
            ])
        }
        TransparencyLeaf::UserDeviceStateHead(leaf) => {
            let (version, prev_hash) = (leaf.device_state_version, leaf.prev_hash.as_deref());
            checks.key_segment("userId", &leaf.user_id)?;
            checks.counter("deviceStateVersion", version, prev_hash)?;
            checks.key_epoch(leaf.key_epoch, version)?;
            checks.hashes(&[
                ("stateHash", &leaf.state_hash),
                (
                    "userEncryptionKeyFingerprint",
                    &leaf.user_encryption_key_fingerprint,
                ),
            ])
        }
        TransparencyLeaf::PrincipalPolicyHead(leaf) => validate_principal_policy(leaf, checks),
        TransparencyLeaf::AccessManifestHead(leaf) => {
            checks.key_segment("organizationId", &leaf.organization_id)?;
            checks.key_segment("objectId", &leaf.object_id)?;
            checks.counter("epoch", leaf.epoch, leaf.prev_hash.as_deref())?;
            checks.hashes(&[("manifestHash", &leaf.manifest_hash)])
        }
        TransparencyLeaf::DocumentContentKeyBundle(leaf) => {
            let (epoch, prev_hash) = (leaf.content_key_epoch, leaf.prev_hash.as_deref());
            checks.key_segment("organizationId", &leaf.organization_id)?;
            checks.key_segment("documentId", &leaf.document_id)?;
            checks.counter("contentKeyEpoch", epoch, prev_hash)?;
            checks.hashes(&[
                ("bundleHash", &leaf.bundle_hash),
                ("linkSetManifestHash", &leaf.link_set_manifest_hash),
                ("contentKeyCommitment", &leaf.content_key_commitment),
            ])
        }
        TransparencyLeaf::AttachmentBindingEvent(leaf) => validate_binding_event(leaf, checks),
        TransparencyLeaf::PurgeProof(leaf) => validate_purge_proof(leaf, checks),
        TransparencyLeaf::DocumentContentHead(leaf) => {
            checks.key_segment("organizationId", &leaf.organization_id)?;
            checks.key_segment("documentId", &leaf.document_id)?;
            checks.positive("sequence", leaf.sequence)?;
            checks.prev_hash(leaf.prev_hash.as_deref())?;
            checks.hashes(&[
                ("writeHeaderHash", &leaf.write_header_hash),
                (
                    "committedVersionVectorHash",
                    &leaf.committed_version_vector_hash,
                ),
            ])
        }
    }
}

fn validate_principal_policy(
    leaf: &PrincipalPolicyHeadLeaf,
    checks: LeafChecks,
) -> KeyingResult<()> {
    checks.key_segment("organizationId", &leaf.organization_id)?;
    checks.key_segment("principalId", &leaf.principal_id)?;
    if leaf.principal_type == ManagedPrincipalKind::Organization
        && leaf.organization_id != leaf.principal_id
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "principal_policy_head.organizationId must equal principalId for organization principals",
        );
    }
    let (version, prev_hash) = (leaf.policy_version, leaf.prev_hash.as_deref());
    checks.counter("policyVersion", version, prev_hash)?;
    checks.key_epoch(leaf.key_epoch, version)?;
    checks.hashes(&[
        ("stateHash", &leaf.state_hash),
        ("keyFingerprint", &leaf.key_fingerprint),
    ])
}

fn validate_binding_event(
    leaf: &AttachmentBindingEventLeaf,
    checks: LeafChecks,
) -> KeyingResult<()> {
    use TransparencyAttachmentEventType::{Bind, Detach};
    let (prev_hash, previous_id) = (
        leaf.prev_hash.as_deref(),
        leaf.previous_binding_id.as_deref(),
    );
    checks.key_segment("organizationId", &leaf.organization_id)?;
    checks.key_segment("documentId", &leaf.document_id)?;
    checks.hashes(&[("slotIdHash", &leaf.slot_id_hash)])?;
    checks.non_empty("blobId", &leaf.blob_id)?;
    checks.non_empty("bindingId", &leaf.binding_id)?;
    checks.prev_hash(prev_hash)?;
    if let Some(previous_id) = previous_id {
        checks.non_empty("previousBindingId", previous_id)?;
        if previous_id == leaf.binding_id {
            return checks.refuse("previousBindingId", "must differ from bindingId");
        }
    }
    match (leaf.event_type, prev_hash, previous_id) {
        (Detach, None, _) => {
            return checks.refuse("prevHash", "must be present for attachment.detach");
        }
        (Detach, Some(_), Some(_)) => {
            return checks.refuse("previousBindingId", "must be null for attachment.detach");
        }
        (Bind, None, Some(_)) => {
            return checks.refuse("previousBindingId", "must be null on initial bind");
        }
        _ => {}
    }
    checks.hashes(&[
        ("eventHash", &leaf.event_hash),
        ("documentManifestHash", &leaf.document_manifest_hash),
    ])
}

fn validate_purge_proof(leaf: &PurgeProofLeaf, checks: LeafChecks) -> KeyingResult<()> {
    checks.key_segment("organizationId", &leaf.organization_id)?;
    checks.key_segment("objectId", &leaf.object_id)?;
    checks.hashes(&[
        ("prevHash", &leaf.prev_hash),
        ("eventHash", &leaf.event_hash),
    ])?;
    match (leaf.object_kind, leaf.source_container_id.as_deref()) {
        (TransparencyManifestObjectKind::Container, Some(_)) => checks.refuse(
            "sourceContainerId",
            "must be null when objectKind is container",
        ),
        (TransparencyManifestObjectKind::Document, Some(container_id)) => {
            checks.key_segment("sourceContainerId", container_id)
        }
        (_, None) => Ok(()),
    }
}
