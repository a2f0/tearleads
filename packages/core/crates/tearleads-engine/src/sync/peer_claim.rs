//! Cryptographic peer-key binding (`PeerClaim`) emission, tamper-resistant
//! oplog extraction, verification against `WriterKeyMap` / `TrustedUserChainHistory`,
//! HKDF record peer derivation, and own-device label caching (`#4643` Phase 2b).

use loro::{
    ContainerID, ContainerType, JsonMapOp, JsonOpContent, LoroDoc, LoroValue, ValueOrContainer,
    VersionVector,
};
use tearleads_client::ports::RngPort;
use tearleads_client::repos::document_attribution::{AttributionAuthorityKind, VerifiedPeerAuthor};
use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, SignedDocumentPeerClaim,
    classify_peer_claim_authority, derive_peer_claim_peer_id, encode_signed_document_peer_claim,
    is_peer_claim_metadata_key, parse_signed_document_peer_claim, peer_claim_metadata_key,
    sign_document_peer_claim, verify_document_peer_claim,
};
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES};
use zeroize::Zeroizing;

use crate::auth::enrolled_signer::EnrolledSigner;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;

pub use super::own_device_labels::{cache_own_device_labels_from_entries, format_own_device_label};

use super::document_sync_wire::WriterKeyIdentity;
use super::mutations::ContainerMutationAuthor;
use super::{SyncError, WriterKeyMap, hex_lower};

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

/// Derives a record peer ID using HKDF-SHA256 bound to `device_signing_public_key`
/// whenever a full ML-DSA-87 key, a document scope ID, and a non-empty
/// `peer_salt` are available; otherwise falls back to legacy seed derivation.
///
/// # Errors
/// Returns [`SyncError`] on HKDF or seed serialization failure.
#[allow(clippy::too_many_arguments)]
pub fn derive_peer_id_with_optional_key(
    runtime_seed: Option<&str>,
    base_peer_id: u64,
    user_id: Option<&str>,
    app_kind: &str,
    local_id: &str,
    document_id: Option<&str>,
    recovery_document_id: Option<&str>,
    peer_salt: Option<&str>,
    device_signing_public_key: Option<&[u8]>,
) -> Result<u64, SyncError> {
    let salt = peer_salt.filter(|s| !s.is_empty());
    if let (Some(pk), Some(s), Some(doc_id)) = (
        device_signing_public_key.filter(|k| k.len() == ML_DSA87_PUBLIC_KEY_BYTES),
        salt,
        resolve_peer_claim_document_id(app_kind, local_id, document_id, recovery_document_id),
    ) {
        return derive_signed_record_peer_id(pk, &doc_id, s);
    }
    if let Some(seed) = runtime_seed.filter(|s| !s.is_empty()) {
        return super::record_writer::derive_record_peer_id(seed, user_id, local_id, salt);
    }
    match salt {
        Some(s) => super::record_writer::derive_salted_peer_id(
            base_peer_id,
            user_id.unwrap_or(""),
            local_id,
            s,
        ),
        None => Ok(base_peer_id),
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

fn lookup_signer_key<'a>(
    writer_public_keys: &'a WriterKeyMap,
    user_id: &str,
    device_id: &str,
    fingerprint: &str,
) -> Option<&'a Vec<u8>> {
    let key_id = WriterKeyIdentity::new(user_id, device_id, fingerprint);
    writer_public_keys
        .get(&key_id)
        .or_else(|| match parse_artifact_signer(device_id) {
            ArtifactSigner::Root => {
                writer_public_keys.get(&WriterKeyIdentity::new(user_id, "root", fingerprint))
            }
            ArtifactSigner::Device { .. } => None,
        })
}

/// Extracts candidate [`SignedDocumentPeerClaim`] entries for `peer_ids` from
/// `doc`. Reads root `metadata["peerClaim:<peerId>"]` first, then falls back
/// to scanning `doc`'s oplog for each missing peer's own `MapSet` op so a
/// collaborator overwriting or deleting the LWW map key cannot hide a peer's
/// original signed claim.
#[inline(never)]
pub(crate) fn extract_raw_peer_claims_from_doc(
    doc: &LoroDoc,
    peer_ids: &[&str],
) -> StringMap<SignedDocumentPeerClaim> {
    let mut found = StringMap::new();
    let mut missing_peers: StringMap<String> = StringMap::new();
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    for &peer_str in peer_ids {
        if peer_str.is_empty() || found.contains_key(peer_str) {
            continue;
        }
        let key = format!("peerClaim:{peer_str}");
        if let Some(ValueOrContainer::Value(LoroValue::String(raw))) = meta.get(&key)
            && let Ok(parsed) = parse_signed_document_peer_claim(&raw)
            && parsed.payload.peer_id == peer_str
        {
            let _ = found.insert(peer_str.to_owned(), parsed);
        } else {
            let _ = missing_peers.insert(peer_str.to_owned(), key);
        }
    }
    if missing_peers.is_empty() {
        return found;
    }
    let Ok(schema) =
        doc.export_json_updates_without_peer_compression(&VersionVector::new(), &doc.state_vv())
    else {
        return found;
    };
    for change in &schema.changes {
        let change_peer = change.id.peer.to_string();
        let Some(expected_key) = missing_peers.get(&change_peer) else {
            continue;
        };
        if found.contains_key(&change_peer) {
            continue;
        }
        for op in &change.ops {
            if !matches!(
                &op.container,
                ContainerID::Root {
                    name,
                    container_type: ContainerType::Map,
                } if name.as_str() == DOCUMENT_METADATA_MAP_KEY
            ) {
                continue;
            }
            if let JsonOpContent::Map(JsonMapOp::Insert { key, value }) = &op.content
                && key == expected_key
                && let LoroValue::String(raw) = value
                && let Ok(parsed) = parse_signed_document_peer_claim(raw)
                && parsed.payload.peer_id == change_peer
            {
                let _ = found.insert(change_peer.clone(), parsed);
                break;
            }
        }
    }
    found
}

/// Returns deduplicated `authorUserId`s named by well-formed `PeerClaim`s in
/// `doc` for `document_id` whose verifying key is not yet in `writer_public_keys`.
#[inline(never)]
pub(crate) fn collect_missing_peer_claim_authors(
    doc: &LoroDoc,
    document_id: &str,
    peer_ids: &[&str],
    writer_public_keys: &WriterKeyMap,
) -> Vec<String> {
    let raw = extract_raw_peer_claims_from_doc(doc, peer_ids);
    let mut missing = StringSet::new();
    for (peer_id, claim) in &raw {
        if claim.payload.document_id != document_id || claim.payload.peer_id != *peer_id {
            continue;
        }
        if lookup_signer_key(
            writer_public_keys,
            &claim.payload.author_user_id,
            &claim.payload.author_device_id,
            &claim.payload.author_key_fingerprint,
        )
        .is_none()
        {
            missing.insert(claim.payload.author_user_id.clone());
        }
    }
    missing.into_iter().collect()
}

/// Cryptographically verifies all `PeerClaim`s in `doc` for `peer_ids` against
/// `document_id` and `writer_public_keys` (which already enforces historical
/// `UserDeviceState` revocation windows).
#[inline(never)]
pub(crate) fn resolve_verified_peer_claims_in_doc(
    doc: &LoroDoc,
    document_id: &str,
    peer_ids: &[&str],
    writer_public_keys: &WriterKeyMap,
) -> StringMap<SignedDocumentPeerClaim> {
    if document_id.is_empty() || peer_ids.is_empty() {
        return StringMap::new();
    }
    let raw = extract_raw_peer_claims_from_doc(doc, peer_ids);
    let mut verified = StringMap::new();
    for (peer_id, claim) in raw {
        let Some(pk) = lookup_signer_key(
            writer_public_keys,
            &claim.payload.author_user_id,
            &claim.payload.author_device_id,
            &claim.payload.author_key_fingerprint,
        ) else {
            continue;
        };
        if verify_document_peer_claim(&claim, document_id, &peer_id, pk).is_ok() {
            let _ = verified.insert(peer_id, claim);
        }
    }
    verified
}

/// Resolves verified `PeerClaim`s for every peer currently in `doc`'s oplog.
#[inline(never)]
pub(crate) fn resolve_all_verified_peer_claims_in_doc(
    doc: &LoroDoc,
    document_id: &str,
    writer_public_keys: &WriterKeyMap,
) -> StringMap<SignedDocumentPeerClaim> {
    let peers: Vec<String> = doc.oplog_vv().keys().map(ToString::to_string).collect();
    let peer_refs: Vec<&str> = peers.iter().map(String::as_str).collect();
    resolve_verified_peer_claims_in_doc(doc, document_id, &peer_refs, writer_public_keys)
}

/// Collects uncached `PeerClaim` author user IDs across all peers in `doc`'s oplog.
#[inline(never)]
pub(crate) fn collect_all_missing_peer_claim_authors(
    doc: &LoroDoc,
    document_id: &str,
    writer_public_keys: &WriterKeyMap,
) -> Vec<String> {
    let peers: Vec<String> = doc.oplog_vv().keys().map(ToString::to_string).collect();
    let peer_refs: Vec<&str> = peers.iter().map(String::as_str).collect();
    collect_missing_peer_claim_authors(doc, document_id, &peer_refs, writer_public_keys)
}

/// Classifies a verified [`SignedDocumentPeerClaim`] relative to a verified
/// `WriteHeader` uploader (`"authored"` when same device/user/key, `"relayed"` otherwise).
#[must_use]
pub(crate) fn verified_peer_author_for_claim(
    claim: &SignedDocumentPeerClaim,
    writer_user_id: &str,
    writer_device_id: &str,
    writer_key_fingerprint: &str,
) -> VerifiedPeerAuthor {
    let is_authored = classify_peer_claim_authority(
        claim,
        writer_user_id,
        writer_device_id,
        writer_key_fingerprint,
    );
    VerifiedPeerAuthor {
        author_user_id: claim.payload.author_user_id.clone(),
        author_device_id: claim.payload.author_device_id.clone(),
        author_key_fingerprint: claim.payload.author_key_fingerprint.clone(),
        authority_kind: if is_authored {
            AttributionAuthorityKind::Authored
        } else {
            AttributionAuthorityKind::Relayed
        },
    }
}

/// Strips `metadata["peerClaim:*"]` entries from a `LoroValue` tree so
/// `peer_rebase.rs` can verify content equality ignoring per-peer claims.
#[inline(never)]
pub(crate) fn strip_peer_claims_from_deep_value(value: &mut LoroValue) {
    let LoroValue::Map(root_map) = value else {
        return;
    };
    let root = root_map.make_mut();
    let Some(LoroValue::Map(meta_map)) = root.get_mut(DOCUMENT_METADATA_MAP_KEY) else {
        return;
    };
    let meta = meta_map.make_mut();
    meta.retain(|k, _| !is_peer_claim_metadata_key(k));
}
