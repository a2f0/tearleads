//! Versioned transparency trust manifest, genesis snapshot commitments, and
//! authoritative scope-to-`logId` routing.
//!
//! Clients embed a versioned trust manifest pinning the global `logId`,
//! ML-DSA-87 log public key, `(genesisTreeSize, genesisLogRoot)`, optional
//! `sourceCheckpoint`, witness public keys, and quorum (`2M - N > f`). Signed
//! organization policy cutovers add equivalent entries for per-org shards.
//! Unknown `logId`s from server responses are always refused fail-closed.

use std::collections::{BTreeMap, BTreeSet};

use super::c2sp::{
    C2spCheckpointNote, ED25519_PUBLIC_KEY_BYTES, ed25519_is_valid_public_key, validate_c2sp_origin,
};
use super::checkpoint::{
    SignedTransparencyCheckpoint, WitnessCosignatureAlgorithm, verify_checkpoint_log_signature,
};
use super::envelope_parse::MAX_ENVELOPE_LOGS;
use super::frame::{digest_from_hex, rfc6962_empty_tree_hash};
use super::leaf::{MAX_TRANSPARENCY_SAFE_INT, TransparencyLeaf, TransparencyLeafKind};
use super::leaf_validate::{validate_hex_digest, validate_key_segment};
use super::witness::{
    PinnedWitnessKey, VerifiedWitnessQuorum, validate_quorum_intersection,
    validate_unique_pinned_witnesses, verify_witness_quorum,
};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};
use crate::pqc::ML_DSA87_PUBLIC_KEY_BYTES;

/// Wire version of [`TransparencyTrustManifest`].
pub const TRANSPARENCY_TRUST_MANIFEST_VERSION: u32 = 1;

/// Deployment tier selecting the default global `logId` and quorum policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransparencyDeploymentTier {
    /// Local developer / test environment (`1-of-1`, `f = 0`).
    Local,
    /// Staging environment (`1-of-1`, `f = 0`).
    Staging,
    /// Production environment (`3-of-4`, `f = 1`).
    Production,
}

impl TransparencyDeploymentTier {
    /// Tier slug used inside the schema-less C2SP origin.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Staging => "staging",
            Self::Production => "prod",
        }
    }

    /// Default initial global `logId` for this tier.
    #[must_use]
    pub const fn default_global_log_id(self) -> &'static str {
        match self {
            Self::Local => "transparency.tearleads.com/v1/local",
            Self::Staging => "transparency.tearleads.com/v1/staging",
            Self::Production => "transparency.tearleads.com/v1/prod",
        }
    }

    /// Default `(required_witnesses M, total_witnesses N, max_colluding_faults f)`
    /// policy mandated by the transparency ADR.
    #[must_use]
    pub const fn default_quorum_policy(self) -> (usize, usize, usize) {
        match self {
            Self::Local | Self::Staging => (1, 1, 0),
            Self::Production => (3, 4, 1),
        }
    }
}

/// Predecessor checkpoint committed when a log initializes over retained data
/// (planned rotation, org shard cutover, or break-glass DR).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceCheckpointAnchor {
    /// Predecessor `logId`.
    pub log_id: String,
    /// Predecessor `treeSize` (must be `>= 1` for a non-empty migration).
    pub tree_size: u64,
    /// 64-character lowercase hex predecessor `logRoot`.
    pub log_root: String,
    /// True when this cutover was initialized from a backup restore where the
    /// predecessor tail was lost (break-glass DR).
    pub break_glass_dr: bool,
}

impl SourceCheckpointAnchor {
    /// Validates predecessor checkpoint fields.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_origin(&self.log_id)?;
        if self.tree_size == 0 || self.tree_size > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "sourceCheckpoint.treeSize must be a positive safe integer",
            );
        }
        validate_hex_digest(&self.log_root, "sourceCheckpoint.logRoot")
    }
}

/// Genesis snapshot commitment for a log epoch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GenesisSnapshotAnchor {
    /// Number of genesis snapshot leaves (`0` for a greenfield log).
    pub tree_size: u64,
    /// 64-character lowercase hex RFC 6962 root of `[0, tree_size)`.
    pub log_root: String,
    /// Predecessor source checkpoint when `tree_size > 0` (must be `None` for
    /// a greenfield log).
    pub source_checkpoint: Option<SourceCheckpointAnchor>,
}

impl GenesisSnapshotAnchor {
    /// Greenfield genesis anchor (`treeSize = 0`, `logRoot = SHA-256("")`).
    #[must_use]
    pub fn greenfield() -> Self {
        Self {
            tree_size: 0,
            log_root: encode_lower_hex(&rfc6962_empty_tree_hash()),
            source_checkpoint: None,
        }
    }

    /// Validates genesis anchor invariants against `log_id`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn validate(&self, log_id: &str) -> KeyingResult<()> {
        if self.tree_size > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "genesisSnapshotAnchor.treeSize exceeds safe integer bound",
            );
        }
        let parsed_root = digest_from_hex(&self.log_root).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "genesisSnapshotAnchor.logRoot must be a 64-character lowercase hex hash",
            )
        })?;
        if self.tree_size == 0 {
            if parsed_root != rfc6962_empty_tree_hash() {
                return refuse(
                    KeyingVerificationCode::HashMismatch,
                    "greenfield genesisSnapshotAnchor.logRoot must equal RFC 6962 empty tree hash",
                );
            }
            if self.source_checkpoint.is_some() {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "greenfield genesisSnapshotAnchor must not carry a sourceCheckpoint",
                );
            }
        } else {
            let Some(source) = &self.source_checkpoint else {
                return refuse(
                    KeyingVerificationCode::MissingDependency,
                    "non-empty genesisSnapshotAnchor requires a sourceCheckpoint commitment",
                );
            };
            source.validate()?;
            if source.log_id == log_id {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "sourceCheckpoint.logId must differ from the new logId",
                );
            }
        }
        Ok(())
    }
}

/// Trust configuration for one pinned transparency log (either the global tier
/// log or an organization-authorized shard).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedTransparencyLog {
    /// Schema-less C2SP origin (`logId`).
    pub log_id: String,
    /// Authoritative post-quantum ML-DSA-87 log verifying public key (2,592 bytes).
    pub log_ml_dsa87_public_key: Vec<u8>,
    /// Optional auxiliary C2SP Ed25519 note verifying public key (32 bytes,
    /// strictly for witness-interop auditing; never substitutes for ML-DSA-87).
    pub c2sp_ed25519_public_key: Option<[u8; ED25519_PUBLIC_KEY_BYTES]>,
    /// Genesis snapshot commitment (`0` for greenfield).
    pub genesis_anchor: GenesisSnapshotAnchor,
    /// Pinned witness keys for this log.
    pub witnesses: Vec<PinnedWitnessKey>,
    /// Quorum threshold `M`.
    pub required_witnesses: usize,
    /// Colluding-witness fault tolerance `f` enforced by `2M - N > f`.
    pub max_colluding_faults: usize,
}

impl TrustedTransparencyLog {
    /// 64-character lowercase hex SHA-256 fingerprint of the log's ML-DSA-87
    /// public key.
    #[must_use]
    pub fn log_key_fingerprint(&self) -> String {
        encode_lower_hex(&sha256_bytes(&self.log_ml_dsa87_public_key))
    }

    /// Validates origin, keys, genesis anchor, unique witnesses, and `2M - N > f`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape`, `hash_mismatch`, `duplicate_entry`,
    /// `missing_dependency`, or `unauthorized`.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_origin(&self.log_id)?;
        if self.log_ml_dsa87_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "trusted log ML-DSA-87 public key must be 2592 bytes",
            );
        }
        if let Some(ed_pk) = &self.c2sp_ed25519_public_key
            && !ed25519_is_valid_public_key(ed_pk)
        {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "trusted log auxiliary Ed25519 public key is invalid or weak",
            );
        }
        self.genesis_anchor.validate(&self.log_id)?;
        validate_quorum_intersection(
            self.required_witnesses,
            self.witnesses.len(),
            self.max_colluding_faults,
        )?;
        let _ = validate_unique_pinned_witnesses(&self.witnesses)?;
        for witness in &self.witnesses {
            let reuses_log_key = match witness.algorithm {
                WitnessCosignatureAlgorithm::TearleadsMlDsa87 => {
                    witness.public_key == self.log_ml_dsa87_public_key
                }
                WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => self
                    .c2sp_ed25519_public_key
                    .is_some_and(|pk| witness.public_key.as_slice() == pk.as_slice()),
            };
            if reuses_log_key {
                return refuse(
                    KeyingVerificationCode::Unauthorized,
                    "pinned witness public key must not reuse the log's own signing key",
                );
            }
        }
        Ok(())
    }

    pub(super) fn verify_checkpoint_signature_only(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
    ) -> KeyingResult<C2spCheckpointNote> {
        if checkpoint.unsigned.log_id != self.log_id {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "checkpoint logId does not match pinned trusted log",
            );
        }
        verify_checkpoint_log_signature(checkpoint, &self.log_ml_dsa87_public_key)
    }

    pub(super) fn check_genesis_anchor(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
    ) -> KeyingResult<()> {
        if checkpoint.unsigned.tree_size < self.genesis_anchor.tree_size {
            return refuse(
                KeyingVerificationCode::Rollback,
                "checkpoint treeSize is smaller than pinned genesisTreeSize",
            );
        }
        if checkpoint.unsigned.tree_size == self.genesis_anchor.tree_size
            && checkpoint.unsigned.log_root != self.genesis_anchor.log_root
        {
            return refuse(
                KeyingVerificationCode::Equivocation,
                "checkpoint at genesisTreeSize disagrees with pinned genesisLogRoot",
            );
        }
        Ok(())
    }

    /// Verifies `log_id`, ML-DSA-87 signature, and `genesis_anchor` bounds.
    ///
    /// # Errors
    /// Refuses on log mismatch, invalid signature, or genesis rollback/equivocation.
    pub fn verify_signed_checkpoint(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
    ) -> KeyingResult<C2spCheckpointNote> {
        let note = self.verify_checkpoint_signature_only(checkpoint)?;
        self.check_genesis_anchor(checkpoint)?;
        Ok(note)
    }

    /// Verifies both the authoritative ML-DSA-87 log signature AND the pinned
    /// witness quorum (`M-of-N`) at `now_unix_seconds`, after enforcing this
    /// log's own trust and quorum intersection (`2M - N > f`) invariants.
    ///
    /// # Errors
    ///
    /// Refuses if log config, log signature, or witness quorum validation fails.
    pub fn verify_witnessed_checkpoint(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
        now_unix_seconds: u64,
    ) -> KeyingResult<(C2spCheckpointNote, VerifiedWitnessQuorum)> {
        self.validate()?;
        let note = self.verify_signed_checkpoint(checkpoint)?;
        let note_body = note.to_note_body()?;
        let quorum = verify_witness_quorum(
            &note_body,
            &checkpoint.witness_cosignatures,
            &self.witnesses,
            self.required_witnesses,
            now_unix_seconds,
        )?;
        Ok((note, quorum))
    }
}

/// Versioned client trust manifest pinning the global tier log and any
/// authorized per-organization shard bindings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransparencyTrustManifest {
    /// Manifest format version (must be [`TRANSPARENCY_TRUST_MANIFEST_VERSION`]).
    pub version: u32,
    /// Deployment tier (`local`, `staging`, `prod`).
    pub tier: TransparencyDeploymentTier,
    /// Global authoritative log for user identity leaves and unsharded orgs.
    pub global_log: TrustedTransparencyLog,
    /// Authorized per-org shards keyed by `organizationId`.
    pub org_shards: BTreeMap<String, TrustedTransparencyLog>,
}

impl TransparencyTrustManifest {
    /// Validates the entire manifest, enforcing unique `logId`s, bounded shard
    /// count (`<= MAX_ENVELOPE_LOGS - 1`), and production quorum (`f >= 1`).
    ///
    /// # Errors
    /// Refuses on invalid version, shape, duplicate `logId`, or weak quorum.
    pub fn validate(&self) -> KeyingResult<()> {
        if self.version != TRANSPARENCY_TRUST_MANIFEST_VERSION {
            return refuse(
                KeyingVerificationCode::InvalidDomain,
                "transparency trust manifest version is unsupported",
            );
        }
        if self.org_shards.len() >= MAX_ENVELOPE_LOGS {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency trust manifest exceeds maximum 63 org shards (64 logs total)",
            );
        }
        self.global_log.validate()?;
        let tier_prefix = self.tier.default_global_log_id();
        let matches_tier = self.global_log.log_id == tier_prefix
            || self
                .global_log
                .log_id
                .strip_prefix(tier_prefix)
                .is_some_and(|rest| rest.starts_with('/') && !rest.starts_with("/shards/"));
        if !matches_tier {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "global transparency logId does not match the manifest deployment tier",
            );
        }
        if self.tier == TransparencyDeploymentTier::Production
            && self.global_log.max_colluding_faults == 0
        {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "production global transparency log must tolerate at least f = 1 colluding witness",
            );
        }
        let shard_prefix = format!("{tier_prefix}/shards/");
        let mut seen_log_ids = BTreeSet::new();
        seen_log_ids.insert(self.global_log.log_id.as_str());
        for (org_id, shard) in &self.org_shards {
            validate_key_segment(org_id, "transparency trust manifest org_shards key")?;
            shard.validate()?;
            if !shard.log_id.starts_with(&shard_prefix) {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "org shard logId must sit under the manifest tier's /shards/<id> namespace",
                );
            }
            if !seen_log_ids.insert(shard.log_id.as_str()) {
                return refuse(
                    KeyingVerificationCode::DuplicateEntry,
                    "transparency trust manifest reuses a logId across global and shard entries",
                );
            }
        }
        Ok(())
    }

    /// Resolves a pinned log by `log_id`, failing closed on unknown IDs.
    ///
    /// # Errors
    /// Refuses with `object_mismatch` when `log_id` is not pinned.
    pub fn resolve_trusted_log(&self, log_id: &str) -> KeyingResult<&TrustedTransparencyLog> {
        if self.global_log.log_id == log_id {
            return Ok(&self.global_log);
        }
        for shard in self.org_shards.values() {
            if shard.log_id == log_id {
                return Ok(shard);
            }
        }
        refuse(
            KeyingVerificationCode::ObjectMismatch,
            "unknown transparency logId is not pinned in trust manifest",
        )
    }

    /// Returns the single authoritative log for `(leaf_kind, organization_id)`:
    /// global user leaves (`root_identity_pop`, `user_device_state_head`)
    /// always route to `global_log`; org-scoped leaves route to the org's
    /// shard when bound, otherwise `global_log`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if a global user leaf carries an
    /// `organization_id` or an org-scoped leaf omits `organization_id`.
    pub fn authoritative_log_for_scope(
        &self,
        leaf_kind: TransparencyLeafKind,
        organization_id: Option<&str>,
    ) -> KeyingResult<&TrustedTransparencyLog> {
        match leaf_kind {
            TransparencyLeafKind::RootIdentityPop | TransparencyLeafKind::UserDeviceStateHead => {
                if organization_id.is_some() {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        "global user transparency leaf must not specify an organizationId",
                    );
                }
                Ok(&self.global_log)
            }
            TransparencyLeafKind::PrincipalPolicyHead
            | TransparencyLeafKind::AccessManifestHead
            | TransparencyLeafKind::DocumentContentKeyBundle
            | TransparencyLeafKind::AttachmentBindingEvent
            | TransparencyLeafKind::PurgeProof
            | TransparencyLeafKind::DocumentContentHead => {
                let Some(org_id) = organization_id else {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        "org-scoped transparency leaf requires an organizationId",
                    );
                };
                Ok(self.org_shards.get(org_id).unwrap_or(&self.global_log))
            }
        }
    }

    /// Returns the single authoritative log for `leaf`.
    ///
    /// # Errors
    /// Refuses if `leaf` scope metadata is inconsistent.
    pub fn authoritative_log_for_leaf(
        &self,
        leaf: &TransparencyLeaf,
    ) -> KeyingResult<&TrustedTransparencyLog> {
        self.authoritative_log_for_scope(leaf.kind(), leaf.organization_id())
    }

    /// Verifies that `log_id` is pinned and authoritative for `leaf`.
    ///
    /// # Errors
    /// Refuses with `object_mismatch` if `log_id` is unknown or non-authoritative.
    pub fn verify_leaf_log_binding(
        &self,
        log_id: &str,
        leaf: &TransparencyLeaf,
    ) -> KeyingResult<&TrustedTransparencyLog> {
        let _ = self.resolve_trusted_log(log_id)?;
        let expected = self.authoritative_log_for_leaf(leaf)?;
        if expected.log_id != log_id {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "transparency leaf served from non-authoritative logId",
            );
        }
        Ok(expected)
    }
}
