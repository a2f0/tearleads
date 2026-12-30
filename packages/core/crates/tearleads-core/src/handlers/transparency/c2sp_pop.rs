//! `TransparencyService` handlers for `root_identity_pop`, dual-signed C2SP
//! checkpoints, and C2SP `cosignature/v1` line parsing/verification.

use tearleads_proto::v1 as proto;

use super::{digest, invalid};
use crate::CoreError;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::base64::encode_canonical_base64;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse};
use crate::pqc::ML_DSA87_PUBLIC_KEY_BYTES;
use crate::transparency::{
    C2SP_COSIGNATURE_V1_SIG_TYPE, C2spCheckpointNote, ED25519_PUBLIC_KEY_BYTES,
    ED25519_SECRET_KEY_BYTES, TransparencyLeaf, UnsignedRootIdentityPop,
    UnsignedTransparencyCheckpoint, c2sp_cosignature_v1_message, c2sp_key_id,
    ed25519_is_valid_public_key, ed25519_public_key_from_seed, ed25519_verify_strict,
    parse_c2sp_cosignature_line, parse_signed_transparency_checkpoint,
    parse_transparency_trust_manifest, rfc6962_leaf_hash, sign_root_identity_pop,
    sign_transparency_checkpoint, verify_checkpoint_c2sp_note_signature,
    verify_checkpoint_log_signature, verify_root_identity_pop,
};

fn encoded_leaf_frame_and_hash(leaf: &TransparencyLeaf) -> KeyingResult<(String, Vec<u8>)> {
    let frame_bytes = leaf.canonical_frame_bytes()?;
    let leaf_hash = rfc6962_leaf_hash(&frame_bytes);
    let leaf_frame_json = String::from_utf8(frame_bytes).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "canonical leaf frame was not valid UTF-8",
        )
    })?;
    Ok((leaf_frame_json, leaf_hash.to_vec()))
}

pub(super) fn handle_sign_root_identity_pop(
    request: &proto::SignRootIdentityPopRequest,
) -> proto::SignRootIdentityPopResponse {
    use proto::sign_root_identity_pop_response::Outcome;
    let outcome = match sign_pop_inner(request) {
        Ok(signed) => Outcome::Signed(signed),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    proto::SignRootIdentityPopResponse {
        outcome: Some(outcome),
    }
}

fn sign_pop_inner(
    request: &proto::SignRootIdentityPopRequest,
) -> KeyingResult<proto::SignRootIdentityPopSuccess> {
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        request.user_id.clone(),
        request.identity_trust_domain.clone(),
        &request.root_signing_public_key,
        &request.root_recovery_public_key,
        request.signed_at.clone(),
    )?;
    let signed = sign_root_identity_pop(
        unsigned,
        &request.root_signing_secret_key,
        &request.randomness,
        request.deterministic,
    )?;
    let signed_json = signed.to_canonical_json()?;
    let verified = verify_root_identity_pop(
        &signed_json,
        &request.root_signing_public_key,
        &request.root_recovery_public_key,
        &request.identity_trust_domain,
        Some(&request.user_id),
    )?;
    let (leaf_frame_json, rfc6962_leaf_hash) =
        encoded_leaf_frame_and_hash(&verified.to_transparency_leaf())?;
    Ok(proto::SignRootIdentityPopSuccess {
        signed_json,
        statement_hash: verified.statement_hash,
        leaf_frame_json,
        rfc6962_leaf_hash,
    })
}

pub(super) fn handle_verify_root_identity_pop(
    request: &proto::VerifyRootIdentityPopRequest,
) -> proto::VerifyRootIdentityPopResponse {
    use proto::verify_root_identity_pop_response::Outcome;
    let outcome = match verify_pop_inner(request) {
        Ok(verified) => Outcome::Verified(verified),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    proto::VerifyRootIdentityPopResponse {
        outcome: Some(outcome),
    }
}

fn verify_pop_inner(
    request: &proto::VerifyRootIdentityPopRequest,
) -> KeyingResult<proto::VerifyRootIdentityPopSuccess> {
    let verified = verify_root_identity_pop(
        &request.signed_json,
        &request.root_signing_public_key,
        &request.root_recovery_public_key,
        &request.expected_identity_trust_domain,
        request.expected_user_id.as_deref(),
    )?;
    let (leaf_frame_json, rfc6962_leaf_hash) =
        encoded_leaf_frame_and_hash(&verified.to_transparency_leaf())?;
    let u = verified.signed.unsigned;
    Ok(proto::VerifyRootIdentityPopSuccess {
        user_id: u.user_id,
        identity_trust_domain: u.identity_trust_domain,
        root_signing_key_fingerprint: u.root_signing_key_fingerprint,
        root_recovery_key_fingerprint: u.root_recovery_key_fingerprint,
        identity_bundle_fingerprint: u.identity_bundle_fingerprint,
        signed_at: u.signed_at,
        statement_hash: verified.statement_hash,
        leaf_frame_json,
        rfc6962_leaf_hash,
    })
}

pub(super) fn handle_sign_transparency_checkpoint(
    request: &proto::SignTransparencyCheckpointRequest,
) -> Result<proto::SignTransparencyCheckpointResponse, CoreError> {
    use proto::sign_transparency_checkpoint_response::Outcome;
    let log_root = digest(&request.log_root, "log_root")?;
    let map_root = match request.map_root.as_deref() {
        Some(bytes) => Some(digest(bytes, "map_root")?),
        None => None,
    };
    let c2sp_seed: Option<&[u8; ED25519_SECRET_KEY_BYTES]> =
        match request.c2sp_ed25519_seed.as_deref() {
            Some(bytes) => Some(
                bytes
                    .try_into()
                    .map_err(|_| invalid("c2sp_ed25519_seed must be 32 bytes".to_owned()))?,
            ),
            None => None,
        };
    let outcome = match sign_checkpoint_inner(request, log_root, map_root, c2sp_seed) {
        Ok(signed) => Outcome::Signed(signed),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    Ok(proto::SignTransparencyCheckpointResponse {
        outcome: Some(outcome),
    })
}

fn sign_checkpoint_inner(
    request: &proto::SignTransparencyCheckpointRequest,
    log_root: [u8; 32],
    map_root: Option<[u8; 32]>,
    c2sp_seed: Option<&[u8; ED25519_SECRET_KEY_BYTES]>,
) -> KeyingResult<proto::SignTransparencyCheckpointSuccess> {
    if request.log_ml_dsa87_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "log_ml_dsa87_public_key must be 2592 bytes",
        );
    }
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: request.log_id.clone(),
        tree_size: request.tree_size,
        log_root: encode_lower_hex(&log_root),
        map_root: map_root.map(|root| encode_lower_hex(&root)),
        issued_at: request.issued_at.clone(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(&request.log_ml_dsa87_public_key)),
    };
    let c2sp_note_body = unsigned.to_c2sp_note_body()?;
    let signed = sign_transparency_checkpoint(
        unsigned,
        &request.log_ml_dsa87_secret_key,
        &request.randomness,
        request.deterministic,
        c2sp_seed,
    )?;
    let _ = verify_checkpoint_log_signature(&signed, &request.log_ml_dsa87_public_key)?;
    let checkpoint_json = signed.to_canonical_json()?;
    let c2sp_signed_note = match c2sp_seed {
        Some(seed) => signed.to_c2sp_signed_note(&ed25519_public_key_from_seed(seed))?,
        None => None,
    };
    Ok(proto::SignTransparencyCheckpointSuccess {
        checkpoint_json,
        c2sp_note_body,
        c2sp_signed_note,
    })
}

pub(super) fn handle_verify_transparency_checkpoint(
    request: &proto::VerifyTransparencyCheckpointRequest,
) -> Result<proto::VerifyTransparencyCheckpointResponse, CoreError> {
    use proto::verify_transparency_checkpoint_response::Outcome;
    let c2sp_pk: Option<[u8; ED25519_PUBLIC_KEY_BYTES]> =
        match request.c2sp_ed25519_public_key.as_deref() {
            Some(bytes) => Some(
                bytes
                    .try_into()
                    .map_err(|_| invalid("c2sp_ed25519_public_key must be 32 bytes".to_owned()))?,
            ),
            None => None,
        };
    let outcome = match verify_checkpoint_inner(request, c2sp_pk.as_ref()) {
        Ok(verified) => Outcome::Verified(verified),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    Ok(proto::VerifyTransparencyCheckpointResponse {
        outcome: Some(outcome),
    })
}

fn verify_checkpoint_inner(
    request: &proto::VerifyTransparencyCheckpointRequest,
    c2sp_pk: Option<&[u8; ED25519_PUBLIC_KEY_BYTES]>,
) -> KeyingResult<proto::VerifyTransparencyCheckpointSuccess> {
    if request.log_ml_dsa87_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            "transparency log ML-DSA-87 public key length is invalid",
        );
    }
    let parsed = parse_signed_transparency_checkpoint(&request.checkpoint_json)?;
    if let Some(expected_log_id) = request.expected_log_id.as_deref()
        && parsed.unsigned.log_id != expected_log_id
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "transparency checkpoint logId does not match expected log",
        );
    }
    let note = verify_checkpoint_log_signature(&parsed, &request.log_ml_dsa87_public_key)?;
    if let Some(ed_pk) = c2sp_pk {
        verify_checkpoint_c2sp_note_signature(&parsed, ed_pk)?;
    }
    let c2sp_note_body = note.to_note_body()?;
    Ok(proto::VerifyTransparencyCheckpointSuccess {
        log_id: note.origin,
        tree_size: note.tree_size,
        log_root: note.log_root.to_vec(),
        map_root: note.map_root.map(|root| root.to_vec()),
        issued_at: parsed.unsigned.issued_at,
        c2sp_note_body,
    })
}

pub(super) fn handle_parse_c2sp_cosignature_line(
    request: &proto::ParseC2spCosignatureLineRequest,
) -> Result<proto::ParseC2spCosignatureLineResponse, CoreError> {
    use proto::parse_c2sp_cosignature_line_response::Outcome;
    let verify_target = match (
        request.note_body.as_deref(),
        request.witness_ed25519_public_key.as_deref(),
        request.expected_witness_id.as_deref(),
    ) {
        (None, None, None) => None,
        (Some(note), Some(pk_bytes), Some(expected_witness_id)) => {
            let pk: &[u8; ED25519_PUBLIC_KEY_BYTES] = pk_bytes
                .try_into()
                .map_err(|_| invalid("witness_ed25519_public_key must be 32 bytes".to_owned()))?;
            Some((note, pk, expected_witness_id))
        }
        _ => {
            return Err(invalid(
                "note_body, witness_ed25519_public_key, and expected_witness_id must all be set when verifying"
                    .to_owned(),
            ));
        }
    };
    let outcome = match parse_cosignature_inner(&request.line, verify_target) {
        Ok(cosig) => Outcome::Cosignature(cosig),
        Err(refusal) => Outcome::Refusal(refusal.into()),
    };
    Ok(proto::ParseC2spCosignatureLineResponse {
        outcome: Some(outcome),
    })
}

fn parse_cosignature_inner(
    line: &str,
    verify_target: Option<(&str, &[u8; ED25519_PUBLIC_KEY_BYTES], &str)>,
) -> KeyingResult<proto::ParseC2spCosignatureLineSuccess> {
    let (witness_id, key_id, timestamp_unix_seconds, sig) = parse_c2sp_cosignature_line(line)?;
    if let Some((note_body, pk, expected_witness_id)) = verify_target {
        if witness_id != expected_witness_id {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "C2SP cosignature witness ID does not match expected witness",
            );
        }
        if !ed25519_is_valid_public_key(pk) {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "witness Ed25519 public key is invalid or small-order",
            );
        }
        let _ = C2spCheckpointNote::parse(note_body)?;
        let expected_id = c2sp_key_id(expected_witness_id, C2SP_COSIGNATURE_V1_SIG_TYPE, pk);
        if key_id != expected_id {
            return refuse(
                KeyingVerificationCode::HashMismatch,
                "C2SP cosignature key ID does not match witness public key",
            );
        }
        let msg = c2sp_cosignature_v1_message(timestamp_unix_seconds, note_body);
        if !ed25519_verify_strict(pk, msg.as_bytes(), &sig) {
            return refuse(
                KeyingVerificationCode::SignatureMismatch,
                "C2SP cosignature Ed25519 signature verification failed",
            );
        }
    }
    Ok(proto::ParseC2spCosignatureLineSuccess {
        witness_id,
        key_id: key_id.to_vec(),
        timestamp_unix_seconds,
        signature: sig.to_vec(),
        signature_base64: encode_canonical_base64(&sig),
    })
}

pub(super) fn handle_validate_transparency_trust_manifest(
    request: &proto::ValidateTransparencyTrustManifestRequest,
) -> Result<proto::ValidateTransparencyTrustManifestResponse, CoreError> {
    use proto::validate_transparency_trust_manifest_response::Outcome;
    let expected = match request.expected_tier.as_deref() {
        None => None,
        Some(t @ ("local" | "staging" | "prod")) => Some(t),
        Some(other) => {
            return Err(invalid(format!(
                "expected_tier must be 'local', 'staging', or 'prod' (got '{other}')"
            )));
        }
    };
    let outcome = parse_transparency_trust_manifest(&request.manifest_json)
        .and_then(|manifest| {
            let tier = manifest.tier.as_str();
            if expected.is_some_and(|want| tier != want) {
                return refuse(
                    KeyingVerificationCode::ObjectMismatch,
                    format!(
                        "transparency trust manifest tier must be \"{}\" (got \"{tier}\")",
                        expected.unwrap_or_default()
                    ),
                );
            }
            Ok(proto::ValidateTransparencyTrustManifestSuccess {
                tier: tier.to_owned(),
                global_log_id: manifest.global_log.log_id,
                org_shard_count: u32::try_from(manifest.org_shards.len()).unwrap_or(u32::MAX),
            })
        })
        .map_or_else(|r| Outcome::Refusal(r.into()), Outcome::Valid);
    Ok(proto::ValidateTransparencyTrustManifestResponse {
        outcome: Some(outcome),
    })
}
