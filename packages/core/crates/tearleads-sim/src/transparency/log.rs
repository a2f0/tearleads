//! Real pure-Rust witnessed RFC 9162 Merkle transparency log backed by
//! `tearleads-core::transparency` (ML-DSA-87 log signing + C2SP Ed25519
//! witness cosignatures).

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::RngPort;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::canonical_text;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, LogProofBundle, PinnedWitnessKey, SignedTransparencyCheckpoint,
    TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyLeafKind,
    TransparencyProofEnvelope, TransparencyTrustManifest, TrustedTransparencyLog,
    UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm, ed25519_public_key_from_seed,
    rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof, rfc6962_leaf_hash,
    rfc6962_merkle_root, serialize_transparency_trust_manifest, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};
use zeroize::Zeroizing;

use crate::error::SimError;
use crate::rng::SimRng;

/// Default local global `logId` pinned by [`SimTransparencyConfig::local`].
pub const SIM_TRANSPARENCY_LOG_ID: &str = "transparency.tearleads.com/v1/local";

/// Configuration selecting tier and witness quorum for [`SimTransparencyLog`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SimTransparencyConfig {
    /// Deployment tier (`Local` = 1-of-1, `Production` = 3-of-4 with `f = 1`).
    pub tier: TransparencyDeploymentTier,
}

impl SimTransparencyConfig {
    /// Default local tier (`1-of-1`, `f = 0`, `transparency.tearleads.com/v1/local`).
    #[must_use]
    pub const fn local() -> Self {
        Self {
            tier: TransparencyDeploymentTier::Local,
        }
    }

    /// Production quorum tier (`3-of-4`, `f = 1`, `transparency.tearleads.com/v1/prod`).
    #[must_use]
    pub const fn production_quorum() -> Self {
        Self {
            tier: TransparencyDeploymentTier::Production,
        }
    }
}

impl Default for SimTransparencyConfig {
    fn default() -> Self {
        Self::local()
    }
}

/// Parameters controlling how one [`LogProofBundle`] is constructed.
#[derive(Debug, Clone)]
pub(crate) struct BundleBuildParams<'a> {
    pub(crate) seen_size: u64,
    pub(crate) witnessed_size: u64,
    pub(crate) client_seen: u64,
    pub(crate) client_witnessed: u64,
    pub(crate) now_iso: &'a str,
    pub(crate) witness_ts: u64,
    pub(crate) leaf_indices: &'a [usize],
}

/// Stateful in-memory witnessed RFC 9162 transparency log for [`crate::SimServer`].
pub struct SimTransparencyLog {
    trusted_log: TrustedTransparencyLog,
    manifest: TransparencyTrustManifest,
    manifest_json: String,
    log_secret_key: Zeroizing<Vec<u8>>,
    witness_keys: Vec<(String, Zeroizing<[u8; 32]>)>,
    leaf_hashes: Vec<Digest>,
    leaf_jsons: Vec<String>,
    index_by_leaf_hash: BTreeMap<String, usize>,
    index_by_commitment: BTreeMap<(&'static str, String), usize>,
    /// Tracks latest attachment event hash per `(org_id, doc_id, slot_id_hash)`.
    pub(crate) last_attachment_event_hash: BTreeMap<(String, String, String), String>,
}

impl std::fmt::Debug for SimTransparencyLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimTransparencyLog")
            .field("log_id", &self.trusted_log.log_id)
            .field("tree_size", &self.leaf_hashes.len())
            .finish_non_exhaustive()
    }
}

impl SimTransparencyLog {
    /// Generates deterministic log and witness keypairs from `seed` and builds
    /// a greenfield [`TransparencyTrustManifest`].
    ///
    /// # Errors
    /// Returns [`SimError`] if keygen or manifest validation fails.
    pub fn new(seed: u64, config: SimTransparencyConfig) -> Result<Self, SimError> {
        let mut rng = SimRng::new(seed ^ 0x5452_414E_5350_4152);
        let mut log_seed = [0_u8; 32];
        rng.fill_bytes(&mut log_seed)?;
        let (log_public_key, log_secret_key) = ml_dsa87_keygen(&log_seed)
            .map_err(|e| SimError::Internal(format!("transparency log keygen: {e}")))?;

        let (required_witnesses, total_witnesses, max_colluding_faults) =
            config.tier.default_quorum_policy();
        let mut witnesses = Vec::with_capacity(total_witnesses);
        let mut witness_keys = Vec::with_capacity(total_witnesses);
        for idx in 1..=total_witnesses {
            let mut w_seed = [0_u8; 32];
            rng.fill_bytes(&mut w_seed)?;
            let witness_id = format!("sim-witness-{idx}.tearleads.test/v1");
            let w_pk = ed25519_public_key_from_seed(&w_seed).to_vec();
            witnesses.push(PinnedWitnessKey {
                witness_id: witness_id.clone(),
                algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
                public_key: w_pk,
            });
            witness_keys.push((witness_id, Zeroizing::new(w_seed)));
        }

        let trusted_log = TrustedTransparencyLog {
            log_id: config.tier.default_global_log_id().to_owned(),
            log_ml_dsa87_public_key: log_public_key,
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses,
            required_witnesses,
            max_colluding_faults,
        };
        let manifest = TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: config.tier,
            global_log: trusted_log.clone(),
            org_shards: BTreeMap::new(),
        };
        let manifest_json = serialize_transparency_trust_manifest(&manifest)
            .map_err(|e| SimError::Internal(format!("serialize transparency manifest: {e}")))?;

        Ok(Self {
            trusted_log,
            manifest,
            manifest_json,
            log_secret_key: Zeroizing::new(log_secret_key),
            witness_keys,
            leaf_hashes: Vec::new(),
            leaf_jsons: Vec::new(),
            index_by_leaf_hash: BTreeMap::new(),
            index_by_commitment: BTreeMap::new(),
            last_attachment_event_hash: BTreeMap::new(),
        })
    }

    /// Returns this log's canonical C2SP origin `logId`.
    #[must_use]
    pub fn log_id(&self) -> &str {
        &self.trusted_log.log_id
    }

    /// Returns the validated [`TransparencyTrustManifest`].
    #[must_use]
    pub fn manifest(&self) -> &TransparencyTrustManifest {
        &self.manifest
    }

    /// Returns the canonical JSON serialization of [`Self::manifest`].
    #[must_use]
    pub fn manifest_json(&self) -> &str {
        &self.manifest_json
    }

    /// Current append-only Merkle tree size.
    #[must_use]
    pub fn tree_size(&self) -> u64 {
        u64::try_from(self.leaf_hashes.len()).unwrap_or(0)
    }

    /// Idempotently appends `leaf` (deduplicated by RFC 6962 `leafHash`) and
    /// returns its zero-based leaf index.
    ///
    /// # Errors
    /// Returns [`SimError`] if canonical leaf framing fails.
    pub fn append_leaf(&mut self, leaf: &TransparencyLeaf) -> Result<usize, SimError> {
        let frame = leaf
            .canonical_frame_bytes()
            .map_err(|e| SimError::Internal(format!("transparency leaf frame: {e}")))?;
        let digest = rfc6962_leaf_hash(&frame);
        let hex = encode_lower_hex(&digest);
        if let Some(&existing) = self.index_by_leaf_hash.get(&hex) {
            return Ok(existing);
        }
        let payload_json = canonical_text(leaf.draft())
            .map_err(|e| SimError::Internal(format!("transparency leaf json: {e}")))?;
        let idx = self.leaf_hashes.len();
        let kind_str = leaf.kind().as_str();
        let commitment = leaf.commitment_hash().to_owned();
        self.leaf_hashes.push(digest);
        self.leaf_jsons.push(payload_json);
        let _ = self.index_by_leaf_hash.insert(hex, idx);
        let _ = self
            .index_by_commitment
            .entry((kind_str, commitment))
            .or_insert(idx);
        Ok(idx)
    }

    /// Looks up a previously appended leaf index by `(kind, commitment_hash)`.
    #[must_use]
    pub fn lookup_commitment(&self, kind: TransparencyLeafKind, commitment: &str) -> Option<usize> {
        self.index_by_commitment
            .get(&(kind.as_str(), commitment.to_owned()))
            .copied()
    }

    /// Looks up a previously appended leaf index by 64-hex `leafHash`.
    #[must_use]
    pub fn lookup_leaf_hash(&self, leaf_hash: &str) -> Option<usize> {
        self.index_by_leaf_hash.get(leaf_hash).copied()
    }

    /// Signs a checkpoint at `tree_size` using the real ML-DSA-87 log key and,
    /// when `witness_ts` is `Some`, appends `required_witnesses` real Ed25519
    /// witness cosignatures.
    ///
    /// # Errors
    /// Returns [`SimError`] if `tree_size > self.tree_size()` or signing fails.
    pub fn sign_checkpoint(
        &self,
        tree_size: u64,
        now_iso: &str,
        witness_ts: Option<u64>,
        forged_root_override: Option<String>,
        override_log_id: Option<&str>,
    ) -> Result<SignedTransparencyCheckpoint, SimError> {
        let len = usize::try_from(tree_size)
            .map_err(|_| SimError::Internal("tree_size out of usize range".to_owned()))?;
        let slice = self
            .leaf_hashes
            .get(..len)
            .ok_or_else(|| SimError::Internal(format!("tree_size {tree_size} exceeds log size")))?;
        let log_root =
            forged_root_override.unwrap_or_else(|| encode_lower_hex(&rfc6962_merkle_root(slice)));
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: override_log_id
                .unwrap_or(&self.trusted_log.log_id)
                .to_owned(),
            tree_size,
            log_root,
            map_root: None,
            issued_at: now_iso.to_owned(),
            log_key_fingerprint: self.trusted_log.log_key_fingerprint(),
        };
        let note_body = unsigned
            .to_c2sp_note_body()
            .map_err(|e| SimError::Internal(format!("checkpoint note body: {e}")))?;
        let mut signed =
            sign_transparency_checkpoint(unsigned, &self.log_secret_key, &[], true, None)
                .map_err(|e| SimError::Internal(format!("sign checkpoint: {e}")))?;
        if let Some(ts) = witness_ts {
            for (witness_id, seed) in self
                .witness_keys
                .iter()
                .take(self.trusted_log.required_witnesses)
            {
                let cosig = sign_witness_cosignature_ed25519(witness_id, seed, &note_body, ts)
                    .map_err(|e| SimError::Internal(format!("sign witness cosig: {e}")))?;
                signed.witness_cosignatures.push(cosig);
            }
        }
        Ok(signed)
    }

    /// Computes a deterministic conflicting root digest for authenticated
    /// split-view / equivocation fault injection.
    #[must_use]
    pub fn forged_split_root(tree_size: u64, branch_tag: &str) -> String {
        let input = format!("tearleads-sim-split-view:{tree_size}:{branch_tag}");
        encode_lower_hex(&sha256_bytes(input.as_bytes()))
    }

    /// Builds an RFC 6962 / RFC 9162 inclusion proof for `leaf_index` at `tree_size`.
    ///
    /// # Errors
    /// Returns [`SimError`] if indices are out of bounds.
    pub fn inclusion_entry(
        &self,
        tree_size: u64,
        leaf_index: usize,
        include_canonical_json: bool,
    ) -> Result<TransparencyInclusionProofEntry, SimError> {
        let len = usize::try_from(tree_size)
            .map_err(|_| SimError::Internal("tree_size out of range".to_owned()))?;
        let slice = self
            .leaf_hashes
            .get(..len)
            .ok_or_else(|| SimError::Internal("inclusion tree_size exceeds log".to_owned()))?;
        let idx_u64 = u64::try_from(leaf_index)
            .map_err(|_| SimError::Internal("leaf_index out of u64 range".to_owned()))?;
        let leaf_digest = self
            .leaf_hashes
            .get(leaf_index)
            .ok_or_else(|| SimError::Internal("leaf_index out of range".to_owned()))?;
        let path = rfc6962_create_inclusion_proof(slice, idx_u64)
            .map_err(|e| SimError::Internal(format!("inclusion proof: {e}")))?;
        let canonical_leaf_json = include_canonical_json
            .then(|| self.leaf_jsons.get(leaf_index).cloned())
            .flatten();
        Ok(TransparencyInclusionProofEntry {
            leaf_hash: encode_lower_hex(leaf_digest),
            leaf_index: idx_u64,
            audit_path: path.iter().map(|d| encode_lower_hex(d)).collect(),
            canonical_leaf_json,
        })
    }

    /// Builds an RFC 6962 / RFC 9162 consistency proof `first -> second` as hex strings.
    ///
    /// # Errors
    /// Returns [`SimError`] if `second > self.tree_size()` or `first > second`.
    pub fn consistency_proof_hex(&self, first: u64, second: u64) -> Result<Vec<String>, SimError> {
        if first == 0 || first == second {
            return Ok(Vec::new());
        }
        if first > second {
            return Err(SimError::Internal(format!(
                "consistency proof first ({first}) > second ({second})"
            )));
        }
        let len = usize::try_from(second)
            .map_err(|_| SimError::Internal("second tree_size out of range".to_owned()))?;
        let slice = self
            .leaf_hashes
            .get(..len)
            .ok_or_else(|| SimError::Internal("consistency second exceeds log".to_owned()))?;
        let nodes = rfc6962_create_consistency_proof(slice, first)
            .map_err(|e| SimError::Internal(format!("consistency proof: {e}")))?;
        Ok(nodes.iter().map(|d| encode_lower_hex(d)).collect())
    }

    /// Builds an honest witnessed [`LogProofBundle`] for `params`.
    ///
    /// # Errors
    /// Returns [`SimError`] if checkpoint signing or Merkle proof generation fails.
    pub(crate) fn build_bundle(
        &self,
        params: &BundleBuildParams<'_>,
    ) -> Result<LogProofBundle, SimError> {
        let cur_cp = self.sign_checkpoint(params.seen_size, params.now_iso, None, None, None)?;
        let wit_cp = self.sign_checkpoint(
            params.witnessed_size,
            params.now_iso,
            Some(params.witness_ts),
            None,
            None,
        )?;
        let wit_cons = self.consistency_proof_hex(params.witnessed_size, params.seen_size)?;
        let cli_cons = if params.client_seen > 0 && params.client_seen <= params.seen_size {
            self.consistency_proof_hex(params.client_seen, params.seen_size)?
        } else {
            Vec::new()
        };
        let cli_wit_cons =
            if params.client_witnessed > 0 && params.client_witnessed <= params.witnessed_size {
                self.consistency_proof_hex(params.client_witnessed, params.witnessed_size)?
            } else {
                Vec::new()
            };
        let mut inclusions = Vec::with_capacity(params.leaf_indices.len());
        let seen_usize = usize::try_from(params.seen_size).unwrap_or(0);
        for &idx in params.leaf_indices {
            if idx < seen_usize {
                inclusions.push(self.inclusion_entry(params.seen_size, idx, true)?);
            }
        }
        Ok(LogProofBundle {
            log_id: self.trusted_log.log_id.clone(),
            current_checkpoint: cur_cp,
            witnessed_checkpoint: wit_cp,
            witness_consistency_proof: wit_cons,
            client_consistency_proof: cli_cons,
            client_witness_consistency_proof: cli_wit_cons,
            inclusions,
        })
    }
}

/// Serializes a [`TransparencyProofEnvelope`] into the wire JSON object shape
/// accepted by `parse_transparency_proof_envelope`.
///
/// # Errors
/// Returns [`SimError`] if canonical checkpoint serialization fails.
pub(crate) fn envelope_to_json(env: &TransparencyProofEnvelope) -> Result<Value, SimError> {
    let mut logs = Vec::with_capacity(env.logs.len());
    for b in &env.logs {
        let cur_raw = b
            .current_checkpoint
            .to_canonical_json()
            .map_err(|e| SimError::Internal(format!("cur checkpoint json: {e}")))?;
        let wit_raw = b
            .witnessed_checkpoint
            .to_canonical_json()
            .map_err(|e| SimError::Internal(format!("wit checkpoint json: {e}")))?;
        let cur: Value = serde_json::from_str(&cur_raw)
            .map_err(|e| SimError::Internal(format!("cur checkpoint parse: {e}")))?;
        let wit: Value = serde_json::from_str(&wit_raw)
            .map_err(|e| SimError::Internal(format!("wit checkpoint parse: {e}")))?;
        let inclusions: Vec<Value> = b
            .inclusions
            .iter()
            .map(|inc| {
                let mut obj = json!({
                    "leafHash": inc.leaf_hash,
                    "leafIndex": inc.leaf_index,
                    "auditPath": inc.audit_path,
                });
                if let Some(ref raw) = inc.canonical_leaf_json
                    && let Some(map) = obj.as_object_mut()
                {
                    map.insert("canonicalLeafJson".to_owned(), Value::String(raw.clone()));
                }
                obj
            })
            .collect();
        let mut entry = serde_json::Map::with_capacity(7);
        entry.insert("logId".to_owned(), Value::String(b.log_id.clone()));
        entry.insert("currentCheckpoint".to_owned(), cur);
        entry.insert("witnessedCheckpoint".to_owned(), wit);
        entry.insert(
            "witnessConsistencyProof".to_owned(),
            json!(b.witness_consistency_proof),
        );
        entry.insert(
            "clientConsistencyProof".to_owned(),
            json!(b.client_consistency_proof),
        );
        entry.insert(
            "clientWitnessConsistencyProof".to_owned(),
            json!(b.client_witness_consistency_proof),
        );
        entry.insert("inclusions".to_owned(), Value::Array(inclusions));
        logs.push(Value::Object(entry));
    }
    Ok(json!({ "logs": logs }))
}
