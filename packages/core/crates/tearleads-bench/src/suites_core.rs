//! Core cryptography, canonical framing, transparency Merkle, and native bulk
//! AEAD benchmarks over `tearleads-core` and `tearleads-ffi`.

use std::hint::black_box;

use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_core::canonical::{
    KeyingHashDomain, canonical_envelope_hash, canonicalize_json, compare_canonical_strings,
    keying_domain_hash, parse_canonical_json,
};
use tearleads_core::hash::{hkdf_sha256, hmac_sha256, sha256_bytes};
use tearleads_core::pqc::{
    ml_dsa87_keygen, ml_dsa87_sign, ml_dsa87_verify, ml_kem1024_decapsulate,
    ml_kem1024_encapsulate, ml_kem1024_keygen,
};
use tearleads_core::transparency::{
    Checkpoint, ConsistencyProof, Digest, InclusionProof, create_consistency_proof,
    create_inclusion_proof, merkle_root, verify_consistency, verify_inclusion,
};
use tearleads_ffi::native_crypto::NativeBulkCrypto;

use crate::runner::BenchCase;

fn pattern_bytes(len: usize, mult: u8, offset: u8) -> Vec<u8> {
    (0..len)
        .map(|index| {
            let idx_u8 = u8::try_from(index & 0xff).unwrap_or(0);
            idx_u8.wrapping_mul(mult).wrapping_add(offset)
        })
        .collect()
}

fn push_pqc_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let dsa_seed = pattern_bytes(32, 17, 3);
    let sign_rnd = pattern_bytes(32, 29, 5);
    let message = pattern_bytes(256, 31, 7);
    let (dsa_public, dsa_secret) =
        ml_dsa87_keygen(&dsa_seed).map_err(|err| format!("ml_dsa87_keygen setup: {err}"))?;
    let dsa_sig = ml_dsa87_sign(&message, &dsa_secret, &sign_rnd, &[], false)
        .map_err(|err| format!("ml_dsa87_sign setup: {err}"))?;

    let kem_seed = pattern_bytes(64, 13, 11);
    let encaps_seed = pattern_bytes(32, 19, 23);
    let (kem_encaps, kem_decaps) =
        ml_kem1024_keygen(&kem_seed).map_err(|err| format!("ml_kem1024_keygen setup: {err}"))?;
    let (kem_ct, _) = ml_kem1024_encapsulate(&kem_encaps, &encaps_seed)
        .map_err(|err| format!("ml_kem1024_encapsulate setup: {err}"))?;

    cases.push(BenchCase::new(
        "pqc.ml-dsa-87.keygen",
        "pqc",
        10,
        move || {
            let out = ml_dsa87_keygen(black_box(&dsa_seed));
            let _ = black_box(out);
        },
    ));
    let sign_msg = message.clone();
    cases.push(BenchCase::new("pqc.ml-dsa-87.sign", "pqc", 10, move || {
        let out = ml_dsa87_sign(
            black_box(&sign_msg),
            black_box(&dsa_secret),
            black_box(&sign_rnd),
            &[],
            false,
        );
        let _ = black_box(out);
    }));
    cases.push(BenchCase::new(
        "pqc.ml-dsa-87.verify",
        "pqc",
        20,
        move || {
            let ok = ml_dsa87_verify(
                black_box(&dsa_sig),
                black_box(&message),
                black_box(&dsa_public),
                &[],
            );
            let _ = black_box(ok);
        },
    ));
    cases.push(BenchCase::new(
        "pqc.ml-kem-1024.keygen",
        "pqc",
        25,
        move || {
            let out = ml_kem1024_keygen(black_box(&kem_seed));
            let _ = black_box(out);
        },
    ));
    cases.push(BenchCase::new(
        "pqc.ml-kem-1024.encaps",
        "pqc",
        25,
        move || {
            let out = ml_kem1024_encapsulate(black_box(&kem_encaps), black_box(&encaps_seed));
            let _ = black_box(out);
        },
    ));
    cases.push(BenchCase::new(
        "pqc.ml-kem-1024.decaps",
        "pqc",
        25,
        move || {
            let out = ml_kem1024_decapsulate(black_box(&kem_ct), black_box(&kem_decaps));
            let _ = black_box(out);
        },
    ));
    Ok(())
}

fn push_hash_and_aead_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let data_32b = pattern_bytes(32, 31, 7);
    let data_64kb = pattern_bytes(64 * 1024, 31, 7);
    let key_32b = pattern_bytes(32, 37, 13);
    let salt_32b = pattern_bytes(32, 41, 17);
    let info = b"tearleads.bench.hkdf.v1".to_vec();

    cases.push(BenchCase::new(
        "hash.sha256-32b",
        "hash",
        5_000,
        move || {
            let _ = black_box(sha256_bytes(black_box(&data_32b)));
        },
    ));
    cases.push(BenchCase::new("hash.sha256-64kb", "hash", 50, move || {
        let _ = black_box(sha256_bytes(black_box(&data_64kb)));
    }));
    let hmac_key = key_32b.clone();
    let hmac_msg = pattern_bytes(256, 23, 5);
    cases.push(BenchCase::new(
        "hash.hmac-sha256",
        "hash",
        2_000,
        move || {
            let _ = black_box(hmac_sha256(black_box(&hmac_key), black_box(&hmac_msg)));
        },
    ));
    let hkdf_ikm = key_32b.clone();
    cases.push(BenchCase::new(
        "hash.hkdf-sha256",
        "hash",
        1_000,
        move || {
            let _ = black_box(hkdf_sha256(
                black_box(&hkdf_ikm),
                black_box(&salt_32b),
                black_box(&info),
                32,
            ));
        },
    ));

    let crypto = NativeBulkCrypto::new();
    let iv = pattern_bytes(12, 53, 9);
    let aad = b"tearleads.bench.aead.v1".to_vec();
    let small_plain = pattern_bytes(4 * 1024, 19, 3);
    let large_plain = pattern_bytes(1024 * 1024, 19, 3);
    let cipher_1mb = crypto
        .aes_256_gcm_seal(&key_32b, &iv, &aad, &large_plain)
        .map_err(|err| format!("aes_256_gcm_seal setup: {err}"))?;

    let k4 = key_32b.clone();
    let iv4 = iv.clone();
    let aad4 = aad.clone();
    cases.push(BenchCase::new(
        "envelope.aes-gcm-seal-4kb",
        "envelope",
        500,
        move || {
            let _ = black_box(crypto.aes_256_gcm_seal(
                black_box(&k4),
                black_box(&iv4),
                black_box(&aad4),
                black_box(&small_plain),
            ));
        },
    ));
    let key_large = key_32b.clone();
    let iv_large = iv.clone();
    let aad_large = aad.clone();
    cases.push(BenchCase::new(
        "envelope.aes-gcm-seal-1mb",
        "envelope",
        5,
        move || {
            let _ = black_box(crypto.aes_256_gcm_seal(
                black_box(&key_large),
                black_box(&iv_large),
                black_box(&aad_large),
                black_box(&large_plain),
            ));
        },
    ));
    cases.push(BenchCase::new(
        "envelope.aes-gcm-open-1mb",
        "envelope",
        5,
        move || {
            let _ = black_box(crypto.aes_256_gcm_open(
                black_box(&key_32b),
                black_box(&iv),
                black_box(&aad),
                black_box(&cipher_1mb),
            ));
        },
    ));
    Ok(())
}

fn push_canonical_cases(cases: &mut Vec<BenchCase>) {
    let sample_json = r#"{"z":1,"a":{"nested":[true,false,null,42.5,"hello\nworld"]},"org":"org-1","grants":[{"id":"u1","level":"admin"},{"id":"u2","level":"write"}]}"#.to_owned();
    let parsed_sample = sample_json.clone();
    cases.push(BenchCase::new(
        "canonical.serialize",
        "canonical",
        1_000,
        move || {
            let _ = black_box(canonicalize_json(black_box(&sample_json)));
        },
    ));
    cases.push(BenchCase::new(
        "canonical.domain-hash",
        "canonical",
        1_000,
        move || {
            if let Ok(value) = parse_canonical_json(black_box(&parsed_sample)) {
                let _ = black_box(keying_domain_hash(KeyingHashDomain::AccessManifest, &value));
            }
        },
    ));
    let envelope_payload = pattern_bytes(512, 29, 11);
    cases.push(BenchCase::new(
        "canonical.envelope-hash",
        "canonical",
        2_000,
        move || {
            let _ = black_box(canonical_envelope_hash(
                "tearleads.bench.envelope",
                1,
                black_box(&envelope_payload),
            ));
        },
    ));
    let unsorted_keys: Vec<String> = (0..1_000_u32)
        .map(|i| format!("key-{:04}-{}", (i.wrapping_mul(2_654_435_761)) % 10_000, i))
        .collect();
    cases.push(BenchCase::new(
        "canonical.ordering-sort-1000",
        "canonical",
        25,
        move || {
            let mut refs: Vec<&str> = unsorted_keys.iter().map(String::as_str).collect();
            refs.sort_by(|left, right| compare_canonical_strings(left, right));
            let _ = black_box(refs);
        },
    ));
}

fn push_transparency_cases(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    let leaves: Vec<Digest> = (0..256_u32)
        .map(|i| sha256_bytes(&i.to_be_bytes()))
        .collect();
    let root_256 = merkle_root(&leaves);
    let root_128 = merkle_root(leaves.get(..128).unwrap_or(&[]));
    let leaf_137 = leaves
        .get(137)
        .copied()
        .ok_or_else(|| "missing benchmark leaf 137".to_owned())?;
    let inc_proof = create_inclusion_proof(&leaves, 137)
        .map_err(|err| format!("failed to build inclusion proof: {err}"))?;
    let cons_proof = create_consistency_proof(&leaves, 128)
        .map_err(|err| format!("failed to build consistency proof: {err}"))?;

    cases.push(BenchCase::new(
        "transparency.merkle-root-256",
        "transparency",
        100,
        move || {
            let _ = black_box(merkle_root(black_box(&leaves)));
        },
    ));
    cases.push(BenchCase::new(
        "transparency.inclusion-verify-256",
        "transparency",
        1_000,
        move || {
            let checkpoint = Checkpoint {
                log_id: "bench-log",
                tree_size: 256,
                root_hash: root_256,
            };
            let proof = InclusionProof {
                tree_size: 256,
                leaf_index: 137,
                audit_path: &inc_proof,
            };
            let _ = black_box(verify_inclusion(
                black_box(&leaf_137),
                black_box(&checkpoint),
                black_box(&proof),
            ));
        },
    ));
    cases.push(BenchCase::new(
        "transparency.consistency-verify-256",
        "transparency",
        1_000,
        move || {
            let previous = Checkpoint {
                log_id: "bench-log",
                tree_size: 128,
                root_hash: root_128,
            };
            let current = Checkpoint {
                log_id: "bench-log",
                tree_size: 256,
                root_hash: root_256,
            };
            let proof = ConsistencyProof {
                previous_tree_size: 128,
                tree_size: 256,
                node_hashes: &cons_proof,
            };
            let _ = black_box(verify_consistency(
                black_box(&previous),
                black_box(&current),
                black_box(&proof),
            ));
        },
    ));
    Ok(())
}

/// Registers all `tearleads-core` and native bulk-crypto benchmarks.
///
/// # Errors
/// Returns a diagnostic string if deterministic fixture setup fails.
pub(crate) fn register_core_suites(cases: &mut Vec<BenchCase>) -> Result<(), String> {
    push_pqc_cases(cases)?;
    push_hash_and_aead_cases(cases)?;
    push_canonical_cases(cases);
    push_transparency_cases(cases)?;
    Ok(())
}
