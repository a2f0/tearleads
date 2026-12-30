//! Cryptographic peer-key binding (`PeerClaim`) and HKDF-SHA256 record peer
//! derivation (`#4643` Phase 2b).
//!
//! Each enrolled device derives a per-document secret Loro `PeerID` from its
//! ML-DSA-87 signing public key, the document ID, and a CSPRNG `peer_salt`:
//!
//! `peerId = Trunc64(HKDF-SHA256(ikm = deviceSigningPubKey, salt = domain, info = canonicalJson({ documentId, peerSalt, version: 1 })))`
//! (mapping `0 -> 1` so the Loro `PeerID` is always non-zero).
//!
//! On the peer's first commit, the authoring device embeds an ML-DSA-87 signed
//! [`SignedDocumentPeerClaim`] in encrypted Loro metadata
//! (`metadata["peerClaim:<peerId>"]`). Verifying that claim against the
//! verified `UserDeviceState` chain distinguishes true `"authored"` commits
//! from `"relayed"` commits uploaded under another device's `WriteHeader`.

use crate::CoreError;
use crate::canonical::{
    ArtifactSigner, CanonicalJson, CanonicalNumber, CanonicalObject, KeyingHashDomain,
    encode_domain_payload, parse_artifact_signer, parse_canonical_json,
};
use crate::encode_lower_hex;
use crate::hash::{hkdf_sha256, sha256_bytes};
use crate::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use crate::keying::document::peer_spans::canonical_peer_owner_device_id;
use crate::pqc::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES, ml_dsa87_sign,
    ml_dsa87_verify,
};

type CoreResult<T> = Result<T, CoreError>;

/// Fixed HKDF-SHA256 salt domain separating record Loro peer derivation.
pub const DOCUMENT_PEER_ID_HKDF_SALT: &[u8] = b"tearleads.keying.document-peer-id";

/// Schema version of [`SignedDocumentPeerClaim`].
pub const DOCUMENT_PEER_CLAIM_VERSION: u32 = 1;

/// Flat key prefix inside root Loro `metadata` holding signed `PeerClaim` JSON.
pub const PEER_CLAIM_METADATA_KEY_PREFIX: &str = "peerClaim:";

/// Returns the root `metadata` map key storing the `PeerClaim` for `peer_id`.
#[must_use]
pub fn peer_claim_metadata_key(peer_id: u64) -> String {
    format!("{PEER_CLAIM_METADATA_KEY_PREFIX}{peer_id}")
}

/// Returns `true` when `key` is a `PeerClaim` entry in root `metadata`.
#[must_use]
pub fn is_peer_claim_metadata_key(key: &str) -> bool {
    key.starts_with(PEER_CLAIM_METADATA_KEY_PREFIX)
}

/// Unsigned payload of a document `PeerClaim`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerClaimPayload {
    /// Canonical author device signer name (`device:<uuid>:<state_hash>` or `"root"`).
    pub author_device_id: String,
    /// Lowercase hex SHA-256 fingerprint of the author's ML-DSA-87 signing public key.
    pub author_key_fingerprint: String,
    /// Author user ID.
    pub author_user_id: String,
    /// Document ID this peer belongs to (blocks cross-document replay).
    pub document_id: String,
    /// Canonical decimal non-zero `u64` Loro peer ID derived via [`derive_peer_claim_peer_id`].
    pub peer_id: String,
    /// Secret per-document random salt bound into the HKDF peer ID derivation.
    pub peer_salt: String,
    /// Author-signed ISO-8601 UTC timestamp.
    pub signed_at: String,
    /// Artifact version (`1`).
    pub version: u32,
}

/// Signed `PeerClaim` embedded inside encrypted Loro `metadata["peerClaim:<peerId>"]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedDocumentPeerClaim {
    /// Unsigned claim fields covered by `signature`.
    pub payload: DocumentPeerClaimPayload,
    /// Canonical base64-encoded ML-DSA-87 signature over the domain-framed payload.
    pub signature: String,
}

fn invalid(msg: &'static str) -> CoreError {
    CoreError::InvalidArgument(msg.to_owned())
}

fn require_non_empty<'a>(value: &'a str, msg: &'static str) -> CoreResult<&'a str> {
    if value.is_empty() || value.trim().is_empty() {
        return Err(invalid(msg));
    }
    Ok(value)
}

fn is_lower_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_canonical_peer_id(value: &str) -> CoreResult<u64> {
    let parsed = value
        .parse::<u64>()
        .map_err(|_| invalid("peer claim peerId must be a positive base-10 uint64"))?;
    if parsed == 0 || parsed.to_string() != value {
        return Err(invalid(
            "peer claim peerId must be a canonical non-zero base-10 uint64",
        ));
    }
    Ok(parsed)
}

fn validate_payload(payload: &DocumentPeerClaimPayload) -> CoreResult<u64> {
    if payload.version != DOCUMENT_PEER_CLAIM_VERSION {
        return Err(invalid("peer claim version must be 1"));
    }
    let _ = require_non_empty(
        &payload.author_user_id,
        "peer claim authorUserId must be non-empty",
    )?;
    let _ = require_non_empty(
        &payload.author_device_id,
        "peer claim authorDeviceId must be non-empty",
    )?;
    // Accept canonical device signer names (`device:<uuid>:<state_hash>`) or `"root"`.
    if payload.author_device_id != "root"
        && !matches!(
            parse_artifact_signer(&payload.author_device_id),
            ArtifactSigner::Device { .. }
        )
    {
        return Err(invalid(
            "peer claim authorDeviceId must be a canonical device signer or 'root'",
        ));
    }
    if !is_lower_sha256_hex(&payload.author_key_fingerprint) {
        return Err(invalid(
            "peer claim authorKeyFingerprint must be 64 lowercase hex characters",
        ));
    }
    let _ = require_non_empty(
        &payload.document_id,
        "peer claim documentId must be non-empty",
    )?;
    let _ = require_non_empty(&payload.peer_salt, "peer claim peerSalt must be non-empty")?;
    let _ = require_non_empty(&payload.signed_at, "peer claim signedAt must be non-empty")?;
    parse_canonical_peer_id(&payload.peer_id)
}

/// Derives a cryptographically key-bound, non-zero 64-bit Loro `PeerID` from
/// `device_signing_public_key`, `document_id`, and `peer_salt` via HKDF-SHA256.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if `device_signing_public_key` is not
/// an ML-DSA-87 public key (`2592` bytes) or `document_id`/`peer_salt` is empty.
pub fn derive_peer_claim_peer_id(
    device_signing_public_key: &[u8],
    document_id: &str,
    peer_salt: &str,
) -> CoreResult<u64> {
    if device_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(invalid(
            "device signing public key must be 2592 bytes (ML-DSA-87)",
        ));
    }
    let _ = require_non_empty(document_id, "documentId must be non-empty")?;
    let _ = require_non_empty(peer_salt, "peerSalt must be non-empty")?;
    let info_obj = CanonicalObject::from_entries(vec![
        (
            "documentId".into(),
            CanonicalJson::String(document_id.into()),
        ),
        ("peerSalt".into(), CanonicalJson::String(peer_salt.into())),
        (
            "version".into(),
            CanonicalJson::Number(CanonicalNumber::from(1_u32)),
        ),
    ])
    .map_err(|_| invalid("failed to build peer id HKDF info"))?;
    let info_json = CanonicalJson::Object(info_obj).to_canonical_string();
    let okm = hkdf_sha256(
        device_signing_public_key,
        DOCUMENT_PEER_ID_HKDF_SALT,
        info_json.as_bytes(),
        8,
    )?;
    let bytes: [u8; 8] = okm
        .as_slice()
        .try_into()
        .map_err(|_| invalid("HKDF output length mismatch"))?;
    let raw = u64::from_be_bytes(bytes);
    Ok(if raw == 0 { 1 } else { raw })
}

fn payload_to_canonical_json(payload: &DocumentPeerClaimPayload) -> CoreResult<CanonicalJson<'_>> {
    // Keys strictly in UTF-16 ascending canonical order.
    let obj = CanonicalObject::from_entries(vec![
        (
            "authorDeviceId".into(),
            CanonicalJson::String(payload.author_device_id.as_str().into()),
        ),
        (
            "authorKeyFingerprint".into(),
            CanonicalJson::String(payload.author_key_fingerprint.as_str().into()),
        ),
        (
            "authorUserId".into(),
            CanonicalJson::String(payload.author_user_id.as_str().into()),
        ),
        (
            "documentId".into(),
            CanonicalJson::String(payload.document_id.as_str().into()),
        ),
        (
            "peerId".into(),
            CanonicalJson::String(payload.peer_id.as_str().into()),
        ),
        (
            "peerSalt".into(),
            CanonicalJson::String(payload.peer_salt.as_str().into()),
        ),
        (
            "signedAt".into(),
            CanonicalJson::String(payload.signed_at.as_str().into()),
        ),
        (
            "version".into(),
            CanonicalJson::Number(CanonicalNumber::from(payload.version)),
        ),
    ])
    .map_err(|_| invalid("failed to build peer claim payload object"))?;
    Ok(CanonicalJson::Object(obj))
}

/// Encodes the domain-separated canonical signing frame covered by ML-DSA-87.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if any payload field is malformed.
pub fn encode_document_peer_claim_signing_frame(
    payload: &DocumentPeerClaimPayload,
) -> CoreResult<Vec<u8>> {
    let _ = validate_payload(payload)?;
    let canonical = payload_to_canonical_json(payload)?;
    Ok(encode_domain_payload(
        KeyingHashDomain::DocumentPeerClaimSigning,
        &canonical,
    ))
}

/// Signs `payload` with the authoring device's ML-DSA-87 signing key after
/// verifying fingerprint and HKDF peer-ID consistency.
///
/// Pass 32 bytes of `randomness` with `deterministic = false` in production,
/// or an empty slice with `deterministic = true` in KAT vector tests.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if payload fields, key lengths, key
/// fingerprint, or derived HKDF peer ID do not match.
pub fn sign_document_peer_claim(
    payload: DocumentPeerClaimPayload,
    signing_public_key: &[u8],
    signing_secret_key: &[u8],
    randomness: &[u8],
    deterministic: bool,
) -> CoreResult<SignedDocumentPeerClaim> {
    let claimed_peer = validate_payload(&payload)?;
    if signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(invalid("signing public key must be 2592 bytes (ML-DSA-87)"));
    }
    if signing_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES {
        return Err(invalid("signing secret key must be 4896 bytes (ML-DSA-87)"));
    }
    let expected_fp = encode_lower_hex(&sha256_bytes(signing_public_key));
    if payload.author_key_fingerprint != expected_fp {
        return Err(invalid(
            "peer claim authorKeyFingerprint does not match signing public key",
        ));
    }
    let derived_peer =
        derive_peer_claim_peer_id(signing_public_key, &payload.document_id, &payload.peer_salt)?;
    if derived_peer != claimed_peer {
        return Err(invalid(
            "peer claim peerId does not match HKDF derivation for signing public key",
        ));
    }
    let frame = encode_document_peer_claim_signing_frame(&payload)?;
    let sig = ml_dsa87_sign(&frame, signing_secret_key, randomness, &[], deterministic)?;
    let signature = encode_canonical_base64(&sig);
    Ok(SignedDocumentPeerClaim { payload, signature })
}

/// Serializes `claim` to canonical JSON for storage in `metadata["peerClaim:<peerId>"]`.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if any field is malformed.
pub fn encode_signed_document_peer_claim(claim: &SignedDocumentPeerClaim) -> CoreResult<String> {
    let _ = validate_payload(&claim.payload)?;
    let _ = require_non_empty(&claim.signature, "peer claim signature must be non-empty")?;
    let p = &claim.payload;
    let obj = CanonicalObject::from_entries(vec![
        (
            "authorDeviceId".into(),
            CanonicalJson::String(p.author_device_id.as_str().into()),
        ),
        (
            "authorKeyFingerprint".into(),
            CanonicalJson::String(p.author_key_fingerprint.as_str().into()),
        ),
        (
            "authorUserId".into(),
            CanonicalJson::String(p.author_user_id.as_str().into()),
        ),
        (
            "documentId".into(),
            CanonicalJson::String(p.document_id.as_str().into()),
        ),
        (
            "peerId".into(),
            CanonicalJson::String(p.peer_id.as_str().into()),
        ),
        (
            "peerSalt".into(),
            CanonicalJson::String(p.peer_salt.as_str().into()),
        ),
        (
            "signature".into(),
            CanonicalJson::String(claim.signature.as_str().into()),
        ),
        (
            "signedAt".into(),
            CanonicalJson::String(p.signed_at.as_str().into()),
        ),
        (
            "version".into(),
            CanonicalJson::Number(CanonicalNumber::from(p.version)),
        ),
    ])
    .map_err(|_| invalid("failed to encode signed peer claim"))?;
    Ok(CanonicalJson::Object(obj).to_canonical_string())
}

fn req_str_field(obj: &CanonicalObject<'_>, key: &str) -> CoreResult<String> {
    match obj.get(key) {
        Some(CanonicalJson::String(s)) => Ok(s.to_string()),
        Some(_) => Err(invalid("peer claim field must be a string")),
        None => Err(invalid("peer claim is missing a required field")),
    }
}

/// Parses a signed `PeerClaim` from its canonical JSON text.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if JSON is malformed, contains
/// unexpected keys, or fails field validation.
pub fn parse_signed_document_peer_claim(raw_json: &str) -> CoreResult<SignedDocumentPeerClaim> {
    const EXPECTED_KEYS: &[&str] = &[
        "authorDeviceId",
        "authorKeyFingerprint",
        "authorUserId",
        "documentId",
        "peerId",
        "peerSalt",
        "signature",
        "signedAt",
        "version",
    ];
    let parsed =
        parse_canonical_json(raw_json).map_err(|_| invalid("peer claim is not valid JSON"))?;
    let CanonicalJson::Object(obj) = parsed else {
        return Err(invalid("peer claim must be a JSON object"));
    };
    let entries = obj.entries();
    if entries.len() != EXPECTED_KEYS.len()
        || !entries
            .iter()
            .zip(EXPECTED_KEYS.iter())
            .all(|((k, _), expected)| k.as_ref() == *expected)
    {
        return Err(invalid(
            "peer claim object must contain exact expected keys",
        ));
    }
    let version_num = match obj.get("version").and_then(CanonicalJson::as_number) {
        Some(n) if (n.get() - 1.0).abs() == 0.0 => 1_u32,
        _ => return Err(invalid("peer claim version must be 1")),
    };
    let payload = DocumentPeerClaimPayload {
        author_device_id: req_str_field(&obj, "authorDeviceId")?,
        author_key_fingerprint: req_str_field(&obj, "authorKeyFingerprint")?,
        author_user_id: req_str_field(&obj, "authorUserId")?,
        document_id: req_str_field(&obj, "documentId")?,
        peer_id: req_str_field(&obj, "peerId")?,
        peer_salt: req_str_field(&obj, "peerSalt")?,
        signed_at: req_str_field(&obj, "signedAt")?,
        version: version_num,
    };
    let _ = validate_payload(&payload)?;
    let signature = req_str_field(&obj, "signature")?;
    let _ = require_non_empty(&signature, "peer claim signature must be non-empty")?;
    Ok(SignedDocumentPeerClaim { payload, signature })
}

/// Cryptographically verifies `claim` against `expected_document_id`,
/// `expected_peer_id`, and the verified `author_signing_public_key` from
/// `UserDeviceState`.
///
/// # Errors
/// Returns [`CoreError::InvalidArgument`] if any binding (document ID, peer ID,
/// key fingerprint, HKDF derivation, or ML-DSA-87 signature) fails.
pub fn verify_document_peer_claim(
    claim: &SignedDocumentPeerClaim,
    expected_document_id: &str,
    expected_peer_id: &str,
    author_signing_public_key: &[u8],
) -> CoreResult<()> {
    let claimed_peer = validate_payload(&claim.payload)?;
    if claim.payload.document_id != expected_document_id {
        return Err(invalid(
            "peer claim documentId does not match target document",
        ));
    }
    if claim.payload.peer_id != expected_peer_id {
        return Err(invalid("peer claim peerId does not match target peer"));
    }
    if author_signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err(invalid(
            "author signing public key must be 2592 bytes (ML-DSA-87)",
        ));
    }
    let expected_fp = encode_lower_hex(&sha256_bytes(author_signing_public_key));
    if claim.payload.author_key_fingerprint != expected_fp {
        return Err(invalid(
            "peer claim authorKeyFingerprint does not match author signing public key",
        ));
    }
    let derived_peer = derive_peer_claim_peer_id(
        author_signing_public_key,
        expected_document_id,
        &claim.payload.peer_salt,
    )?;
    if derived_peer != claimed_peer {
        return Err(invalid(
            "peer claim peerId does not match HKDF derivation for author key",
        ));
    }
    let sig_bytes = decode_canonical_base64(&claim.signature)
        .ok_or_else(|| invalid("peer claim signature is not canonical base64"))?;
    if sig_bytes.len() != ML_DSA87_SIGNATURE_BYTES {
        return Err(invalid(
            "peer claim signature must be 4627 bytes (ML-DSA-87)",
        ));
    }
    let frame = encode_document_peer_claim_signing_frame(&claim.payload)?;
    if !ml_dsa87_verify(&sig_bytes, &frame, author_signing_public_key, &[]) {
        return Err(invalid(
            "peer claim ML-DSA-87 signature verification failed",
        ));
    }
    Ok(())
}

/// Returns `true` when `claim` matches the `WriteHeader` uploader (`"authored"`),
/// or `false` when another user, sibling device, or root key relayed it (`"relayed"`).
///
/// Device signer names (`device:<uuid>:<state_hash>`) are compared by canonical
/// device UUID so device-chain state rotations by the same authoring device
/// still classify as `"authored"`.
#[must_use]
pub fn classify_peer_claim_authority(
    claim: &SignedDocumentPeerClaim,
    writer_user_id: &str,
    writer_device_id: &str,
    writer_key_fingerprint: &str,
) -> bool {
    claim.payload.author_user_id == writer_user_id
        && claim.payload.author_key_fingerprint == writer_key_fingerprint
        && canonical_peer_owner_device_id(&claim.payload.author_device_id)
            == canonical_peer_owner_device_id(writer_device_id)
}

#[cfg(test)]
#[path = "peer_claim_tests.rs"]
mod tests;
