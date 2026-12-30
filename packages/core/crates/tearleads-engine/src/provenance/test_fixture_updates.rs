//! Signed Loro update and `WriteHeader` fixture helpers for `.tlproof` v1 tests.

use loro::LoroDoc;
use tearleads_core::canonical::KeyingHashDomain;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::{hmac_sha256, sha256_bytes};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, derive_peer_claim_peer_id,
    encode_signed_document_peer_claim, peer_claim_metadata_key, sign_document_peer_claim,
};
use tearleads_core::provenance::{ProvenanceContentHead, ProvenanceUpdateEntry};
use tearleads_core::transparency::{
    DocumentContentHeadLeaf, TransparencyLeaf, compute_committed_version_vector_hash,
};

use super::test_fixture::{
    ALICE_ID, DEV_B_ID, DOC_ID, FixtureKeys, IdentityFixturePart, ORG_ID, U1_ID, U2_ID,
    hash_canonical_domain, sign_canonical_domain,
};
use crate::auth::hkdf_32;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::get_import_blob_metadata;
use crate::sync::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, compute_content_record_nonce_domain_hash,
    compute_document_content_record_metadata_hash,
};

fn keyed_plaintext_hash(
    dek: &[u8; 32],
    content_key_epoch: u64,
    update_id: &str,
    plaintext: &[u8],
) -> String {
    let info_val = serde_json::json!({
        "domain": "tearleads.document.content-record-plaintext-hash-key-info",
        "payload": {
            "contentKeyEpoch": content_key_epoch,
            "contentRecordId": update_id,
            "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
            "objectId": DOC_ID,
            "objectKind": "document",
            "organizationId": ORG_ID,
            "version": 1
        }
    });
    let info = crate::sync::artifact_from_json(&info_val)
        .expect("info")
        .json;
    let mac_key = hkdf_32(
        dek,
        b"tearleads.document.content-record-hkdf-salt",
        info.as_bytes(),
    )
    .expect("hkdf");
    let domain = b"tearleads.document.content-record-plaintext";
    let mut framed = Vec::with_capacity(4 + domain.len() + plaintext.len());
    let domain_len = u32::try_from(domain.len()).expect("domain len");
    framed.extend_from_slice(&domain_len.to_be_bytes());
    framed.extend_from_slice(domain);
    framed.extend_from_slice(plaintext);
    encode_lower_hex(&*hmac_sha256(&*mac_key, &framed).expect("hmac"))
}

struct WriteHeaderInput<'a> {
    update_id: &'a str,
    content_key_epoch: u64,
    access_manifest_hash: &'a str,
    plaintext_hash: &'a str,
    partial_start_vv: &'a str,
    partial_end_vv: &'a str,
    dep_vv: &'a str,
    writer_device_id: &'a str,
    writer_pub: &'a [u8],
    writer_sec: &'a [u8],
    signed_at: &'a str,
}

fn make_signed_write_header(input: &WriteHeaderInput<'_>) -> (String, String) {
    let metadata_hash = compute_document_content_record_metadata_hash(
        DOC_ID,
        input.update_id,
        input.partial_start_vv,
        input.partial_end_vv,
        input.dep_vv,
        input.plaintext_hash,
    )
    .expect("metadata hash");
    let nonce_domain_hash = compute_content_record_nonce_domain_hash(
        1,
        ORG_ID,
        "document",
        DOC_ID,
        u32::try_from(input.content_key_epoch).expect("epoch"),
        input.update_id,
    )
    .expect("nonce domain hash");
    let writer_fp = encode_lower_hex(&sha256_bytes(input.writer_pub));
    let unsigned = serde_json::json!({
        "accessManifestHash": input.access_manifest_hash,
        "ciphertextHash": encode_lower_hex(&[0x44; 32]),
        "contentKeyEpoch": input.content_key_epoch,
        "contentRecordId": input.update_id,
        "dependencyManifestHashes": [],
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "metadataHash": metadata_hash,
        "nonceDomainHash": nonce_domain_hash,
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "signedAt": input.signed_at,
        "targetHash": encode_lower_hex(&[0x33; 32]),
        "version": 1,
        "writerDeviceId": input.writer_device_id,
        "writerKeyFingerprint": writer_fp,
        "writerUserId": ALICE_ID,
    });
    let sig = sign_canonical_domain(
        KeyingHashDomain::WriteHeaderSigning,
        &unsigned,
        input.writer_sec,
    );
    let mut signed = unsigned;
    signed["signature"] = serde_json::Value::String(sig);
    let hash = hash_canonical_domain(KeyingHashDomain::WriteHeader, &signed);
    let json = crate::sync::artifact_from_json(&signed)
        .expect("wh json")
        .json;
    (json, hash)
}

pub(super) fn build_first_update(
    keys: &FixtureKeys,
    dek: &[u8; 32],
    content_key_epoch: u64,
    access_manifest_hash: &str,
    alpha_signer_id: &str,
) -> (
    ProvenanceUpdateEntry,
    TransparencyLeaf,
    Vec<u8>,
    loro::VersionVector,
    String,
) {
    let alpha_fp = encode_lower_hex(&sha256_bytes(&keys.alpha_sig_pub));
    let peer_salt_a = encode_lower_hex(&[0xa1; 16]);
    let peer_a =
        derive_peer_claim_peer_id(&keys.alpha_sig_pub, DOC_ID, &peer_salt_a).expect("peer a");
    let doc_a = LoroDoc::new();
    doc_a.set_peer_id(peer_a).expect("peer a");
    let claim_a = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer_a.to_string(),
            peer_salt: peer_salt_a,
            author_user_id: ALICE_ID.to_owned(),
            author_device_id: alpha_signer_id.to_owned(),
            author_key_fingerprint: alpha_fp,
            signed_at: "2026-06-01T00:01:00.000Z".to_owned(),
        },
        &keys.alpha_sig_pub,
        &keys.alpha_sig_sec,
        &[],
        true,
    )
    .expect("sign claim a");
    doc_a
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(
            &peer_claim_metadata_key(peer_a),
            encode_signed_document_peer_claim(&claim_a).expect("encode claim a"),
        )
        .expect("insert claim a");
    doc_a.get_text("body").insert(0, "hello").expect("insert");
    doc_a.commit();
    let u1_bytes = doc_a
        .export(loro::ExportMode::updates(&loro::VersionVector::new()))
        .expect("export u1");
    let u1_meta = get_import_blob_metadata(&u1_bytes).expect("u1 meta");
    let u1_pt_hash = keyed_plaintext_hash(dek, content_key_epoch, U1_ID, &u1_bytes);
    let (u1_wh_json, u1_wh_hash) = make_signed_write_header(&WriteHeaderInput {
        update_id: U1_ID,
        content_key_epoch,
        access_manifest_hash,
        plaintext_hash: &u1_pt_hash,
        partial_start_vv: &u1_meta.partial_start_version_vector,
        partial_end_vv: &u1_meta.partial_end_version_vector,
        dep_vv: &u1_meta.dependency_version_vector,
        writer_device_id: alpha_signer_id,
        writer_pub: &keys.alpha_sig_pub,
        writer_sec: &keys.alpha_sig_sec,
        signed_at: "2026-06-01T00:01:00.000Z",
    });
    let u1_frontier = doc_a.oplog_vv();
    let u1_cvv_hash = compute_vv_hash(&u1_frontier);
    let leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence: 1,
        prev_hash: None,
        write_header_hash: u1_wh_hash.clone(),
        committed_version_vector_hash: u1_cvv_hash.clone(),
    });
    let entry = ProvenanceUpdateEntry {
        update_id: U1_ID.to_owned(),
        sequence: 1,
        created_at: "2026-06-01T00:01:01.000Z".to_owned(),
        plaintext_base64: encode_canonical_base64(&u1_bytes),
        plaintext_hash: u1_pt_hash,
        partial_start_version_vector: u1_meta.partial_start_version_vector,
        partial_end_version_vector: u1_meta.partial_end_version_vector,
        dependency_version_vector: u1_meta.dependency_version_vector,
        write_header_json: u1_wh_json,
        content_head: ProvenanceContentHead {
            sequence: 1,
            prev_hash: None,
            committed_version_vector_hash: u1_cvv_hash,
        },
    };
    (entry, leaf, u1_bytes, u1_frontier, u1_wh_hash)
}

pub(super) struct SecondUpdateInput<'a> {
    pub(super) keys: &'a FixtureKeys,
    pub(super) dek: &'a [u8; 32],
    pub(super) content_key_epoch: u64,
    pub(super) access_manifest_hash: &'a str,
    pub(super) identity: &'a IdentityFixturePart,
    pub(super) u1_bytes: &'a [u8],
    pub(super) u1_frontier: &'a loro::VersionVector,
    pub(super) u1_wh_hash: &'a str,
    pub(super) revoke_dev_b_in_v3: bool,
    pub(super) revoke_dev_b_peer_claim_only: bool,
    pub(super) forge_peer_claim_b: bool,
}

fn build_peer_claim_b(input: &SecondUpdateInput<'_>, peer_b: u64, peer_salt_b: String) -> String {
    let keys = input.keys;
    let beta_fp = encode_lower_hex(&sha256_bytes(&keys.beta_sig_pub));
    let claim_b_device_id = if input.revoke_dev_b_peer_claim_only {
        input.identity.beta_signer_id.clone()
    } else {
        format!("device:{DEV_B_ID}:{}", input.identity.beta_state_hash)
    };
    let mut claim_b = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer_b.to_string(),
            peer_salt: peer_salt_b,
            author_user_id: ALICE_ID.to_owned(),
            author_device_id: claim_b_device_id,
            author_key_fingerprint: beta_fp,
            signed_at: "2026-06-01T00:02:00.000Z".to_owned(),
        },
        &keys.beta_sig_pub,
        &keys.beta_sig_sec,
        &[],
        true,
    )
    .expect("sign claim b");
    if input.forge_peer_claim_b {
        let mut sig_bytes = decode_canonical_base64(&claim_b.signature).expect("sig");
        sig_bytes[0] ^= 0xff;
        claim_b.signature = encode_canonical_base64(&sig_bytes);
    }
    encode_signed_document_peer_claim(&claim_b).expect("encode claim b")
}

pub(super) fn build_second_update(
    input: &SecondUpdateInput<'_>,
) -> (ProvenanceUpdateEntry, TransparencyLeaf) {
    let keys = input.keys;
    let peer_salt_b = encode_lower_hex(&[0xb2; 16]);
    let peer_b =
        derive_peer_claim_peer_id(&keys.beta_sig_pub, DOC_ID, &peer_salt_b).expect("peer b");
    let doc_b = LoroDoc::new();
    doc_b.import(input.u1_bytes).expect("import u1");
    doc_b.set_peer_id(peer_b).expect("peer b");
    let encoded_claim = build_peer_claim_b(input, peer_b, peer_salt_b);
    doc_b
        .get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(&peer_claim_metadata_key(peer_b), encoded_claim)
        .expect("insert claim b");
    doc_b.get_text("body").insert(5, " world").expect("insert2");
    doc_b.commit();
    let u2_bytes = doc_b
        .export(loro::ExportMode::updates(input.u1_frontier))
        .expect("export u2");
    let u2_meta = get_import_blob_metadata(&u2_bytes).expect("u2 meta");
    let u2_pt_hash = keyed_plaintext_hash(input.dek, input.content_key_epoch, U2_ID, &u2_bytes);
    let (u2_signer_id, u2_pub, u2_sec) = if input.revoke_dev_b_in_v3 {
        (
            input.identity.beta_signer_id.as_str(),
            keys.beta_sig_pub.as_slice(),
            keys.beta_sig_sec.as_slice(),
        )
    } else {
        (
            input.identity.alpha_signer_id.as_str(),
            keys.alpha_sig_pub.as_slice(),
            keys.alpha_sig_sec.as_slice(),
        )
    };
    let (u2_wh_json, u2_wh_hash) = make_signed_write_header(&WriteHeaderInput {
        update_id: U2_ID,
        content_key_epoch: input.content_key_epoch,
        access_manifest_hash: input.access_manifest_hash,
        plaintext_hash: &u2_pt_hash,
        partial_start_vv: &u2_meta.partial_start_version_vector,
        partial_end_vv: &u2_meta.partial_end_version_vector,
        dep_vv: &u2_meta.dependency_version_vector,
        writer_device_id: u2_signer_id,
        writer_pub: u2_pub,
        writer_sec: u2_sec,
        signed_at: "2026-06-01T00:02:00.000Z",
    });
    let u2_cvv_hash = compute_vv_hash(&doc_b.oplog_vv());
    let leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence: 2,
        prev_hash: Some(input.u1_wh_hash.to_owned()),
        write_header_hash: u2_wh_hash,
        committed_version_vector_hash: u2_cvv_hash.clone(),
    });
    let entry = ProvenanceUpdateEntry {
        update_id: U2_ID.to_owned(),
        sequence: 2,
        created_at: "2026-06-01T00:02:01.000Z".to_owned(),
        plaintext_base64: encode_canonical_base64(&u2_bytes),
        plaintext_hash: u2_pt_hash,
        partial_start_version_vector: u2_meta.partial_start_version_vector,
        partial_end_version_vector: u2_meta.partial_end_version_vector,
        dependency_version_vector: u2_meta.dependency_version_vector,
        write_header_json: u2_wh_json,
        content_head: ProvenanceContentHead {
            sequence: 2,
            prev_hash: Some(input.u1_wh_hash.to_owned()),
            committed_version_vector_hash: u2_cvv_hash,
        },
    };
    (entry, leaf)
}

fn compute_vv_hash(vv: &loro::VersionVector) -> String {
    let owned: Vec<(String, u32)> = vv
        .iter()
        .map(|(&p, &c)| {
            (
                p.to_string(),
                u32::try_from(c).expect("non-negative counter"),
            )
        })
        .collect();
    let refs: Vec<(&str, u32)> = owned.iter().map(|(p, c)| (p.as_str(), *c)).collect();
    compute_committed_version_vector_hash(ORG_ID, DOC_ID, &refs).expect("cvv")
}
