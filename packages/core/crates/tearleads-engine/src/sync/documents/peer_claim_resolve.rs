//! Tamper-resistant `PeerClaim` extraction, scoped Loro oplog fallback,
//! verification against `WriterKeyMap`, and authority classification.

use loro::{
    ContainerID, ContainerType, JsonMapOp, JsonOpContent, LoroDoc, LoroValue, ValueOrContainer,
};
use tearleads_client::repos::document_attribution::{AttributionAuthorityKind, VerifiedPeerAuthor};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::document::peer_claim::{
    PEER_CLAIM_METADATA_KEY_PREFIX, SignedDocumentPeerClaim, classify_peer_claim_authority,
    parse_signed_document_peer_claim, verify_document_peer_claim,
};

use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;

use crate::sync::WriterKeyMap;

fn claim_key(peer_str: &str) -> String {
    let mut key = String::with_capacity(PEER_CLAIM_METADATA_KEY_PREFIX.len() + peer_str.len());
    key.push_str(PEER_CLAIM_METADATA_KEY_PREFIX);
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
/// update span so `PeerClaim` checks never scan unrelated peers.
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

/// What the peer claims in a document say of some of its peers.
#[derive(Default)]
pub(crate) struct PeerClaims {
    /// The claim of each peer that has a genuine one.
    pub(crate) verified: StringMap<SignedDocumentPeerClaim>,
    missing_authors: StringSet,
}

impl PeerClaims {
    /// The users that a claim names, but whose key is not held. Each comes once.
    pub(crate) fn into_missing_authors(self) -> Vec<String> {
        self.missing_authors.into_iter().collect()
    }

    /// Takes the claim of a peer that has no genuine one yet.
    fn take(
        &mut self,
        peer_id: &str,
        claim: SignedDocumentPeerClaim,
        document_id: &str,
        keys: &WriterKeyMap,
    ) {
        let payload = &claim.payload;
        if self.verified.contains_key(peer_id) || payload.document_id != document_id {
            return;
        }
        let Some(key) = keys.signer_key(
            &payload.author_user_id,
            &payload.author_device_id,
            &payload.author_key_fingerprint,
        ) else {
            self.missing_authors.insert(claim.payload.author_user_id);
            return;
        };
        if verify_document_peer_claim(&claim, document_id, peer_id, key).is_ok() {
            let _ = self.verified.insert(peer_id.to_owned(), claim);
        }
    }
}

/// Reads what `doc`, which is the document `document_id`, claims of `peer_ids`.
///
/// Each claim is checked against `keys`. A peer's own operations are searched if its current
/// claim is missing or not genuine, since anyone who can write could have replaced it.
#[inline(never)]
pub(crate) fn read_peer_claims(
    doc: &LoroDoc,
    document_id: &str,
    peer_ids: &[String],
    keys: &WriterKeyMap,
) -> PeerClaims {
    let mut claims = PeerClaims::default();
    if document_id.is_empty() {
        return claims;
    }
    let meta = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let mut fallback_peers = StringMap::new();
    for peer_id in peer_ids.iter().filter(|peer_id| !peer_id.is_empty()) {
        if claims.verified.contains_key(peer_id) || fallback_peers.contains_key(peer_id) {
            continue;
        }
        let key = claim_key(peer_id);
        if let Some(claim) = read_lww_peer_claim(&meta, &key, peer_id) {
            claims.take(peer_id, claim, document_id, keys);
        }
        if !claims.verified.contains_key(peer_id) {
            let _ = fallback_peers.insert(peer_id.clone(), key);
        }
    }
    if !fallback_peers.is_empty() {
        for_each_peer_claim_op_in_oplog(doc, &fallback_peers, &mut |peer_id, claim| {
            claims.take(peer_id, claim, document_id, keys);
        });
    }
    claims
}

/// Reads the claims of the peers that wrote in `ranges`, as [`read_peer_claims`] does.
#[inline(never)]
pub(crate) fn read_peer_claims_in(
    ranges: &mut dyn Iterator<Item = (&str, &str)>,
    doc: &LoroDoc,
    document_id: &str,
    keys: &WriterKeyMap,
) -> PeerClaims {
    let peer_ids = collect_peer_ids_from_vv_ranges(ranges);
    read_peer_claims(doc, document_id, &peer_ids, keys)
}

/// Where each of the `credited` updates starts and ends.
pub(crate) fn credited_ranges(
    credited: &[crate::editing::CreditedHistoryUpdate],
) -> impl Iterator<Item = (&str, &str)> {
    credited.iter().map(|c| {
        (
            c.partial_start_version_vector.as_str(),
            c.partial_end_version_vector.as_str(),
        )
    })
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
