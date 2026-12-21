//! Base64 version-vector encoding, decoding, comparison, range export, and
//! per-peer counter span helpers over [`loro::VersionVector`].

use loro::{ExportMode, IdSpan, LoroDoc, PeerID, VersionVector};
use tearleads_core::canonical::{StringMap, sort_stable};

use super::{EngineCrdtError, decode_base64, encode_base64};

/// A contiguous per-peer counter span `(start_counter..end_counter]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionVectorSpan {
    /// Decimal peer identifier.
    pub peer_id: String,
    /// Inclusive start counter.
    pub start_counter: i32,
    /// Exclusive end counter.
    pub end_counter: i32,
}

/// Encodes a [`VersionVector`] to base64 matching `encodeEncodedVersionVector`.
#[must_use]
pub fn encode_encoded_version_vector(vv: &VersionVector) -> String {
    encode_base64(&vv.encode())
}

/// Encodes `doc.oplog_vv()` to base64 matching `encodeVersionVector`.
#[must_use]
pub fn encode_version_vector(doc: &LoroDoc) -> String {
    encode_encoded_version_vector(&doc.oplog_vv())
}

/// Encodes the empty [`VersionVector`] to base64 matching `emptyVersionVector`.
#[must_use]
pub fn empty_version_vector() -> String {
    encode_encoded_version_vector(&VersionVector::new())
}

/// Decodes an optional base64 [`VersionVector`] (`None` or `""` decodes to empty).
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] on invalid base64 or wire bytes.
pub fn decode_version_vector(encoded: Option<&str>) -> Result<VersionVector, EngineCrdtError> {
    let Some(text) = encoded.filter(|s| !s.is_empty()) else {
        return Ok(VersionVector::new());
    };
    let bytes = decode_base64(text)?;
    VersionVector::decode(&bytes)
        .map_err(|err| EngineCrdtError::InvalidVersionVector(err.to_string()))
}

/// Returns `true` when `left` and `right` represent the exact same peer counters.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if either input fails to decode.
pub fn version_vectors_equal(
    left: Option<&str>,
    right: Option<&str>,
) -> Result<bool, EngineCrdtError> {
    Ok(decode_version_vector(left)? == decode_version_vector(right)?)
}

/// Returns `true` when `encoded_vv` covers every `(peer, counter)` in `required_vv`.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if either input fails to decode.
pub fn satisfies_version_vector(
    encoded_vv: Option<&str>,
    required_vv: &str,
) -> Result<bool, EngineCrdtError> {
    let vv = decode_version_vector(encoded_vv)?;
    let req = decode_version_vector(Some(required_vv))?;
    Ok(vv.includes_vv(&req))
}

/// Computes the element-wise maximum (join) across all version vectors in `encoded_vvs`.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if any vector is malformed or
/// contains a negative counter.
pub fn merge_version_vectors(encoded_vvs: &[&str]) -> Result<String, EngineCrdtError> {
    let mut merged = VersionVector::new();
    for encoded in encoded_vvs {
        let vv = decode_version_vector(Some(encoded))?;
        for (&peer, &counter) in vv.iter() {
            if counter < 0 {
                return Err(EngineCrdtError::InvalidVersionVector(format!(
                    "negative version vector counter {counter} for peer {peer}"
                )));
            }
        }
        merged.merge(&vv);
    }
    Ok(encode_encoded_version_vector(&merged))
}

/// Keeps each peer's smallest non-negative counter across `encoded_vvs`
/// (matching `packages/loro/src/versionRange.ts::minimumVersionVectors`).
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if any vector is malformed.
pub fn minimum_version_vectors(encoded_vvs: &[&str]) -> Result<String, EngineCrdtError> {
    if encoded_vvs.is_empty() {
        return Ok(encode_encoded_version_vector(&VersionVector::new()));
    }
    let mut decoded = Vec::with_capacity(encoded_vvs.len());
    let mut all_peers = Vec::new();
    for encoded in encoded_vvs {
        let vv = decode_version_vector(Some(encoded))?;
        for (&peer, &counter) in vv.iter() {
            if counter < 0 {
                return Err(EngineCrdtError::InvalidVersionVector(format!(
                    "negative version vector counter {counter} for peer {peer}"
                )));
            }
            all_peers.push(peer);
        }
        decoded.push(vv);
    }
    sort_stable(&mut all_peers);
    all_peers.dedup();
    let mut out = VersionVector::new();
    for peer in all_peers {
        let min_counter = decoded
            .iter()
            .map(|vv| vv.get(&peer).copied().unwrap_or(0))
            .min()
            .unwrap_or(0);
        if min_counter > 0 {
            out.insert(peer, min_counter);
        }
    }
    Ok(encode_encoded_version_vector(&out))
}

/// Exports the operations of `doc` in `[partial_start_vv, partial_end_vv)`,
/// returning `Ok(None)` when `doc` does not cover `partial_end_vv` or the range
/// is empty/inverted (matching `packages/loro/src/versionRange.ts`).
///
/// # Errors
/// Returns [`EngineCrdtError`] on invalid version vectors or Loro export failure.
pub fn export_updates_in_range(
    doc: &LoroDoc,
    partial_start_vv: &str,
    partial_end_vv: &str,
) -> Result<Option<Vec<u8>>, EngineCrdtError> {
    let doc_vv = encode_version_vector(doc);
    if !satisfies_version_vector(Some(&doc_vv), partial_end_vv)? {
        return Ok(None);
    }
    let start = decode_version_vector(Some(partial_start_vv))?;
    let end = decode_version_vector(Some(partial_end_vv))?;
    for (&peer, &s) in start.iter() {
        let e = end.get(&peer).copied().unwrap_or(0);
        if s < 0 || e < 0 || s > e {
            return Ok(None);
        }
    }
    let mut spans = Vec::new();
    for (&peer, &e) in end.iter() {
        let s = start.get(&peer).copied().unwrap_or(0);
        if e < 0 || s > e {
            return Ok(None);
        }
        if e > s {
            spans.push(IdSpan::new(peer, s, e));
        }
    }
    if spans.is_empty() {
        return Ok(None);
    }
    let bytes = doc
        .export(ExportMode::updates_in_range(&spans))
        .map_err(|err| EngineCrdtError::Loro(err.to_string()))?;
    Ok(Some(bytes))
}

/// Encodes per-peer counters into the canonical base64 version-vector wire format.
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if any peer ID is non-numeric or
/// counter is negative.
pub fn encode_version_vector_counters(
    counters: &StringMap<i32>,
) -> Result<String, EngineCrdtError> {
    let mut vv = VersionVector::new();
    for (peer_str, &counter) in counters {
        if peer_str.is_empty() || !peer_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(EngineCrdtError::InvalidVersionVector(format!(
                "version vector peer id must be numeric: {peer_str}"
            )));
        }
        if counter < 0 {
            return Err(EngineCrdtError::InvalidVersionVector(format!(
                "version vector counter must be non-negative: {counter}"
            )));
        }
        let peer: PeerID = peer_str.parse().map_err(|_| {
            EngineCrdtError::InvalidVersionVector(format!("peer id out of u64 range: {peer_str}"))
        })?;
        if counter > 0 {
            vv.insert(peer, counter);
        }
    }
    Ok(encode_encoded_version_vector(&vv))
}

/// Lists non-empty per-peer counter spans between `partial_start_vv` and `partial_end_vv`.
///
/// Spans are sorted lexicographically by decimal `peer_id` string to match
/// `packages/loro/src/document.ts` (`left.peerId.localeCompare(right.peerId)`).
///
/// # Errors
/// Returns [`EngineCrdtError::InvalidVersionVector`] if decoding fails or `end < start`.
pub fn list_version_vector_spans(
    partial_start_vv: &str,
    partial_end_vv: &str,
) -> Result<Vec<VersionVectorSpan>, EngineCrdtError> {
    let start = decode_version_vector(Some(partial_start_vv))?;
    let end = decode_version_vector(Some(partial_end_vv))?;
    for (&peer, &start_counter) in start.iter() {
        let end_counter = end.get(&peer).copied().unwrap_or(0);
        if start_counter < 0 || end_counter < 0 || start_counter > end_counter {
            return Err(EngineCrdtError::InvalidVersionVector(
                "version vector end must cover start".to_owned(),
            ));
        }
    }
    let mut spans = Vec::new();
    for (&peer, &end_counter) in end.iter() {
        let start_counter = start.get(&peer).copied().unwrap_or(0);
        if end_counter < 0 {
            return Err(EngineCrdtError::InvalidVersionVector(
                "version vector counter outside supported range".to_owned(),
            ));
        }
        if end_counter > start_counter {
            spans.push(VersionVectorSpan {
                peer_id: peer.to_string(),
                start_counter,
                end_counter,
            });
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut spans, |a, b| a.peer_id.cmp(&b.peer_id));
    Ok(spans)
}
