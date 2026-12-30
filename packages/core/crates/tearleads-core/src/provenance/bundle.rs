//! Domain types for `.tlproof` v1 offline provenance bundles and verified
//! cryptographic/transparency reports.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use zeroize::Zeroizing;

use crate::keying::KeyingResult;
use crate::keying::enums::ManagedPrincipalKind;
use crate::transparency::{
    SignedTransparencyCheckpoint, TransparencyProofEnvelope, TransparencyTrustManifest,
};

/// Canonical format identifier stamped into every `.tlproof` v1 archive.
pub const PROVENANCE_BUNDLE_FORMAT: &str = "tearleads.provenance-bundle.v1";

/// Supported `.tlproof` wire schema version.
pub const PROVENANCE_BUNDLE_VERSION: u32 = 1;

/// Hard cap on `.tlproof` JSON byte length accepted by [`super::parse_provenance_bundle`].
pub const MAX_PROVENANCE_BUNDLE_BYTES: usize = 64 * 1024 * 1024;

/// Hard cap on updates carried inside one `.tlproof` v1 bundle (aligned with
/// [`MAX_PROVENANCE_BUNDLE_BYTES`] and `MAX_PROVENANCE_JSON_VALUES` so the
/// full cap is genuinely reachable at ~9 KB/update with ML-DSA-87 signatures
/// and Merkle audit paths).
pub const MAX_PROVENANCE_UPDATES: usize = 4_000;

/// Hard cap on per-log Merkle inclusions carried inside one `.tlproof` v1 bundle.
pub const MAX_PROVENANCE_INCLUSIONS: usize = 6_000;

/// Verified identity and `UserDeviceState` chain for one participating user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvenanceUserIdentity {
    /// User identifier.
    pub user_id: String,
    /// Canonical base64 ML-DSA-87 root signing public key (2,592 bytes).
    pub root_signing_public_key: String,
    /// Canonical base64 ML-KEM-1024 root recovery public key (1,568 bytes).
    pub root_recovery_public_key: String,
    /// Canonical JSON of the root-signed `root_identity_pop` statement.
    pub root_identity_pop_json: String,
    /// Ordered canonical JSON `UserDeviceState` bundles from version 1 to head.
    pub device_state_chain: Vec<String>,
}

/// Ordered signed `PrincipalPolicyState` chain for one cited org or group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvenancePrincipalPolicy {
    /// Owning organization identifier.
    pub organization_id: String,
    /// Principal kind (`organization` or `group`).
    pub principal_type: ManagedPrincipalKind,
    /// Organization or group identifier.
    pub principal_id: String,
    /// Ordered canonical JSON `SignedPrincipalState` bundles.
    pub state_chain: Vec<String>,
}

/// `document_content_head` transparency coordinates for one update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvenanceContentHead {
    /// Positive server commit sequence (`>= 1`).
    pub sequence: u64,
    /// Prior `writeHeaderHash` (`None` on the first logged content head).
    pub prev_hash: Option<String>,
    /// Domain-separated SHA-256 hex digest of cumulative committed version vector.
    pub committed_version_vector_hash: String,
}

/// One ordered decrypted Loro update plus its signed `WriteHeader` and
/// transparency `document_content_head` commitment.
#[derive(Clone, PartialEq, Eq)]
pub struct ProvenanceUpdateEntry {
    /// Server-assigned update UUID.
    pub update_id: String,
    /// Positive server commit sequence (`>= 1`).
    pub sequence: u64,
    /// Server-recorded ISO-8601 creation timestamp (advisory; bounded by witnessed STH).
    pub created_at: String,
    /// Canonical base64 plaintext Loro update bytes.
    pub plaintext_base64: String,
    /// 64-hex SHA-256 digest of the decoded plaintext bytes.
    pub plaintext_hash: String,
    /// Base64 Loro `partialStartVersionVector`.
    pub partial_start_version_vector: String,
    /// Base64 Loro `partialEndVersionVector`.
    pub partial_end_version_vector: String,
    /// Base64 Loro `dependencyVersionVector`.
    pub dependency_version_vector: String,
    /// Canonical JSON of the signed `WriteHeader`.
    pub write_header_json: String,
    /// `document_content_head` commitment matching this update.
    pub content_head: ProvenanceContentHead,
}

impl fmt::Debug for ProvenanceUpdateEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProvenanceUpdateEntry")
            .field("update_id", &self.update_id)
            .field("sequence", &self.sequence)
            .field("created_at", &self.created_at)
            .field(
                "plaintext_base64",
                &format_args!("<redacted {} chars>", self.plaintext_base64.len()),
            )
            .field("plaintext_hash", &self.plaintext_hash)
            .field("content_head", &self.content_head)
            .finish_non_exhaustive()
    }
}

/// Optional historical witnessed checkpoint bound to the bundle's latest
/// witnessed checkpoint by an RFC 9162 consistency proof for tighter inclusion
/// upper-bound and causal lower-bound timestamps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvenanceHistoricalCheckpoint {
    /// Authoritative `logId`.
    pub log_id: String,
    /// Earlier witnessed checkpoint (`treeSize < latest witnessedCheckpoint.treeSize`).
    pub checkpoint: SignedTransparencyCheckpoint,
    /// RFC 9162 consistency proof from `checkpoint` to the main `witnessedCheckpoint`.
    pub consistency_proof: Vec<String>,
}

/// Self-contained `.tlproof` v1 provenance archive for one document.
#[derive(Clone, PartialEq, Eq)]
pub struct ProvenanceBundle {
    /// Trust domain / API origin (`identityTrustDomain` for `root_identity_pop`).
    pub api_origin: String,
    /// Document identifier.
    pub document_id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// Canonical UTC ISO-8601 timestamp when the bundle was exported.
    pub exported_at: String,
    /// Optional embedded snapshot of the trust manifest used at export time.
    /// Verification ALWAYS uses the caller's explicitly supplied manifest.
    pub trust_manifest: Option<TransparencyTrustManifest>,
    /// Participating users' root identities and `UserDeviceState` chains.
    pub user_identities: Vec<ProvenanceUserIdentity>,
    /// Cited organization and group `PrincipalPolicyState` chains.
    pub principal_policies: Vec<ProvenancePrincipalPolicy>,
    /// Cited container `AccessManifest` bundles (canonical JSON).
    pub container_manifests: Vec<String>,
    /// Cited document `AccessManifest` bundles (canonical JSON).
    pub document_manifests: Vec<String>,
    /// Cited `SignedDocumentContentKeyBundle` artifacts (canonical JSON).
    pub content_key_bundles: Vec<String>,
    /// Unwrapped 32-byte document content keys (canonical base64) keyed by
    /// positive `contentKeyEpoch`, cryptographically verified against each
    /// bundle's `contentKeyCommitment` so offline verifiers can authenticate
    /// keyed `plaintextHash` HMACs over plaintext Loro updates.
    pub content_keys: BTreeMap<u64, Zeroizing<String>>,
    /// Ordered updates from genesis in strictly ascending `sequence` order.
    pub updates: Vec<ProvenanceUpdateEntry>,
    /// Optional earlier witnessed checkpoints with RFC 9162 consistency proofs.
    pub historical_checkpoints: Vec<ProvenanceHistoricalCheckpoint>,
    /// Unified multi-log Gate 3 transparency proof envelope proving strict
    /// inclusion of every cited artifact directly in `witnessedCheckpoint`.
    pub transparency_proof: TransparencyProofEnvelope,
}

impl fmt::Debug for ProvenanceBundle {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProvenanceBundle")
            .field("api_origin", &self.api_origin)
            .field("document_id", &self.document_id)
            .field("organization_id", &self.organization_id)
            .field("exported_at", &self.exported_at)
            .field("user_identities_len", &self.user_identities.len())
            .field("principal_policies_len", &self.principal_policies.len())
            .field("container_manifests_len", &self.container_manifests.len())
            .field("document_manifests_len", &self.document_manifests.len())
            .field("content_key_bundles_len", &self.content_key_bundles.len())
            .field(
                "content_keys",
                &format_args!("<redacted {} epoch key(s)>", self.content_keys.len()),
            )
            .field("updates_len", &self.updates.len())
            .field(
                "historical_checkpoints_len",
                &self.historical_checkpoints.len(),
            )
            .finish_non_exhaustive()
    }
}

/// Policy options controlling `.tlproof` verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProvenanceVerifyOptions {
    /// Optional current Unix timestamp (seconds) for witness cosignature
    /// future-skew checks. When `None`, derived from the maximum verified
    /// witness timestamp in the bundle (for archival offline verification).
    pub now_unix_seconds: Option<u64>,
    /// When `false` (online export self-check), enforces `<= 24h` witness
    /// freshness. When `true` (offline historical verification), permits
    /// bundles older than 24h while still requiring full `M-of-N` witness
    /// quorum and direct inclusion in `witnessedCheckpoint`.
    pub allow_expired_freshness: bool,
}

impl ProvenanceVerifyOptions {
    /// Online export verification (`require_witnessed_inclusion: true`, fresh `<= 24h`).
    #[must_use]
    pub const fn strict_export(now_unix_seconds: u64) -> Self {
        Self {
            now_unix_seconds: Some(now_unix_seconds),
            allow_expired_freshness: false,
        }
    }

    /// Offline historical verification (`require_witnessed_inclusion: true`,
    /// archival past 24h allowed).
    #[must_use]
    pub const fn offline_archival(now_unix_seconds: Option<u64>) -> Self {
        Self {
            now_unix_seconds,
            allow_expired_freshness: true,
        }
    }
}

/// One cryptographically verified signer key derived from a verified
/// `RootIdentityPop` and `UserDeviceState` chain, including its verified
/// active state-hash window for revocation enforcement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedProvenanceSigner {
    /// Owning user identifier.
    pub user_id: String,
    /// Canonical signer device identifier (`"root"` or `device:<uuid>`).
    pub device_id: String,
    /// Stable device UUID (`None` for `"root"`).
    pub raw_device_uuid: Option<String>,
    /// 64-hex SHA-256 fingerprint of `signing_public_key`.
    pub key_fingerprint: String,
    /// Raw ML-DSA-87 verifying public key bytes (2,592 bytes).
    pub signing_public_key: Vec<u8>,
    /// Verified `UserDeviceState` hashes where this device was active.
    pub active_state_hashes: BTreeSet<String>,
    /// Whether this signer is active at the head of its verified device chain.
    pub active_at_head: bool,
}

/// Verified per-update cryptographic & witnessed-transparency result.
#[derive(Clone, PartialEq, Eq)]
pub struct VerifiedUpdateCrypto {
    /// Update UUID.
    pub update_id: String,
    /// Positive server commit sequence.
    pub sequence: u64,
    /// Server-recorded ISO-8601 creation timestamp (advisory).
    pub created_at: String,
    /// Decoded and SHA-256-verified plaintext Loro update bytes.
    pub plaintext_bytes: Vec<u8>,
    /// Verified 64-hex `plaintextHash`.
    pub plaintext_hash: String,
    /// Base64 `partialStartVersionVector`.
    pub partial_start_version_vector: String,
    /// Base64 `partialEndVersionVector`.
    pub partial_end_version_vector: String,
    /// Base64 `dependencyVersionVector`.
    pub dependency_version_vector: String,
    /// Verified `WriteHeader` hash.
    pub write_header_hash: String,
    /// Verified writer user ID.
    pub writer_user_id: String,
    /// Verified writer device ID (`"root"` or `device:<uuid>:<stateHash>`).
    pub writer_device_id: String,
    /// Verified writer key fingerprint.
    pub writer_key_fingerprint: String,
    /// Writer-signed ISO-8601 timestamp (`WriteHeader.signedAt`).
    pub signed_at: String,
    /// Verified `contentKeyEpoch`.
    pub content_key_epoch: u64,
    /// Verified `document_content_head` coordinates.
    pub content_head: ProvenanceContentHead,
    /// Authoritative transparency `logId` proving this update's content head.
    pub transparency_log_id: String,
    /// Witnessed checkpoint `treeSize` proving this update.
    pub transparency_tree_size: u64,
    /// Zero-based Merkle `leafIndex` of this update's `document_content_head`.
    pub transparency_leaf_index: u64,
    /// Tightest authenticated witnessed STH quorum timestamp (Unix seconds)
    /// proving this update existed no later than this time.
    pub witnessed_upper_bound_unix_seconds: u64,
}

impl fmt::Debug for VerifiedUpdateCrypto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VerifiedUpdateCrypto")
            .field("update_id", &self.update_id)
            .field("sequence", &self.sequence)
            .field(
                "plaintext_bytes",
                &format_args!("<redacted {} bytes>", self.plaintext_bytes.len()),
            )
            .field("write_header_hash", &self.write_header_hash)
            .field("writer_user_id", &self.writer_user_id)
            .field("content_key_epoch", &self.content_key_epoch)
            .field("transparency_log_id", &self.transparency_log_id)
            .field("transparency_leaf_index", &self.transparency_leaf_index)
            .field(
                "witnessed_upper_bound_unix_seconds",
                &self.witnessed_upper_bound_unix_seconds,
            )
            .finish_non_exhaustive()
    }
}

/// Verified transparency log summary inside [`VerifiedCoreProvenance`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedProvenanceLogSummary {
    /// Verified `logId`.
    pub log_id: String,
    /// Verified witnessed checkpoint `treeSize`.
    pub witnessed_tree_size: u64,
    /// Verified witnessed checkpoint `logRoot`.
    pub witnessed_log_root: String,
    /// Conservative `M`-th freshest verified witness timestamp used for
    /// checkpoint freshness checks (Unix seconds).
    pub quorum_timestamp_unix_seconds: u64,
    /// Byzantine-fault-tolerant `(f + 1)`-th smallest verified witness
    /// timestamp proving every leaf in this checkpoint existed no later than
    /// this time (Unix seconds).
    pub witnessed_upper_bound_unix_seconds: u64,
    /// Required witness threshold `M`.
    pub required_witnesses: usize,
    /// Sorted list of distinct verified pinned witness IDs.
    pub verified_witness_ids: Vec<String>,
    /// Count of verified leaves included on this log.
    pub verified_leaf_count: usize,
}

/// One verified historical witnessed checkpoint consistent with the main
/// witnessed checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedHistoricalCheckpoint {
    /// Authoritative `logId`.
    pub log_id: String,
    /// Historical witnessed `treeSize`.
    pub tree_size: u64,
    /// Conservative `M`-th freshest verified witness timestamp (Unix seconds).
    pub quorum_timestamp_unix_seconds: u64,
    /// Byzantine-fault-tolerant `(f + 1)`-th smallest verified witness
    /// timestamp for `created <= T` provenance bounds (Unix seconds).
    pub witnessed_upper_bound_unix_seconds: u64,
}

/// Complete cryptographic + strict-witnessed transparency verification result
/// produced by [`super::verify_provenance_bundle_crypto`] (before Loro replay).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedCoreProvenance {
    /// Document identifier.
    pub document_id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// API origin / identity trust domain.
    pub api_origin: String,
    /// Export timestamp from the bundle.
    pub exported_at: String,
    /// All cryptographically verified signers (roots + enrolled devices).
    pub signers: Vec<VerifiedProvenanceSigner>,
    /// Ordered cryptographically verified updates with witnessed inclusion bounds.
    pub updates: Vec<VerifiedUpdateCrypto>,
    /// Per-log verified witnessed quorum summaries.
    pub logs: Vec<VerifiedProvenanceLogSummary>,
    /// Verified historical witnessed checkpoints.
    pub historical_checkpoints: Vec<VerifiedHistoricalCheckpoint>,
    /// Total distinct transparency leaves verified directly in `witnessedCheckpoint`.
    pub verified_leaf_count: usize,
}

impl VerifiedCoreProvenance {
    /// Resolves an authorized signer matching `(user_id, device_id, key_fingerprint)`
    /// under the exact same `UserDeviceState` revocation-window rules enforced on
    /// `WriteHeader`s, access manifests, content-key bundles, and policy states.
    ///
    /// # Errors
    ///
    /// Refuses with `unauthorized` or `signer_mismatch` when the key is unknown,
    /// bound to another device/root, revoked at head, or inactive at the cited
    /// `UserDeviceState` hash.
    pub fn resolve_authorized_signer(
        &self,
        user_id: &str,
        device_id: &str,
        key_fingerprint: &str,
    ) -> KeyingResult<&VerifiedProvenanceSigner> {
        let Some(signer) = self
            .signers
            .iter()
            .find(|s| s.user_id == user_id && s.key_fingerprint == key_fingerprint)
        else {
            return crate::keying::refuse(
                crate::keying::KeyingVerificationCode::Unauthorized,
                "signer key is not verified in any provenance user identity or device chain",
            );
        };
        super::verify_identities::check_signer_authorization(signer, device_id)
    }
}
