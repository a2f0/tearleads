//! Unit tests for cryptographic `PeerClaim` emission, tamper-resistant oplog
//! fallback extraction, rebase claim preservation, and `own_device_labels`
//! decryption/formatting (`#4643` Phase 2b).

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::document_attribution::AttributionAuthorityKind;
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, list_own_device_labels};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::keying::device::entry::UserDeviceEntry;
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, SignedDocumentPeerClaim,
    derive_peer_claim_peer_id, encode_signed_document_peer_claim, peer_claim_metadata_key,
    verify_document_peer_claim,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::auth::device_keys::{
    UserDeviceDescriptor, UserDevicePlatform, seal_user_device_descriptor, seal_user_device_label,
};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_version_vector, export_all_updates,
};
use crate::sync::document_sync_wire::{DocumentPeerFrontier, WriterKeyIdentity, WriterKeyMap};
use crate::sync::peer_claim::{
    PeerClaims, RebasePeerClaim, cache_own_device_labels_from_entries, ensure_peer_claim_in_doc,
    format_own_device_label, read_peer_claims, verified_peer_author_for_claim,
};
use crate::sync::peer_rebase::{
    PeerRefusalBounds, PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds,
    plan_peer_refusal_recovery_with_claim,
};
use crate::test_support::{TestRng, peer_claim_signer as make_signer};

fn claims_of_all_peers(doc: &loro::LoroDoc, document_id: &str, keys: &WriterKeyMap) -> PeerClaims {
    let peer_ids: Vec<String> = doc.oplog_vv().keys().map(ToString::to_string).collect();
    read_peer_claims(doc, document_id, &peer_ids, keys)
}

/// The document that `live` becomes after the server refused the first of `peers`: the
/// second one has the unsent changes, and `claim`.
#[track_caller]
fn rebase_refused_peer(
    live: &loro::LoroDoc,
    (old_peer, new_peer): (u64, u64),
    claim: RebasePeerClaim<'_>,
) -> loro::LoroDoc {
    let queued = [QueuedRangeBounds {
        partial_start_version_vector: empty_version_vector(),
        partial_end_version_vector: encode_version_vector(live),
    }];
    let plan = plan_peer_refusal_recovery_with_claim(
        live,
        new_peer,
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: old_peer.to_string(),
            committed_end_counter: 0,
        }],
        &PeerRefusalBounds {
            committed_version: None,
            pending_bases: &[None],
            queued: &queued,
        },
        Some(claim),
    );
    let PeerRefusalRecovery::Rebase { fork, .. } = plan.unwrap() else {
        panic!("expected Rebase plan");
    };
    fork
}

fn make_forged_claim_json(doc_id: &str, peer_id: u64) -> String {
    encode_signed_document_peer_claim(&SignedDocumentPeerClaim {
        payload: DocumentPeerClaimPayload {
            author_device_id: device_signer_name(
                "99999999-9999-4999-8999-999999999999",
                &"9".repeat(64),
            )
            .unwrap(),
            author_key_fingerprint: "0".repeat(64),
            author_user_id: "user-nonexistent".to_owned(),
            document_id: doc_id.to_owned(),
            peer_id: peer_id.to_string(),
            peer_salt: "forged-salt".to_owned(),
            signed_at: "2026-04-12T10:05:00Z".to_owned(),
            version: DOCUMENT_PEER_CLAIM_VERSION,
        },
        signature: "AAAA".to_owned(),
    })
    .unwrap()
}

fn make_device_entry(
    device_id: &str,
    encrypted_label: Option<String>,
    encrypted_descriptor: Option<String>,
) -> UserDeviceEntry {
    UserDeviceEntry {
        device_id: device_id.to_owned(),
        signing_key_fingerprint: String::new(),
        encapsulation_key_fingerprint: String::new(),
        added_at: "2026-04-12T00:00:00Z".to_owned(),
        encrypted_label,
        encrypted_descriptor,
    }
}

#[test]
fn tampered_or_deleted_metadata_peer_claim_recovers_from_loro_oplog() {
    let mut rng = TestRng(11);
    let alice = make_signer(
        1,
        "user-alice",
        "11111111-1111-4111-8111-111111111111",
        &"a".repeat(64),
    );
    let doc_id = "doc-tamper-1";
    let salt = "salt-alice-1";
    let alice_peer = derive_peer_claim_peer_id(&alice.public_key, doc_id, salt).unwrap();

    let doc_a = create_document_with_peer_id(alice_peer).unwrap();
    assert!(
        ensure_peer_claim_in_doc(
            &doc_a,
            &mut rng,
            alice_peer,
            doc_id,
            salt,
            &alice,
            "2026-04-12T10:00:00Z",
        )
        .unwrap()
    );
    doc_a
        .get_text("text")
        .insert(0, "Hello from Alice")
        .unwrap();
    doc_a.commit();
    let snapshot_a = export_all_updates(&doc_a).unwrap();

    // Collaborator Bob imports Alice's updates and overwrites, then deletes, Alice's
    // `metadata["peerClaim:<alice_peer>"]` LWW key!
    let doc_b = create_document_with_peer_id(999_999).unwrap();
    doc_b.import(&snapshot_a).unwrap();
    let claim_key = peer_claim_metadata_key(alice_peer);
    doc_b
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(&claim_key, "forged-garbage-by-bob")
        .unwrap();
    doc_b.commit();

    let mut keys = WriterKeyMap::new();
    keys.insert(
        WriterKeyIdentity::new(&alice.user_id, &alice.device_id, &alice.key_fingerprint),
        alice.public_key.clone(),
    );

    // Overwritten key: oplog fallback recovers Alice's authentic signed claim!
    let resolved_after_overwrite = claims_of_all_peers(&doc_b, doc_id, &keys).verified;
    let claim = resolved_after_overwrite
        .get(&alice_peer.to_string())
        .expect("oplog fallback must recover overwritten PeerClaim");
    assert_eq!(claim.payload.author_user_id, "user-alice");

    // Well-formed forged LWW overwrite (matching peerId & documentId, bogus sig)
    // must NOT bypass oplog fallback for warmup or verification!
    let forged_json = make_forged_claim_json(doc_id, alice_peer);
    doc_b
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(&claim_key, forged_json.as_str())
        .unwrap();
    doc_b.commit();
    let missing = claims_of_all_peers(&doc_b, doc_id, &WriterKeyMap::new()).into_missing_authors();
    assert!(missing.iter().any(|u| u == "user-alice"), "{missing:?}");
    let after_forged = claims_of_all_peers(&doc_b, doc_id, &keys).verified;
    assert_eq!(
        after_forged
            .get(&alice_peer.to_string())
            .unwrap()
            .payload
            .author_user_id,
        "user-alice"
    );

    // Deleted key: oplog fallback still recovers Alice's authentic signed claim!
    doc_b
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .delete(&claim_key)
        .unwrap();
    doc_b.commit();
    let resolved_after_delete = claims_of_all_peers(&doc_b, doc_id, &keys).verified;
    assert!(
        resolved_after_delete.contains_key(&alice_peer.to_string()),
        "oplog fallback must recover deleted PeerClaim"
    );

    // Cross-document replay must be refused!
    let cross_doc = claims_of_all_peers(&doc_b, "doc-other", &WriterKeyMap::new());
    assert!(
        cross_doc.verified.is_empty(),
        "PeerClaim bound to doc-tamper-1 must never verify on doc-other"
    );
    assert_eq!(
        cross_doc.into_missing_authors(),
        Vec::<String>::new(),
        "a claim for another document gives no reason to fetch its author"
    );
    assert!(
        claims_of_all_peers(&doc_b, "doc-other", &keys)
            .verified
            .is_empty()
    );

    // Authority classification: same device UUID across state_hash rotation stays Authored,
    // while sibling device or another user classifies as Relayed.
    let rotated_dev =
        device_signer_name("11111111-1111-4111-8111-111111111111", &"b".repeat(64)).unwrap();
    let same_dev =
        verified_peer_author_for_claim(claim, "user-alice", &rotated_dev, &alice.key_fingerprint);
    assert_eq!(same_dev.authority_kind, AttributionAuthorityKind::Authored);

    let sibling_dev =
        device_signer_name("22222222-2222-4222-8222-222222222222", &"b".repeat(64)).unwrap();
    let relayed = verified_peer_author_for_claim(claim, "user-alice", &sibling_dev, "fp-sibling");
    assert_eq!(relayed.authority_kind, AttributionAuthorityKind::Relayed);
    assert_eq!(relayed.author_user_id, "user-alice");
}

#[test]
fn a_claim_that_was_changed_after_signing_credits_nobody() {
    let alice = make_signer(
        1,
        "user-alice",
        "11111111-1111-4111-8111-111111111111",
        &"a".repeat(64),
    );
    let (doc_id, salt) = ("doc-changed-claim", "salt-alice-1");
    let peer = derive_peer_claim_peer_id(&alice.public_key, doc_id, salt).unwrap();
    let signed_at = "2026-04-12T10:00:00Z";
    let source = create_document_with_peer_id(peer).unwrap();
    assert!(
        ensure_peer_claim_in_doc(
            &source,
            &mut TestRng(11),
            peer,
            doc_id,
            salt,
            &alice,
            signed_at
        )
        .unwrap()
    );
    source.commit();

    let mut keys = WriterKeyMap::new();
    keys.insert(
        WriterKeyIdentity::new(&alice.user_id, &alice.device_id, &alice.key_fingerprint),
        alice.public_key.clone(),
    );
    let peers = [peer.to_string()];
    let genuine = read_peer_claims(&source, doc_id, &peers, &keys).verified;
    let mut claim = genuine.get(&peers[0]).unwrap().clone();

    for (new_signed_at, is_genuine) in [(signed_at, true), ("2026-04-12T10:00:01Z", false)] {
        claim.payload.signed_at = new_signed_at.to_owned();
        let doc = create_document_with_peer_id(999_999).unwrap();
        let claim_json = encode_signed_document_peer_claim(&claim).unwrap();
        doc.get_map(DOCUMENT_METADATA_MAP_KEY)
            .insert(&peer_claim_metadata_key(peer), claim_json.as_str())
            .unwrap();
        doc.commit();

        let claims = read_peer_claims(&doc, doc_id, &peers, &keys);
        assert_eq!(claims.verified.contains_key(&peers[0]), is_genuine);
        // The key of the signer is held, so there is nothing to fetch.
        assert_eq!(claims.into_missing_authors(), Vec::<String>::new());
    }
}

#[test]
fn peer_rebase_with_claim_embeds_fresh_peer_claim_without_carrying_refused_claim() {
    let mut rng = TestRng(22);
    let alice = make_signer(
        2,
        "user-alice",
        "11111111-1111-4111-8111-111111111111",
        &"c".repeat(64),
    );
    let doc_id = "doc-rebase-claim";
    let old_salt = "salt-old";
    let new_salt = "salt-new";
    let old_peer = derive_peer_claim_peer_id(&alice.public_key, doc_id, old_salt).unwrap();
    let new_peer = derive_peer_claim_peer_id(&alice.public_key, doc_id, new_salt).unwrap();

    let live = create_document_with_peer_id(old_peer).unwrap();
    assert!(
        ensure_peer_claim_in_doc(
            &live,
            &mut rng,
            old_peer,
            doc_id,
            old_salt,
            &alice,
            "2026-04-12T10:00:00Z",
        )
        .unwrap()
    );
    live.get_text("text")
        .insert(0, "unsent local draft")
        .unwrap();
    live.commit();

    let fork = rebase_refused_peer(
        &live,
        (old_peer, new_peer),
        RebasePeerClaim {
            document_id: doc_id,
            peer_salt: new_salt,
            signer: &alice,
            signed_at: "2026-04-12T10:01:00Z",
            hedge: Zeroizing::new([0x42_u8; 32]),
        },
    );
    assert_eq!(fork.get_text("text").to_string(), "unsent local draft");
    assert_ne!(encode_version_vector(&fork), "");

    let mut keys = WriterKeyMap::new();
    keys.insert(
        WriterKeyIdentity::new(&alice.user_id, &alice.device_id, &alice.key_fingerprint),
        alice.public_key.clone(),
    );
    let claims = claims_of_all_peers(&fork, doc_id, &keys).verified;
    assert!(
        !claims.contains_key(&old_peer.to_string()),
        "cut refused peer's claim must not be carried onto fresh peer"
    );
    let fresh = claims
        .get(&new_peer.to_string())
        .expect("rebased fork must contain valid PeerClaim for new_peer");
    verify_document_peer_claim(fresh, doc_id, &new_peer.to_string(), &alice.public_key).unwrap();
}

#[test]
fn peer_rebase_with_claim_succeeds_on_container_metadata_doc_without_metadata_root() {
    let alice = make_signer(
        3,
        "user-alice",
        "11111111-1111-4111-8111-111111111111",
        &"d".repeat(64),
    );
    let doc_id = "doc-container-meta-rebase";
    let new_salt = "salt-meta-new";
    let old_peer = 42_001_u64;
    let new_peer = derive_peer_claim_peer_id(&alice.public_key, doc_id, new_salt).unwrap();

    // Container metadata docs only have a `container` root (no `metadata` root).
    let live = create_document_with_peer_id(old_peer).unwrap();
    live.get_map("container")
        .insert("name", "Engineering")
        .unwrap();
    live.commit();

    let fork = rebase_refused_peer(
        &live,
        (old_peer, new_peer),
        RebasePeerClaim {
            document_id: doc_id,
            peer_salt: new_salt,
            signer: &alice,
            signed_at: "2026-04-12T10:02:00Z",
            hedge: Zeroizing::new([0x55_u8; 32]),
        },
    );
    assert_eq!(
        fork.get_map("container").get("name").and_then(|v| match v {
            loro::ValueOrContainer::Value(loro::LoroValue::String(s)) => Some((*s).clone()),
            _ => None,
        }),
        Some("Engineering".to_owned())
    );
}

#[test]
fn cache_own_device_labels_decrypts_multi_epoch_and_formats_fallbacks() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1000).unwrap();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(33);
    let epoch1 = [0x11_u8; 32];
    let epoch2 = [0x22_u8; 32];

    let dev1_label = seal_user_device_label(
        &crypto,
        &mut rng,
        &epoch1,
        "user-alice",
        "dev-1",
        "MacBook Pro",
    )
    .unwrap();
    let dev2_desc = seal_user_device_descriptor(
        &crypto,
        &mut rng,
        &epoch2,
        "user-alice",
        "dev-2",
        &UserDeviceDescriptor {
            platform: UserDevicePlatform::Desktop,
            os: Some("macOS".to_owned()),
        },
    )
    .unwrap();

    let entries = vec![
        make_device_entry("dev-1", Some(dev1_label), None),
        make_device_entry("dev-2", None, Some(dev2_desc)),
    ];

    cache_own_device_labels_from_entries(
        &mut db,
        &crypto,
        "trust-1",
        "user-alice",
        &entries,
        &[Zeroizing::new(epoch1), Zeroizing::new(epoch2)],
        "2026-04-12T10:00:00Z",
    )
    .unwrap();

    let rows = list_own_device_labels(&mut db, "trust-1", "user-alice").unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        format_own_device_label(rows.get("dev-1").unwrap()).as_deref(),
        Some("MacBook Pro")
    );
    assert_eq!(
        format_own_device_label(rows.get("dev-2").unwrap()).as_deref(),
        Some("Desktop (macOS)")
    );
    assert_eq!(
        format_own_device_label(&OwnDeviceLabelRecord {
            identity_trust_domain: "t".to_owned(),
            user_id: "u".to_owned(),
            device_id: "d".to_owned(),
            label: None,
            descriptor_json: Some("{\"platform\":\"web\"}".to_owned()),
            updated_at: String::new(),
        })
        .as_deref(),
        Some("Web")
    );

    // Clearing a device's label in the authoritative chain head removes it from cache.
    let cleared_entries = vec![
        make_device_entry("dev-1", None, None),
        make_device_entry("dev-2", None, entries[1].encrypted_descriptor.clone()),
    ];
    cache_own_device_labels_from_entries(
        &mut db,
        &crypto,
        "trust-1",
        "user-alice",
        &cleared_entries,
        &[Zeroizing::new(epoch1), Zeroizing::new(epoch2)],
        "2026-04-12T10:05:00Z",
    )
    .unwrap();
    let after_clear = list_own_device_labels(&mut db, "trust-1", "user-alice").unwrap();
    assert!(!after_clear.contains_key("dev-1"));
    assert_eq!(after_clear.len(), 1);
    assert_eq!(
        format_own_device_label(after_clear.get("dev-2").unwrap()).as_deref(),
        Some("Desktop (macOS)")
    );
}
