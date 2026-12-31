//! Cryptographic peer-key binding (`PeerClaim`) emission, tamper-resistant
//! oplog extraction, verification against `WriterKeyMap` / `TrustedUserChainHistory`,
//! HKDF record peer derivation, and own-device label caching (`#4643` Phase 2b).

use loro::{LoroDoc, LoroValue, ValueOrContainer};
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, derive_peer_claim_peer_id,
    encode_signed_document_peer_claim, parse_signed_document_peer_claim, peer_claim_metadata_key,
    sign_document_peer_claim,
};
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES};
use zeroize::Zeroizing;

use crate::auth::enrolled_signer::EnrolledSigner;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;

pub use super::own_device_labels::{cache_own_device_labels_from_entries, format_own_device_label};

#[path = "peer_claim_resolve.rs"]
mod resolve;
pub(crate) use resolve::*;

use crate::sync::mutations::ContainerMutationAuthor;
use crate::sync::{SyncError, hex_lower};

/// Signing credentials for emitting an ML-DSA-87 [`SignedDocumentPeerClaim`].
#[derive(Clone)]
pub struct PeerClaimSigner {
    /// Authenticated user ID.
    pub user_id: String,
    /// Canonical device signer name (`device:<uuid>:<state_hash>` or `"root"`).
    pub device_id: String,
    /// 2,592-byte ML-DSA-87 signing public key.
    pub public_key: Vec<u8>,
    /// 4,896-byte ML-DSA-87 signing secret key.
    pub secret_key: Zeroizing<Vec<u8>>,
    /// Lowercase hex SHA-256 fingerprint of `public_key`.
    pub key_fingerprint: String,
}

impl std::fmt::Debug for PeerClaimSigner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PeerClaimSigner")
            .field("user_id", &self.user_id)
            .field("device_id", &self.device_id)
            .field("key_fingerprint", &self.key_fingerprint)
            .finish_non_exhaustive()
    }
}

impl PeerClaimSigner {
    /// Builds a [`PeerClaimSigner`] from a [`ContainerMutationAuthor`] if it
    /// holds a full ML-DSA-87 keypair and valid signer identity.
    #[must_use]
    pub fn from_mutation_author(author: &ContainerMutationAuthor) -> Option<Self> {
        if author.signer_user_id.is_empty()
            || author.signer_device_id.is_empty()
            || author.signer_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
            || author.signer_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES
        {
            return None;
        }
        if author.signer_device_id != "root"
            && !matches!(
                parse_artifact_signer(&author.signer_device_id),
                ArtifactSigner::Device { .. }
            )
        {
            return None;
        }
        let key_fingerprint = hex_lower(&sha256_bytes(&author.signer_public_key));
        Some(Self {
            user_id: author.signer_user_id.clone(),
            device_id: author.signer_device_id.clone(),
            public_key: author.signer_public_key.clone(),
            secret_key: author.signer_secret_key.clone(),
            key_fingerprint,
        })
    }

    /// Builds a [`PeerClaimSigner`] from an offline-loaded [`EnrolledSigner`].
    #[must_use]
    pub fn from_enrolled_signer(user_id: &str, signer: &EnrolledSigner) -> Option<Self> {
        if user_id.is_empty()
            || signer.signing_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
            || signer.signing_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES
        {
            return None;
        }
        let device_id = signer.signer_name.clone();
        if device_id.is_empty() {
            return None;
        }
        let key_fingerprint = hex_lower(&sha256_bytes(&signer.signing_public_key));
        Some(Self {
            user_id: user_id.to_owned(),
            device_id,
            public_key: signer.signing_public_key.clone(),
            secret_key: signer.signing_secret_key.clone(),
            key_fingerprint,
        })
    }
}

/// Resolves the deterministic document scope ID bound into HKDF peer derivation
/// and `PeerClaim.documentId`.
#[must_use]
pub fn resolve_peer_claim_document_id(
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
    recovery_document_id: Option<&str>,
) -> Option<String> {
    if let Some(id) = document_id.filter(|s| !s.is_empty()) {
        return Some(id.to_owned());
    }
    if let Some(id) = recovery_document_id.filter(|s| !s.is_empty()) {
        return Some(id.to_owned());
    }
    if app_kind == crate::editing::DOCUMENTS_APP_KIND && !local_id.is_empty() {
        return Some(crate::auth::derive_stable_document_id(local_id));
    }
    None
}

/// Derives a cryptographically key-bound Loro peer ID via `tearleads-core`
/// HKDF-SHA256.
///
/// # Errors
/// Returns [`SyncError::Crypto`] if key length or inputs are invalid.
pub fn derive_signed_record_peer_id(
    device_signing_public_key: &[u8],
    document_id: &str,
    peer_salt: &str,
) -> Result<u64, SyncError> {
    derive_peer_claim_peer_id(device_signing_public_key, document_id, peer_salt)
        .map_err(|err| SyncError::Crypto(err.to_string()))
}

/// Inputs for [`derive_peer_id_with_optional_key`].
#[derive(Debug, Clone, Copy)]
pub struct PeerIdDerivationInput<'a> {
    /// Optional runtime peer seed for runtime-seed derivation when no enrolled signing key is available.
    pub runtime_seed: Option<&'a str>,
    /// Fallback base peer ID when `runtime_seed` is absent.
    pub base_peer_id: u64,
    /// Authenticated user ID, if known.
    pub user_id: Option<&'a str>,
    /// Application kind (`"documents"` or `"container-metadata"`).
    pub app_kind: &'a str,
    /// Local record identifier.
    pub local_id: &'a str,
    /// Server document ID, if known.
    pub document_id: Option<&'a str>,
    /// Recovery document ID, if any.
    pub recovery_document_id: Option<&'a str>,
    /// Per-document `peer_salt`, if assigned.
    pub peer_salt: Option<&'a str>,
    /// Full 2,592-byte ML-DSA-87 public key when enrolled.
    pub device_signing_public_key: Option<&'a [u8]>,
}

/// Derives a record peer ID using HKDF-SHA256 bound to `device_signing_public_key`
/// whenever a full ML-DSA-87 key, a document scope ID, and a non-empty
/// `peer_salt` are available; otherwise derives from the runtime peer seed.
///
/// # Errors
/// Returns [`SyncError`] on HKDF or seed serialization failure.
#[inline(never)]
pub fn derive_peer_id_with_optional_key(
    input: &PeerIdDerivationInput<'_>,
) -> Result<u64, SyncError> {
    let salt = input.peer_salt.filter(|s| !s.is_empty());
    if let (Some(pk), Some(s), Some(doc_id)) = (
        input
            .device_signing_public_key
            .filter(|k| k.len() == ML_DSA87_PUBLIC_KEY_BYTES),
        salt,
        resolve_peer_claim_document_id(
            input.app_kind,
            input.local_id,
            input.document_id,
            input.recovery_document_id,
        ),
    ) {
        return derive_signed_record_peer_id(pk, &doc_id, s);
    }
    if let Some(seed) = input.runtime_seed.filter(|s| !s.is_empty()) {
        return super::record_writer::derive_record_peer_id(
            seed,
            input.user_id,
            input.local_id,
            salt,
        );
    }
    match salt {
        Some(s) => super::record_writer::derive_salted_peer_id(
            input.base_peer_id,
            input.user_id.unwrap_or(""),
            input.local_id,
            s,
        ),
        None => Ok(input.base_peer_id),
    }
}

/// Parameters for embedding a fresh `PeerClaim` onto a rebased Loro fork.
pub struct RebasePeerClaim<'a> {
    /// Document scope ID bound into `PeerClaim.documentId`.
    pub document_id: &'a str,
    /// Fresh per-document `peer_salt` sampled for `new_peer`.
    pub peer_salt: &'a str,
    /// Authoring device's signing credentials.
    pub signer: &'a PeerClaimSigner,
    /// Author-signed ISO-8601 timestamp.
    pub signed_at: &'a str,
    /// 32-byte CSPRNG signing hedge sampled by the caller.
    pub hedge: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for RebasePeerClaim<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RebasePeerClaim")
            .field("document_id", &self.document_id)
            .field("peer_salt", &self.peer_salt)
            .field("signer", &self.signer)
            .field("signed_at", &self.signed_at)
            .field("hedge", &"[REDACTED]")
            .finish()
    }
}

/// Ensures `doc`'s root `metadata` map contains a signed [`SignedDocumentPeerClaim`]
/// for `peer_id` before committing edits under `peer_id`.
///
/// # Errors
/// Returns [`SyncError`] on RNG, signing, or Loro map insertion failure.
#[inline(never)]
pub fn ensure_peer_claim_in_doc<R: RngPort + ?Sized>(
    doc: &LoroDoc,
    rng: &mut R,
    peer_id: u64,
    document_id: &str,
    peer_salt: &str,
    signer: &PeerClaimSigner,
    signed_at: &str,
) -> Result<bool, SyncError> {
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    ensure_peer_claim_in_doc_with_hedge(
        doc,
        peer_id,
        document_id,
        peer_salt,
        signer,
        signed_at,
        &hedge,
    )
}

/// Embeds a signed `PeerClaim` for `peer_id` on `doc` when the current sync
/// step author holds ML-DSA-87 signing credentials and `peer_salt` is present.
///
/// # Errors
/// Returns [`SyncError`] on RNG, signing, or Loro map insertion failure.
#[inline(never)]
pub(in crate::sync) fn ensure_step_peer_claim<P: crate::sync::steps::step_http::StepPorts>(
    deps: &mut crate::sync::steps::step_http::StepRuntimeDeps<'_, P>,
    doc: &LoroDoc,
    peer_id: u64,
    document_id: &str,
    peer_salt: Option<&str>,
) -> Result<(), SyncError> {
    if let (Some(salt), Some(signer)) = (
        peer_salt.filter(|s| !s.is_empty()),
        PeerClaimSigner::from_mutation_author(deps.exec.author()),
    ) {
        let _ = ensure_peer_claim_in_doc(
            doc,
            deps.rng,
            peer_id,
            document_id,
            salt,
            &signer,
            deps.env.now_iso,
        )?;
    }
    Ok(())
}

#[inline(never)]
pub(crate) fn ensure_peer_claim_in_doc_with_hedge(
    doc: &LoroDoc,
    peer_id: u64,
    document_id: &str,
    peer_salt: &str,
    signer: &PeerClaimSigner,
    signed_at: &str,
    hedge: &[u8; 32],
) -> Result<bool, SyncError> {
    if document_id.is_empty() || peer_salt.is_empty() || signed_at.is_empty() {
        return Ok(false);
    }
    let expected = derive_signed_record_peer_id(&signer.public_key, document_id, peer_salt)?;
    if expected != peer_id {
        return Ok(false);
    }
    let key = peer_claim_metadata_key(peer_id);
    let peer_str = peer_id.to_string();
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    if let Some(ValueOrContainer::Value(LoroValue::String(existing))) = meta.get(&key)
        && let Ok(parsed) = parse_signed_document_peer_claim(&existing)
        && parsed.payload.document_id == document_id
        && parsed.payload.peer_id == peer_str
        && parsed.payload.author_key_fingerprint == signer.key_fingerprint
    {
        return Ok(false);
    }
    let payload = DocumentPeerClaimPayload {
        author_device_id: signer.device_id.clone(),
        author_key_fingerprint: signer.key_fingerprint.clone(),
        author_user_id: signer.user_id.clone(),
        document_id: document_id.to_owned(),
        peer_id: peer_str,
        peer_salt: peer_salt.to_owned(),
        signed_at: signed_at.to_owned(),
        version: DOCUMENT_PEER_CLAIM_VERSION,
    };
    let claim = sign_document_peer_claim(
        payload,
        &signer.public_key,
        &signer.secret_key,
        hedge,
        false,
    )
    .map_err(|err| SyncError::Crypto(err.to_string()))?;
    let json = encode_signed_document_peer_claim(&claim)
        .map_err(|err| SyncError::Crypto(err.to_string()))?;
    meta.insert(&key, json.as_str())
        .map_err(crate::crdt::EngineCrdtError::from)?;
    Ok(true)
}
