//! Data structures for principal history evidence, ref-counted Merkle nodes,
//! prefixes, staging rows, and key-envelope archives.

/// Verified leaf entry row in `principal_history_entries`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryEntry {
    /// Principal history scope id.
    pub scope_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Merkle leaf hash.
    pub leaf_hash: String,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Serialized entry JSON.
    pub entry_json: String,
}

/// Ref-counted Merkle proof node row in `principal_history_nodes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryNode {
    /// Principal history scope id.
    pub scope_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Node hash.
    pub hash: String,
    /// Inbound reference count from managed nodes and prefix/stage roots.
    pub reference_count: i64,
    /// Whether this node is eligible for refcount-0 reclamation (`true` once stored/managed).
    pub managed: bool,
    /// Left child hash (`None` for placeholder rows).
    pub left_hash: Option<String>,
    /// Right child hash (`None` for placeholder rows).
    pub right_hash: Option<String>,
}

/// Stored proof edge `(hash, left_hash, right_hash)` written into `principal_history_nodes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryProofNode {
    /// Node hash.
    pub hash: String,
    /// Left child hash.
    pub left_hash: String,
    /// Right child hash.
    pub right_hash: String,
}

/// Root ownership edge delta applied atomically with node or prefix/stage writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryRootDelta {
    /// Root node hash whose `reference_count` is adjusted.
    pub hash: String,
    /// Signed delta (`+1` for acquire, `-1` for release).
    pub delta: i64,
}

/// Persisted verified history prefix row in `principal_history_prefixes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryPrefix {
    /// Principal scope id (primary key).
    pub scope_id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Highest verified policy version in the prefix.
    pub version: i64,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Serialized head JSON.
    pub head_json: String,
    /// Serialized current state JSON.
    pub current_json: String,
    /// Opaque CAS progress token.
    pub progress: String,
    /// Optional Merkle index root hash owned by this prefix.
    pub root_hash: Option<String>,
}

/// Persisted verification stage row in `principal_history_stages`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalHistoryStage {
    /// Stage id (primary key).
    pub id: String,
    /// Owning organization id.
    pub organization_id: String,
    /// Principal scope id.
    pub scope_id: String,
    /// Identity bundle format version (default `1`).
    pub identity_bundle_format: i64,
    /// Serialized current staged state JSON.
    pub current_json: String,
    /// Version boundary this stage extends after.
    pub after_version: i64,
    /// Whether the stage has completed verification.
    pub complete: bool,
    /// Monotonic touch timestamp in epoch ms.
    pub touched_at: i64,
    /// Opaque CAS progress token.
    pub progress: String,
    /// Optional Merkle index root hash owned by this stage.
    pub root_hash: Option<String>,
}

/// Persisted archived envelopes row in `principal_key_envelope_archive`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrincipalKeyEnvelopeArchiveRow {
    /// Owning organization id.
    pub organization_id: String,
    /// Principal type (`"organization"` | `"group"` | `"container"`).
    pub principal_type: String,
    /// Principal id.
    pub principal_id: String,
    /// Key fingerprint.
    pub key_fingerprint: String,
    /// Highest policy version observed for this key fingerprint.
    pub version: i64,
    /// Serialized member key envelopes JSON.
    pub envelopes_json: String,
}

/// Candidate envelope payload sourced across archive, policy bundles, prefixes, and stages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEnvelopeCandidate {
    /// Source table (`"archive"` | `"policy_bundle"` | `"history_prefix"` | `"history_stage"`).
    pub source: &'static str,
    /// Candidate JSON payload containing member key envelopes.
    pub payload_json: String,
}
