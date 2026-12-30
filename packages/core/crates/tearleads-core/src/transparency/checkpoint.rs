//! Dual-signed transparency checkpoints (`ML-DSA-87` authoritative + auxiliary
//! C2SP `signed-note` Ed25519) and witness cosignature structures.

use super::c2sp::{
    C2SP_ED25519_SIG_TYPE, C2spCheckpointNote, ED25519_PUBLIC_KEY_BYTES, ED25519_SECRET_KEY_BYTES,
    ED25519_SIGNATURE_BYTES, c2sp_key_id, ed25519_sign, ed25519_verify_strict,
    format_c2sp_note_signature_line, validate_c2sp_key_name,
};
use super::frame::digest_from_hex;
use super::leaf::MAX_TRANSPARENCY_SAFE_INT;
use super::leaf_validate::{safe_u64_to_f64, sha256_hex, validate_hex_digest};
use crate::canonical::KeyingHashDomain;
use crate::keying::base64::{decode_canonical_base64_of_length, encode_canonical_base64};
use crate::keying::{
    Draft, KeyingRefusal, KeyingResult, KeyingVerificationCode, canonical_text,
    decode_canonical_signature, domain_frame, is_canonical_signed_at, refuse,
};
use crate::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_dsa87_sign, ml_dsa87_verify};

/// Wire version of structured `SignedTransparencyCheckpoint` JSON objects.
pub const TRANSPARENCY_CHECKPOINT_VERSION: u32 = 1;

/// Cryptographic algorithm tag of a witness cosignature.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WitnessCosignatureAlgorithm {
    /// Stock external C2SP `tlog-witness` Ed25519 cosignature (`0x04`).
    Ed25519CosignatureV1,
    /// Option B organization semantic witness post-quantum ML-DSA-87 cosignature.
    TearleadsMlDsa87,
}

impl WitnessCosignatureAlgorithm {
    /// Wire string spelling from the transparency architecture ADR.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ed25519CosignatureV1 => "ed25519-cosignature-v1",
            Self::TearleadsMlDsa87 => "tearleads-ml-dsa-87",
        }
    }

    /// Parses a wire algorithm tag.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ed25519-cosignature-v1" => Some(Self::Ed25519CosignatureV1),
            "tearleads-ml-dsa-87" => Some(Self::TearleadsMlDsa87),
            _ => None,
        }
    }
}

/// One witness cosignature attached to a checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WitnessCosignature {
    /// Pinned witness identifier / C2SP key name.
    pub witness_id: String,
    /// Signature algorithm tag (`ed25519-cosignature-v1` or `tearleads-ml-dsa-87`).
    pub algorithm: WitnessCosignatureAlgorithm,
    /// Witness-signed POSIX timestamp in seconds (`time <unix-seconds>`).
    pub timestamp_unix_seconds: u64,
    /// Canonical base64 signature bytes (64 bytes for Ed25519, 4,627 bytes for ML-DSA-87).
    pub signature: String,
}

impl WitnessCosignature {
    /// Validates syntactic fields (not cryptographic verification).
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `signature_mismatch`.
    pub fn validate(&self) -> KeyingResult<()> {
        validate_c2sp_key_name(&self.witness_id, "witnessCosignature.witnessId")?;
        if self.timestamp_unix_seconds > MAX_TRANSPARENCY_SAFE_INT {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "witnessCosignature.timestampUnixSeconds exceeds safe integer bound",
            );
        }
        match self.algorithm {
            WitnessCosignatureAlgorithm::Ed25519CosignatureV1 => {
                if decode_canonical_base64_of_length(&self.signature, ED25519_SIGNATURE_BYTES)
                    .is_none()
                {
                    return refuse(
                        KeyingVerificationCode::SignatureMismatch,
                        "witnessCosignature Ed25519 signature must be canonical base64 of 64 bytes",
                    );
                }
            }
            WitnessCosignatureAlgorithm::TearleadsMlDsa87 => {
                if decode_canonical_signature(&self.signature).is_none() {
                    return refuse(
                        KeyingVerificationCode::SignatureMismatch,
                        "witnessCosignature ML-DSA-87 signature is invalid",
                    );
                }
            }
        }
        Ok(())
    }

    fn draft(&self) -> Draft<'_> {
        Draft::object([
            ("witnessId", self.witness_id.as_str().into()),
            ("algorithm", self.algorithm.as_str().into()),
            (
                "timestampUnixSeconds",
                safe_u64_to_f64(self.timestamp_unix_seconds).into(),
            ),
            ("signature", self.signature.as_str().into()),
        ])
    }
}

/// Unsigned structured fields of a Tearleads transparency checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsignedTransparencyCheckpoint {
    /// Authoritative schema-less URL origin (`logId`).
    pub log_id: String,
    /// Number of leaves in the RFC 6962 binary tree.
    pub tree_size: u64,
    /// 64-character lowercase hex RFC 6962 tree root.
    pub log_root: String,
    /// Optional 64-character lowercase hex verifiable map root (`None` in Option A).
    pub map_root: Option<String>,
    /// Canonical UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.sssZ`).
    pub issued_at: String,
    /// 64-character lowercase hex SHA-256 fingerprint of the log's ML-DSA-87 public key.
    pub log_key_fingerprint: String,
}

impl UnsignedTransparencyCheckpoint {
    /// Converts to a validated [`C2spCheckpointNote`].
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn to_c2sp_note(&self) -> KeyingResult<C2spCheckpointNote> {
        let log_root = digest_from_hex(&self.log_root).ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                "transparency checkpoint logRoot must be a 64-character lowercase hex hash",
            )
        })?;
        let map_root = match self.map_root.as_deref() {
            Some(hex) => Some(digest_from_hex(hex).ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    "transparency checkpoint mapRoot must be a 64-character lowercase hex hash",
                )
            })?),
            None => None,
        };
        let note = C2spCheckpointNote {
            origin: self.log_id.clone(),
            tree_size: self.tree_size,
            log_root,
            map_root,
        };
        note.validate()?;
        Ok(note)
    }

    /// Validates all fields of the unsigned checkpoint.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `hash_mismatch`.
    pub fn validate(&self) -> KeyingResult<C2spCheckpointNote> {
        let note = self.to_c2sp_note()?;
        if !is_canonical_signed_at(&self.issued_at) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency checkpoint issuedAt must be a canonical UTC ISO-8601 timestamp",
            );
        }
        validate_hex_digest(
            &self.log_key_fingerprint,
            "transparency checkpoint.logKeyFingerprint",
        )?;
        Ok(note)
    }

    /// Reconstructs the canonical C2SP `tlog-checkpoint` note text.
    ///
    /// # Errors
    ///
    /// Refuses on invalid checkpoint fields.
    pub fn to_c2sp_note_body(&self) -> KeyingResult<String> {
        self.validate()?.to_note_body()
    }

    /// Builds the domain-separated canonical bytes signed by the authoritative
    /// ML-DSA-87 log key under `tearleads.keying.transparency-checkpoint-signing`.
    ///
    /// # Errors
    ///
    /// Refuses on invalid checkpoint fields or canonical serialization error.
    pub fn ml_dsa87_signing_bytes(&self) -> KeyingResult<Vec<u8>> {
        let note_body = self.to_c2sp_note_body()?;
        domain_frame(
            KeyingHashDomain::TransparencyCheckpointSigning,
            Draft::object([
                ("version", f64::from(TRANSPARENCY_CHECKPOINT_VERSION).into()),
                ("note", note_body.into()),
                ("issuedAt", self.issued_at.as_str().into()),
                (
                    "logKeyFingerprint",
                    self.log_key_fingerprint.as_str().into(),
                ),
            ]),
        )
    }
}

/// Dual-signed transparency checkpoint carrying the authoritative ML-DSA-87 log
/// signature, optional auxiliary C2SP Ed25519 note signature, and witness
/// cosignatures.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedTransparencyCheckpoint {
    /// Unsigned canonical checkpoint fields.
    pub unsigned: UnsignedTransparencyCheckpoint,
    /// Authoritative canonical base64 ML-DSA-87 log signature.
    pub signature: String,
    /// Optional auxiliary canonical base64 64-byte Ed25519 C2SP `signed-note`
    /// signature strictly for external `tlog-witness` interoperability.
    pub c2sp_note_signature: Option<String>,
    /// Attached witness cosignatures.
    pub witness_cosignatures: Vec<WitnessCosignature>,
}

impl SignedTransparencyCheckpoint {
    /// Serializes this checkpoint to canonical JSON matching the ADR schema.
    ///
    /// # Errors
    ///
    /// Refuses on invalid checkpoint or signature syntax.
    pub fn to_canonical_json(&self) -> KeyingResult<String> {
        canonical_text(self.draft_signed()?)
    }

    pub(crate) fn draft_signed(&self) -> KeyingResult<Draft<'_>> {
        let _ = self.unsigned.validate()?;
        if decode_canonical_signature(&self.signature).is_none() {
            return refuse(
                KeyingVerificationCode::SignatureMismatch,
                "transparency checkpoint ML-DSA-87 signature is invalid",
            );
        }
        if let Some(note_sig) = &self.c2sp_note_signature
            && decode_canonical_base64_of_length(note_sig, ED25519_SIGNATURE_BYTES).is_none()
        {
            return refuse(
                KeyingVerificationCode::SignatureMismatch,
                "transparency checkpoint c2spNoteSignature must be canonical base64 of 64 bytes",
            );
        }
        if self.witness_cosignatures.len() > super::witness::MAX_WITNESS_COSIGNATURES {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "transparency checkpoint exceeds maximum witnessCosignatures cap of 64",
            );
        }
        for cosig in &self.witness_cosignatures {
            cosig.validate()?;
        }
        let cosig_drafts: Vec<Draft<'_>> = self
            .witness_cosignatures
            .iter()
            .map(WitnessCosignature::draft)
            .collect();
        Ok(self.draft_with_cosigs(cosig_drafts))
    }

    fn draft_with_cosigs<'a>(&'a self, cosig_drafts: Vec<Draft<'a>>) -> Draft<'a> {
        Draft::object([
            ("version", f64::from(TRANSPARENCY_CHECKPOINT_VERSION).into()),
            ("logId", self.unsigned.log_id.as_str().into()),
            ("treeSize", safe_u64_to_f64(self.unsigned.tree_size).into()),
            ("logRoot", self.unsigned.log_root.as_str().into()),
            ("mapRoot", self.unsigned.map_root.clone().into()),
            ("issuedAt", self.unsigned.issued_at.as_str().into()),
            (
                "logKeyFingerprint",
                self.unsigned.log_key_fingerprint.as_str().into(),
            ),
            ("signature", self.signature.as_str().into()),
            ("c2spNoteSignature", self.c2sp_note_signature.clone().into()),
            ("witnessCosignatures", Draft::Array(cosig_drafts)),
        ])
    }
}

/// Signs `unsigned` with the authoritative ML-DSA-87 log secret key and, when
/// `c2sp_ed25519_seed` is provided, also produces the auxiliary C2SP
/// `signed-note` Ed25519 signature over the exact note body.
///
/// # Errors
///
/// Refuses with `invalid_shape` if checkpoint fields or signing key inputs are
/// invalid.
pub fn sign_transparency_checkpoint(
    unsigned: UnsignedTransparencyCheckpoint,
    log_ml_dsa87_secret_key: &[u8],
    randomness: &[u8],
    deterministic: bool,
    c2sp_ed25519_seed: Option<&[u8; ED25519_SECRET_KEY_BYTES]>,
) -> KeyingResult<SignedTransparencyCheckpoint> {
    let note_body = unsigned.to_c2sp_note_body()?;
    let signing_bytes = unsigned.ml_dsa87_signing_bytes()?;
    let ml_dsa_sig = ml_dsa87_sign(
        &signing_bytes,
        log_ml_dsa87_secret_key,
        randomness,
        &[],
        deterministic,
    )
    .map_err(|err| {
        KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, err.to_string())
    })?;
    let c2sp_note_signature = c2sp_ed25519_seed.map(|seed| {
        let ed_sig = ed25519_sign(seed, note_body.as_bytes());
        encode_canonical_base64(&ed_sig)
    });
    Ok(SignedTransparencyCheckpoint {
        unsigned,
        signature: encode_canonical_base64(&ml_dsa_sig),
        c2sp_note_signature,
        witness_cosignatures: Vec::new(),
    })
}

/// Verifies the authoritative post-quantum ML-DSA-87 log signature on
/// `checkpoint` against `log_ml_dsa87_public_key`.
///
/// Clients ALWAYS call this verifier; an auxiliary `c2sp_note_signature` is
/// never accepted in place of ML-DSA-87. Attached `witness_cosignatures` are
/// not cryptographically or quorum-verified by this function; call
/// [`super::verify_witness_quorum`] separately against pinned witness keys.
///
/// # Errors
///
/// Refuses with `invalid_shape`, `hash_mismatch`, `signer_mismatch`, or
/// `signature_mismatch`.
pub fn verify_checkpoint_log_signature(
    checkpoint: &SignedTransparencyCheckpoint,
    log_ml_dsa87_public_key: &[u8],
) -> KeyingResult<C2spCheckpointNote> {
    let note = checkpoint.unsigned.validate()?;
    if log_ml_dsa87_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log ML-DSA-87 public key length is invalid",
        );
    }
    if sha256_hex(log_ml_dsa87_public_key) != checkpoint.unsigned.log_key_fingerprint {
        return refuse(
            KeyingVerificationCode::SignerMismatch,
            "transparency checkpoint logKeyFingerprint does not match pinned log key",
        );
    }
    let sig_bytes = decode_canonical_signature(&checkpoint.signature).ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint ML-DSA-87 signature is invalid",
        )
    })?;
    let signing_bytes = checkpoint.unsigned.ml_dsa87_signing_bytes()?;
    if !ml_dsa87_verify(&sig_bytes, &signing_bytes, log_ml_dsa87_public_key, &[]) {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint ML-DSA-87 signature verification failed",
        );
    }
    Ok(note)
}

fn decode_c2sp_note_signature(
    checkpoint: &SignedTransparencyCheckpoint,
) -> KeyingResult<[u8; ED25519_SIGNATURE_BYTES]> {
    let Some(sig_b64) = checkpoint.c2sp_note_signature.as_deref() else {
        return refuse(
            KeyingVerificationCode::MissingDependency,
            "transparency checkpoint is missing c2spNoteSignature",
        );
    };
    let sig_bytes = decode_canonical_base64_of_length(sig_b64, ED25519_SIGNATURE_BYTES)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::SignatureMismatch,
                "transparency checkpoint c2spNoteSignature must be canonical base64 of 64 bytes",
            )
        })?;
    sig_bytes.try_into().map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint c2spNoteSignature length mismatch",
        )
    })
}

impl SignedTransparencyCheckpoint {
    /// Formats this checkpoint as a C2SP `signed-note` (`note_body + "\n" +
    /// signature_line`) when `c2sp_note_signature` is present.
    ///
    /// # Errors
    ///
    /// Refuses with `invalid_shape` or `signature_mismatch` if the checkpoint
    /// fields or `c2sp_note_signature` are malformed.
    pub fn to_c2sp_signed_note(
        &self,
        c2sp_ed25519_public_key: &[u8; ED25519_PUBLIC_KEY_BYTES],
    ) -> KeyingResult<Option<String>> {
        if self.c2sp_note_signature.is_none() {
            return Ok(None);
        }
        let note_body = self.unsigned.to_c2sp_note_body()?;
        let sig_arr = decode_c2sp_note_signature(self)?;
        let key_id = c2sp_key_id(
            &self.unsigned.log_id,
            C2SP_ED25519_SIG_TYPE,
            c2sp_ed25519_public_key,
        );
        let line = format_c2sp_note_signature_line(&self.unsigned.log_id, key_id, &sig_arr)?;
        Ok(Some(format!("{note_body}\n{line}")))
    }
}

/// Verifies the auxiliary C2SP `signed-note` Ed25519 signature over the exact
/// reconstructed note body (used when submitting to or auditing external C2SP
/// witnesses; never replaces [`verify_checkpoint_log_signature`]).
///
/// # Errors
///
/// Refuses with `missing_dependency` or `signature_mismatch`.
pub fn verify_checkpoint_c2sp_note_signature(
    checkpoint: &SignedTransparencyCheckpoint,
    c2sp_ed25519_public_key: &[u8; ED25519_PUBLIC_KEY_BYTES],
) -> KeyingResult<()> {
    let note_body = checkpoint.unsigned.to_c2sp_note_body()?;
    let sig_arr = decode_c2sp_note_signature(checkpoint)?;
    if !ed25519_verify_strict(c2sp_ed25519_public_key, note_body.as_bytes(), &sig_arr) {
        return refuse(
            KeyingVerificationCode::SignatureMismatch,
            "transparency checkpoint c2spNoteSignature verification failed",
        );
    }
    Ok(())
}

/// Checks equal-`treeSize` equivocation between two checkpoints of the same
/// log: two checkpoints of equal `treeSize` match ONLY when BOTH `logRoot` and
/// `mapRoot` are identical.
///
/// # Errors
///
/// Refuses with `object_mismatch` if `origin` differs, or `equivocation` if
/// `tree_size` matches while either `log_root` or `map_root` differs.
pub fn check_checkpoint_pair_equivocation(
    first: &C2spCheckpointNote,
    second: &C2spCheckpointNote,
) -> KeyingResult<()> {
    if first.origin != second.origin {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "transparency checkpoints belong to different logs",
        );
    }
    if first.tree_size == second.tree_size
        && (first.log_root != second.log_root || first.map_root != second.map_root)
    {
        return refuse(
            KeyingVerificationCode::Equivocation,
            "same-size transparency checkpoints disagree on logRoot or mapRoot",
        );
    }
    Ok(())
}
