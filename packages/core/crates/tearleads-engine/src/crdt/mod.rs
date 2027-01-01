//! Native and `wasm32` Loro CRDT runtime matching `@tearleads/loro` semantics:
//! deterministic peer ID derivation, change timestamp recording, full-history
//! snapshot guards, version-vector arithmetic, and typed import refusal errors.

mod attachments_rows;
mod carry_edits;
/// Structured Tearleads document shape (`text`, `metadata`, `fields`, `content`
/// attachments, and `rows` list) over [`loro::LoroDoc`].
pub mod document_shape;
mod version_vectors;

pub(crate) use self::carry_edits::carry_edits;
pub use self::version_vectors::{
    VersionVectorSpan, decode_version_vector, empty_version_vector, encode_encoded_version_vector,
    encode_version_vector, encode_version_vector_counters, export_updates_in_range,
    list_version_vector_spans, merge_version_vectors, minimum_version_vectors,
    satisfies_version_vector, version_vectors_equal,
};

use loro::{EncodedBlobMode, ExportMode, LoroDoc, LoroError, PeerID, VersionVector};
use sha2::{Digest, Sha256};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use thiserror::Error;
use zeroize::Zeroize;

/// Change merge interval in seconds matching `packages/loro/src/changeTimestamps.ts`.
pub const DOCUMENT_CHANGE_MERGE_INTERVAL_SECONDS: i64 = 1;

/// Which kind of import failed when reporting unresolved pending dependencies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportKind {
    /// Full-history snapshot import.
    Snapshot,
    /// Incremental update batch import.
    Updates,
}

/// Supported current Loro import blob modes (outdated encodings are refused).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportBlobMode {
    /// Full-history snapshot.
    Snapshot,
    /// Shallow (GC'd) snapshot.
    ShallowSnapshot,
    /// Incremental updates blob.
    Update,
}

/// Decoded metadata for a Loro binary snapshot or update blob.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedImportBlobMeta {
    /// Blob encoding mode.
    pub mode: ImportBlobMode,
    /// Base64 partial start version vector.
    pub partial_start_version_vector: String,
    /// Base64 partial end version vector.
    pub partial_end_version_vector: String,
    /// Base64 dependency version vector derived from `start_frontiers`.
    pub dependency_version_vector: String,
}

impl DecodedImportBlobMeta {
    /// Whether the blob starts, ends and depends where the given version vectors say. A
    /// version vector that cannot be read matches nothing.
    pub(crate) fn has_bounds(&self, start: &str, end: &str, dependency: &str) -> bool {
        [
            (&self.partial_start_version_vector, start),
            (&self.partial_end_version_vector, end),
            (&self.dependency_version_vector, dependency),
        ]
        .into_iter()
        .all(|(own, named)| version_vectors_equal(Some(own), Some(named)).unwrap_or(false))
    }
}

/// Boxed payload for [`EngineCrdtError::ReusedOperationId`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("Loro import reuses operation id {counter}@{peer_id} with other content")]
pub struct ReusedOperationIdError {
    /// Peer identifier that reused the operation ID.
    pub peer_id: PeerID,
    /// Reused counter value.
    pub counter: i32,
}

/// Errors returned by Tearleads' Loro CRDT runtime.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum EngineCrdtError {
    /// Loro refused an import because an operation ID was reused with different content.
    #[error(transparent)]
    ReusedOperationId(Box<ReusedOperationIdError>),
    /// Import left unresolved pending dependencies in the document.
    #[error("Loro {kind:?} import left unresolved pending dependencies")]
    UnresolvedDependencies {
        /// Whether this occurred during snapshot or updates import.
        kind: ImportKind,
    },
    /// Blob used an obsolete pre-v1 Loro encoding.
    #[error("Obsolete Loro encoding; reset the document before continuing")]
    ObsoleteEncoding,
    /// Exporting a full-history snapshot unexpectedly produced a shallow/partial blob.
    #[error("Document export lost full history; document was restored from an incomplete source")]
    LostFullHistory,
    /// Base64 payload was malformed or non-canonical.
    #[error("invalid base64 payload")]
    InvalidBase64,
    /// Base64 or binary version vector was malformed or out of range.
    #[error("invalid version vector: {0}")]
    InvalidVersionVector(String),
    /// Underlying Loro runtime error.
    #[error("Loro error: {0}")]
    Loro(String),
}

impl From<LoroError> for EngineCrdtError {
    fn from(err: LoroError) -> Self {
        match err {
            LoroError::UsedOpID { id } => {
                Self::ReusedOperationId(Box::new(ReusedOperationIdError {
                    peer_id: id.peer,
                    counter: id.counter,
                }))
            }
            other => Self::Loro(other.to_string()),
        }
    }
}

/// Encodes `bytes` as canonical padded RFC 4648 base64 via
/// `tearleads_core::keying::base64::encode_canonical_base64`.
#[must_use]
pub fn encode_base64(bytes: &[u8]) -> String {
    encode_canonical_base64(bytes)
}

/// Decodes standard padded RFC 4648 base64 via `tearleads_core::keying::base64`.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidBase64`] if `text` is not valid canonical base64.
pub fn decode_base64(text: &str) -> Result<Vec<u8>, EngineCrdtError> {
    decode_canonical_base64(text).ok_or(EngineCrdtError::InvalidBase64)
}

/// Derives a non-zero 64-bit Loro peer ID from the first 8 big-endian bytes of
/// `bytes` (mapping `0` to `1`), matching `peerIdFromBytes` in `packages/loro`.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if `bytes.len() < 8`.
pub fn peer_id_from_bytes(bytes: &[u8]) -> Result<PeerID, EngineCrdtError> {
    let slice = bytes.get(..8).ok_or_else(|| {
        EngineCrdtError::InvalidVersionVector(
            "peer seed digest must be at least 8 bytes".to_owned(),
        )
    })?;
    let mut arr = [0_u8; 8];
    arr.copy_from_slice(slice);
    let raw = u64::from_be_bytes(arr);
    Ok(if raw == 0 { 1 } else { raw })
}

/// Deterministically derives a non-zero 64-bit Loro peer ID from `seed` via
/// SHA-256, matching `derivePeerId` in `packages/loro`.
#[must_use]
pub fn derive_peer_id(seed: &[u8]) -> PeerID {
    let digest = Sha256::digest(seed);
    peer_id_from_bytes(digest.as_slice()).unwrap_or(1)
}

/// Applies Tearleads' change-timestamp recording settings to `doc`
/// (`record_timestamp = true`, `change_merge_interval = 1s`).
pub fn configure_change_timestamps(doc: &LoroDoc) {
    doc.set_record_timestamp(true);
    doc.set_change_merge_interval(DOCUMENT_CHANGE_MERGE_INTERVAL_SECONDS);
}

/// Creates a new [`LoroDoc`] with deterministic peer ID derived from `seed`
/// and change-timestamp recording enabled.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if setting the peer ID fails.
pub fn create_document(seed: &[u8]) -> Result<LoroDoc, EngineCrdtError> {
    create_document_with_peer_id(derive_peer_id(seed))
}

/// Creates a new [`LoroDoc`] with an explicit `peer_id` and change-timestamp
/// recording enabled.
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if setting the peer ID fails.
pub fn create_document_with_peer_id(peer_id: PeerID) -> Result<LoroDoc, EngineCrdtError> {
    let doc = LoroDoc::new();
    doc.set_peer_id(peer_id)?;
    configure_change_timestamps(&doc);
    Ok(doc)
}

/// Decodes and validates a Loro import blob's metadata with checksum verification,
/// refusing obsolete pre-v1 encodings.
///
/// # Errors
/// Returns [`EngineCrdtError::ObsoleteEncoding`] or [`EngineCrdtError::Loro`].
pub fn get_import_blob_metadata(blob: &[u8]) -> Result<DecodedImportBlobMeta, EngineCrdtError> {
    let meta = LoroDoc::decode_import_blob_meta(blob, true)?;
    let mode = match meta.mode {
        EncodedBlobMode::Snapshot => ImportBlobMode::Snapshot,
        EncodedBlobMode::ShallowSnapshot => ImportBlobMode::ShallowSnapshot,
        EncodedBlobMode::Updates => ImportBlobMode::Update,
        EncodedBlobMode::OutdatedSnapshot | EncodedBlobMode::OutdatedRle => {
            return Err(EngineCrdtError::ObsoleteEncoding);
        }
    };
    let mut deps = VersionVector::new();
    for id in meta.start_frontiers.iter() {
        let next = id.counter.saturating_add(1);
        let prev = deps.get(&id.peer).copied().unwrap_or(0);
        if next > prev {
            deps.insert(id.peer, next);
        }
    }
    Ok(DecodedImportBlobMeta {
        mode,
        partial_start_version_vector: encode_encoded_version_vector(&meta.partial_start_vv),
        partial_end_version_vector: encode_encoded_version_vector(&meta.partial_end_vv),
        dependency_version_vector: encode_encoded_version_vector(&deps),
    })
}

/// Exports all updates from `doc` (`ExportMode::all_updates()`).
///
/// # Errors
/// Returns [`EngineCrdtError::Loro`] if export fails.
pub fn export_all_updates(doc: &LoroDoc) -> Result<Vec<u8>, EngineCrdtError> {
    doc.export(ExportMode::all_updates())
        .map_err(|err| EngineCrdtError::Loro(err.to_string()))
}

/// Exports incremental updates from `doc` since `encoded_vv` (or all updates when
/// `None` / empty).
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] or [`EngineCrdtError::Loro`].
pub fn export_updates_since(
    doc: &LoroDoc,
    encoded_vv: Option<&str>,
) -> Result<Vec<u8>, EngineCrdtError> {
    let Some(text) = encoded_vv.filter(|s| !s.is_empty()) else {
        return export_all_updates(doc);
    };
    let vv = decode_version_vector(Some(text))?;
    doc.export(ExportMode::updates(&vv))
        .map_err(|err| EngineCrdtError::Loro(err.to_string()))
}

/// Exports a full-history mergeable snapshot, failing loudly if the exported
/// blob lost full history (`partial_start_vv` non-empty or mode != `Snapshot`).
///
/// # Errors
/// Returns [`EngineCrdtError::LostFullHistory`] or [`EngineCrdtError::Loro`].
pub fn export_full_history_snapshot(doc: &LoroDoc) -> Result<Vec<u8>, EngineCrdtError> {
    let snapshot = doc
        .export(ExportMode::Snapshot)
        .map_err(|err| EngineCrdtError::Loro(err.to_string()))?;
    let meta = get_import_blob_metadata(&snapshot)?;
    if meta.mode != ImportBlobMode::Snapshot
        || !version_vectors_equal(
            Some(&meta.partial_start_version_vector),
            Some(&empty_version_vector()),
        )?
    {
        return Err(EngineCrdtError::LostFullHistory);
    }
    Ok(snapshot)
}

/// Imports a single Loro blob via `doc.import()` (never `import_batch`),
/// validating metadata to reject obsolete pre-v1 encodings and failing on
/// reused op IDs or unresolved pending dependencies.
///
/// Like TypeScript `importSnapshot`, this accepts any current non-obsolete
/// Loro encoding mode (snapshot, shallow snapshot, or updates); full-history
/// preservation is enforced on export by [`export_full_history_snapshot`].
///
/// # Errors
/// Returns [`EngineCrdtError::ObsoleteEncoding`], [`EngineCrdtError::ReusedOperationId`],
/// [`EngineCrdtError::UnresolvedDependencies`], or [`EngineCrdtError::Loro`].
pub fn import_snapshot(doc: &LoroDoc, snapshot: &[u8]) -> Result<(), EngineCrdtError> {
    let _ = get_import_blob_metadata(snapshot)?;
    let status = doc.import(snapshot)?;
    if status.pending.as_ref().is_some_and(|p| !p.is_empty()) {
        return Err(EngineCrdtError::UnresolvedDependencies {
            kind: ImportKind::Snapshot,
        });
    }
    Ok(())
}

/// Imports a batch of incremental update blobs, validating every blob's metadata
/// before mutating `doc` and verifying final `oplog_vv` covers every update's
/// `partial_end_version_vector` when intermediate pending status is reported.
///
/// # Errors
/// Returns [`EngineCrdtError::ObsoleteEncoding`], [`EngineCrdtError::ReusedOperationId`],
/// [`EngineCrdtError::UnresolvedDependencies`], or [`EngineCrdtError::Loro`].
pub fn import_updates<T: AsRef<[u8]>>(doc: &LoroDoc, updates: &[T]) -> Result<(), EngineCrdtError> {
    let mut decoded = Vec::with_capacity(updates.len());
    for update in updates {
        let update = update.as_ref();
        decoded.push((update, get_import_blob_metadata(update)?));
    }
    import_decoded_updates(doc, &decoded)
}

/// [`import_updates`] for a caller in this crate that has already decoded
/// each blob's metadata: every update comes with the metadata
/// [`get_import_blob_metadata`] returned for it, and that decoding is the
/// validation that precedes any change to `doc`.
///
/// # Errors
/// Returns [`EngineCrdtError::ReusedOperationId`],
/// [`EngineCrdtError::UnresolvedDependencies`], or [`EngineCrdtError::Loro`].
pub(crate) fn import_decoded_updates<T: AsRef<[u8]>>(
    doc: &LoroDoc,
    updates: &[(T, DecodedImportBlobMeta)],
) -> Result<(), EngineCrdtError> {
    if updates.is_empty() {
        return Ok(());
    }
    let mut raw: Vec<Vec<u8>> = updates.iter().map(|(u, _)| u.as_ref().to_vec()).collect();
    let import_res = doc.import_batch(&raw);
    for buf in &mut raw {
        buf.zeroize();
    }
    let status = import_res?;
    if status.pending.as_ref().is_some_and(|p| !p.is_empty()) {
        let doc_vv = encode_version_vector(doc);
        for (_, meta) in updates {
            if !satisfies_version_vector(Some(&doc_vv), &meta.partial_end_version_vector)? {
                return Err(EngineCrdtError::UnresolvedDependencies {
                    kind: ImportKind::Updates,
                });
            }
        }
    }
    Ok(())
}

/// Imports a single borrowed incremental update slice without allocating an
/// intermediate heap copy (preserving caller `Zeroizing` ownership).
///
/// # Errors
/// Returns [`EngineCrdtError::ObsoleteEncoding`], [`EngineCrdtError::ReusedOperationId`],
/// [`EngineCrdtError::UnresolvedDependencies`], or [`EngineCrdtError::Loro`].
pub fn import_update_slice(doc: &LoroDoc, update: &[u8]) -> Result<(), EngineCrdtError> {
    let meta = get_import_blob_metadata(update)?;
    let status = doc.import(update)?;
    if status.pending.as_ref().is_some_and(|p| !p.is_empty()) {
        let doc_vv = encode_version_vector(doc);
        if !satisfies_version_vector(Some(&doc_vv), &meta.partial_end_version_vector)? {
            return Err(EngineCrdtError::UnresolvedDependencies {
                kind: ImportKind::Updates,
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod crdt_interop_tests;
