//! Strict canonical-JSON parser and serializer for [`TransparencyTrustManifest`]
//! (`#3771`), avoiding `serde::Deserialize` monomorphization overhead in WASM.

use std::borrow::Cow;
use std::collections::BTreeMap;

use super::c2sp::ED25519_PUBLIC_KEY_BYTES;
use super::checkpoint::WitnessCosignatureAlgorithm;
use super::envelope_parse::MAX_ENVELOPE_LOGS;
use super::json_read::{
    check_version, expect_exact_object, read_hash, read_non_negative_u64, read_nullable_string,
    read_positive_u64, read_string,
};
use super::leaf_validate::safe_u64_to_f64;
use super::manifest::{
    GenesisSnapshotAnchor, SourceCheckpointAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyTrustManifest, TrustedTransparencyLog,
};
use super::witness::{MAX_WITNESS_COSIGNATURES, PinnedWitnessKey};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
use crate::keying::base64::{decode_canonical_base64_of_length, encode_canonical_base64};
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, canonical_text, refuse};
use crate::pqc::ML_DSA87_PUBLIC_KEY_BYTES;

const MANIFEST_LABEL: &str = "transparency trust manifest";
const LOG_LABEL: &str = "trusted transparency log";
const GENESIS_LABEL: &str = "transparency genesis anchor";
const SOURCE_LABEL: &str = "transparency source checkpoint";
const WITNESS_LABEL: &str = "pinned transparency witness";

const MANIFEST_KEYS: [&str; 4] = ["globalLog", "orgShards", "tier", "version"];
const LOG_KEYS: [&str; 7] = [
    "c2spEd25519PublicKey",
    "genesisAnchor",
    "logId",
    "logMlDsa87PublicKey",
    "maxColludingFaults",
    "requiredWitnesses",
    "witnesses",
];
const GENESIS_KEYS: [&str; 3] = ["logRoot", "sourceCheckpoint", "treeSize"];
const SOURCE_KEYS: [&str; 4] = ["breakGlassDr", "logId", "logRoot", "treeSize"];
const WITNESS_KEYS: [&str; 3] = ["algorithm", "publicKey", "witnessId"];

fn parse_tier(text: &str) -> KeyingResult<TransparencyDeploymentTier> {
    match text {
        "local" => Ok(TransparencyDeploymentTier::Local),
        "staging" => Ok(TransparencyDeploymentTier::Staging),
        "prod" => Ok(TransparencyDeploymentTier::Production),
        _ => refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest.tier must be 'local', 'staging', or 'prod'",
        ),
    }
}

fn read_bool(record: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<bool> {
    match record.get(key) {
        Some(CanonicalJson::Bool(val)) => Ok(*val),
        _ => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a boolean"),
        ),
    }
}

fn read_usize_bounded(
    record: &CanonicalObject<'_>,
    key: &str,
    max_value: usize,
    label: &str,
) -> KeyingResult<usize> {
    let raw = read_non_negative_u64(record, key, label)?;
    let parsed = usize::try_from(raw).map_err(|_| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} exceeds platform usize bound"),
        )
    })?;
    if parsed > max_value {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} exceeds maximum bound of {max_value}"),
        );
    }
    Ok(parsed)
}

fn parse_source_checkpoint(
    value: &CanonicalJson<'_>,
) -> KeyingResult<Option<SourceCheckpointAnchor>> {
    if matches!(value, CanonicalJson::Null) {
        return Ok(None);
    }
    let rec = expect_exact_object(value, &SOURCE_KEYS, SOURCE_LABEL)?;
    Ok(Some(SourceCheckpointAnchor {
        log_id: read_string(rec, "logId", SOURCE_LABEL)?,
        tree_size: read_positive_u64(rec, "treeSize", SOURCE_LABEL)?,
        log_root: read_hash(rec, "logRoot", SOURCE_LABEL)?,
        break_glass_dr: read_bool(rec, "breakGlassDr", SOURCE_LABEL)?,
    }))
}

fn parse_genesis_anchor(value: &CanonicalJson<'_>) -> KeyingResult<GenesisSnapshotAnchor> {
    let rec = expect_exact_object(value, &GENESIS_KEYS, GENESIS_LABEL)?;
    let Some(source_val) = rec.get("sourceCheckpoint") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency genesis anchor.sourceCheckpoint is required",
        );
    };
    Ok(GenesisSnapshotAnchor {
        tree_size: read_non_negative_u64(rec, "treeSize", GENESIS_LABEL)?,
        log_root: read_hash(rec, "logRoot", GENESIS_LABEL)?,
        source_checkpoint: parse_source_checkpoint(source_val)?,
    })
}

fn parse_pinned_witness(value: &CanonicalJson<'_>) -> KeyingResult<PinnedWitnessKey> {
    let rec = expect_exact_object(value, &WITNESS_KEYS, WITNESS_LABEL)?;
    let witness_id = read_string(rec, "witnessId", WITNESS_LABEL)?;
    let alg_text = read_string(rec, "algorithm", WITNESS_LABEL)?;
    let algorithm = WitnessCosignatureAlgorithm::parse(&alg_text).ok_or_else(|| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "pinned transparency witness.algorithm is unsupported",
        )
    })?;
    let expected_len = match algorithm {
        WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => ED25519_PUBLIC_KEY_BYTES,
        WitnessCosignatureAlgorithm::TearleadsMlDsa87 => ML_DSA87_PUBLIC_KEY_BYTES,
    };
    let raw_pk = read_string(rec, "publicKey", WITNESS_LABEL)?;
    let public_key = decode_canonical_base64_of_length(&raw_pk, expected_len).ok_or_else(|| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "pinned transparency witness.publicKey must be canonical base64 of valid key length",
        )
    })?;
    Ok(PinnedWitnessKey {
        witness_id,
        algorithm,
        public_key,
    })
}

fn parse_trusted_log(value: &CanonicalJson<'_>) -> KeyingResult<TrustedTransparencyLog> {
    let rec = expect_exact_object(value, &LOG_KEYS, LOG_LABEL)?;
    let log_id = read_string(rec, "logId", LOG_LABEL)?;
    let raw_ml_dsa = read_string(rec, "logMlDsa87PublicKey", LOG_LABEL)?;
    let log_ml_dsa87_public_key = decode_canonical_base64_of_length(
        &raw_ml_dsa,
        ML_DSA87_PUBLIC_KEY_BYTES,
    )
    .ok_or_else(|| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "trusted transparency log.logMlDsa87PublicKey must be canonical base64 of 2592 bytes",
        )
    })?;
    let c2sp_ed25519_public_key = match read_nullable_string(
        rec,
        "c2spEd25519PublicKey",
        LOG_LABEL,
    )? {
        None => None,
        Some(raw) => {
            let bytes = decode_canonical_base64_of_length(&raw, ED25519_PUBLIC_KEY_BYTES)
                .ok_or_else(|| {
                    crate::keying::KeyingRefusal::verification(
                        KeyingVerificationCode::InvalidShape,
                        "trusted transparency log.c2spEd25519PublicKey must be canonical base64 of 32 bytes",
                    )
                })?;
            let mut arr = [0_u8; ED25519_PUBLIC_KEY_BYTES];
            arr.copy_from_slice(&bytes);
            Some(arr)
        }
    };
    let Some(genesis_val) = rec.get("genesisAnchor") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "trusted transparency log.genesisAnchor is required",
        );
    };
    let genesis_anchor = parse_genesis_anchor(genesis_val)?;
    let Some(CanonicalJson::Array(raw_witnesses)) = rec.get("witnesses") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "trusted transparency log.witnesses must be an array",
        );
    };
    if raw_witnesses.len() > MAX_WITNESS_COSIGNATURES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "trusted transparency log.witnesses exceeds maximum cap of 64",
        );
    }
    let mut witnesses = Vec::with_capacity(raw_witnesses.len());
    for item in raw_witnesses {
        witnesses.push(parse_pinned_witness(item)?);
    }
    let required_witnesses = read_usize_bounded(
        rec,
        "requiredWitnesses",
        MAX_WITNESS_COSIGNATURES,
        LOG_LABEL,
    )?;
    let max_colluding_faults = read_usize_bounded(
        rec,
        "maxColludingFaults",
        MAX_WITNESS_COSIGNATURES,
        LOG_LABEL,
    )?;
    Ok(TrustedTransparencyLog {
        log_id,
        log_ml_dsa87_public_key,
        c2sp_ed25519_public_key,
        genesis_anchor,
        witnesses,
        required_witnesses,
        max_colluding_faults,
    })
}

/// Strictly parses and validates a [`TransparencyTrustManifest`] from JSON.
///
/// # Errors
///
/// Refuses fail-closed on malformed JSON, unknown keys, bad base64 keys,
/// invalid quorum intersection, or tier mismatch.
pub fn parse_transparency_trust_manifest(json: &str) -> KeyingResult<TransparencyTrustManifest> {
    let value = parse_canonical_json_within(json, MAX_KEYING_ARTIFACT_VALUES)?;
    parse_transparency_trust_manifest_value(&value)
}

pub(crate) fn parse_transparency_trust_manifest_value(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyTrustManifest> {
    let rec = expect_exact_object(value, &MANIFEST_KEYS, MANIFEST_LABEL)?;
    check_version(rec, TRANSPARENCY_TRUST_MANIFEST_VERSION, MANIFEST_LABEL)?;
    let tier = parse_tier(&read_string(rec, "tier", MANIFEST_LABEL)?)?;
    let Some(global_val) = rec.get("globalLog") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest.globalLog is required",
        );
    };
    let global_log = parse_trusted_log(global_val)?;
    let Some(CanonicalJson::Object(raw_shards)) = rec.get("orgShards") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest.orgShards must be an object",
        );
    };
    if raw_shards.entries().len() >= MAX_ENVELOPE_LOGS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest.orgShards exceeds maximum cap of 63",
        );
    }
    let mut org_shards = BTreeMap::new();
    for (org_id, shard_val) in raw_shards.entries() {
        let shard = parse_trusted_log(shard_val)?;
        let _ = org_shards.insert(org_id.as_ref().to_owned(), shard);
    }
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier,
        global_log,
        org_shards,
    };
    manifest.validate()?;
    Ok(manifest)
}

fn draft_trusted_log(log: &TrustedTransparencyLog) -> Draft<'_> {
    let source = match &log.genesis_anchor.source_checkpoint {
        None => Draft::null(),
        Some(src) => Draft::object([
            ("breakGlassDr", src.break_glass_dr.into()),
            ("logId", src.log_id.as_str().into()),
            ("logRoot", src.log_root.as_str().into()),
            ("treeSize", safe_u64_to_f64(src.tree_size).into()),
        ]),
    };
    let genesis = Draft::object([
        ("logRoot", log.genesis_anchor.log_root.as_str().into()),
        ("sourceCheckpoint", source),
        (
            "treeSize",
            safe_u64_to_f64(log.genesis_anchor.tree_size).into(),
        ),
    ]);
    let witnesses = Draft::Array(
        log.witnesses
            .iter()
            .map(|w| {
                Draft::object([
                    ("algorithm", w.algorithm.as_str().into()),
                    ("publicKey", encode_canonical_base64(&w.public_key).into()),
                    ("witnessId", w.witness_id.as_str().into()),
                ])
            })
            .collect(),
    );
    let ed_pk = match &log.c2sp_ed25519_public_key {
        None => Draft::null(),
        Some(bytes) => encode_canonical_base64(bytes).into(),
    };
    Draft::object([
        ("c2spEd25519PublicKey", ed_pk),
        ("genesisAnchor", genesis),
        ("logId", log.log_id.as_str().into()),
        (
            "logMlDsa87PublicKey",
            encode_canonical_base64(&log.log_ml_dsa87_public_key).into(),
        ),
        (
            "maxColludingFaults",
            safe_u64_to_f64(u64::try_from(log.max_colluding_faults).unwrap_or(0)).into(),
        ),
        (
            "requiredWitnesses",
            safe_u64_to_f64(u64::try_from(log.required_witnesses).unwrap_or(0)).into(),
        ),
        ("witnesses", witnesses),
    ])
}

/// Validates and serializes `manifest` into canonical JSON.
///
/// # Errors
///
/// Refuses if `manifest.validate()` fails or canonical serialization fails.
pub fn serialize_transparency_trust_manifest(
    manifest: &TransparencyTrustManifest,
) -> KeyingResult<String> {
    manifest.validate()?;
    let shard_entries = manifest
        .org_shards
        .iter()
        .map(|(org_id, shard)| (Cow::Borrowed(org_id.as_str()), draft_trusted_log(shard)))
        .collect();
    canonical_text(Draft::object([
        ("globalLog", draft_trusted_log(&manifest.global_log)),
        ("orgShards", Draft::Object(shard_entries)),
        ("tier", manifest.tier.as_str().into()),
        ("version", f64::from(manifest.version).into()),
    ]))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::super::checkpoint_tests::ml_dsa_pair;
    use super::*;
    use crate::transparency::ed25519_public_key_from_seed;

    fn sample_log(log_id: &str, seed_byte: u8) -> TrustedTransparencyLog {
        let (log_pk, _log_sk) = ml_dsa_pair(seed_byte);
        let c2sp_pk = ed25519_public_key_from_seed(&[seed_byte.wrapping_add(1); 32]);
        let wit_pk = ed25519_public_key_from_seed(&[seed_byte.wrapping_add(2); 32]);
        TrustedTransparencyLog {
            log_id: log_id.to_owned(),
            log_ml_dsa87_public_key: log_pk,
            c2sp_ed25519_public_key: Some(c2sp_pk),
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses: vec![PinnedWitnessKey {
                witness_id: format!("w-{seed_byte}.example/v1"),
                algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
                public_key: wit_pk.to_vec(),
            }],
            required_witnesses: 1,
            max_colluding_faults: 0,
        }
    }

    #[test]
    fn round_trips_local_manifest_with_org_shard_and_source_checkpoint() {
        let mut shard = sample_log("transparency.tearleads.com/v1/local/shards/org-1", 0x20);
        shard.genesis_anchor = GenesisSnapshotAnchor {
            tree_size: 42,
            log_root: "a".repeat(64),
            source_checkpoint: Some(SourceCheckpointAnchor {
                log_id: "transparency.tearleads.com/v1/local".to_owned(),
                tree_size: 42,
                log_root: "b".repeat(64),
                break_glass_dr: false,
            }),
        };
        let mut org_shards = BTreeMap::new();
        let _ = org_shards.insert("org-1".to_owned(), shard);
        let manifest = TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: TransparencyDeploymentTier::Local,
            global_log: sample_log("transparency.tearleads.com/v1/local", 0x10),
            org_shards,
        };
        let encoded = serialize_transparency_trust_manifest(&manifest).unwrap();
        let decoded = parse_transparency_trust_manifest(&encoded).unwrap();
        assert_eq!(decoded, manifest);
    }

    #[test]
    fn refuses_unknown_keys_bad_version_and_weak_prod_quorum() {
        let manifest = TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: TransparencyDeploymentTier::Local,
            global_log: sample_log("transparency.tearleads.com/v1/local", 0x30),
            org_shards: BTreeMap::new(),
        };
        let encoded = serialize_transparency_trust_manifest(&manifest).unwrap();
        let with_extra = format!("{},\"extra\":1}}", &encoded[..encoded.len() - 1]);
        assert!(parse_transparency_trust_manifest(&with_extra).is_err());

        let bad_version = encoded.replace("\"version\":1", "\"version\":2");
        assert!(parse_transparency_trust_manifest(&bad_version).is_err());

        let bad_prod = encoded
            .replace("\"tier\":\"local\"", "\"tier\":\"prod\"")
            .replace("/v1/local", "/v1/prod");
        assert!(parse_transparency_trust_manifest(&bad_prod).is_err());
    }

    #[test]
    fn refuses_64_org_shards_and_accepts_63_org_shards() {
        let mut org_shards = BTreeMap::new();
        for idx in 0..63_u8 {
            let org_id = format!("org-{idx:02}");
            let log_id = format!("transparency.tearleads.com/v1/local/shards/{org_id}");
            let _ = org_shards.insert(org_id, sample_log(&log_id, idx.wrapping_add(0x40)));
        }
        let manifest_63 = TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier: TransparencyDeploymentTier::Local,
            global_log: sample_log("transparency.tearleads.com/v1/local", 0x10),
            org_shards,
        };
        manifest_63.validate().unwrap();
        let encoded_63 = serialize_transparency_trust_manifest(&manifest_63).unwrap();
        assert_eq!(
            parse_transparency_trust_manifest(&encoded_63).unwrap(),
            manifest_63
        );

        let mut manifest_64 = manifest_63;
        let _ = manifest_64.org_shards.insert(
            "org-63".to_owned(),
            sample_log("transparency.tearleads.com/v1/local/shards/org-63", 0x99),
        );
        assert!(manifest_64.validate().is_err());

        let extra_shard_json = canonical_text(draft_trusted_log(
            manifest_64.org_shards.get("org-63").unwrap(),
        ))
        .unwrap();
        let encoded_64 = encoded_63.replacen(
            "\"orgShards\":{",
            &format!("\"orgShards\":{{\"org-63\":{extra_shard_json},"),
            1,
        );
        assert!(parse_transparency_trust_manifest(&encoded_64).is_err());
    }
}
