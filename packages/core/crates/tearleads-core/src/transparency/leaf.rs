//! Canonical `v1` transparency log leaves, `objectKey` construction,
//! domain-separated `slotIdHash`, and RFC 6962 leaf hashing.
//!
//! Every `v1` leaf serializes as canonical JSON framed under
//! `tearleads.keying.transparency-leaf` and enters the RFC 9162 log as
//! `SHA-256(0x00 || canonicalLeafFrameBytes)`.

use super::Digest;
use super::frame::rfc6962_leaf_hash;
use super::leaf_validate::{draft_leaf, validate_key_segment, validate_leaf, validate_non_empty};
use crate::canonical::{KeyingHashDomain, compare_canonical_strings, sort_stable_by};
use crate::encode_lower_hex;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{
    Draft, KeyingResult, KeyingVerificationCode, domain_frame, domain_hash, refuse,
};

/// Current wire version of canonical transparency leaves.
pub const TRANSPARENCY_LEAF_VERSION: u32 = 1;

/// Largest integer represented losslessly in canonical JSON (`2^53 - 1`).
pub const MAX_TRANSPARENCY_SAFE_INT: u64 = (1_u64 << 53) - 1;

macro_rules! closed_str_enum {
    ($(#[$meta:meta])* $name:ident { $($(#[$vmeta:meta])* $variant:ident => $text:literal,)+ }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum $name {
            $($(#[$vmeta])* $variant,)+
        }

        impl $name {
            /// Canonical wire spelling.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)+
                }
            }

            /// Parses a canonical wire spelling.
            #[must_use]
            pub fn parse(text: &str) -> Option<Self> {
                match text {
                    $($text => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

closed_str_enum! {
    /// The closed set of `v1` transparency leaf kinds.
    TransparencyLeafKind {
        /// Root-signed identity proof-of-possession statement.
        RootIdentityPop => "root_identity_pop",
        /// Signed `UserDeviceState` head.
        UserDeviceStateHead => "user_device_state_head",
        /// Signed organization or group `PrincipalPolicyState` head.
        PrincipalPolicyHead => "principal_policy_head",
        /// Signed container or document `AccessManifest` head.
        AccessManifestHead => "access_manifest_head",
        /// Signed `SignedDocumentContentKeyBundle`.
        DocumentContentKeyBundle => "document_content_key_bundle",
        /// Signed `attachment.bind` or `attachment.detach` event on a slot.
        AttachmentBindingEvent => "attachment_binding_event",
        /// Terminal client-signed `container.delete` or `document.purge` proof.
        PurgeProof => "purge_proof",
        /// Reserved for `#4643` Phase 5 document content heads.
        DocumentContentHead => "document_content_head",
    }
}

impl TransparencyLeafKind {
    /// Every `v1` leaf kind in declaration order.
    pub const ALL: [Self; 8] = [
        Self::RootIdentityPop,
        Self::UserDeviceStateHead,
        Self::PrincipalPolicyHead,
        Self::AccessManifestHead,
        Self::DocumentContentKeyBundle,
        Self::AttachmentBindingEvent,
        Self::PurgeProof,
        Self::DocumentContentHead,
    ];
}

closed_str_enum! {
    /// Object kinds covered by `access_manifest_head` and `purge_proof` leaves.
    ///
    /// `BlobAccessManifest` is an unsigned derived view and never enters the
    /// log; blob slot mutations are logged via [`AttachmentBindingEventLeaf`].
    TransparencyManifestObjectKind {
        /// Container manifest or purge.
        Container => "container",
        /// Document manifest or purge.
        Document => "document",
    }
}

closed_str_enum! {
    /// Attachment event types logged in [`AttachmentBindingEventLeaf`].
    TransparencyAttachmentEventType {
        /// `attachment.bind` (initial bind, replacement, or post-detach re-bind).
        Bind => "attachment.bind",
        /// `attachment.detach`.
        Detach => "attachment.detach",
    }
}

/// Computes the domain-separated 64-character lowercase hex `slotIdHash` for an
/// attachment slot so raw user/application `slotId` strings never appear in
/// transparency leaves or `objectKey`s.
///
/// # Errors
///
/// Refuses with `invalid_shape` if `organization_id` or `document_id` is empty
/// or contains `:`, or if `slot_id` is empty.
pub fn compute_attachment_slot_id_hash(
    organization_id: &str,
    document_id: &str,
    slot_id: &str,
) -> KeyingResult<String> {
    validate_key_segment(organization_id, "attachment slot.organizationId")?;
    validate_key_segment(document_id, "attachment slot.documentId")?;
    validate_non_empty(slot_id, "attachment slot.slotId")?;
    let draft = Draft::object([
        ("version", f64::from(TRANSPARENCY_LEAF_VERSION).into()),
        ("organizationId", organization_id.into()),
        ("documentId", document_id.into()),
        ("slotId", slot_id.into()),
    ]);
    let digest = domain_hash(KeyingHashDomain::TransparencyAttachmentSlot, draft)?;
    Ok(encode_lower_hex(&digest))
}

/// Computes the domain-separated 64-character lowercase hex
/// `committedVersionVectorHash` for a [`DocumentContentHeadLeaf`].
///
/// Zero-counter entries are omitted; positive `(peerId, endCounter)` entries
/// are sorted by canonical UTF-16 order ([`compare_canonical_strings`]) and
/// duplicate positive peer IDs are rejected.
///
/// # Errors
///
/// Refuses with `invalid_shape` or `duplicate_entry` if any identifier is
/// malformed or duplicate positive peer IDs are supplied.
pub fn compute_committed_version_vector_hash(
    organization_id: &str,
    document_id: &str,
    frontier: &[(&str, u32)],
) -> KeyingResult<String> {
    validate_key_segment(organization_id, "content head.organizationId")?;
    validate_key_segment(document_id, "content head.documentId")?;
    let mut ordered: Vec<(&str, u32)> = Vec::with_capacity(frontier.len());
    for &(peer_id, counter) in frontier {
        if counter == 0 {
            continue;
        }
        validate_non_empty(peer_id, "content head.peerId")?;
        ordered.push((peer_id, counter));
    }
    sort_stable_by(&mut ordered, |a, b| compare_canonical_strings(a.0, b.0));
    for pair in ordered.windows(2) {
        if let [left, right] = pair
            && left.0 == right.0
        {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "committed version vector contains duplicate peerId",
            );
        }
    }
    let peer_entries: Vec<Draft<'_>> = ordered
        .into_iter()
        .map(|(peer_id, counter)| Draft::Array(vec![peer_id.into(), f64::from(counter).into()]))
        .collect();
    let draft = Draft::object([
        ("version", f64::from(TRANSPARENCY_LEAF_VERSION).into()),
        ("organizationId", organization_id.into()),
        ("documentId", document_id.into()),
        ("peers", Draft::Array(peer_entries)),
    ]);
    let digest = domain_hash(KeyingHashDomain::TransparencyContentVersionVector, draft)?;
    Ok(encode_lower_hex(&digest))
}

/// Root-signed identity proof-of-possession leaf (`user:<userId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootIdentityPopLeaf {
    /// Owning user identifier.
    pub user_id: String,
    /// Root ML-DSA-87 public key SHA-256 hex fingerprint.
    pub root_signing_key_fingerprint: String,
    /// Root ML-KEM-1024 public key SHA-256 hex fingerprint.
    pub root_recovery_key_fingerprint: String,
    /// Identity-link v1 bundle commitment hex digest.
    pub identity_bundle_fingerprint: String,
    /// Domain hash of the root-signed proof-of-possession statement.
    pub statement_hash: String,
}

/// Signed `UserDeviceState` head leaf (`device-chain:<userId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserDeviceStateHeadLeaf {
    /// Owning user identifier.
    pub user_id: String,
    /// Monotonic `UserDeviceState` version (`>= 1`).
    pub device_state_version: u64,
    /// Prior `stateHash` (`None` at `device_state_version == 1`).
    pub prev_hash: Option<String>,
    /// Canonical `UserDeviceState` hash.
    pub state_hash: String,
    /// User encryption key epoch (`>= 1`).
    pub key_epoch: u64,
    /// User encryption public key fingerprint for `key_epoch`.
    pub user_encryption_key_fingerprint: String,
}

/// Signed `PrincipalPolicyState` head leaf
/// (`principal:<principalType>:<organizationId>:<principalId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalPolicyHeadLeaf {
    /// Owning organization ID (equals `principal_id` when `principal_type == Organization`).
    pub organization_id: String,
    /// Organization or group principal kind.
    pub principal_type: ManagedPrincipalKind,
    /// Principal identifier.
    pub principal_id: String,
    /// Monotonic policy version (`>= 1`).
    pub policy_version: u64,
    /// Prior `stateHash` (`None` at `policy_version == 1`).
    pub prev_hash: Option<String>,
    /// Principal key epoch (`>= 1`).
    pub key_epoch: u64,
    /// Canonical `PrincipalPolicyState` hash.
    pub state_hash: String,
    /// Principal encapsulation public key fingerprint.
    pub key_fingerprint: String,
}

/// Signed container or document `AccessManifest` head leaf
/// (`manifest:<objectKind>:<organizationId>:<objectId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessManifestHeadLeaf {
    /// Container or document.
    pub object_kind: TransparencyManifestObjectKind,
    /// Container or document ID.
    pub object_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Monotonic manifest epoch (`>= 1`).
    pub epoch: u64,
    /// Prior `manifestHash` (`None` at `epoch == 1`).
    pub prev_hash: Option<String>,
    /// Canonical manifest hash.
    pub manifest_hash: String,
}

/// Signed `SignedDocumentContentKeyBundle` leaf (`dek:<organizationId>:<documentId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentKeyBundleLeaf {
    /// Document identifier.
    pub document_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Monotonic content-key epoch (`>= 1`).
    pub content_key_epoch: u64,
    /// Prior `bundleHash` (`None` at `content_key_epoch == 1`).
    pub prev_hash: Option<String>,
    /// Canonical bundle hash.
    pub bundle_hash: String,
    /// Document link-set manifest hash committed by the bundle.
    pub link_set_manifest_hash: String,
    /// Content-key commitment digest.
    pub content_key_commitment: String,
}

/// Signed attachment slot mutation leaf
/// (`attachment-slot:<organizationId>:<documentId>:<slotIdHash>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentBindingEventLeaf {
    /// Owning organization ID.
    pub organization_id: String,
    /// Document identifier.
    pub document_id: String,
    /// Domain-separated 64-hex hash of `(organizationId, documentId, slotId)`.
    pub slot_id_hash: String,
    /// Blob identifier referenced by the bind/detach event.
    pub blob_id: String,
    /// Binding identifier created (`attachment.bind`) or detached (`attachment.detach`).
    pub binding_id: String,
    /// Replaced binding ID on a same-slot replacement `attachment.bind`;
    /// explicitly `None` on initial bind, `attachment.detach`, and post-detach re-bind.
    pub previous_binding_id: Option<String>,
    /// Bind or detach event type.
    pub event_type: TransparencyAttachmentEventType,
    /// Prior slot event's `eventHash` (`None` only on initial bind in the slot).
    pub prev_hash: Option<String>,
    /// Signed access event hash.
    pub event_hash: String,
    /// Document manifest hash cited by the attachment event.
    pub document_manifest_hash: String,
}

/// Terminal client-signed purge proof leaf
/// (`manifest:<objectKind>:<organizationId>:<objectId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PurgeProofLeaf {
    /// Purged container or document.
    pub object_kind: TransparencyManifestObjectKind,
    /// Purged container or document ID.
    pub object_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Last committed `manifestHash` (`terminalManifestHash`) of the purged object.
    pub prev_hash: String,
    /// Signed `container.delete` or `document.purge` access event hash.
    pub event_hash: String,
    /// Non-null only for a `document` purge proof derived from `container.delete`
    /// on a folder's paired metadata document, identifying the deleted container
    /// whose terminal manifest declares `metadataDocumentId == object_id`.
    pub source_container_id: Option<String>,
}

/// Reserved `#4643` Phase 5 document content head leaf
/// (`content:<organizationId>:<documentId>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentContentHeadLeaf {
    /// Document identifier.
    pub document_id: String,
    /// Owning organization ID.
    pub organization_id: String,
    /// Positive content sequence number (`>= 1`).
    pub sequence: u64,
    /// Prior `writeHeaderHash` (`None` on the first logged content head).
    pub prev_hash: Option<String>,
    /// Signed write header hash.
    pub write_header_hash: String,
    /// Canonical committed version-vector digest.
    pub committed_version_vector_hash: String,
}

/// A canonical `v1` transparency log leaf.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyLeaf {
    /// `root_identity_pop`
    RootIdentityPop(RootIdentityPopLeaf),
    /// `user_device_state_head`
    UserDeviceStateHead(UserDeviceStateHeadLeaf),
    /// `principal_policy_head`
    PrincipalPolicyHead(PrincipalPolicyHeadLeaf),
    /// `access_manifest_head`
    AccessManifestHead(AccessManifestHeadLeaf),
    /// `document_content_key_bundle`
    DocumentContentKeyBundle(DocumentContentKeyBundleLeaf),
    /// `attachment_binding_event`
    AttachmentBindingEvent(AttachmentBindingEventLeaf),
    /// `purge_proof`
    PurgeProof(PurgeProofLeaf),
    /// `document_content_head`
    DocumentContentHead(DocumentContentHeadLeaf),
}

impl TransparencyLeaf {
    /// Returns the closed leaf kind discriminant.
    #[must_use]
    pub const fn kind(&self) -> TransparencyLeafKind {
        match self {
            Self::RootIdentityPop(_) => TransparencyLeafKind::RootIdentityPop,
            Self::UserDeviceStateHead(_) => TransparencyLeafKind::UserDeviceStateHead,
            Self::PrincipalPolicyHead(_) => TransparencyLeafKind::PrincipalPolicyHead,
            Self::AccessManifestHead(_) => TransparencyLeafKind::AccessManifestHead,
            Self::DocumentContentKeyBundle(_) => TransparencyLeafKind::DocumentContentKeyBundle,
            Self::AttachmentBindingEvent(_) => TransparencyLeafKind::AttachmentBindingEvent,
            Self::PurgeProof(_) => TransparencyLeafKind::PurgeProof,
            Self::DocumentContentHead(_) => TransparencyLeafKind::DocumentContentHead,
        }
    }

    /// Computes the canonical `objectKey` for this leaf.
    #[must_use]
    pub fn object_key(&self) -> String {
        match self {
            Self::RootIdentityPop(leaf) => format!("user:{}", leaf.user_id),
            Self::UserDeviceStateHead(leaf) => format!("device-chain:{}", leaf.user_id),
            Self::PrincipalPolicyHead(leaf) => format!(
                "principal:{}:{}:{}",
                leaf.principal_type.as_str(),
                leaf.organization_id,
                leaf.principal_id
            ),
            Self::AccessManifestHead(leaf) => format!(
                "manifest:{}:{}:{}",
                leaf.object_kind.as_str(),
                leaf.organization_id,
                leaf.object_id
            ),
            Self::DocumentContentKeyBundle(leaf) => {
                format!("dek:{}:{}", leaf.organization_id, leaf.document_id)
            }
            Self::AttachmentBindingEvent(leaf) => format!(
                "attachment-slot:{}:{}:{}",
                leaf.organization_id, leaf.document_id, leaf.slot_id_hash
            ),
            Self::PurgeProof(leaf) => format!(
                "manifest:{}:{}:{}",
                leaf.object_kind.as_str(),
                leaf.organization_id,
                leaf.object_id
            ),
            Self::DocumentContentHead(leaf) => {
                format!("content:{}:{}", leaf.organization_id, leaf.document_id)
            }
        }
    }

    /// The `prevHash` carried by this leaf, if any.
    #[must_use]
    pub fn prev_hash(&self) -> Option<&str> {
        match self {
            Self::RootIdentityPop(_) => None,
            Self::UserDeviceStateHead(leaf) => leaf.prev_hash.as_deref(),
            Self::PrincipalPolicyHead(leaf) => leaf.prev_hash.as_deref(),
            Self::AccessManifestHead(leaf) => leaf.prev_hash.as_deref(),
            Self::DocumentContentKeyBundle(leaf) => leaf.prev_hash.as_deref(),
            Self::AttachmentBindingEvent(leaf) => leaf.prev_hash.as_deref(),
            Self::PurgeProof(leaf) => Some(leaf.prev_hash.as_str()),
            Self::DocumentContentHead(leaf) => leaf.prev_hash.as_deref(),
        }
    }

    /// The commitment digest that a successor leaf on the same `objectKey`
    /// must cite in its `prevHash`.
    #[must_use]
    pub fn commitment_hash(&self) -> &str {
        match self {
            Self::RootIdentityPop(leaf) => &leaf.statement_hash,
            Self::UserDeviceStateHead(leaf) => &leaf.state_hash,
            Self::PrincipalPolicyHead(leaf) => &leaf.state_hash,
            Self::AccessManifestHead(leaf) => &leaf.manifest_hash,
            Self::DocumentContentKeyBundle(leaf) => &leaf.bundle_hash,
            Self::AttachmentBindingEvent(leaf) => &leaf.event_hash,
            Self::PurgeProof(leaf) => &leaf.event_hash,
            Self::DocumentContentHead(leaf) => &leaf.write_header_hash,
        }
    }

    /// Owning organization ID for scope-to-`logId` routing (`None` for global
    /// user-scoped leaves `root_identity_pop` and `user_device_state_head`).
    #[must_use]
    pub fn organization_id(&self) -> Option<&str> {
        match self {
            Self::RootIdentityPop(_) | Self::UserDeviceStateHead(_) => None,
            Self::PrincipalPolicyHead(leaf) => Some(&leaf.organization_id),
            Self::AccessManifestHead(leaf) => Some(&leaf.organization_id),
            Self::DocumentContentKeyBundle(leaf) => Some(&leaf.organization_id),
            Self::AttachmentBindingEvent(leaf) => Some(&leaf.organization_id),
            Self::PurgeProof(leaf) => Some(&leaf.organization_id),
            Self::DocumentContentHead(leaf) => Some(&leaf.organization_id),
        }
    }

    /// Validates all stateless field and per-kind structural invariants.
    ///
    /// # Errors
    /// Refuses with `invalid_shape`, `hash_mismatch`, or `object_mismatch`
    /// when any field violates the `v1` leaf contract.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_leaf(self)
    }

    /// Builds the canonical JSON payload [`Draft`] for this leaf.
    #[must_use]
    pub fn draft(&self) -> Draft<'_> {
        draft_leaf(self)
    }

    /// Serializes the validated domain-framed canonical JSON bytes under
    /// `tearleads.keying.transparency-leaf`.
    ///
    /// # Errors
    /// Returns any validation or canonical serialization refusal.
    pub fn canonical_frame_bytes(&self) -> KeyingResult<Vec<u8>> {
        self.validate()?;
        domain_frame(KeyingHashDomain::TransparencyLeaf, self.draft())
    }

    /// Computes the RFC 6962 / RFC 9162 leaf digest:
    /// `SHA-256(0x00 || canonical_frame_bytes)`.
    ///
    /// # Errors
    /// Returns any validation or canonical serialization refusal.
    pub fn leaf_hash(&self) -> KeyingResult<Digest> {
        Ok(rfc6962_leaf_hash(&self.canonical_frame_bytes()?))
    }
}
