//! A transparency log for tests. It signs with real keys, so its checkpoints and proofs go
//! through the same verification as those of a server.

#![allow(
    clippy::unwrap_used,
    clippy::indexing_slicing,
    clippy::missing_panics_doc
)]

use super::{
    Digest, GenesisSnapshotAnchor, LogProofBundle, PinnedWitnessKey, PrincipalPolicyHeadLeaf,
    RootIdentityPopLeaf, SignedTransparencyCheckpoint, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyInclusionProofEntry, TransparencyLeaf,
    TransparencyTrustManifest, TrustedTransparencyLog, UnsignedTransparencyCheckpoint,
    VerifiedWitnessQuorum, WitnessCosignature, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_merkle_root, sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
    verify_witness_quorum,
};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::canonical_text;
use crate::keying::enums::ManagedPrincipalKind;
use crate::pqc::ml_dsa87_keygen;

/// An append-only log with its keys and those of its witnesses. Every seed is one byte,
/// repeated.
#[derive(Clone)]
pub struct TestLog {
    /// The log as a trust manifest pins it.
    pub trusted: TrustedTransparencyLog,
    /// When its checkpoints are issued.
    pub issued_at: String,
    /// Whether the proof of a leaf carries the leaf.
    pub shows_leaves: bool,
    secret_key: Vec<u8>,
    c2sp_seed: Option<[u8; 32]>,
    witnesses: Vec<(String, u8)>,
    leaves: Vec<(Digest, Option<String>)>,
}

crate::debug_fields! { |it| TestLog { log_id = it.trusted.log_id, size = it.leaves.len(), .. } }

impl TestLog {
    /// An empty log. All of `witnesses`, each a name and a seed, have to cosign.
    #[must_use]
    pub fn new(log_id: &str, key_seed: u8, witnesses: &[(&str, u8)]) -> Self {
        let (public_key, secret_key) = ml_dsa87_keygen(&[key_seed; 32]).unwrap();
        Self {
            trusted: TrustedTransparencyLog {
                log_id: log_id.to_owned(),
                log_ml_dsa87_public_key: public_key,
                c2sp_ed25519_public_key: None,
                genesis_anchor: GenesisSnapshotAnchor::greenfield(),
                witnesses: witnesses
                    .iter()
                    .map(|&(name, seed)| pinned_witness(name, seed))
                    .collect(),
                required_witnesses: witnesses.len(),
                max_colluding_faults: 0,
            },
            issued_at: "2026-12-29T12:00:00.000Z".to_owned(),
            shows_leaves: false,
            secret_key,
            c2sp_seed: None,
            witnesses: witnesses
                .iter()
                .map(|&(name, seed)| (name.to_owned(), seed))
                .collect(),
            leaves: Vec::new(),
        }
    }

    /// The same log, which issues its checkpoints at `issued_at`.
    #[must_use]
    pub fn at(&self, issued_at: &str) -> Self {
        Self {
            issued_at: issued_at.to_owned(),
            ..self.clone()
        }
    }

    /// The same log, which also signs the notes of its checkpoints with an Ed25519 key.
    #[must_use]
    pub fn with_c2sp_key(mut self, seed: u8) -> Self {
        let seed = [seed; 32];
        self.trusted.c2sp_ed25519_public_key = Some(ed25519_public_key_from_seed(&seed));
        self.c2sp_seed = Some(seed);
        self
    }

    /// Adds `leaf`, and returns its index.
    pub fn append(&mut self, leaf: &TransparencyLeaf) -> usize {
        let text = canonical_text(leaf.draft()).unwrap();
        self.leaves.push((leaf.leaf_hash().unwrap(), Some(text)));
        self.leaves.len() - 1
    }

    /// Adds a leaf of which only the hash is known, and returns its index.
    pub fn append_hash(&mut self, leaf_hash: Digest) -> usize {
        self.leaves.push((leaf_hash, None));
        self.leaves.len() - 1
    }

    /// How many leaves the log has.
    #[must_use]
    pub const fn size(&self) -> usize {
        self.leaves.len()
    }

    /// A manifest that trusts this log as the global one, and each of `shards` for its
    /// organization.
    #[must_use]
    pub fn manifest(
        &self,
        tier: TransparencyDeploymentTier,
        shards: &[(&str, &Self)],
    ) -> TransparencyTrustManifest {
        TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier,
            global_log: self.trusted.clone(),
            org_shards: shards
                .iter()
                .map(|&(organization_id, log)| (organization_id.to_owned(), log.trusted.clone()))
                .collect(),
        }
    }

    /// The checkpoint of the first `size` leaves. All witnesses cosign it at
    /// `witnessed_at`, in seconds.
    #[must_use]
    pub fn checkpoint(
        &self,
        size: usize,
        map_root: Option<String>,
        witnessed_at: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let root = encode_lower_hex(&rfc6962_merkle_root(&self.hashes(size)));
        self.sign(u64::try_from(size).unwrap(), root, map_root, witnessed_at)
    }

    /// Like [`Self::checkpoint`], for any size and root, also wrong ones.
    #[must_use]
    pub fn sign(
        &self,
        tree_size: u64,
        log_root: String,
        map_root: Option<String>,
        witnessed_at: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: self.trusted.log_id.clone(),
            tree_size,
            log_root,
            map_root,
            issued_at: self.issued_at.clone(),
            log_key_fingerprint: self.trusted.log_key_fingerprint(),
        };
        let mut signed = sign_transparency_checkpoint(
            unsigned,
            &self.secret_key,
            &[],
            true,
            self.c2sp_seed.as_ref(),
        )
        .unwrap();
        if let Some(at) = witnessed_at {
            for (name, seed) in &self.witnesses {
                cosign(&mut signed, name, *seed, at);
            }
        }
        signed
    }

    /// A checkpoint for tests of what is stored: each root is one byte, repeated.
    #[must_use]
    pub fn filled(
        &self,
        tree_size: u64,
        log_root: u8,
        map_root: Option<u8>,
        witnessed_at: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let hex = |byte: u8| encode_lower_hex(&[byte; 32]);
        self.sign(tree_size, hex(log_root), map_root.map(hex), witnessed_at)
    }

    /// Verifies that enough witnesses of this log have cosigned `checkpoint`.
    #[must_use]
    pub fn quorum(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
        now_unix_seconds: u64,
    ) -> VerifiedWitnessQuorum {
        verify_witness_quorum(
            &checkpoint.unsigned.to_c2sp_note_body().unwrap(),
            &checkpoint.witness_cosignatures,
            &self.trusted.witnesses,
            self.trusted.required_witnesses,
            now_unix_seconds,
        )
        .unwrap()
    }

    /// Proves that the first `to` leaves extend the first `from`.
    #[must_use]
    pub fn consistency(&self, from: usize, to: usize) -> Vec<String> {
        if from == 0 || from == to {
            return Vec::new();
        }
        let from = u64::try_from(from).unwrap();
        to_hex(&rfc6962_create_consistency_proof(&self.hashes(to), from).unwrap())
    }

    /// Proves that the leaf `index` is one of the first `size`.
    #[must_use]
    pub fn inclusion(&self, index: usize, size: usize) -> TransparencyInclusionProofEntry {
        let (leaf_hash, text) = &self.leaves[index];
        let leaf_index = u64::try_from(index).unwrap();
        let path = rfc6962_create_inclusion_proof(&self.hashes(size), leaf_index).unwrap();
        TransparencyInclusionProofEntry {
            leaf_hash: encode_lower_hex(leaf_hash),
            leaf_index,
            audit_path: to_hex(&path),
            canonical_leaf_json: text.clone().filter(|_| self.shows_leaves),
        }
    }

    /// What a server with `seen` leaves, of which `witnessed` are cosigned, answers to a
    /// client that knows `known_seen` and `known_witnessed`. It proves the leaves `indices`.
    #[must_use]
    pub fn bundle(
        &self,
        (seen, witnessed): (usize, usize),
        (known_seen, known_witnessed): (usize, usize),
        witnessed_at: u64,
        indices: &[usize],
    ) -> LogProofBundle {
        LogProofBundle {
            log_id: self.trusted.log_id.clone(),
            current_checkpoint: self.checkpoint(seen, None, None),
            witnessed_checkpoint: self.checkpoint(witnessed, None, Some(witnessed_at)),
            witness_consistency_proof: self.consistency(witnessed, seen),
            client_consistency_proof: self.consistency(known_seen, seen),
            client_witness_consistency_proof: self.consistency(known_witnessed, witnessed),
            inclusions: indices
                .iter()
                .map(|&index| self.inclusion(index, seen))
                .collect(),
        }
    }

    /// Proves every leaf to a client that knows nothing yet.
    #[must_use]
    pub fn whole_bundle(&self, witnessed_at: u64) -> LogProofBundle {
        let size = self.size();
        let indices: Vec<usize> = (0..size).collect();
        self.bundle((size, size), (0, 0), witnessed_at, &indices)
    }

    fn hashes(&self, size: usize) -> Vec<Digest> {
        self.leaves[..size].iter().map(|(hash, _)| *hash).collect()
    }
}

fn to_hex(digests: &[Digest]) -> Vec<String> {
    digests.iter().map(|d| encode_lower_hex(d)).collect()
}

/// The witness `name` as a trust manifest pins it.
#[must_use]
pub fn pinned_witness(name: &str, seed: u8) -> PinnedWitnessKey {
    PinnedWitnessKey {
        witness_id: name.to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(&[seed; 32]).to_vec(),
    }
}

/// What the witness `name` signs at `at` for the checkpoint with the note `note_body`.
#[must_use]
pub fn cosignature(note_body: &str, name: &str, seed: u8, at: u64) -> WitnessCosignature {
    sign_witness_cosignature_ed25519(name, &[seed; 32], note_body, at).unwrap()
}

/// Adds the signature of the witness `name` to `checkpoint`.
pub fn cosign(checkpoint: &mut SignedTransparencyCheckpoint, name: &str, seed: u8, at: u64) {
    let note = checkpoint.unsigned.to_c2sp_note_body().unwrap();
    let signature = cosignature(&note, name, seed, at);
    checkpoint.witness_cosignatures.push(signature);
}

fn byte_hash(byte: u8) -> String {
    encode_lower_hex(&sha256_bytes(&[byte]))
}

/// The identity of the user `user_id`. Its hashes are all that of `byte`.
#[must_use]
pub fn user_leaf(user_id: &str, byte: u8) -> TransparencyLeaf {
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: byte_hash(byte),
        root_recovery_key_fingerprint: byte_hash(byte),
        identity_bundle_fingerprint: byte_hash(byte),
        statement_hash: byte_hash(byte),
    })
}

/// Version `version` of the policy of an organization. Its hashes are those of `byte`, and it
/// follows the version with the byte before.
#[must_use]
pub fn organization_leaf(organization_id: &str, version: u64, byte: u8) -> TransparencyLeaf {
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: organization_id.to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: organization_id.to_owned(),
        policy_version: version,
        key_epoch: 1,
        state_hash: byte_hash(byte),
        key_fingerprint: byte_hash(byte),
        prev_hash: (version > 1).then(|| byte_hash(byte.wrapping_sub(1))),
    })
}
