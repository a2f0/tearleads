//! Shared transparency log fixtures for `.tlproof` v1 tests: witnessed
//! checkpoints, inclusion proofs and pinned trust manifests.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    GenesisSnapshotAnchor, PinnedWitnessKey, SignedTransparencyCheckpoint,
    TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyTrustManifest,
    TrustedTransparencyLog, UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_create_inclusion_proof, rfc6962_merkle_root,
    serialize_transparency_trust_manifest, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};

pub(super) const LOG_ID: &str = "transparency.tearleads.com/v1/local";
const WITNESS_ID: &str = "witness.tearleads.test";

pub(super) fn sign_multi_witness_checkpoint(
    log_id: &str,
    leaves: &[TransparencyLeaf],
    tree_size: usize,
    (log_pub, log_sec): (&[u8], &[u8]),
    signers: &[(&str, &[u8; 32], u64)],
    issued_at: &str,
) -> SignedTransparencyCheckpoint {
    let leaf_hashes: Vec<[u8; 32]> = leaves[..tree_size]
        .iter()
        .map(|l| l.leaf_hash().expect("leaf hash"))
        .collect();
    let root = rfc6962_merkle_root(&leaf_hashes);
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: log_id.to_owned(),
        tree_size: tree_size as u64,
        log_root: encode_lower_hex(&root),
        map_root: None,
        issued_at: issued_at.to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(log_pub)),
    };
    let mut cp =
        sign_transparency_checkpoint(unsigned, log_sec, &[], true, None).expect("sign checkpoint");
    let note_body = cp.unsigned.to_c2sp_note_body().expect("note body");
    for (wit_id, seed, ts) in signers {
        cp.witness_cosignatures.push(
            sign_witness_cosignature_ed25519(*wit_id, seed, &note_body, *ts).expect("cosign"),
        );
    }
    cp
}

pub(super) fn sign_witnessed_checkpoint(
    leaves: &[TransparencyLeaf],
    tree_size: usize,
    log_pub: &[u8],
    log_sec: &[u8],
    witness_seed: &[u8; 32],
    ts: u64,
    issued_at: &str,
) -> SignedTransparencyCheckpoint {
    sign_multi_witness_checkpoint(
        LOG_ID,
        leaves,
        tree_size,
        (log_pub, log_sec),
        &[(WITNESS_ID, witness_seed, ts)],
        issued_at,
    )
}

pub(super) fn build_inclusion_entries(
    all_hashes: &[[u8; 32]],
) -> Vec<TransparencyInclusionProofEntry> {
    all_hashes
        .iter()
        .enumerate()
        .map(|(idx, lh)| {
            let path = rfc6962_create_inclusion_proof(all_hashes, idx as u64).expect("inc");
            TransparencyInclusionProofEntry {
                leaf_hash: encode_lower_hex(lh),
                leaf_index: idx as u64,
                audit_path: path.iter().map(|h| encode_lower_hex(h)).collect(),
                canonical_leaf_json: None,
            }
        })
        .collect()
}

pub(super) fn build_trust_manifest(
    tier: TransparencyDeploymentTier,
    log_id: &str,
    log_pub: Vec<u8>,
    witnesses: Vec<PinnedWitnessKey>,
    required_witnesses: usize,
    max_colluding_faults: usize,
) -> TransparencyTrustManifest {
    TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier,
        global_log: TrustedTransparencyLog {
            log_id: log_id.to_owned(),
            log_ml_dsa87_public_key: log_pub,
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses,
            required_witnesses,
            max_colluding_faults,
        },
        org_shards: BTreeMap::new(),
    }
}

pub(super) fn build_local_trust_manifest(
    log_pub: Vec<u8>,
    witness_pub: &[u8; 32],
) -> (TransparencyTrustManifest, String) {
    let manifest = build_trust_manifest(
        TransparencyDeploymentTier::Local,
        LOG_ID,
        log_pub,
        vec![PinnedWitnessKey {
            witness_id: WITNESS_ID.to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: witness_pub.to_vec(),
        }],
        1,
        0,
    );
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    (manifest, manifest_json)
}

pub(super) fn build_export_transparency_state(
    leaves: &[TransparencyLeaf],
    witnessed_at: u64,
) -> (
    TransparencyTrustManifest,
    String,
    Value,
    Vec<[u8; 32]>,
    BTreeMap<String, usize>,
) {
    let (log_pub, log_sec) = ml_dsa87_keygen(&[0x01; 32]).expect("export transparency state");
    let wit_seed = [0x02_u8; 32];
    let wit_pub = ed25519_public_key_from_seed(&wit_seed);
    let witnessed_cp = sign_witnessed_checkpoint(
        leaves,
        leaves.len(),
        &log_pub,
        &log_sec,
        &wit_seed,
        witnessed_at,
        "2026-06-01T00:03:00.000Z",
    );
    let leaf_hashes: Vec<[u8; 32]> = leaves
        .iter()
        .map(|l| l.leaf_hash().expect("export transparency state"))
        .collect();
    let hash_to_idx: BTreeMap<String, usize> = leaf_hashes
        .iter()
        .enumerate()
        .map(|(i, h)| (encode_lower_hex(h), i))
        .collect();
    let (manifest, manifest_json) = build_local_trust_manifest(log_pub, &wit_pub);
    let cp_wire: Value = serde_json::from_str(
        &witnessed_cp
            .to_canonical_json()
            .expect("export transparency state"),
    )
    .expect("export transparency state");
    (manifest, manifest_json, cp_wire, leaf_hashes, hash_to_idx)
}
