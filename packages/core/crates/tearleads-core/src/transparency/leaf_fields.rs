//! The fields each `v1` transparency leaf kind holds besides the ones all of
//! them do, which its parser and its canonical [`Draft`] both go by.

use std::borrow::Cow;

use super::json_read::{Fields, invalid_shape};
use super::leaf::{
    AccessManifestHeadLeaf, AttachmentBindingEventLeaf, DocumentContentHeadLeaf,
    DocumentContentKeyBundleLeaf, PrincipalPolicyHeadLeaf, PurgeProofLeaf, RootIdentityPopLeaf,
    TRANSPARENCY_LEAF_VERSION, TransparencyAttachmentEventType, TransparencyLeaf,
    TransparencyLeafKind, TransparencyManifestObjectKind, UserDeviceStateHeadLeaf,
};
use super::leaf_validate::safe_u64_to_f64;
use crate::canonical::CanonicalJson;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{Draft, KeyingResult};

/// Held by every leaf, whatever its kind: a kind that names `prevHash` among
/// its own fields says how it reads it.
const SHARED_KEYS: [&str; 4] = ["leafKind", "objectKey", PREV_HASH, "version"];
const PREV_HASH: &str = "prevHash";

/// Lists each kind's fields in the order its parser reads them, which decides
/// the field that a leaf with several bad ones is refused for. Each is read by
/// the [`Fields`] method it names.
macro_rules! leaf_fields {
    ($($kind:ident($leaf:ident) { $($field:ident: $read:ident($key:expr $(, $parse:expr)?),)+ })+) => {
        /// Reads `value` as a leaf of `kind`, with exactly the keys of one.
        pub(super) fn read_leaf(
            kind: TransparencyLeafKind,
            value: &CanonicalJson<'_>,
        ) -> KeyingResult<TransparencyLeaf> {
            match kind {
                $(TransparencyLeafKind::$kind => {
                    let leaf = leaf_of_kind(kind, value, &[$($key),+])?;
                    Ok(TransparencyLeaf::$kind($leaf { $($field: leaf.$read($key $(, $parse)?)?,)+ }))
                })+
            }
        }

        fn own_fields(leaf: &TransparencyLeaf) -> Vec<(&'static str, Draft<'_>)> {
            match leaf {
                $(TransparencyLeaf::$kind(leaf) => vec![$(($key, leaf.$field.to_draft())),+],)+
            }
        }
    };
}

leaf_fields! {
    RootIdentityPop(RootIdentityPopLeaf) {
        user_id: text("userId"),
        root_signing_key_fingerprint: hash("rootSigningKeyFingerprint"),
        root_recovery_key_fingerprint: hash("rootRecoveryKeyFingerprint"),
        identity_bundle_fingerprint: hash("identityBundleFingerprint"),
        statement_hash: hash("statementHash"),
    }
    UserDeviceStateHead(UserDeviceStateHeadLeaf) {
        user_id: text("userId"),
        device_state_version: positive("deviceStateVersion"),
        prev_hash: nullable_hash(PREV_HASH),
        state_hash: hash("stateHash"),
        key_epoch: positive("keyEpoch"),
        user_encryption_key_fingerprint: hash("userEncryptionKeyFingerprint"),
    }
    PrincipalPolicyHead(PrincipalPolicyHeadLeaf) {
        organization_id: text("organizationId"),
        principal_type: name("principalType", ManagedPrincipalKind::parse),
        principal_id: text("principalId"),
        policy_version: positive("policyVersion"),
        prev_hash: nullable_hash(PREV_HASH),
        key_epoch: positive("keyEpoch"),
        state_hash: hash("stateHash"),
        key_fingerprint: hash("keyFingerprint"),
    }
    AccessManifestHead(AccessManifestHeadLeaf) {
        object_kind: name("objectKind", TransparencyManifestObjectKind::parse),
        object_id: text("objectId"),
        organization_id: text("organizationId"),
        epoch: positive("epoch"),
        prev_hash: nullable_hash(PREV_HASH),
        manifest_hash: hash("manifestHash"),
    }
    DocumentContentKeyBundle(DocumentContentKeyBundleLeaf) {
        document_id: text("documentId"),
        organization_id: text("organizationId"),
        content_key_epoch: positive("contentKeyEpoch"),
        prev_hash: nullable_hash(PREV_HASH),
        bundle_hash: hash("bundleHash"),
        link_set_manifest_hash: hash("linkSetManifestHash"),
        content_key_commitment: hash("contentKeyCommitment"),
    }
    AttachmentBindingEvent(AttachmentBindingEventLeaf) {
        event_type: name("eventType", TransparencyAttachmentEventType::parse),
        organization_id: text("organizationId"),
        document_id: text("documentId"),
        slot_id_hash: hash("slotIdHash"),
        blob_id: text("blobId"),
        binding_id: text("bindingId"),
        previous_binding_id: nullable_text("previousBindingId"),
        prev_hash: nullable_hash(PREV_HASH),
        event_hash: hash("eventHash"),
        document_manifest_hash: hash("documentManifestHash"),
    }
    PurgeProof(PurgeProofLeaf) {
        object_kind: name("objectKind", TransparencyManifestObjectKind::parse),
        object_id: text("objectId"),
        organization_id: text("organizationId"),
        prev_hash: hash(PREV_HASH),
        event_hash: hash("eventHash"),
        source_container_id: nullable_text("sourceContainerId"),
    }
    DocumentContentHead(DocumentContentHeadLeaf) {
        document_id: text("documentId"),
        organization_id: text("organizationId"),
        sequence: positive("sequence"),
        prev_hash: nullable_hash(PREV_HASH),
        write_header_hash: hash("writeHeaderHash"),
        committed_version_vector_hash: hash("committedVersionVectorHash"),
    }
}

/// The canonical JSON payload of `leaf`.
pub(super) fn draft_leaf(leaf: &TransparencyLeaf) -> Draft<'_> {
    let shared = [
        ("version", f64::from(TRANSPARENCY_LEAF_VERSION).into()),
        ("leafKind", leaf.kind().as_str().into()),
        ("objectKey", leaf.object_key().into()),
        (
            PREV_HASH,
            leaf.prev_hash().map_or_else(Draft::null, Draft::from),
        ),
    ];
    let own = own_fields(leaf);
    let own = own.into_iter().filter(|(key, _)| *key != PREV_HASH);
    Draft::Object(
        shared
            .into_iter()
            .chain(own)
            .map(|(key, value)| (Cow::Borrowed(key), value))
            .collect(),
    )
}

/// The fields of `value`, which has the keys every leaf has and `own_keys`.
fn leaf_of_kind<'a>(
    kind: TransparencyLeafKind,
    value: &'a CanonicalJson<'a>,
    own_keys: &[&str],
) -> KeyingResult<Fields<'a>> {
    let own = own_keys.iter().filter(|key| **key != PREV_HASH);
    let keys: Vec<&str> = SHARED_KEYS.iter().chain(own).copied().collect();
    let label = format!("{} transparency leaf", kind.as_str());
    let leaf = Fields::exact(value, &keys, label)?.at_version(TRANSPARENCY_LEAF_VERSION)?;
    // The one kind that never succeeds another leaf.
    if kind == TransparencyLeafKind::RootIdentityPop && leaf.nullable_hash(PREV_HASH)?.is_some() {
        return Err(invalid_shape(
            "root_identity_pop transparency leaf.prevHash must be null",
        ));
    }
    Ok(leaf)
}

/// A leaf field as its canonical JSON says it.
trait ToDraft {
    fn to_draft(&self) -> Draft<'_>;
}

impl ToDraft for String {
    fn to_draft(&self) -> Draft<'_> {
        self.as_str().into()
    }
}

impl ToDraft for Option<String> {
    fn to_draft(&self) -> Draft<'_> {
        self.as_deref().map_or_else(Draft::null, Draft::from)
    }
}

impl ToDraft for u64 {
    fn to_draft(&self) -> Draft<'_> {
        safe_u64_to_f64(*self).into()
    }
}

macro_rules! names_to_draft {
    ($($name:ident),+) => {$(
        impl ToDraft for $name {
            fn to_draft(&self) -> Draft<'_> {
                self.as_str().into()
            }
        }
    )+};
}

names_to_draft!(
    ManagedPrincipalKind,
    TransparencyAttachmentEventType,
    TransparencyManifestObjectKind
);
