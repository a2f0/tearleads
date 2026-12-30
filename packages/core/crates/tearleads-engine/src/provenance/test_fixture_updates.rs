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
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::keying::principal::PrincipalState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use tearleads_core::provenance::{ProvenanceContentHead, ProvenanceUpdateEntry};
use tearleads_core::transparency::{
    AccessManifestHeadLeaf, DocumentContentHeadLeaf, PrincipalPolicyHeadLeaf, TransparencyLeaf,
    TransparencyManifestObjectKind, compute_committed_version_vector_hash,
};

use super::test_fixture::{
    ALICE_ID, DEV_B_ID, DOC_ID, FixtureKeys, IdentityFixturePart, ORG_ID, RevokeDevBMode, U1_ID,
    U2_ID, hash_canonical_domain, sign_canonical_domain,
};
use crate::auth::hkdf_32;
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::crdt::get_import_blob_metadata;
use crate::sync::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, DocumentUpdateRecordMeta,
    compute_content_record_nonce_domain_hash, compute_document_content_record_metadata_hash,
    encrypt_document_loro_update,
};
use crate::test_support::TestRng;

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

pub(super) struct SignedPolicyStateFixture {
    pub(super) state_json: String,
    pub(super) state_value: serde_json::Value,
    pub(super) state_hash: String,
    pub(super) referenced_head: serde_json::Value,
    pub(super) leaf: TransparencyLeaf,
}

pub(super) struct PolicyStateFixtureInput<'a> {
    pub(super) principal_type: ManagedPrincipalKind,
    pub(super) principal_id: &'a str,
    pub(super) version: u64,
    pub(super) prev_state_hash: Option<&'a str>,
    pub(super) signer_device_id: &'a str,
    pub(super) signer_pub: &'a [u8],
    pub(super) signer_sec: &'a [u8],
    pub(super) enc_pub: &'a [u8],
}

pub(super) fn build_signed_policy_state(
    input: &PolicyStateFixtureInput<'_>,
) -> SignedPolicyStateFixture {
    let signer_fp = encode_lower_hex(&sha256_bytes(input.signer_pub));
    let key_fp = encode_lower_hex(&sha256_bytes(input.enc_pub));
    let enc_b64 = encode_canonical_base64(input.enc_pub);
    let zero_h = encode_lower_hex(&[u8::try_from(0x20 + input.version).expect("ver"); 32]);
    let unsigned = serde_json::json!({
        "encapsulationPublicKey": enc_b64,
        "externalAuthority": serde_json::Value::Null,
        "grantCount": 1,
        "grantRoot": zero_h,
        "keyEpoch": 1,
        "keyFingerprint": key_fp,
        "memberCount": 1,
        "memberEnvelopesRoot": zero_h,
        "membershipMode": "projection",
        "membershipRoot": zero_h,
        "payloadCiphertextHash": zero_h,
        "prevStateHash": input.prev_state_hash,
        "principalId": input.principal_id,
        "principalType": input.principal_type.as_str(),
        "projectionRoot": zero_h,
        "signedAt": format!("2026-06-01T00:00:0{}.000Z", input.version),
        "signerDeviceId": input.signer_device_id,
        "signerUserId": ALICE_ID,
        "signerUserKeyFingerprint": signer_fp,
        "version": input.version,
    });
    let art = crate::sync::artifact_from_json(&unsigned).expect("unsigned state");
    let (frame, state_hash) = read_artifact(Some(&art), "principalState", |val| {
        let st = PrincipalState::normalize(val)?;
        Ok((st.frame(), encode_lower_hex(&st.hash())))
    })
    .expect("read")
    .expect("normalize");
    let sig = ml_dsa87_sign(&frame, input.signer_sec, &[], &[], true).expect("sign state");
    let mut signed = unsigned;
    signed["signature"] = serde_json::Value::String(encode_canonical_base64(&sig));
    signed["stateHash"] = serde_json::Value::String(state_hash.clone());
    let state_json = crate::sync::artifact_from_json(&signed)
        .expect("signed state")
        .json;
    let referenced_head = serde_json::json!({
        "keyEpoch": 1,
        "keyFingerprint": key_fp,
        "principalId": input.principal_id,
        "principalType": input.principal_type.as_str(),
        "stateHash": state_hash,
        "version": input.version,
    });
    let leaf = TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: ORG_ID.to_owned(),
        principal_type: input.principal_type,
        principal_id: input.principal_id.to_owned(),
        policy_version: input.version,
        prev_hash: input.prev_state_hash.map(ToOwned::to_owned),
        key_epoch: 1,
        state_hash: state_hash.clone(),
        key_fingerprint: key_fp,
    });
    SignedPolicyStateFixture {
        state_json,
        state_value: signed,
        state_hash,
        referenced_head,
        leaf,
    }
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
    u64,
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
    (entry, leaf, u1_bytes, u1_frontier, u1_wh_hash, peer_a)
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
    pub(super) u1_peer_id: u64,
    pub(super) revoke_dev_b: RevokeDevBMode,
    pub(super) forge_peer_claim_b: bool,
    pub(super) foreign_overwrite_peer_a_claim: bool,
}

fn build_peer_claim_b(input: &SecondUpdateInput<'_>, peer_b: u64, peer_salt_b: String) -> String {
    let keys = input.keys;
    let beta_fp = encode_lower_hex(&sha256_bytes(&keys.beta_sig_pub));
    let claim_b_device_id = if input.revoke_dev_b == RevokeDevBMode::PeerClaimOnly {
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
    if input.foreign_overwrite_peer_a_claim {
        doc_b
            .get_map(DOCUMENT_METADATA_MAP_KEY)
            .insert(
                &peer_claim_metadata_key(input.u1_peer_id),
                "corrupted-by-foreign-peer",
            )
            .expect("foreign overwrite");
    }
    doc_b.get_text("body").insert(5, " world").expect("insert2");
    doc_b.commit();
    let u2_bytes = doc_b
        .export(loro::ExportMode::updates(input.u1_frontier))
        .expect("export u2");
    let u2_meta = get_import_blob_metadata(&u2_bytes).expect("u2 meta");
    let u2_pt_hash = keyed_plaintext_hash(input.dek, input.content_key_epoch, U2_ID, &u2_bytes);
    let (u2_signer_id, u2_pub, u2_sec) = if input.revoke_dev_b == RevokeDevBMode::WriteHeader {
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

pub(super) fn build_container_access_manifest_part(
    keys: &FixtureKeys,
    alpha_signer_id: &str,
) -> (String, String, TransparencyLeaf) {
    let alpha_fp = encode_lower_hex(&sha256_bytes(&keys.alpha_sig_pub));
    let zero_h = encode_lower_hex(&[0x33; 32]);
    let ctr_id = "ctr-prov-test";
    let body = serde_json::json!({
        "containerKeyEpochId": serde_json::Value::Null,
        "containerKeyPublicKey": serde_json::Value::Null,
        "directGrants": [],
        "eventType": "container.create",
        "metadataDocumentId": format!("meta-{ctr_id}"),
        "parentContainerId": serde_json::Value::Null,
        "parentManifestHash": serde_json::Value::Null,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [],
        "systemSlot": serde_json::Value::Null,
    });
    let body_hash = hash_canonical_domain(KeyingHashDomain::AccessEventBody, &body);
    let ev_unsigned = serde_json::json!({
        "bodyHash": body_hash,
        "dependencyManifestHashes": [],
        "eventId": "00000000-0000-4000-8000-000000000900",
        "eventType": "container.create",
        "objectId": ctr_id,
        "objectKind": "container",
        "organizationId": ORG_ID,
        "previousManifestHash": serde_json::Value::Null,
        "signedAt": "2026-06-01T00:00:02.500Z",
        "signerDeviceId": alpha_signer_id,
        "signerKeyFingerprint": alpha_fp,
        "signerUserId": ALICE_ID,
        "version": 1,
    });
    let ev_sig = sign_canonical_domain(
        KeyingHashDomain::AccessEventSigning,
        &ev_unsigned,
        &keys.alpha_sig_sec,
    );
    let mut ev_signed = ev_unsigned;
    ev_signed["signature"] = serde_json::Value::String(ev_sig);
    let event_hash = hash_canonical_domain(KeyingHashDomain::AccessEvent, &ev_signed);
    let manifest = serde_json::json!({
        "epoch": 1,
        "eventHash": event_hash,
        "grantRoot": zero_h,
        "keyTargetHash": zero_h,
        "objectId": ctr_id,
        "objectKind": "container",
        "organizationId": ORG_ID,
        "previousManifestHash": serde_json::Value::Null,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": [],
        "structuralHash": zero_h,
        "version": 1,
    });
    let manifest_hash = hash_canonical_domain(KeyingHashDomain::AccessManifest, &manifest);
    let bundle_val = serde_json::json!({
        "body": body,
        "event": ev_signed,
        "manifest": manifest,
    });
    let bundle_json = crate::sync::artifact_from_json(&bundle_val)
        .expect("container manifest bundle")
        .json;
    let leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Container,
        object_id: ctr_id.to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch: 1,
        prev_hash: None,
        manifest_hash: manifest_hash.clone(),
    });
    (bundle_json, manifest_hash, leaf)
}

pub(super) struct DocManifestEpochInput<'a> {
    pub(super) keys: &'a FixtureKeys,
    pub(super) alpha_signer_id: &'a str,
    pub(super) ctr_manifest_hash: &'a str,
    pub(super) epoch: u64,
    pub(super) previous_manifest_hash: Option<&'a str>,
    pub(super) referenced_principal_heads: &'a [serde_json::Value],
}

pub(super) fn build_doc_access_manifest_epoch(
    input: &DocManifestEpochInput<'_>,
) -> (String, String, TransparencyLeaf) {
    let alpha_fp = encode_lower_hex(&sha256_bytes(&input.keys.alpha_sig_pub));
    let zero_h = encode_lower_hex(&[0x33; 32]);
    let body = serde_json::json!({
        "blobRewraps": [],
        "containerId": "ctr-prov-test",
        "containerManifestHash": input.ctr_manifest_hash,
        "eventType": "document.link",
    });
    let body_hash = hash_canonical_domain(KeyingHashDomain::AccessEventBody, &body);
    let ev_unsigned = serde_json::json!({
        "bodyHash": body_hash,
        "dependencyManifestHashes": [input.ctr_manifest_hash],
        "eventId": format!("00000000-0000-4000-8000-00000000090{}", input.epoch),
        "eventType": "document.link",
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "previousManifestHash": input.previous_manifest_hash,
        "signedAt": format!("2026-06-01T00:00:0{}.000Z", 2 + input.epoch),
        "signerDeviceId": input.alpha_signer_id,
        "signerKeyFingerprint": alpha_fp,
        "signerUserId": ALICE_ID,
        "version": 1,
    });
    let ev_sig = sign_canonical_domain(
        KeyingHashDomain::AccessEventSigning,
        &ev_unsigned,
        &input.keys.alpha_sig_sec,
    );
    let mut ev_signed = ev_unsigned;
    ev_signed["signature"] = serde_json::Value::String(ev_sig);
    let event_hash = hash_canonical_domain(KeyingHashDomain::AccessEvent, &ev_signed);
    let manifest = serde_json::json!({
        "epoch": input.epoch,
        "eventHash": event_hash,
        "grantRoot": zero_h,
        "keyTargetHash": zero_h,
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "previousManifestHash": input.previous_manifest_hash,
        "referencedPrincipalHeads": input.referenced_principal_heads,
        "referencedUserDeviceHeads": [],
        "structuralHash": zero_h,
        "version": 1,
    });
    let manifest_hash = hash_canonical_domain(KeyingHashDomain::AccessManifest, &manifest);
    let bundle_val = serde_json::json!({
        "body": body,
        "event": ev_signed,
        "manifest": manifest,
    });
    let bundle_json = crate::sync::artifact_from_json(&bundle_val)
        .expect("doc manifest bundle")
        .json;
    let leaf = TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind: TransparencyManifestObjectKind::Document,
        object_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch: input.epoch,
        prev_hash: input.previous_manifest_hash.map(ToOwned::to_owned),
        manifest_hash: manifest_hash.clone(),
    });
    (bundle_json, manifest_hash, leaf)
}

pub(super) struct EncryptedUpdateWireInput<'a> {
    pub(super) dek: &'a [u8; 32],
    pub(super) writer_device_id: &'a str,
    pub(super) writer_fp: &'a str,
    pub(super) writer_sec: &'a [u8],
    pub(super) update_id: &'a str,
    pub(super) sequence: u64,
    pub(super) prev_wh_hash: Option<&'a str>,
    pub(super) doc_mh: &'a str,
    pub(super) target_hash: &'a str,
    pub(super) loro_bytes: &'a [u8],
    pub(super) full_frontier: &'a loro::VersionVector,
    pub(super) signed_at: &'a str,
}

pub(super) fn build_encrypted_update_wire(
    rng: &mut TestRng,
    input: &EncryptedUpdateWireInput<'_>,
) -> (serde_json::Value, String, TransparencyLeaf) {
    let meta_blob = get_import_blob_metadata(input.loro_bytes).expect("meta");
    let rec_meta = DocumentUpdateRecordMeta {
        organization_id: ORG_ID,
        document_id: DOC_ID,
        content_key_epoch: 2,
        update_id: input.update_id,
        partial_start_vv: &meta_blob.partial_start_version_vector,
        partial_end_vv: &meta_blob.partial_end_version_vector,
        dependency_vv: &meta_blob.dependency_version_vector,
    };
    let enc = encrypt_document_loro_update(
        &PureRustBulkCrypto,
        rng,
        input.dek,
        &rec_meta,
        input.loro_bytes,
    )
    .expect("enc");
    let wh_unsigned = serde_json::json!({
        "accessManifestHash": input.doc_mh,
        "ciphertextHash": enc.ciphertext_hash,
        "contentKeyEpoch": 2,
        "contentRecordId": input.update_id,
        "dependencyManifestHashes": [],
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "metadataHash": enc.metadata_hash,
        "nonceDomainHash": enc.nonce_domain_hash,
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "signedAt": input.signed_at,
        "targetHash": input.target_hash,
        "version": 1,
        "writerDeviceId": input.writer_device_id,
        "writerKeyFingerprint": input.writer_fp,
        "writerUserId": ALICE_ID,
    });
    let mut wh_signed = wh_unsigned.clone();
    wh_signed["signature"] = serde_json::Value::String(sign_canonical_domain(
        KeyingHashDomain::WriteHeaderSigning,
        &wh_unsigned,
        input.writer_sec,
    ));
    let wh_hash = hash_canonical_domain(KeyingHashDomain::WriteHeader, &wh_signed);
    let cvv = compute_vv_hash(input.full_frontier);
    let leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence: input.sequence,
        prev_hash: input.prev_wh_hash.map(ToOwned::to_owned),
        write_header_hash: wh_hash.clone(),
        committed_version_vector_hash: cvv.clone(),
    });
    let wire = serde_json::json!({
        "id": input.update_id,
        "createdAt": input.signed_at,
        "partialStartVersionVector": meta_blob.partial_start_version_vector,
        "partialEndVersionVector": meta_blob.partial_end_version_vector,
        "dependencyVersionVector": meta_blob.dependency_version_vector,
        "plaintextHash": enc.plaintext_hash,
        "encryptedData": enc.encrypted_data,
        "writeHeader": wh_signed,
        "contentHead": {
            "sequence": input.sequence,
            "prevHash": input.prev_wh_hash,
            "committedVersionVectorHash": cvv,
        },
    });
    (wire, wh_hash, leaf)
}
