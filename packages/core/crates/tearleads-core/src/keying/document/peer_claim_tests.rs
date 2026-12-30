#![allow(clippy::unwrap_used, clippy::expect_used)]

use super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, KeyingResult};
use crate::pqc::ml_dsa87_keygen;

const DEVICE_A: &str = "device:11111111-1111-4111-8111-111111111111:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DEVICE_A_ROTATED: &str = "device:11111111-1111-4111-8111-111111111111:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEVICE_B: &str = "device:22222222-2222-4222-8222-222222222222:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const DOC_1: &str = "33333333-3333-4333-8333-333333333333";
const DOC_2: &str = "44444444-4444-4444-8444-444444444444";

fn sample_claim(
    seed_byte: u8,
    doc_id: &str,
    salt: &str,
) -> (Vec<u8>, Vec<u8>, SignedDocumentPeerClaim) {
    let seed = [seed_byte; 32];
    let (pk, sk) = ml_dsa87_keygen(&seed).unwrap();
    let fp = encode_lower_hex(&sha256_bytes(&pk));
    let peer_id = derive_peer_claim_peer_id(&pk, doc_id, salt).unwrap();
    let payload = DocumentPeerClaimPayload {
        author_device_id: DEVICE_A.to_owned(),
        author_key_fingerprint: fp,
        author_user_id: "user-alice".to_owned(),
        document_id: doc_id.to_owned(),
        peer_id: peer_id.to_string(),
        peer_salt: salt.to_owned(),
        signed_at: "2026-04-10T12:00:00.000Z".to_owned(),
        version: DOCUMENT_PEER_CLAIM_VERSION,
    };
    let claim = sign_document_peer_claim(payload, &pk, &sk, &[], true).unwrap();
    (pk, sk, claim)
}

#[test]
fn derive_peer_id_is_deterministic_and_domain_separated() {
    let (pk_a, _) = ml_dsa87_keygen(&[0x11; 32]).unwrap();
    let (pk_b, _) = ml_dsa87_keygen(&[0x22; 32]).unwrap();
    let p1 = derive_peer_claim_peer_id(&pk_a, DOC_1, "salt-1").unwrap();
    let p1_repeat = derive_peer_claim_peer_id(&pk_a, DOC_1, "salt-1").unwrap();
    let p_other_key = derive_peer_claim_peer_id(&pk_b, DOC_1, "salt-1").unwrap();
    let p_other_doc = derive_peer_claim_peer_id(&pk_a, DOC_2, "salt-1").unwrap();
    let p_other_salt = derive_peer_claim_peer_id(&pk_a, DOC_1, "salt-2").unwrap();
    assert_ne!(p1, 0);
    assert_eq!(p1, p1_repeat);
    assert_ne!(p1, p_other_key);
    assert_ne!(p1, p_other_doc);
    assert_ne!(p1, p_other_salt);
    assert!(derive_peer_claim_peer_id(&[0u8; 32], DOC_1, "salt-1").is_err());
    assert!(derive_peer_claim_peer_id(&pk_a, "", "salt-1").is_err());
    assert!(derive_peer_claim_peer_id(&pk_a, DOC_1, "").is_err());
}

#[test]
fn peer_claim_sign_roundtrip_and_tamper_refusals() {
    let (pk_a, _, claim) = sample_claim(0x41, DOC_1, "salt-alpha");
    let (pk_b, _) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
    let json = encode_signed_document_peer_claim(&claim).unwrap();
    let parsed = parse_signed_document_peer_claim(&json).unwrap();
    assert_eq!(parsed, claim);
    verify_document_peer_claim(&parsed, DOC_1, &claim.payload.peer_id, &pk_a).unwrap();

    // Cross-document replay is refused.
    assert!(verify_document_peer_claim(&parsed, DOC_2, &claim.payload.peer_id, &pk_a).is_err());
    // Wrong peer ID is refused.
    assert!(verify_document_peer_claim(&parsed, DOC_1, "999999", &pk_a).is_err());
    // Wrong verifying key is refused.
    assert!(verify_document_peer_claim(&parsed, DOC_1, &claim.payload.peer_id, &pk_b).is_err());
    // Tampered salt fails HKDF binding before signature check.
    let mut bad_salt = parsed.clone();
    bad_salt.payload.peer_salt = "salt-tampered".to_owned();
    assert!(verify_document_peer_claim(&bad_salt, DOC_1, &claim.payload.peer_id, &pk_a).is_err());
    // Tampered signature is refused.
    let mut bad_sig = parsed;
    let first = if bad_sig.signature.starts_with('A') {
        'B'
    } else {
        'A'
    };
    bad_sig.signature.replace_range(0..1, &first.to_string());
    assert!(verify_document_peer_claim(&bad_sig, DOC_1, &claim.payload.peer_id, &pk_a).is_err());
}

#[test]
fn classify_authority_distinguishes_authored_rotated_and_relayed() {
    let (_, _, claim) = sample_claim(0x55, DOC_1, "salt-beta");
    let fp = &claim.payload.author_key_fingerprint;
    // Exact same device -> authored.
    assert!(classify_peer_claim_authority(
        &claim,
        "user-alice",
        DEVICE_A,
        fp
    ));
    // Same device after UserDeviceState chain state_hash rotation -> still authored.
    assert!(classify_peer_claim_authority(
        &claim,
        "user-alice",
        DEVICE_A_ROTATED,
        fp
    ));
    // Sibling device of same user -> relayed.
    assert!(!classify_peer_claim_authority(
        &claim,
        "user-alice",
        DEVICE_B,
        fp
    ));
    // Root key of same user -> relayed.
    assert!(!classify_peer_claim_authority(
        &claim,
        "user-alice",
        "root",
        fp
    ));
    // Different user -> relayed.
    assert!(!classify_peer_claim_authority(
        &claim, "user-bob", DEVICE_A, fp
    ));
    // Different key fingerprint -> relayed.
    assert!(!classify_peer_claim_authority(
        &claim,
        "user-alice",
        DEVICE_A,
        &"0".repeat(64)
    ));
}

fn replay_derive_peer_id(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let seed_byte = u8::try_from(args.count("seedByte")).unwrap();
    let (pk, _) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    let doc_id = args.text("documentId");
    let salt = args.text("peerSalt");
    let peer = derive_peer_claim_peer_id(&pk, doc_id, salt)
        .map_err(|err| crate::keying::KeyingRefusal::error(err.to_string()))?;
    Ok(Draft::object([
        ("peerId", peer.to_string().into()),
        (
            "keyFingerprint",
            encode_lower_hex(&sha256_bytes(&pk)).into(),
        ),
    ]))
}

fn replay_verify_claim(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let seed_byte = u8::try_from(args.count("seedByte")).unwrap();
    let verify_seed_byte = u8::try_from(args.count("verifySeedByte")).unwrap();
    let (pk_sign, sk_sign) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    let (pk_verify, _) = ml_dsa87_keygen(&[verify_seed_byte; 32]).unwrap();
    let doc_id = args.text("documentId");
    let expected_doc_id = args.text("expectedDocumentId");
    let salt = args.text("peerSalt");
    let peer_id = derive_peer_claim_peer_id(&pk_sign, doc_id, salt).unwrap();
    let payload = DocumentPeerClaimPayload {
        author_device_id: args.text("authorDeviceId").to_owned(),
        author_key_fingerprint: encode_lower_hex(&sha256_bytes(&pk_sign)),
        author_user_id: args.text("authorUserId").to_owned(),
        document_id: doc_id.to_owned(),
        peer_id: peer_id.to_string(),
        peer_salt: salt.to_owned(),
        signed_at: args.text("signedAt").to_owned(),
        version: DOCUMENT_PEER_CLAIM_VERSION,
    };
    let claim = sign_document_peer_claim(payload, &pk_sign, &sk_sign, &[], true).unwrap();
    let frame = encode_document_peer_claim_signing_frame(&claim.payload).unwrap();
    let sig_hash = encode_lower_hex(&sha256_bytes(claim.signature.as_bytes()));
    let expected_peer = args.text("expectedPeerId");
    let target_peer = if expected_peer.is_empty() {
        claim.payload.peer_id.as_str()
    } else {
        expected_peer
    };
    verify_document_peer_claim(&claim, expected_doc_id, target_peer, &pk_verify)
        .map_err(|err| crate::keying::KeyingRefusal::error(err.to_string()))?;
    Ok(Draft::object([
        ("peerId", claim.payload.peer_id.into()),
        ("frameHash", encode_lower_hex(&sha256_bytes(&frame)).into()),
        ("signatureSha256", sig_hash.into()),
    ]))
}

#[test]
fn peer_claim_kat_vectors_match() {
    let ran = replay(
        include_str!("../vectors/document/peer_claim.jsonl"),
        |operation, args| match operation {
            "derivePeerClaimPeerId" => replay_derive_peer_id(args),
            "verifyDocumentPeerClaim" => replay_verify_claim(args),
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran >= 5, "{ran} vectors ran");
}
