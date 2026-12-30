//! Witness cosignature verification, quorum intersection enforcement
//! (`2M - N > f`), and per-cosignature timestamp validation.

use crate::canonical::sort_stable_by;

use super::c2sp::{
    C2spCheckpointNote, ED25519_PUBLIC_KEY_BYTES, ED25519_SECRET_KEY_BYTES,
    ED25519_SIGNATURE_BYTES, c2sp_cosignature_v1_message, ed25519_is_valid_public_key,
    ed25519_sign, ed25519_verify_strict, validate_c2sp_key_name,
};
use super::checkpoint::{
    SignedTransparencyCheckpoint, WitnessCosignature, WitnessCosignatureAlgorithm,
};
use super::freshness::MAX_CLOCK_SKEW_SECONDS;
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use crate::keying::base64::{decode_canonical_base64_of_length, encode_canonical_base64};
use crate::keying::{
    KeyingRefusal, KeyingResult, KeyingVerificationCode, decode_canonical_signature, refuse,
};
use crate::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_dsa87_sign, ml_dsa87_verify};

/// Hard cap on witness cosignatures accepted on one checkpoint so an untrusted
/// server cannot force unbounded signature verifications.
pub const MAX_WITNESS_COSIGNATURES: usize = 64;

/// Validates every pinned witness entry and enforces uniqueness of BOTH
/// `witness_id` and `(algorithm, public_key)` so one key cannot be pinned
/// under two witness IDs to double-count a relabeled cosignature.
pub(super) fn validate_unique_pinned_witnesses(
    witnesses: &[PinnedWitnessKey],
) -> KeyingResult<Vec<(&str, &PinnedWitnessKey)>> {
    let mut by_id: Vec<(&str, &PinnedWitnessKey)> = Vec::with_capacity(witnesses.len());
    for witness in witnesses {
        witness.validate()?;
        if by_id
            .iter()
            .any(|(id, _)| *id == witness.witness_id.as_str())
        {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "pinned witness list contains duplicate witnessId",
            );
        }
        if by_id.iter().any(|(_, existing)| {
            existing.algorithm == witness.algorithm && existing.public_key == witness.public_key
        }) {
            return refuse(
                KeyingVerificationCode::DuplicateEntry,
                "pinned witness list reuses a public key across multiple witnessIds",
            );
        }
        by_id.push((witness.witness_id.as_str(), witness));
    }
    Ok(by_id)
}

/// A pinned witness public key in a trust manifest or org shard cutover.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedWitnessKey {
    /// Unique witness identifier / C2SP key name.
    pub witness_id: String,
    /// Expected signature algorithm for this witness.
    pub algorithm: WitnessCosignatureAlgorithm,
    /// Raw public key bytes (32 bytes Ed25519 or 2,592 bytes ML-DSA-87).
    pub public_key: Vec<u8>,
}

impl PinnedWitnessKey {
    /// Validates the witness identifier and public key encoding.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if the ID or key material is invalid.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_key_name(&self.witness_id, "pinned witness witnessId")?;
        match self.algorithm {
            WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => {
                let Ok(pk): Result<[u8; ED25519_PUBLIC_KEY_BYTES], _> =
                    self.public_key.as_slice().try_into()
                else {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        "Ed25519 witness public key must be 32 bytes",
                    );
                };
                if !ed25519_is_valid_public_key(&pk) {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        "Ed25519 witness public key is invalid or weak",
                    );
                }
            }
            WitnessCosignatureAlgorithm::TearleadsMlDsa87 => {
                if self.public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
                    return refuse(
                        KeyingVerificationCode::InvalidShape,
                        "ML-DSA-87 witness public key must be 2592 bytes",
                    );
                }
            }
        }
        Ok(())
    }

    /// Cryptographically verifies `cosig` over `note_body` against this pinned
    /// witness key (rejecting algorithm mismatches and malformed signatures).
    #[must_use]
    pub fn verify_cosignature(&self, note_body: &str, cosig: &WitnessCosignature) -> bool {
        if cosig.witness_id != self.witness_id || cosig.algorithm != self.algorithm {
            return false;
        }
        let msg = c2sp_cosignature_v1_message(cosig.timestamp_unix_seconds, note_body);
        match self.algorithm {
            WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => {
                let Ok(pk): Result<[u8; ED25519_PUBLIC_KEY_BYTES], _> =
                    self.public_key.as_slice().try_into()
                else {
                    return false;
                };
                let Some(sig_vec) =
                    decode_canonical_base64_of_length(&cosig.signature, ED25519_SIGNATURE_BYTES)
                else {
                    return false;
                };
                let Ok(sig): Result<[u8; ED25519_SIGNATURE_BYTES], _> = sig_vec.try_into() else {
                    return false;
                };
                ed25519_verify_strict(&pk, msg.as_bytes(), &sig)
            }
            WitnessCosignatureAlgorithm::TearleadsMlDsa87 => {
                let Some(sig_vec) = decode_canonical_signature(&cosig.signature) else {
                    return false;
                };
                ml_dsa87_verify(&sig_vec, msg.as_bytes(), &self.public_key, &[])
            }
        }
    }
}

/// Validates the quorum intersection invariant `2M - N > f` (with `1 <= M <= N`)
/// so any two quorums share strictly more than `f` witnesses.
///
/// # Errors
///
/// Refuses with `invalid_shape` if the quorum fails intersection safety.
pub fn validate_quorum_intersection(
    required_witnesses: usize,
    total_witnesses: usize,
    max_colluding_faults: usize,
) -> KeyingResult<()> {
    if required_witnesses == 0 || required_witnesses > total_witnesses {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witness quorum must satisfy 1 <= M <= N",
        );
    }
    let Some(double_m) = required_witnesses.checked_mul(2) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witness quorum arithmetic overflow",
        );
    };
    let Some(min_needed) = total_witnesses.checked_add(max_colluding_faults) else {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witness quorum arithmetic overflow",
        );
    };
    if double_m <= min_needed {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witness quorum violates intersection safety invariant 2M - N > f",
        );
    }
    Ok(())
}

/// One cryptographically verified, non-future witness cosignature.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedWitnessCosignature {
    /// Pinned witness identifier.
    pub witness_id: String,
    /// Verified cosignature algorithm.
    pub algorithm: WitnessCosignatureAlgorithm,
    /// Verified witness timestamp in Unix seconds (`<= now + MAX_CLOCK_SKEW_SECONDS`).
    pub timestamp_unix_seconds: u64,
    /// Verified canonical base64 signature bytes matching `timestamp_unix_seconds`.
    pub signature: String,
}

impl VerifiedWitnessCosignature {
    /// Converts this verified entry back into a wire [`WitnessCosignature`].
    #[must_use]
    pub fn to_witness_cosignature(&self) -> WitnessCosignature {
        WitnessCosignature {
            witness_id: self.witness_id.clone(),
            algorithm: self.algorithm,
            timestamp_unix_seconds: self.timestamp_unix_seconds,
            signature: self.signature.clone(),
        }
    }
}

/// Verified witness quorum over a checkpoint note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedWitnessQuorum {
    /// Parsed C2SP checkpoint note (`origin`, `tree_size`, `log_root`, optional
    /// `map_root`) that every entry in `verified_witnesses` cryptographically
    /// signed, binding this quorum to that exact checkpoint identity.
    pub note: C2spCheckpointNote,
    /// Quorum threshold `M` satisfied by `verified_witnesses`.
    pub required_witnesses: usize,
    /// Distinct pinned witnesses with valid non-future cosignatures, sorted by
    /// `witness_id`.
    pub verified_witnesses: Vec<VerifiedWitnessCosignature>,
    /// Exact `M`-th freshest verified witness timestamp (Unix seconds).
    pub quorum_timestamp_unix_seconds: u64,
    /// Exact smallest bound `B` (seconds) such that at least `M` distinct
    /// pinned witnesses satisfy `now - ts <= B` and `ts <= now + MAX_CLOCK_SKEW`.
    pub quorum_cosignature_age_seconds: u64,
}

impl VerifiedWitnessQuorum {
    /// Returns a copy of `checkpoint` retaining ONLY the verified witness
    /// cosignatures from `self` (one per verified pinned witness, sorted by
    /// `witness_id`), stripping any unpinned, invalid, duplicate, or
    /// far-future cosignatures before persistence.
    #[must_use]
    pub fn strip_unverified_cosignatures(
        &self,
        checkpoint: &SignedTransparencyCheckpoint,
    ) -> SignedTransparencyCheckpoint {
        let mut sanitized = checkpoint.clone();
        sanitized.witness_cosignatures = self
            .verified_witnesses
            .iter()
            .map(VerifiedWitnessCosignature::to_witness_cosignature)
            .collect();
        sanitized
    }
}

/// Verifies at least `required_witnesses` distinct pinned witnesses have
/// valid non-future cosignatures over `note_body` at `now_unix_seconds`.
///
/// Duplicate witness submissions count at most once (keeping the freshest valid
/// non-future timestamp for that witness). Unpinned witnesses, invalid
/// signatures, algorithm mismatches, and timestamps past
/// `now_unix_seconds + MAX_CLOCK_SKEW_SECONDS` are ignored and never count
/// toward quorum.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `duplicate_entry`, or `missing_dependency`.
pub fn verify_witness_quorum(
    note_body: &str,
    cosignatures: &[WitnessCosignature],
    pinned_witnesses: &[PinnedWitnessKey],
    required_witnesses: usize,
    now_unix_seconds: u64,
) -> KeyingResult<VerifiedWitnessQuorum> {
    let note = C2spCheckpointNote::parse(note_body)?;
    if cosignatures.len() > MAX_WITNESS_COSIGNATURES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "checkpoint exceeds maximum witnessCosignatures cap of 64",
        );
    }
    if required_witnesses == 0 || required_witnesses > pinned_witnesses.len() {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witness quorum must satisfy 1 <= M <= N",
        );
    }
    let pinned_by_id = validate_unique_pinned_witnesses(pinned_witnesses)?;

    let max_future_ts = now_unix_seconds.saturating_add(MAX_CLOCK_SKEW_SECONDS);
    let mut accepted: Vec<VerifiedWitnessCosignature> = Vec::new();
    for cosig in cosignatures {
        let Some(&(_, pinned)) = pinned_by_id
            .iter()
            .find(|(id, _)| *id == cosig.witness_id.as_str())
        else {
            continue;
        };
        if cosig.timestamp_unix_seconds > max_future_ts {
            continue;
        }
        if !pinned.verify_cosignature(note_body, cosig) {
            continue;
        }
        match accepted
            .iter_mut()
            .find(|entry| entry.witness_id == cosig.witness_id)
        {
            Some(existing) if cosig.timestamp_unix_seconds > existing.timestamp_unix_seconds => {
                existing.timestamp_unix_seconds = cosig.timestamp_unix_seconds;
                existing.signature.clone_from(&cosig.signature);
            }
            Some(_) => {}
            None => {
                accepted.push(VerifiedWitnessCosignature {
                    witness_id: pinned.witness_id.clone(),
                    algorithm: pinned.algorithm,
                    timestamp_unix_seconds: cosig.timestamp_unix_seconds,
                    signature: cosig.signature.clone(),
                });
            }
        }
    }

    if accepted.len() < required_witnesses {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "checkpoint lacks required distinct valid witness cosignatures",
        );
    }

    sort_stable_by(&mut accepted, |left, right| {
        left.witness_id.cmp(&right.witness_id)
    });
    let mut timestamps: Vec<u64> = accepted
        .iter()
        .map(|entry| entry.timestamp_unix_seconds)
        .collect();
    sort_stable_by(&mut timestamps, |left, right| right.cmp(left));
    let quorum_timestamp_unix_seconds = *timestamps.get(required_witnesses - 1).unwrap_or(&0);
    let quorum_cosignature_age_seconds =
        now_unix_seconds.saturating_sub(quorum_timestamp_unix_seconds);

    Ok(VerifiedWitnessQuorum {
        note,
        required_witnesses,
        verified_witnesses: accepted,
        quorum_timestamp_unix_seconds,
        quorum_cosignature_age_seconds,
    })
}

impl VerifiedWitnessQuorum {
    /// Computes a Byzantine-fault-tolerant witnessed upper bound
    /// (`created <= T`) over distinct verified witness cosignatures: the
    /// `(max_colluding_faults + 1)`-th smallest verified witness timestamp.
    ///
    /// With at most `f = max_colluding_faults` colluding witnesses, at least
    /// one of the `f + 1` smallest verified timestamps belongs to an honest
    /// witness who observed the checkpoint on or before that time, preventing
    /// `<= f` Byzantine witnesses from backdating `T_witnessed`.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` if `verified_witnesses.len() <= max_colluding_faults`.
    pub fn honest_upper_bound_unix_seconds(
        &self,
        max_colluding_faults: usize,
    ) -> KeyingResult<u64> {
        let mut timestamps: Vec<u64> = self
            .verified_witnesses
            .iter()
            .map(|entry| entry.timestamp_unix_seconds)
            .collect();
        timestamps.sort_unstable();
        let Some(&bound) = timestamps.get(max_colluding_faults) else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "verified witness count does not exceed maxColludingFaults",
            );
        };
        Ok(bound)
    }
}

/// Produces a C2SP `ed25519-cosignature-v1` witness cosignature over
/// `note_body` at `timestamp_unix_seconds`.
///
/// # Errors
///
/// Refuses with `invalid_shape` if `witness_id`, `timestamp_unix_seconds`, or
/// `note_body` is invalid.
pub fn sign_witness_cosignature_ed25519(
    witness_id: impl Into<String>,
    ed25519_seed: &[u8; ED25519_SECRET_KEY_BYTES],
    note_body: &str,
    timestamp_unix_seconds: u64,
) -> KeyingResult<WitnessCosignature> {
    let witness_id = witness_id.into();
    validate_c2sp_key_name(&witness_id, "witnessCosignature.witnessId")?;
    let _ = C2spCheckpointNote::parse(note_body)?;
    if timestamp_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witnessCosignature.timestampUnixSeconds exceeds safe integer bound",
        );
    }
    let msg = c2sp_cosignature_v1_message(timestamp_unix_seconds, note_body);
    let sig = ed25519_sign(ed25519_seed, msg.as_bytes());
    Ok(WitnessCosignature {
        witness_id,
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        timestamp_unix_seconds,
        signature: encode_canonical_base64(&sig),
    })
}

/// Produces an Option B post-quantum `tearleads-ml-dsa-87` witness cosignature
/// over the same timestamped `cosignature/v1` note payload.
///
/// # Errors
///
/// Refuses with `invalid_shape` if any input or key is invalid.
pub fn sign_witness_cosignature_ml_dsa87(
    witness_id: impl Into<String>,
    ml_dsa87_secret_key: &[u8],
    randomness: &[u8],
    deterministic: bool,
    note_body: &str,
    timestamp_unix_seconds: u64,
) -> KeyingResult<WitnessCosignature> {
    let witness_id = witness_id.into();
    validate_c2sp_key_name(&witness_id, "witnessCosignature.witnessId")?;
    let _ = C2spCheckpointNote::parse(note_body)?;
    if timestamp_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "witnessCosignature.timestampUnixSeconds exceeds safe integer bound",
        );
    }
    let msg = c2sp_cosignature_v1_message(timestamp_unix_seconds, note_body);
    let sig = ml_dsa87_sign(
        msg.as_bytes(),
        ml_dsa87_secret_key,
        randomness,
        &[],
        deterministic,
    )
    .map_err(|err| {
        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, err.to_string())
    })?;
    Ok(WitnessCosignature {
        witness_id,
        algorithm: WitnessCosignatureAlgorithm::TearleadsMlDsa87,
        timestamp_unix_seconds,
        signature: encode_canonical_base64(&sig),
    })
}
