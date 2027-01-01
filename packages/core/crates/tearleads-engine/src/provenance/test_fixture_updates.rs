//! Signed Loro update and `WriteHeader` fixture helpers for `.tlproof` v1 tests.

use loro::LoroDoc;
use serde_json::{Value, json};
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
    AccessManifestHeadLeaf, DocumentContentHeadLeaf, DocumentContentKeyBundleLeaf,
    PrincipalPolicyHeadLeaf, TransparencyLeaf, TransparencyManifestObjectKind,
    compute_committed_version_vector_hash,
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

pub(super) fn access_manifest_head_leaf(
    object_kind: TransparencyManifestObjectKind,
    object_id: &str,
    epoch: u64,
    prev_hash: Option<&str>,
    manifest_hash: String,
) -> TransparencyLeaf {
    TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
        object_kind,
        object_id: object_id.to_owned(),
        organization_id: ORG_ID.to_owned(),
        epoch,
        prev_hash: prev_hash.map(ToOwned::to_owned),
        manifest_hash,
    })
}

pub(super) fn content_key_bundle_leaf(
    content_key_epoch: u64,
    prev_hash: Option<&str>,
    bundle_hash: &str,
    link_set_manifest_hash: &str,
    content_key_commitment: &str,
) -> TransparencyLeaf {
    TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        content_key_epoch,
        prev_hash: prev_hash.map(ToOwned::to_owned),
        bundle_hash: bundle_hash.to_owned(),
        link_set_manifest_hash: link_set_manifest_hash.to_owned(),
        content_key_commitment: content_key_commitment.to_owned(),
    })
}

fn content_head_leaf(
    sequence: u64,
    prev_hash: Option<&str>,
    write_header_hash: String,
    committed_version_vector_hash: String,
) -> TransparencyLeaf {
    TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence,
        prev_hash: prev_hash.map(ToOwned::to_owned),
        write_header_hash,
        committed_version_vector_hash,
    })
}

fn keyed_plaintext_hash(
    dek: &[u8; 32],
    content_key_epoch: u64,
    update_id: &str,
    plaintext: &[u8],
) -> String {
    let info_val = json!({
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

struct WriteHeaderValueInput<'a> {
    update_id: &'a str,
    content_key_epoch: u64,
    access_manifest_hash: &'a str,
    target_hash: &'a str,
    ciphertext_hash: &'a str,
    metadata_hash: &'a str,
    nonce_domain_hash: &'a str,
    writer_device_id: &'a str,
    writer_fp: &'a str,
    writer_sec: &'a [u8],
    signed_at: &'a str,
}

fn sign_write_header_value(input: &WriteHeaderValueInput<'_>) -> (Value, String) {
    let unsigned = json!({
        "accessManifestHash": input.access_manifest_hash,
        "ciphertextHash": input.ciphertext_hash,
        "contentKeyEpoch": input.content_key_epoch,
        "contentRecordId": input.update_id,
        "dependencyManifestHashes": [],
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "metadataHash": input.metadata_hash,
        "nonceDomainHash": input.nonce_domain_hash,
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
    let sig = sign_canonical_domain(
        KeyingHashDomain::WriteHeaderSigning,
        &unsigned,
        input.writer_sec,
    );
    let mut signed = unsigned;
    signed["signature"] = Value::String(sig);
    let hash = hash_canonical_domain(KeyingHashDomain::WriteHeader, &signed);
    (signed, hash)
}

pub(super) struct SignedPolicyStateFixture {
    pub(super) state_json: String,
    pub(super) state_value: Value,
    pub(super) state_hash: String,
    pub(super) referenced_head: Value,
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
    let unsigned = json!({
        "encapsulationPublicKey": enc_b64,
        "externalAuthority": Value::Null,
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
    signed["signature"] = Value::String(encode_canonical_base64(&sig));
    signed["stateHash"] = Value::String(state_hash.clone());
    let state_json = crate::sync::artifact_from_json(&signed)
        .expect("signed state")
        .json;
    let referenced_head = json!({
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

pub(super) struct PeerClaimInsertInput<'a> {
    pub(super) salt_byte: u8,
    pub(super) author_user_id: &'a str,
    pub(super) author_device_id: &'a str,
    pub(super) author_pub: &'a [u8],
    pub(super) author_sec: &'a [u8],
    pub(super) signed_at: &'a str,
    pub(super) forge_signature: bool,
}

pub(super) fn sign_and_insert_peer_claim(doc: &LoroDoc, input: &PeerClaimInsertInput<'_>) -> u64 {
    let salt = encode_lower_hex(&[input.salt_byte; 16]);
    let peer_id = derive_peer_claim_peer_id(input.author_pub, DOC_ID, &salt).expect("peer id");
    doc.set_peer_id(peer_id).expect("set peer id");
    let mut claim = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer_id.to_string(),
            peer_salt: salt,
            author_user_id: input.author_user_id.to_owned(),
            author_device_id: input.author_device_id.to_owned(),
            author_key_fingerprint: encode_lower_hex(&sha256_bytes(input.author_pub)),
            signed_at: input.signed_at.to_owned(),
        },
        input.author_pub,
        input.author_sec,
        &[],
        true,
    )
    .expect("sign claim");
    if input.forge_signature {
        let mut sig_bytes = decode_canonical_base64(&claim.signature).expect("sig");
        sig_bytes[0] ^= 0xff;
        claim.signature = encode_canonical_base64(&sig_bytes);
    }
    doc.get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(
            &peer_claim_metadata_key(peer_id),
            encode_signed_document_peer_claim(&claim).expect("encode claim"),
        )
        .expect("insert claim");
    peer_id
}

struct ProvenanceUpdateBuildInput<'a> {
    update_id: &'a str,
    sequence: u64,
    prev_wh_hash: Option<&'a str>,
    dek: &'a [u8; 32],
    content_key_epoch: u64,
    access_manifest_hash: &'a str,
    writer_device_id: &'a str,
    writer_pub: &'a [u8],
    writer_sec: &'a [u8],
    signed_at: &'a str,
    created_at: &'a str,
    loro_bytes: &'a [u8],
    frontier: &'a loro::VersionVector,
}

fn finalize_provenance_update_entry(
    input: &ProvenanceUpdateBuildInput<'_>,
) -> (ProvenanceUpdateEntry, TransparencyLeaf, String) {
    let meta = get_import_blob_metadata(input.loro_bytes).expect("update meta");
    let pt_hash = keyed_plaintext_hash(
        input.dek,
        input.content_key_epoch,
        input.update_id,
        input.loro_bytes,
    );
    let metadata_hash = compute_document_content_record_metadata_hash(
        DOC_ID,
        input.update_id,
        &meta.partial_start_version_vector,
        &meta.partial_end_version_vector,
        &meta.dependency_version_vector,
        &pt_hash,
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
    let (wh_signed, wh_hash) = sign_write_header_value(&WriteHeaderValueInput {
        update_id: input.update_id,
        content_key_epoch: input.content_key_epoch,
        access_manifest_hash: input.access_manifest_hash,
        target_hash: &encode_lower_hex(&[0x33; 32]),
        ciphertext_hash: &encode_lower_hex(&[0x44; 32]),
        metadata_hash: &metadata_hash,
        nonce_domain_hash: &nonce_domain_hash,
        writer_device_id: input.writer_device_id,
        writer_fp: &encode_lower_hex(&sha256_bytes(input.writer_pub)),
        writer_sec: input.writer_sec,
        signed_at: input.signed_at,
    });
    let wh_json = crate::sync::artifact_from_json(&wh_signed)
        .expect("wh json")
        .json;
    let cvv_hash = compute_vv_hash(input.frontier);
    let leaf = content_head_leaf(
        input.sequence,
        input.prev_wh_hash,
        wh_hash.clone(),
        cvv_hash.clone(),
    );
    let entry = ProvenanceUpdateEntry {
        update_id: input.update_id.to_owned(),
        sequence: input.sequence,
        created_at: input.created_at.to_owned(),
        plaintext_base64: encode_canonical_base64(input.loro_bytes),
        plaintext_hash: pt_hash,
        partial_start_version_vector: meta.partial_start_version_vector,
        partial_end_version_vector: meta.partial_end_version_vector,
        dependency_version_vector: meta.dependency_version_vector,
        write_header_json: wh_json,
        content_head: ProvenanceContentHead {
            sequence: input.sequence,
            prev_hash: input.prev_wh_hash.map(ToOwned::to_owned),
            committed_version_vector_hash: cvv_hash,
        },
    };
    (entry, leaf, wh_hash)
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
    let doc_a = LoroDoc::new();
    let peer_a = sign_and_insert_peer_claim(
        &doc_a,
        &PeerClaimInsertInput {
            salt_byte: 0xa1,
            author_user_id: ALICE_ID,
            author_device_id: alpha_signer_id,
            author_pub: &keys.alpha_sig_pub,
            author_sec: &keys.alpha_sig_sec,
            signed_at: "2026-06-01T00:01:00.000Z",
            forge_signature: false,
        },
    );
    doc_a.get_text("body").insert(0, "hello").expect("insert");
    doc_a.commit();
    let u1_bytes = doc_a
        .export(loro::ExportMode::updates(&loro::VersionVector::new()))
        .expect("export u1");
    let u1_frontier = doc_a.oplog_vv();
    let (entry, leaf, u1_wh_hash) = finalize_provenance_update_entry(&ProvenanceUpdateBuildInput {
        update_id: U1_ID,
        sequence: 1,
        prev_wh_hash: None,
        dek,
        content_key_epoch,
        access_manifest_hash,
        writer_device_id: alpha_signer_id,
        writer_pub: &keys.alpha_sig_pub,
        writer_sec: &keys.alpha_sig_sec,
        signed_at: "2026-06-01T00:01:00.000Z",
        created_at: "2026-06-01T00:01:01.000Z",
        loro_bytes: &u1_bytes,
        frontier: &u1_frontier,
    });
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

pub(super) fn build_second_update(
    input: &SecondUpdateInput<'_>,
) -> (ProvenanceUpdateEntry, TransparencyLeaf) {
    let keys = input.keys;
    let doc_b = LoroDoc::new();
    doc_b.import(input.u1_bytes).expect("import u1");
    let claim_b_device_id = if input.revoke_dev_b == RevokeDevBMode::PeerClaimOnly {
        input.identity.beta_signer_id.clone()
    } else {
        format!("device:{DEV_B_ID}:{}", input.identity.beta_state_hash)
    };
    let _peer_b = sign_and_insert_peer_claim(
        &doc_b,
        &PeerClaimInsertInput {
            salt_byte: 0xb2,
            author_user_id: ALICE_ID,
            author_device_id: &claim_b_device_id,
            author_pub: &keys.beta_sig_pub,
            author_sec: &keys.beta_sig_sec,
            signed_at: "2026-06-01T00:02:00.000Z",
            forge_signature: input.forge_peer_claim_b,
        },
    );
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
    let (entry, leaf, _) = finalize_provenance_update_entry(&ProvenanceUpdateBuildInput {
        update_id: U2_ID,
        sequence: 2,
        prev_wh_hash: Some(input.u1_wh_hash),
        dek: input.dek,
        content_key_epoch: input.content_key_epoch,
        access_manifest_hash: input.access_manifest_hash,
        writer_device_id: u2_signer_id,
        writer_pub: u2_pub,
        writer_sec: u2_sec,
        signed_at: "2026-06-01T00:02:00.000Z",
        created_at: "2026-06-01T00:02:01.000Z",
        loro_bytes: &u2_bytes,
        frontier: &doc_b.oplog_vv(),
    });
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

struct SignedAccessManifestSpec<'a> {
    object_kind: TransparencyManifestObjectKind,
    object_id: &'a str,
    event_type: &'a str,
    event_id: String,
    epoch: u64,
    previous_manifest_hash: Option<&'a str>,
    dependency_manifest_hashes: &'a [&'a str],
    referenced_principal_heads: &'a [Value],
    signed_at: String,
    body: Value,
}

fn build_signed_access_manifest_part(
    keys: &FixtureKeys,
    alpha_signer_id: &str,
    spec: &SignedAccessManifestSpec<'_>,
) -> (String, String, TransparencyLeaf) {
    let alpha_fp = encode_lower_hex(&sha256_bytes(&keys.alpha_sig_pub));
    let zero_h = encode_lower_hex(&[0x33; 32]);
    let kind_str = spec.object_kind.as_str();
    let body_hash = hash_canonical_domain(KeyingHashDomain::AccessEventBody, &spec.body);
    let ev_unsigned = json!({
        "bodyHash": body_hash,
        "dependencyManifestHashes": spec.dependency_manifest_hashes,
        "eventId": spec.event_id,
        "eventType": spec.event_type,
        "objectId": spec.object_id,
        "objectKind": kind_str,
        "organizationId": ORG_ID,
        "previousManifestHash": spec.previous_manifest_hash,
        "signedAt": spec.signed_at,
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
    ev_signed["signature"] = Value::String(ev_sig);
    let event_hash = hash_canonical_domain(KeyingHashDomain::AccessEvent, &ev_signed);
    let manifest = json!({
        "epoch": spec.epoch,
        "eventHash": event_hash,
        "grantRoot": zero_h,
        "keyTargetHash": zero_h,
        "objectId": spec.object_id,
        "objectKind": kind_str,
        "organizationId": ORG_ID,
        "previousManifestHash": spec.previous_manifest_hash,
        "referencedPrincipalHeads": spec.referenced_principal_heads,
        "referencedUserDeviceHeads": [],
        "structuralHash": zero_h,
        "version": 1,
    });
    let manifest_hash = hash_canonical_domain(KeyingHashDomain::AccessManifest, &manifest);
    let bundle_val = json!({
        "body": spec.body,
        "event": ev_signed,
        "manifest": manifest,
    });
    let bundle_json = crate::sync::artifact_from_json(&bundle_val)
        .expect("manifest bundle")
        .json;
    let leaf = access_manifest_head_leaf(
        spec.object_kind,
        spec.object_id,
        spec.epoch,
        spec.previous_manifest_hash,
        manifest_hash.clone(),
    );
    (bundle_json, manifest_hash, leaf)
}

pub(super) fn build_container_access_manifest_part(
    keys: &FixtureKeys,
    alpha_signer_id: &str,
) -> (String, String, TransparencyLeaf) {
    let ctr_id = "ctr-prov-test";
    build_signed_access_manifest_part(
        keys,
        alpha_signer_id,
        &SignedAccessManifestSpec {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: ctr_id,
            event_type: "container.create",
            event_id: "00000000-0000-4000-8000-000000000900".to_owned(),
            epoch: 1,
            previous_manifest_hash: None,
            dependency_manifest_hashes: &[],
            referenced_principal_heads: &[],
            signed_at: "2026-06-01T00:00:02.500Z".to_owned(),
            body: json!({
                "containerKeyEpochId": Value::Null,
                "containerKeyPublicKey": Value::Null,
                "directGrants": [],
                "eventType": "container.create",
                "metadataDocumentId": format!("meta-{ctr_id}"),
                "parentContainerId": Value::Null,
                "parentManifestHash": Value::Null,
                "referencedPrincipalHeads": [],
                "referencedUserDeviceHeads": [],
                "systemSlot": Value::Null,
            }),
        },
    )
}

pub(super) struct DocManifestEpochInput<'a> {
    pub(super) keys: &'a FixtureKeys,
    pub(super) alpha_signer_id: &'a str,
    pub(super) ctr_manifest_hash: &'a str,
    pub(super) epoch: u64,
    pub(super) previous_manifest_hash: Option<&'a str>,
    pub(super) referenced_principal_heads: &'a [Value],
}

pub(super) fn build_doc_access_manifest_epoch(
    input: &DocManifestEpochInput<'_>,
) -> (String, String, TransparencyLeaf) {
    build_signed_access_manifest_part(
        input.keys,
        input.alpha_signer_id,
        &SignedAccessManifestSpec {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: DOC_ID,
            event_type: "document.link",
            event_id: format!("00000000-0000-4000-8000-00000000090{}", input.epoch),
            epoch: input.epoch,
            previous_manifest_hash: input.previous_manifest_hash,
            dependency_manifest_hashes: &[input.ctr_manifest_hash],
            referenced_principal_heads: input.referenced_principal_heads,
            signed_at: format!("2026-06-01T00:00:0{}.000Z", 2 + input.epoch),
            body: json!({
                "blobRewraps": [],
                "containerId": "ctr-prov-test",
                "containerManifestHash": input.ctr_manifest_hash,
                "eventType": "document.link",
            }),
        },
    )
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
) -> (Value, String, TransparencyLeaf) {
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
    let (wh_signed, wh_hash) = sign_write_header_value(&WriteHeaderValueInput {
        update_id: input.update_id,
        content_key_epoch: 2,
        access_manifest_hash: input.doc_mh,
        target_hash: input.target_hash,
        ciphertext_hash: &enc.ciphertext_hash,
        metadata_hash: &enc.metadata_hash,
        nonce_domain_hash: &enc.nonce_domain_hash,
        writer_device_id: input.writer_device_id,
        writer_fp: input.writer_fp,
        writer_sec: input.writer_sec,
        signed_at: input.signed_at,
    });
    let cvv = compute_vv_hash(input.full_frontier);
    let leaf = content_head_leaf(
        input.sequence,
        input.prev_wh_hash,
        wh_hash.clone(),
        cvv.clone(),
    );
    let wire = json!({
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
