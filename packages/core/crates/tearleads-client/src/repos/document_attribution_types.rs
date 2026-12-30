//! Canonical data types and ordering helpers for the local-first verified
//! attribution ledger (`document_verified_attribution`).

use std::cmp::Ordering;

/// Attribution authority kind stored in `document_verified_attribution.authority_kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AttributionAuthorityKind {
    /// Verified `WriteHeader` plus verified `PeerClaim` matching the uploading device.
    Authored,
    /// Verified `WriteHeader` carrying a peer whose verified `PeerClaim` belongs
    /// to a different user, sibling device, or key (preserving both author and relayer).
    Relayed,
    /// Earliest accepted signed upload whose verified `WriteHeader` carried this span
    /// without a verified `PeerClaim` (legacy, root-only, or pre-claim history).
    Direct,
    /// Unsynced local edit authored under this device's own peer ID(s).
    LocalUncommitted,
}

impl AttributionAuthorityKind {
    /// Canonical SQLite string encoding.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Authored => "authored",
            Self::Relayed => "relayed",
            Self::Direct => "direct",
            Self::LocalUncommitted => "local_uncommitted",
        }
    }

    /// Parses canonical SQLite string encoding.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "authored" => Some(Self::Authored),
            "relayed" => Some(Self::Relayed),
            "direct" => Some(Self::Direct),
            "local_uncommitted" => Some(Self::LocalUncommitted),
            _ => None,
        }
    }

    /// Returns `true` for cryptographically verified server-committed spans.
    #[must_use]
    pub const fn is_verified(self) -> bool {
        matches!(self, Self::Authored | Self::Relayed | Self::Direct)
    }
}

/// Cryptographically verified `PeerClaim` author bound to one Loro peer span.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedPeerAuthor {
    /// Verified `PeerClaim` author user ID.
    pub author_user_id: String,
    /// Verified `PeerClaim` author device signer name (`device:<uuid>:<state_hash>` or `"root"`).
    pub author_device_id: String,
    /// Verified `PeerClaim` author ML-DSA-87 public-key fingerprint.
    pub author_key_fingerprint: String,
    /// Classified authority (`Authored` when matching `WriteHeader`, `Relayed` otherwise).
    pub authority_kind: AttributionAuthorityKind,
}

/// Optional #3771 Gate 3 transparency log inclusion coordinates reserved on
/// every `document_verified_attribution` row.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TransparencyProofCoords {
    /// Transparency log identifier (`transparency_log_id`).
    pub log_id: Option<String>,
    /// Witnessed tree size at inclusion (`transparency_tree_size`).
    pub tree_size: Option<i64>,
    /// Zero-based Merkle leaf index (`transparency_leaf_index`).
    pub leaf_index: Option<i64>,
}

/// One persisted or synthesized attribution span covering `[start_counter, end_counter)`
/// for a single decimal Loro `peer_id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedAttributionSpan {
    /// Canonical decimal Loro peer identifier.
    pub peer_id: String,
    /// Inclusive start counter (`>= 0`).
    pub start_counter: i32,
    /// Exclusive end counter (`> start_counter`).
    pub end_counter: i32,
    /// Server update ID (or queued local update ID while uncommitted).
    pub update_id: String,
    /// Monotonic per-document acceptance order (`>= 1` for verified; `0` for `local_uncommitted`).
    pub receive_order: i64,
    /// Verified `WriteHeader` uploader user ID.
    pub writer_user_id: String,
    /// Verified `WriteHeader` uploader device ID.
    pub writer_device_id: String,
    /// Verified `WriteHeader` uploader ML-DSA-87 public-key fingerprint.
    pub writer_key_fingerprint: String,
    /// Verified `PeerClaim` author user ID (empty when no `PeerClaim` verified).
    pub author_user_id: String,
    /// Verified `PeerClaim` author device ID (empty when no `PeerClaim` verified).
    pub author_device_id: String,
    /// Verified `PeerClaim` author ML-DSA-87 public-key fingerprint (empty when no `PeerClaim` verified).
    pub author_key_fingerprint: String,
    /// Authority kind (`authored`, `relayed`, `direct`, or `local_uncommitted`).
    pub authority_kind: AttributionAuthorityKind,
    /// Writer-signed ISO-8601 timestamp from `WriteHeader.signedAt`.
    pub signed_at: String,
    /// Server-recorded ISO-8601 upload timestamp (empty while uncommitted).
    pub server_created_at: String,
    /// Reserved #3771 Gate 3 transparency proof coordinates.
    pub transparency: TransparencyProofCoords,
}

impl VerifiedAttributionSpan {
    /// Effective cryptographic author user ID (`author_user_id` when a
    /// `PeerClaim` verified, else `writer_user_id`).
    #[must_use]
    pub fn effective_author_user_id(&self) -> &str {
        if self.author_user_id.is_empty() {
            &self.writer_user_id
        } else {
            &self.author_user_id
        }
    }

    /// Effective cryptographic author device ID (`author_device_id` when a
    /// `PeerClaim` verified, else `writer_device_id`).
    #[must_use]
    pub fn effective_author_device_id(&self) -> &str {
        if self.author_device_id.is_empty() {
            &self.writer_device_id
        } else {
            &self.author_device_id
        }
    }

    /// Effective cryptographic author key fingerprint (`author_key_fingerprint`
    /// when a `PeerClaim` verified, else `writer_key_fingerprint`).
    #[must_use]
    pub fn effective_author_key_fingerprint(&self) -> &str {
        if self.author_key_fingerprint.is_empty() {
            &self.writer_key_fingerprint
        } else {
            &self.author_key_fingerprint
        }
    }
}

/// One half-open counter span `[start_counter, end_counter)` carried by an incoming update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingAttributionSpan {
    /// Canonical decimal Loro peer identifier.
    pub peer_id: String,
    /// Inclusive start counter (`>= 0`).
    pub start_counter: i32,
    /// Exclusive end counter (`> start_counter`).
    pub end_counter: i32,
    /// Optional verified `PeerClaim` author resolved for `peer_id`.
    pub peer_author: Option<VerifiedPeerAuthor>,
}

impl IncomingAttributionSpan {
    /// Constructs a span with no verified `PeerClaim` override.
    #[must_use]
    pub fn plain(peer_id: String, start_counter: i32, end_counter: i32) -> Self {
        Self {
            peer_id,
            start_counter,
            end_counter,
            peer_author: None,
        }
    }
}

/// One accepted update (or provisional local edit batch) fed into
/// [`super::document_attribution_reducer::reduce_verified_attribution_spans`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncomingAttributionUpdate {
    /// Server update ID (or local queued update ID while uncommitted).
    pub update_id: String,
    /// Signer user ID.
    pub writer_user_id: String,
    /// Signer device ID.
    pub writer_device_id: String,
    /// Signer ML-DSA-87 key fingerprint.
    pub writer_key_fingerprint: String,
    /// Authority kind (`Direct` for verified write headers, `LocalUncommitted` for unsynced local edits).
    pub authority_kind: AttributionAuthorityKind,
    /// Writer-signed timestamp (or local timestamp while uncommitted).
    pub signed_at: String,
    /// Server-recorded upload timestamp (empty while uncommitted).
    pub server_created_at: String,
    /// Optional #3771 Gate 3 proof coordinates.
    pub transparency: TransparencyProofCoords,
    /// Decoded Loro `(peer_id, start_counter, end_counter)` spans carried by this update.
    pub spans: Vec<IncomingAttributionSpan>,
}

/// Local identity metadata attached to provisional `local_uncommitted` spans.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalUncommittedAuthor {
    /// Active signed-in user ID (empty when local-only / signed out).
    pub writer_user_id: String,
    /// Active signed-in device ID (empty when local-only / signed out).
    pub writer_device_id: String,
    /// Active device ML-DSA-87 key fingerprint (empty when local-only / signed out).
    pub writer_key_fingerprint: String,
}

/// Deterministic delta computed by
/// [`super::document_attribution_reducer::reduce_verified_attribution_spans`]
/// for atomic application inside a SQLite savepoint.
///
/// `delete_keys` ONLY ever references superseded or split `LocalUncommitted`
/// rows; verified (`Direct`) rows are never deleted or overwritten.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AttributionReductionPlan {
    /// `(peer_id, start_counter)` primary keys of existing `LocalUncommitted`
    /// rows to delete before inserting `insert_rows`.
    pub delete_keys: Vec<(String, i32)>,
    /// Disjoint verified and surviving/new `LocalUncommitted` rows to insert.
    pub insert_rows: Vec<VerifiedAttributionSpan>,
    /// `(peer_id, start_counter, server_created_at)` backfills filling an empty
    /// `server_created_at` on an already-persisted `Direct` row matching the
    /// exact same `update_id`.
    pub backfill_server_created_at: Vec<(String, i32, String)>,
}

impl AttributionReductionPlan {
    /// Returns `true` when applying the plan requires no SQLite mutations.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.delete_keys.is_empty()
            && self.insert_rows.is_empty()
            && self.backfill_server_created_at.is_empty()
    }
}

/// Canonical numeric ordering on canonical base-10 Loro `PeerID` strings.
#[must_use]
pub fn compare_peer_id_numeric(left: &str, right: &str) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

/// Sorts spans canonically by numeric `peer_id`, then ascending `start_counter`.
pub fn sort_attribution_spans(spans: &mut [VerifiedAttributionSpan]) {
    tearleads_core::canonical::sort_stable_by(spans, |left, right| {
        compare_peer_id_numeric(&left.peer_id, &right.peer_id)
            .then_with(|| left.start_counter.cmp(&right.start_counter))
    });
}
