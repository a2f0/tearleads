//! Tamper-resistant `PeerClaim` extraction, scoped Loro oplog fallback,
//! verification against `WriterKeyMap`, and authority classification.

use loro::{
    ContainerID, ContainerType, JsonMapOp, JsonOpContent, LoroDoc, LoroValue, ValueOrContainer,
};
use tearleads_client::repos::document_attribution::{AttributionAuthorityKind, VerifiedPeerAuthor};
use tearleads_core::canonical::{ArtifactSigner, StringMap, StringSet, parse_artifact_signer};
use tearleads_core::keying::document::peer_claim::{
    SignedDocumentPeerClaim, classify_peer_claim_authority, parse_signed_document_peer_claim,
    verify_document_peer_claim,
};

use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;

use super::super::WriterKeyMap;
use super::super::document_sync_wire::WriterKeyIdentity;

fn claim_key(peer_str: &str) -> String {
    let mut key = String::with_capacity(10 + peer_str.len());
    key.push_str("peerClaim:");
    key.push_str(peer_str);
    key
}

fn read_lww_peer_claim(
    meta: &loro::LoroMap,
    key: &str,
    peer_str: &str,
) -> Option<SignedDocumentPeerClaim> {
    let ValueOrContainer::Value(LoroValue::String(raw)) = meta.get(key)? else {
        return None;
    };
    let parsed = parse_signed_document_peer_claim(&raw).ok()?;
    (parsed.payload.peer_id == peer_str).then_some(parsed)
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

fn verify_claim_with_keys(
    claim: &SignedDocumentPeerClaim,
    document_id: &str,
    peer_id: &str,
    writer_public_keys: &WriterKeyMap,
) -> bool {
    let Some(pk) = lookup_signer_key(
        writer_public_keys,
        &claim.payload.author_user_id,
        &claim.payload.author_device_id,
        &claim.payload.author_key_fingerprint,
    ) else {
        return false;
    };
    verify_document_peer_claim(claim, document_id, peer_id, pk).is_ok()
}

/// Scans ONLY `fallback_peers`' own `metadata["peerClaim:<peer>"]` `MapSet`
/// ops in `doc`'s oplog, avoiding a full-document JSON export for unaffected peers.
#[inline(never)]
fn for_each_peer_claim_op_in_oplog(
    doc: &LoroDoc,
    fallback_peers: &StringMap<String>,
    visit: &mut dyn FnMut(&str, SignedDocumentPeerClaim),
) {
    let end_vv = doc.oplog_vv();
    let mut start_vv = end_vv.clone();
    let mut any_present = false;
    for peer_str in fallback_peers.keys() {
        if let Ok(peer_id) = peer_str.parse::<u64>()
            && start_vv.remove(&peer_id).is_some()
        {
            any_present = true;
        }
    }
    if !any_present {
        return;
    }
    let Ok(schema) = doc.export_json_updates_without_peer_compression(&start_vv, &end_vv) else {
        return;
    };
    for change in &schema.changes {
        let change_peer = change.id.peer.to_string();
        let Some(expected_key) = fallback_peers.get(&change_peer) else {
            continue;
        };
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
                visit(&change_peer, parsed);
            }
        }
    }
}

/// Collects deduplicated peer IDs touched by any `(partial_start_vv, partial_end_vv)`
/// update span so `PeerClaim` checks never scan unrelated legacy peers.
#[inline(never)]
pub(crate) fn collect_peer_ids_from_vv_ranges(
    ranges: &mut dyn Iterator<Item = (&str, &str)>,
) -> Vec<String> {
    let mut peers = StringSet::new();
    for (start_vv, end_vv) in ranges {
        if let Ok(spans) = crate::crdt::list_version_vector_spans(start_vv, end_vv) {
            for span in spans {
                if span.start_counter >= 0 && span.start_counter < span.end_counter {
                    peers.insert(span.peer_id);
                }
            }
        }
    }
    peers.into_iter().collect()
}

/// Returns deduplicated `authorUserId`s named by `PeerClaim`s in `doc` for
/// `document_id` whose verifying key is not yet in `writer_public_keys`.
///
/// Falls back to scanning a peer's own oplog ops whenever the LWW metadata
/// entry is missing, unparseable, fails verification, or names an uncached key
/// (so a forged LWW overwrite cannot hide the peer's authentic author).
#[inline(never)]
pub(crate) fn collect_missing_peer_claim_authors(
    doc: &LoroDoc,
    document_id: &str,
    peer_ids: &[&str],
    writer_public_keys: &WriterKeyMap,
) -> Vec<String> {
    if document_id.is_empty() || peer_ids.is_empty() {
        return Vec::new();
    }
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let mut missing = StringSet::new();
    let mut fallback_peers = StringMap::new();
    for &peer_str in peer_ids {
        if peer_str.is_empty() || fallback_peers.contains_key(peer_str) {
            continue;
        }
        let key = claim_key(peer_str);
        if let Some(parsed) = read_lww_peer_claim(&meta, &key, peer_str)
            && parsed.payload.document_id == document_id
        {
            if verify_claim_with_keys(&parsed, document_id, peer_str, writer_public_keys) {
                continue;
            }
            if lookup_signer_key(
                writer_public_keys,
                &parsed.payload.author_user_id,
                &parsed.payload.author_device_id,
                &parsed.payload.author_key_fingerprint,
            )
            .is_none()
            {
                missing.insert(parsed.payload.author_user_id);
            }
        }
        let _ = fallback_peers.insert(peer_str.to_owned(), key);
    }
    if !fallback_peers.is_empty() {
        let mut verified_peers = StringSet::new();
        for_each_peer_claim_op_in_oplog(doc, &fallback_peers, &mut |peer_str, parsed| {
            if verified_peers.contains(peer_str) || parsed.payload.document_id != document_id {
                return;
            }
            if verify_claim_with_keys(&parsed, document_id, peer_str, writer_public_keys) {
                verified_peers.insert(peer_str.to_owned());
                return;
            }
            if lookup_signer_key(
                writer_public_keys,
                &parsed.payload.author_user_id,
                &parsed.payload.author_device_id,
                &parsed.payload.author_key_fingerprint,
            )
            .is_none()
            {
                missing.insert(parsed.payload.author_user_id);
            }
        });
    }
    missing.into_iter().collect()
}

/// Cryptographically verifies all `PeerClaim`s in `doc` for `peer_ids` against
/// `document_id` and `writer_public_keys` (enforcing historical
/// `UserDeviceState` revocation windows). Falls back to each peer's own oplog
/// ops whenever the current LWW entry is missing or fails verification.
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
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let mut verified = StringMap::new();
    let mut fallback_peers = StringMap::new();
    for &peer_str in peer_ids {
        if peer_str.is_empty()
            || verified.contains_key(peer_str)
            || fallback_peers.contains_key(peer_str)
        {
            continue;
        }
        let key = claim_key(peer_str);
        if let Some(parsed) = read_lww_peer_claim(&meta, &key, peer_str)
            && verify_claim_with_keys(&parsed, document_id, peer_str, writer_public_keys)
        {
            let _ = verified.insert(peer_str.to_owned(), parsed);
        } else {
            let _ = fallback_peers.insert(peer_str.to_owned(), key);
        }
    }
    if !fallback_peers.is_empty() {
        for_each_peer_claim_op_in_oplog(doc, &fallback_peers, &mut |peer_str, parsed| {
            if !verified.contains_key(peer_str)
                && verify_claim_with_keys(&parsed, document_id, peer_str, writer_public_keys)
            {
                let _ = verified.insert(peer_str.to_owned(), parsed);
            }
        });
    }
    verified
}

/// Resolves verified `PeerClaim`s for peers touched by `ranges`.
#[inline(never)]
pub(crate) fn resolve_verified_peer_claims_for_ranges(
    doc: &LoroDoc,
    document_id: &str,
    ranges: &mut dyn Iterator<Item = (&str, &str)>,
    writer_public_keys: &WriterKeyMap,
) -> StringMap<SignedDocumentPeerClaim> {
    let peers = collect_peer_ids_from_vv_ranges(ranges);
    let peer_refs: Vec<&str> = peers.iter().map(String::as_str).collect();
    resolve_verified_peer_claims_in_doc(doc, document_id, &peer_refs, writer_public_keys)
}

/// Collects uncached `PeerClaim` author user IDs for peers touched by `ranges`.
#[inline(never)]
pub(crate) fn collect_missing_peer_claim_authors_for_ranges(
    doc: &LoroDoc,
    document_id: &str,
    ranges: &mut dyn Iterator<Item = (&str, &str)>,
    writer_public_keys: &WriterKeyMap,
) -> Vec<String> {
    let peers = collect_peer_ids_from_vv_ranges(ranges);
    let peer_refs: Vec<&str> = peers.iter().map(String::as_str).collect();
    collect_missing_peer_claim_authors(doc, document_id, &peer_refs, writer_public_keys)
}

/// Resolves verified `PeerClaim`s for peers touched by `credited` history updates.
#[inline(never)]
pub(crate) fn resolve_verified_peer_claims_for_credited(
    doc: &LoroDoc,
    document_id: &str,
    credited: &[crate::editing::CreditedHistoryUpdate],
    writer_public_keys: &WriterKeyMap,
) -> StringMap<SignedDocumentPeerClaim> {
    let mut ranges = credited.iter().map(|c| {
        (
            c.partial_start_version_vector.as_str(),
            c.partial_end_version_vector.as_str(),
        )
    });
    resolve_verified_peer_claims_for_ranges(doc, document_id, &mut ranges, writer_public_keys)
}

/// Collects uncached `PeerClaim` author user IDs for peers touched by `credited`.
#[inline(never)]
pub(crate) fn collect_missing_peer_claim_authors_for_credited(
    doc: &LoroDoc,
    document_id: &str,
    credited: &[crate::editing::CreditedHistoryUpdate],
    writer_public_keys: &WriterKeyMap,
) -> Vec<String> {
    let mut ranges = credited.iter().map(|c| {
        (
            c.partial_start_version_vector.as_str(),
            c.partial_end_version_vector.as_str(),
        )
    });
    collect_missing_peer_claim_authors_for_ranges(doc, document_id, &mut ranges, writer_public_keys)
}

/// Resolves verified `PeerClaim`s for every peer currently in `doc`'s oplog.
#[cfg(test)]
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
#[cfg(test)]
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
