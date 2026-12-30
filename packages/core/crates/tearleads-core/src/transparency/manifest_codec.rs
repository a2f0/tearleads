//! Strict canonical-JSON parser and serializer for [`TransparencyTrustManifest`].

use std::collections::BTreeMap;

use super::c2sp::ED25519_PUBLIC_KEY_BYTES;
use super::checkpoint::WitnessCosignatureAlgorithm;
use super::json_read::{
    expect_exact_object, read_hash, read_non_negative_u64, read_positive_u64, read_string,
};
use super::leaf_validate::safe_u64_to_f64;
use super::manifest::{
    GenesisSnapshotAnchor, SourceCheckpointAnchor, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyTrustManifest, TrustedTransparencyLog,
};
use super::witness::{MAX_WITNESS_COSIGNATURES, PinnedWitnessKey};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json_within};
use crate::keying::base64::{decode_canonical_base64_of_length, encode_canonical_base64};
use crate::keying::{Draft, KeyingResult, KeyingVerificationCode, canonical_text, refuse};
use crate::pqc::ML_DSA87_PUBLIC_KEY_BYTES;

const MAX_TRUST_MANIFEST_JSON_VALUES: usize = 4_096;
const MAX_ORG_SHARDS: usize = 256;

const MANIFEST_LABEL: &str = "transparency trust manifest";
const LOG_LABEL: &str = "trusted transparency log";
const GENESIS_LABEL: &str = "genesis snapshot anchor";
const SOURCE_LABEL: &str = "source checkpoint anchor";
const WITNESS_LABEL: &str = "pinned witness key";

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

fn parse_tier(raw: &str) -> KeyingResult<TransparencyDeploymentTier> {
    match raw {
        "local" => Ok(TransparencyDeploymentTier::Local),
        "staging" => Ok(TransparencyDeploymentTier::Staging),
        "prod" => Ok(TransparencyDeploymentTier::Production),
        _ => refuse(
            KeyingVerificationCode::InvalidDomain,
            "transparency trust manifest tier must be local, staging, or prod",
        ),
    }
}

fn read_bool(record: &CanonicalObject<'_>, key: &str, label: &str) -> KeyingResult<bool> {
    match record.get(key) {
        Some(CanonicalJson::Bool(v)) => Ok(*v),
        _ => refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label}.{key} must be a boolean"),
        ),
    }
}

fn parse_source_checkpoint(value: &CanonicalJson<'_>) -> KeyingResult<SourceCheckpointAnchor> {
    let r = expect_exact_object(value, &SOURCE_KEYS, SOURCE_LABEL)?;
    Ok(SourceCheckpointAnchor {
        log_id: read_string(r, "logId", SOURCE_LABEL)?,
        tree_size: read_positive_u64(r, "treeSize", SOURCE_LABEL)?,
        log_root: read_hash(r, "logRoot", SOURCE_LABEL)?,
        break_glass_dr: read_bool(r, "breakGlassDr", SOURCE_LABEL)?,
    })
}

fn parse_genesis_anchor(value: &CanonicalJson<'_>) -> KeyingResult<GenesisSnapshotAnchor> {
    let r = expect_exact_object(value, &GENESIS_KEYS, GENESIS_LABEL)?;
    let source_checkpoint = match r.get("sourceCheckpoint") {
        Some(CanonicalJson::Null) => None,
        Some(other) => Some(parse_source_checkpoint(other)?),
        None => {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "genesis snapshot anchor.sourceCheckpoint is missing",
            );
        }
    };
    Ok(GenesisSnapshotAnchor {
        tree_size: read_non_negative_u64(r, "treeSize", GENESIS_LABEL)?,
        log_root: read_hash(r, "logRoot", GENESIS_LABEL)?,
        source_checkpoint,
    })
}

fn parse_witness_key(value: &CanonicalJson<'_>) -> KeyingResult<PinnedWitnessKey> {
    let r = expect_exact_object(value, &WITNESS_KEYS, WITNESS_LABEL)?;
    let witness_id = read_string(r, "witnessId", WITNESS_LABEL)?;
    let alg_str = read_string(r, "algorithm", WITNESS_LABEL)?;
    let algorithm = WitnessCosignatureAlgorithm::parse(&alg_str).ok_or_else(|| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidDomain,
            "pinned witness algorithm is unsupported",
        )
    })?;
    let expected_len = match algorithm {
        WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => ED25519_PUBLIC_KEY_BYTES,
        WitnessCosignatureAlgorithm::TearleadsMlDsa87 => ML_DSA87_PUBLIC_KEY_BYTES,
    };
    let pk_b64 = read_string(r, "publicKey", WITNESS_LABEL)?;
    let public_key = decode_canonical_base64_of_length(&pk_b64, expected_len).ok_or_else(|| {
        crate::keying::KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "pinned witness publicKey must be canonical base64 of the expected key length",
        )
    })?;
    Ok(PinnedWitnessKey {
        witness_id,
        algorithm,
        public_key,
    })
}

fn parse_trusted_log(value: &CanonicalJson<'_>) -> KeyingResult<TrustedTransparencyLog> {
    let r = expect_exact_object(value, &LOG_KEYS, LOG_LABEL)?;
    let log_id = read_string(r, "logId", LOG_LABEL)?;
    let ml_dsa_b64 = read_string(r, "logMlDsa87PublicKey", LOG_LABEL)?;
    let log_ml_dsa87_public_key =
        decode_canonical_base64_of_length(&ml_dsa_b64, ML_DSA87_PUBLIC_KEY_BYTES).ok_or_else(
            || {
                crate::keying::KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "trusted log logMlDsa87PublicKey must be canonical base64 (2592 bytes)",
                )
            },
        )?;
    let c2sp_ed25519_public_key = match r.get("c2spEd25519PublicKey") {
        Some(CanonicalJson::Null) => None,
        Some(CanonicalJson::String(b64)) => {
            let bytes = decode_canonical_base64_of_length(b64, ED25519_PUBLIC_KEY_BYTES)
                .ok_or_else(|| {
                    crate::keying::KeyingRefusal::verification(
                        KeyingVerificationCode::InvalidShape,
                        "trusted log c2spEd25519PublicKey must be canonical base64 (32 bytes)",
                    )
                })?;
            let arr: [u8; ED25519_PUBLIC_KEY_BYTES] = bytes.try_into().map_err(|_| {
                crate::keying::KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "trusted log c2spEd25519PublicKey must be 32 bytes",
                )
            })?;
            Some(arr)
        }
        _ => {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "trusted log c2spEd25519PublicKey must be a base64 string or null",
            );
        }
    };
    let genesis_anchor = match r.get("genesisAnchor") {
        Some(v) => parse_genesis_anchor(v)?,
        None => {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "trusted log genesisAnchor is missing",
            );
        }
    };
    let Some(CanonicalJson::Array(raw_witnesses)) = r.get("witnesses") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "trusted log witnesses must be an array",
        );
    };
    if raw_witnesses.len() > MAX_WITNESS_COSIGNATURES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "trusted log witnesses exceeds maximum count",
        );
    }
    let mut witnesses = Vec::with_capacity(raw_witnesses.len());
    for item in raw_witnesses {
        witnesses.push(parse_witness_key(item)?);
    }
    let required_witnesses = usize::try_from(read_positive_u64(r, "requiredWitnesses", LOG_LABEL)?)
        .map_err(|_| {
            crate::keying::KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "trusted log requiredWitnesses out of range",
            )
        })?;
    let max_colluding_faults =
        usize::try_from(read_non_negative_u64(r, "maxColludingFaults", LOG_LABEL)?).map_err(
            |_| {
                crate::keying::KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "trusted log maxColludingFaults out of range",
                )
            },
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

/// Strictly parses and validates a JSON [`TransparencyTrustManifest`].
///
/// # Errors
///
/// Refuses fail-closed on malformed JSON, unexpected keys, invalid key
/// encodings, invalid quorum policy, or duplicate `logId`s.
pub fn parse_transparency_trust_manifest(json: &str) -> KeyingResult<TransparencyTrustManifest> {
    let parsed =
        parse_canonical_json_within(json, MAX_TRUST_MANIFEST_JSON_VALUES).map_err(|_| {
            crate::keying::KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "transparency trust manifest JSON is malformed or exceeds bounds",
            )
        })?;
    parse_transparency_trust_manifest_value(&parsed)
}

pub(crate) fn parse_transparency_trust_manifest_value(
    value: &CanonicalJson<'_>,
) -> KeyingResult<TransparencyTrustManifest> {
    let r = expect_exact_object(value, &MANIFEST_KEYS, MANIFEST_LABEL)?;
    let version_u64 = read_positive_u64(r, "version", MANIFEST_LABEL)?;
    if version_u64 != u64::from(TRANSPARENCY_TRUST_MANIFEST_VERSION) {
        return refuse(
            KeyingVerificationCode::InvalidDomain,
            "transparency trust manifest version is unsupported",
        );
    }
    let tier = parse_tier(&read_string(r, "tier", MANIFEST_LABEL)?)?;
    let global_log = match r.get("globalLog") {
        Some(v) => parse_trusted_log(v)?,
        None => {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency trust manifest globalLog is missing",
            );
        }
    };
    let Some(CanonicalJson::Object(raw_shards)) = r.get("orgShards") else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest orgShards must be an object",
        );
    };
    if raw_shards.entries().len() > MAX_ORG_SHARDS {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency trust manifest orgShards exceeds maximum count",
        );
    }
    let mut org_shards = BTreeMap::new();
    for (org_id, shard_val) in raw_shards.entries() {
        let log = parse_trusted_log(shard_val)?;
        if org_shards.insert(org_id.as_ref().to_owned(), log).is_some() {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "transparency trust manifest contains duplicate orgShard key",
            );
        }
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

fn draft_trusted_log(log: &TrustedTransparencyLog) -> KeyingResult<Draft<'static>> {
    let source = match &log.genesis_anchor.source_checkpoint {
        Some(s) => Draft::object([
            (
                "breakGlassDr",
                Draft::Json(CanonicalJson::Bool(s.break_glass_dr)),
            ),
            ("logId", s.log_id.clone().into()),
            ("logRoot", s.log_root.clone().into()),
            ("treeSize", safe_u64_to_f64(s.tree_size).into()),
        ]),
        None => Draft::null(),
    };
    let genesis = Draft::object([
        ("logRoot", log.genesis_anchor.log_root.clone().into()),
        ("sourceCheckpoint", source),
        (
            "treeSize",
            safe_u64_to_f64(log.genesis_anchor.tree_size).into(),
        ),
    ]);
    let mut witnesses = Vec::with_capacity(log.witnesses.len());
    for w in &log.witnesses {
        witnesses.push(Draft::object([
            ("algorithm", w.algorithm.as_str().into()),
            ("publicKey", encode_canonical_base64(&w.public_key).into()),
            ("witnessId", w.witness_id.clone().into()),
        ]));
    }
    let ed_key = match &log.c2sp_ed25519_public_key {
        Some(pk) => encode_canonical_base64(pk).into(),
        None => Draft::null(),
    };
    Ok(Draft::object([
        ("c2spEd25519PublicKey", ed_key),
        ("genesisAnchor", genesis),
        ("logId", log.log_id.clone().into()),
        (
            "logMlDsa87PublicKey",
            encode_canonical_base64(&log.log_ml_dsa87_public_key).into(),
        ),
        (
            "maxColludingFaults",
            safe_u64_to_f64(u64::try_from(log.max_colluding_faults).map_err(|_| {
                crate::keying::KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "maxColludingFaults out of range",
                )
            })?)
            .into(),
        ),
        (
            "requiredWitnesses",
            safe_u64_to_f64(u64::try_from(log.required_witnesses).map_err(|_| {
                crate::keying::KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "requiredWitnesses out of range",
                )
            })?)
            .into(),
        ),
        ("witnesses", Draft::Array(witnesses)),
    ]))
}

pub(crate) fn draft_transparency_trust_manifest(
    manifest: &TransparencyTrustManifest,
) -> KeyingResult<Draft<'static>> {
    manifest.validate()?;
    let mut shard_entries: Vec<(std::borrow::Cow<'static, str>, Draft<'static>)> =
        Vec::with_capacity(manifest.org_shards.len());
    for (org_id, log) in &manifest.org_shards {
        shard_entries.push((org_id.clone().into(), draft_trusted_log(log)?));
    }
    Ok(Draft::object([
        ("globalLog", draft_trusted_log(&manifest.global_log)?),
        ("orgShards", Draft::Object(shard_entries)),
        ("tier", manifest.tier.as_str().into()),
        ("version", f64::from(manifest.version).into()),
    ]))
}

/// Serializes a validated [`TransparencyTrustManifest`] as canonical JSON.
///
/// # Errors
///
/// Refuses if `manifest.validate()` fails.
pub fn serialize_transparency_trust_manifest(
    manifest: &TransparencyTrustManifest,
) -> KeyingResult<String> {
    let draft = draft_transparency_trust_manifest(manifest)?;
    canonical_text(draft)
}
