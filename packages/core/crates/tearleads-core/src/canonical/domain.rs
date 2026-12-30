//! Keying hash domains and the domain-separated frame every keying hash and
//! signature covers.

use super::value::CanonicalJson;
use super::write::write_string;
use crate::hash::{SHA256_OUTPUT_LEN, sha256_bytes};

macro_rules! keying_hash_domains {
    ($($variant:ident => $text:literal,)+) => {
        /// What a keying hash or signature is for. The domain is part of the
        /// hashed frame, so a digest or signature made for one purpose never
        /// verifies for another.
        ///
        /// This list is the source of truth: `@tearleads/crypto` keeps its
        /// `KeyingHashDomain` union equal to it.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum KeyingHashDomain {
            $(
                #[doc = concat!("`", $text, "`")]
                $variant,
            )+
        }

        impl KeyingHashDomain {
            /// Every domain, in declaration order.
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            /// The domain string as it appears in the hashed frame.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)+
                }
            }

            /// The domain `text` names, if it is one.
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

keying_hash_domains! {
    DocumentContentRecordCiphertext => "tearleads.document.content-record-ciphertext",
    DocumentContentRecordMetadata => "tearleads.document.content-record-metadata",
    AccessEventBody => "tearleads.keying.access-event-body",
    AccessEventSigning => "tearleads.keying.access-event-signing",
    AccessEvent => "tearleads.keying.access-event",
    AccessManifest => "tearleads.keying.access-manifest",
    BlobAccessManifest => "tearleads.keying.blob-access-manifest",
    BlobContentKeyTargets => "tearleads.keying.blob-content-key-targets",
    ContentRecordNonceDomain => "tearleads.keying.content-record-nonce-domain",
    ContainerAccessDirectGrants => "tearleads.keying.container-access-direct-grants",
    ContainerAccessKeyTarget => "tearleads.keying.container-access-key-target",
    ContainerAccessStructural => "tearleads.keying.container-access-structural",
    ContainerKeyEpoch => "tearleads.keying.container-key-epoch",
    ContainerKekPublicCommitment => "tearleads.keying.container-kek-public-commitment",
    ContainerKekKeyring => "tearleads.keying.container-kek-keyring",
    ContainerKekLevelCitation => "tearleads.keying.container-kek-level-citation",
    AccessManifestBundleCitation => "tearleads.keying.access-manifest-bundle-citation",
    ContainerKekPredecessorBridge => "tearleads.keying.container-kek-predecessor-bridge",
    ContainerKekRecipientTargets => "tearleads.keying.container-kek-recipient-targets",
    DocumentContentKeyBundle => "tearleads.keying.document-content-key-bundle",
    DocumentContentKeyBundleSigning => "tearleads.keying.document-content-key-bundle-signing",
    DocumentContentKeyKeyring => "tearleads.keying.document-content-key-keyring",
    DocumentContentKeyPredecessorBridge => "tearleads.keying.document-content-key-predecessor-bridge",
    DocumentContentKeyTargets => "tearleads.keying.document-content-key-targets",
    DocumentLinkSetGrants => "tearleads.keying.document-link-set-grants",
    DocumentLinkSetKeyTarget => "tearleads.keying.document-link-set-key-target",
    DocumentLinkSetStructural => "tearleads.keying.document-link-set-structural",
    DocumentPeerClaimSigning => "tearleads.keying.document-peer-claim-signing",
    PrincipalHistoryLeaf => "tearleads.keying.principal-history-leaf",
    RootIdentityPop => "tearleads.keying.root-identity-pop",
    RootIdentityPopSigning => "tearleads.keying.root-identity-pop-signing",
    TransparencyAttachmentSlot => "tearleads.keying.transparency-attachment-slot",
    TransparencyCheckpointSigning => "tearleads.keying.transparency-checkpoint-signing",
    TransparencyContentVersionVector => "tearleads.keying.transparency-content-version-vector",
    TransparencyEmptyTree => "tearleads.keying.transparency-empty-tree",
    TransparencyLeaf => "tearleads.keying.transparency-leaf",
    TransparencyNode => "tearleads.keying.transparency-node",
    UserDeviceStateSigning => "tearleads.keying.user-device-state-signing",
    UserDeviceState => "tearleads.keying.user-device-state",
    UserKeyEnvelopes => "tearleads.keying.user-key-envelopes",
    UserKeyring => "tearleads.keying.user-keyring",
    WriteHeaderSigning => "tearleads.keying.write-header-signing",
    WriteHeader => "tearleads.keying.write-header",
}

/// The bytes a keying hash or signature covers: canonical JSON of
/// `{"domain": <domain>, "payload": <payload>}`.
///
/// The frame is one level deeper than its payload. The depth limit of
/// [`parse_canonical_json`](super::parse_canonical_json) bounds the payload:
/// a frame is hashed or signed and never read back, so a payload at the limit
/// still frames.
#[must_use]
pub fn encode_domain_payload(domain: KeyingHashDomain, payload: &CanonicalJson<'_>) -> Vec<u8> {
    // "domain" sorts before "payload", so this is the object's canonical form.
    const FRAME_OVERHEAD: usize = "{\"domain\":\"\",\"payload\":}".len();
    let mut frame = String::with_capacity(
        payload
            .canonical_len_hint()
            .saturating_add(FRAME_OVERHEAD + domain.as_str().len()),
    );
    frame.push_str("{\"domain\":");
    write_string(&mut frame, domain.as_str());
    frame.push_str(",\"payload\":");
    payload.write_canonical(&mut frame);
    frame.push('}');
    frame.into_bytes()
}

/// SHA-256 of [`encode_domain_payload`] for the same `domain` and `payload`.
#[must_use]
pub fn keying_domain_hash(
    domain: KeyingHashDomain,
    payload: &CanonicalJson<'_>,
) -> [u8; SHA256_OUTPUT_LEN] {
    sha256_bytes(&encode_domain_payload(domain, payload))
}
