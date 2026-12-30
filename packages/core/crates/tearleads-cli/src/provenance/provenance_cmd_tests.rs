//! Tests for `tearleads provenance export|verify` CLI argument validation and
//! 100% offline `.tlproof` v1 verification (valid + tampered bundles).

use std::collections::BTreeMap;
use std::fs;

use loro::LoroDoc;
use serde_json::Value;
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::{hkdf_sha256, hmac_sha256, sha256_bytes};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::document::peer_claim::{
    DOCUMENT_PEER_CLAIM_VERSION, DocumentPeerClaimPayload, derive_peer_claim_peer_id,
    encode_signed_document_peer_claim, peer_claim_metadata_key, sign_document_peer_claim,
};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_core::provenance::{
    ProvenanceBundle, ProvenanceContentHead, ProvenanceUpdateEntry, ProvenanceUserIdentity,
    serialize_provenance_bundle,
};
use tearleads_core::transparency::{
    DocumentContentHeadLeaf, DocumentContentKeyBundleLeaf, GenesisSnapshotAnchor, LogProofBundle,
    PinnedWitnessKey, TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyProofEnvelope,
    TransparencyTrustManifest, TrustedTransparencyLog, UnsignedRootIdentityPop,
    UnsignedTransparencyCheckpoint, UserDeviceStateHeadLeaf, WitnessCosignatureAlgorithm,
    compute_committed_version_vector_hash, ed25519_public_key_from_seed,
    rfc6962_create_inclusion_proof, rfc6962_merkle_root, serialize_transparency_trust_manifest,
    sign_root_identity_pop, sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
};
use tearleads_engine::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use tearleads_engine::crdt::get_import_blob_metadata;
use tearleads_engine::sync::crypto_records::{
    CONTENT_RECORD_ENCRYPTION_SUITE, compute_content_record_nonce_domain_hash,
    compute_document_content_record_metadata_hash, derive_document_content_key_commitment,
};

use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;

use crate::args::{Command, ProvenanceCommand, parse_cli_args};
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{MockIo, TempDirGuard, argv};

const API_ORIGIN: &str = "https://api.tearleads.test";
const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
const DOC_ID: &str = "22222222-2222-4222-8222-222222222222";
const ALICE_ID: &str = "33333333-3333-4333-8333-333333333333";
const DEV_ID: &str = "44444444-4444-4444-8444-444444444444";
const U1_ID: &str = "66666666-6666-4666-8666-666666666666";
const LOG_ID: &str = "transparency.tearleads.com/v1/local";
const WITNESS_ID: &str = "witness.tearleads.test";

fn sign_domain(domain: KeyingHashDomain, payload: &Value, sk: &[u8]) -> String {
    let canonical = tearleads_engine::sync::artifact_from_json(payload).expect("canon");
    let parsed = parse_canonical_json(&canonical.json).expect("parse");
    let frame = tearleads_core::canonical::encode_domain_payload(domain, &parsed);
    encode_canonical_base64(&ml_dsa87_sign(&frame, sk, &[], &[], true).expect("sign"))
}

fn hash_domain(domain: KeyingHashDomain, payload: &Value) -> String {
    let canonical = tearleads_engine::sync::artifact_from_json(payload).expect("canon");
    let parsed = parse_canonical_json(&canonical.json).expect("parse");
    encode_lower_hex(&keying_domain_hash(domain, &parsed))
}

fn keyed_pt_hash(dek: &[u8; 32], update_id: &str, plaintext: &[u8]) -> String {
    let info_val = serde_json::json!({
        "domain": "tearleads.document.content-record-plaintext-hash-key-info",
        "payload": {
            "contentKeyEpoch": 1,
            "contentRecordId": update_id,
            "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
            "objectId": DOC_ID,
            "objectKind": "document",
            "organizationId": ORG_ID,
            "version": 1
        }
    });
    let info = tearleads_engine::sync::artifact_from_json(&info_val)
        .expect("info")
        .json;
    let mac_key = hkdf_sha256(
        dek,
        b"tearleads.document.content-record-hkdf-salt",
        info.as_bytes(),
        32,
    )
    .expect("hkdf");
    let domain = b"tearleads.document.content-record-plaintext";
    let mut framed = Vec::with_capacity(4 + domain.len() + plaintext.len());
    let domain_len = u32::try_from(domain.len()).expect("domain len");
    framed.extend_from_slice(&domain_len.to_be_bytes());
    framed.extend_from_slice(domain);
    framed.extend_from_slice(plaintext);
    encode_lower_hex(&*hmac_sha256(mac_key.as_slice(), &framed).expect("hmac"))
}

struct CliFixtureKeys {
    log_pub: Vec<u8>,
    log_sec: Vec<u8>,
    witness_seed: [u8; 32],
    witness_pub: [u8; 32],
    root_pub: Vec<u8>,
    root_sec: Vec<u8>,
    rec_pub: Vec<u8>,
    dev_sig_pub: Vec<u8>,
    dev_sig_sec: Vec<u8>,
    dev_kem_pub: Vec<u8>,
    enc_pub: Vec<u8>,
}

impl CliFixtureKeys {
    fn generate() -> Self {
        let (log_pub, log_sec) = ml_dsa87_keygen(&[0x11; 32]).expect("log kg");
        let witness_seed = [0x12_u8; 32];
        let witness_pub = ed25519_public_key_from_seed(&witness_seed);
        let (root_pub, root_sec) = ml_dsa87_keygen(&[0x13; 32]).expect("root kg");
        let (rec_pub, _) = ml_kem1024_keygen(&[0x14; 64]).expect("rec kg");
        let (dev_sig_pub, dev_sig_sec) = ml_dsa87_keygen(&[0x15; 32]).expect("dev kg");
        let (dev_kem_pub, _) = ml_kem1024_keygen(&[0x16; 64]).expect("dev epk");
        let (enc_pub, _) = ml_kem1024_keygen(&[0x17; 64]).expect("enc pk");
        Self {
            log_pub,
            log_sec,
            witness_seed,
            witness_pub,
            root_pub,
            root_sec,
            rec_pub,
            dev_sig_pub,
            dev_sig_sec,
            dev_kem_pub,
            enc_pub,
        }
    }
}

struct CliIdentityPart {
    pop_json: String,
    link_json: String,
    signer_dev: String,
    dev_fp: String,
    pop_leaf: TransparencyLeaf,
    dev_leaf: TransparencyLeaf,
}

fn build_cli_identity_part(keys: &CliFixtureKeys) -> CliIdentityPart {
    let root_sig_fp = encode_lower_hex(&sha256_bytes(&keys.root_pub));
    let root_rec_fp = encode_lower_hex(&sha256_bytes(&keys.rec_pub));
    let dev_fp = encode_lower_hex(&sha256_bytes(&keys.dev_sig_pub));
    let enc_fp = encode_lower_hex(&sha256_bytes(&keys.enc_pub));
    let bundle_fp =
        user_identity_bundle_fingerprint(API_ORIGIN, ALICE_ID, &keys.root_pub, &keys.rec_pub);
    let pop = sign_root_identity_pop(
        UnsignedRootIdentityPop {
            user_id: ALICE_ID.to_owned(),
            identity_trust_domain: API_ORIGIN.to_owned(),
            root_signing_key_fingerprint: root_sig_fp.clone(),
            root_recovery_key_fingerprint: root_rec_fp.clone(),
            identity_bundle_fingerprint: bundle_fp,
            signed_at: "2026-06-01T00:00:00.000Z".to_owned(),
        },
        &keys.root_sec,
        &[],
        true,
    )
    .expect("pop");
    let pop_json = pop.to_canonical_json().expect("pop json");
    let pop_leaf = tearleads_core::transparency::verify_root_identity_pop(
        &pop_json,
        &keys.root_pub,
        &keys.rec_pub,
        API_ORIGIN,
        Some(ALICE_ID),
    )
    .expect("verify pop")
    .to_transparency_leaf();

    let zero_h = encode_lower_hex(&[0x11; 32]);
    let dev_unsigned = serde_json::json!({
        "devices": [{
            "addedAt": "2026-06-01T00:00:01.000Z",
            "deviceId": DEV_ID,
            "encapsulationKeyFingerprint": encode_lower_hex(&sha256_bytes(&keys.dev_kem_pub)),
            "encryptedDescriptor": Value::Null,
            "encryptedLabel": Value::Null,
            "signingKeyFingerprint": dev_fp,
        }],
        "keyEnvelopesHash": zero_h,
        "keyEpoch": 1,
        "prevStateHash": Value::Null,
        "rootRecoveryKeyFingerprint": root_rec_fp,
        "rootSigningKeyFingerprint": root_sig_fp,
        "sealedUserKeyringHash": Value::Null,
        "signedAt": "2026-06-01T00:00:01.000Z",
        "signerDeviceId": Value::Null,
        "signerKeyFingerprint": root_sig_fp,
        "signerKind": "root",
        "suite": "tearleads.user-device-state.ml-dsa87-ml-kem1024.v1",
        "userEncryptionKeyFingerprint": enc_fp,
        "userId": ALICE_ID,
        "version": 1,
    });
    let state_hash = hash_domain(KeyingHashDomain::UserDeviceState, &dev_unsigned);
    let mut dev_signed = dev_unsigned.clone();
    dev_signed["signature"] = Value::String(sign_domain(
        KeyingHashDomain::UserDeviceStateSigning,
        &dev_unsigned,
        &keys.root_sec,
    ));
    let link_val = serde_json::json!({
        "addedDeviceKeys": [{
            "deviceId": DEV_ID,
            "encapsulationPublicKey": encode_canonical_base64(&keys.dev_kem_pub),
            "signingPublicKey": encode_canonical_base64(&keys.dev_sig_pub),
        }],
        "state": dev_signed,
        "userEncryptionPublicKey": encode_canonical_base64(&keys.enc_pub),
    });
    let link_json = tearleads_engine::sync::artifact_from_json(&link_val)
        .expect("link")
        .json;
    let dev_leaf = TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: ALICE_ID.to_owned(),
        device_state_version: 1,
        prev_hash: None,
        state_hash: state_hash.clone(),
        key_epoch: 1,
        user_encryption_key_fingerprint: enc_fp,
    });
    CliIdentityPart {
        pop_json,
        link_json,
        signer_dev: format!("device:{DEV_ID}:{state_hash}"),
        dev_fp,
        pop_leaf,
        dev_leaf,
    }
}

fn build_cli_ckb(
    keys: &CliFixtureKeys,
    identity: &CliIdentityPart,
    dek: &[u8; 32],
    mh: &str,
    th: &str,
) -> (String, TransparencyLeaf) {
    let commitment = derive_document_content_key_commitment(DOC_ID, 1, dek).expect("comm");
    let ckb_unsigned = serde_json::json!({
        "authorizingManifestHashes": [th],
        "contentKeyCommitment": commitment,
        "contentKeyEpoch": 1,
        "documentId": DOC_ID,
        "linkSetManifestHash": mh,
        "openingContainerManifestHashes": [th],
        "organizationId": ORG_ID,
        "predecessorBridgeHash": Value::Null,
        "sealedKeyringHash": Value::Null,
        "signedAt": "2026-06-01T00:00:02.000Z",
        "signerDeviceId": identity.signer_dev,
        "signerKeyFingerprint": identity.dev_fp,
        "signerUserId": ALICE_ID,
        "version": 1,
    });
    let mut ckb_signed = ckb_unsigned.clone();
    ckb_signed["signature"] = Value::String(sign_domain(
        KeyingHashDomain::DocumentContentKeyBundleSigning,
        &ckb_unsigned,
        &keys.dev_sig_sec,
    ));
    let ckb_hash = hash_domain(KeyingHashDomain::DocumentContentKeyBundle, &ckb_signed);
    let ckb_json = tearleads_engine::sync::artifact_from_json(&ckb_signed)
        .expect("ckb")
        .json;
    let ckb_leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        content_key_epoch: 1,
        prev_hash: None,
        bundle_hash: ckb_hash,
        link_set_manifest_hash: mh.to_owned(),
        content_key_commitment: commitment,
    });
    (ckb_json, ckb_leaf)
}

fn build_cli_write_header(
    keys: &CliFixtureKeys,
    identity: &CliIdentityPart,
    vv_bounds: (&str, &str, &str),
    pt_hash: &str,
    mh: &str,
    th: &str,
) -> (String, String) {
    let (start_vv, end_vv, dep_vv) = vv_bounds;
    let metadata_hash = compute_document_content_record_metadata_hash(
        DOC_ID, U1_ID, start_vv, end_vv, dep_vv, pt_hash,
    )
    .expect("mh");
    let ndh = compute_content_record_nonce_domain_hash(1, ORG_ID, "document", DOC_ID, 1, U1_ID)
        .expect("ndh");
    let wh_unsigned = serde_json::json!({
        "accessManifestHash": mh,
        "ciphertextHash": encode_lower_hex(&[0x44; 32]),
        "contentKeyEpoch": 1,
        "contentRecordId": U1_ID,
        "dependencyManifestHashes": [],
        "encryptionSuite": CONTENT_RECORD_ENCRYPTION_SUITE,
        "metadataHash": metadata_hash,
        "nonceDomainHash": ndh,
        "objectId": DOC_ID,
        "objectKind": "document",
        "organizationId": ORG_ID,
        "signedAt": "2026-06-01T00:01:00.000Z",
        "targetHash": th,
        "version": 1,
        "writerDeviceId": identity.signer_dev,
        "writerKeyFingerprint": identity.dev_fp,
        "writerUserId": ALICE_ID,
    });
    let mut wh_signed = wh_unsigned.clone();
    wh_signed["signature"] = Value::String(sign_domain(
        KeyingHashDomain::WriteHeaderSigning,
        &wh_unsigned,
        &keys.dev_sig_sec,
    ));
    let wh_hash = hash_domain(KeyingHashDomain::WriteHeader, &wh_signed);
    let wh_json = tearleads_engine::sync::artifact_from_json(&wh_signed)
        .expect("wh")
        .json;
    (wh_json, wh_hash)
}

fn build_cli_ckb_and_update(
    keys: &CliFixtureKeys,
    identity: &CliIdentityPart,
    dek: &[u8; 32],
) -> (
    String,
    TransparencyLeaf,
    ProvenanceUpdateEntry,
    TransparencyLeaf,
) {
    let mh = encode_lower_hex(&[0x22; 32]);
    let th = encode_lower_hex(&[0x33; 32]);
    let (ckb_json, ckb_leaf) = build_cli_ckb(keys, identity, dek, &mh, &th);

    let peer_salt = encode_lower_hex(&[0xc1; 16]);
    let peer = derive_peer_claim_peer_id(&keys.dev_sig_pub, DOC_ID, &peer_salt).expect("peer");
    let doc = LoroDoc::new();
    doc.set_peer_id(peer).expect("set peer");
    let claim = sign_document_peer_claim(
        DocumentPeerClaimPayload {
            version: DOCUMENT_PEER_CLAIM_VERSION,
            document_id: DOC_ID.to_owned(),
            peer_id: peer.to_string(),
            peer_salt,
            author_user_id: ALICE_ID.to_owned(),
            author_device_id: identity.signer_dev.clone(),
            author_key_fingerprint: identity.dev_fp.clone(),
            signed_at: "2026-06-01T00:01:00.000Z".to_owned(),
        },
        &keys.dev_sig_pub,
        &keys.dev_sig_sec,
        &[],
        true,
    )
    .expect("claim");
    doc.get_map(DOCUMENT_METADATA_MAP_KEY)
        .insert(
            &peer_claim_metadata_key(peer),
            encode_signed_document_peer_claim(&claim).expect("enc claim"),
        )
        .expect("ins claim");
    doc.get_text("body").insert(0, "verified").expect("ins");
    doc.commit();
    let u1_bytes = doc
        .export(loro::ExportMode::updates(&loro::VersionVector::new()))
        .expect("exp");
    let u1_meta = get_import_blob_metadata(&u1_bytes).expect("meta");
    let pt_hash = keyed_pt_hash(dek, U1_ID, &u1_bytes);
    let (wh_json, wh_hash) = build_cli_write_header(
        keys,
        identity,
        (
            &u1_meta.partial_start_version_vector,
            &u1_meta.partial_end_version_vector,
            &u1_meta.dependency_version_vector,
        ),
        &pt_hash,
        &mh,
        &th,
    );
    let vv = doc.oplog_vv();
    let owned: Vec<(String, u32)> = vv
        .iter()
        .map(|(&p, &c)| (p.to_string(), u32::try_from(c).expect("counter")))
        .collect();
    let refs: Vec<(&str, u32)> = owned.iter().map(|(p, c)| (p.as_str(), *c)).collect();
    let cvv = compute_committed_version_vector_hash(ORG_ID, DOC_ID, &refs).expect("cvv");
    let ch_leaf = TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        sequence: 1,
        prev_hash: None,
        write_header_hash: wh_hash,
        committed_version_vector_hash: cvv.clone(),
    });
    let entry = ProvenanceUpdateEntry {
        update_id: U1_ID.to_owned(),
        sequence: 1,
        created_at: "2026-06-01T00:01:01.000Z".to_owned(),
        plaintext_base64: encode_canonical_base64(&u1_bytes),
        plaintext_hash: pt_hash,
        partial_start_version_vector: u1_meta.partial_start_version_vector,
        partial_end_version_vector: u1_meta.partial_end_version_vector,
        dependency_version_vector: u1_meta.dependency_version_vector,
        write_header_json: wh_json,
        content_head: ProvenanceContentHead {
            sequence: 1,
            prev_hash: None,
            committed_version_vector_hash: cvv,
        },
    };
    (ckb_json, ckb_leaf, entry, ch_leaf)
}

fn build_cli_tlproof_fixture() -> (String, String) {
    let keys = CliFixtureKeys::generate();
    let identity = build_cli_identity_part(&keys);
    let dek = [0x77_u8; 32];
    let (ckb_json, ckb_leaf, update_entry, ch_leaf) =
        build_cli_ckb_and_update(&keys, &identity, &dek);

    let leaves = [identity.pop_leaf, identity.dev_leaf, ckb_leaf, ch_leaf];
    let hashes: Vec<[u8; 32]> = leaves.iter().map(|l| l.leaf_hash().expect("lh")).collect();
    let root = rfc6962_merkle_root(&hashes);
    let mut cp = sign_transparency_checkpoint(
        UnsignedTransparencyCheckpoint {
            log_id: LOG_ID.to_owned(),
            tree_size: hashes.len() as u64,
            log_root: encode_lower_hex(&root),
            map_root: None,
            issued_at: "2026-06-01T00:02:00.000Z".to_owned(),
            log_key_fingerprint: encode_lower_hex(&sha256_bytes(&keys.log_pub)),
        },
        &keys.log_sec,
        &[],
        true,
        None,
    )
    .expect("cp");
    let note_body = cp.unsigned.to_c2sp_note_body().expect("note");
    cp.witness_cosignatures.push(
        sign_witness_cosignature_ed25519(WITNESS_ID, &keys.witness_seed, &note_body, 1_780_272_120)
            .expect("cosig"),
    );
    let inclusions = hashes
        .iter()
        .enumerate()
        .map(|(i, h)| TransparencyInclusionProofEntry {
            leaf_hash: encode_lower_hex(h),
            leaf_index: i as u64,
            audit_path: rfc6962_create_inclusion_proof(&hashes, i as u64)
                .expect("inc")
                .iter()
                .map(|x| encode_lower_hex(x))
                .collect(),
            canonical_leaf_json: None,
        })
        .collect();
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Local,
        global_log: TrustedTransparencyLog {
            log_id: LOG_ID.to_owned(),
            log_ml_dsa87_public_key: keys.log_pub,
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses: vec![PinnedWitnessKey {
                witness_id: WITNESS_ID.to_owned(),
                algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
                public_key: keys.witness_pub.to_vec(),
            }],
            required_witnesses: 1,
            max_colluding_faults: 0,
        },
        org_shards: BTreeMap::new(),
    };
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest");
    let mut content_keys = BTreeMap::new();
    let _ = content_keys.insert(1_u64, encode_canonical_base64(&dek));
    let bundle = ProvenanceBundle {
        api_origin: API_ORIGIN.to_owned(),
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        exported_at: "2026-06-01T00:02:05.000Z".to_owned(),
        trust_manifest: Some(manifest),
        user_identities: vec![ProvenanceUserIdentity {
            user_id: ALICE_ID.to_owned(),
            root_signing_public_key: encode_canonical_base64(&keys.root_pub),
            root_recovery_public_key: encode_canonical_base64(&keys.rec_pub),
            root_identity_pop_json: identity.pop_json,
            device_state_chain: vec![identity.link_json],
        }],
        principal_policies: Vec::new(),
        container_manifests: Vec::new(),
        document_manifests: Vec::new(),
        content_key_bundles: vec![ckb_json],
        content_keys,
        updates: vec![update_entry],
        historical_checkpoints: Vec::new(),
        transparency_proof: TransparencyProofEnvelope {
            logs: vec![LogProofBundle {
                log_id: LOG_ID.to_owned(),
                current_checkpoint: cp.clone(),
                witnessed_checkpoint: cp,
                witness_consistency_proof: Vec::new(),
                client_consistency_proof: Vec::new(),
                client_witness_consistency_proof: Vec::new(),
                inclusions,
            }],
        },
    };
    (
        serialize_provenance_bundle(&bundle).expect("bundle"),
        manifest_json,
    )
}

#[test]
fn parses_and_scopes_provenance_flags_and_rejects_attribution_offline_with_org()
-> Result<(), CliError> {
    let exp = parse_cli_args(&argv(&[
        "provenance",
        "export",
        "/Plan.md",
        "-o",
        "/tmp/out.tlproof",
        "--trust-manifest",
        "/tmp/manifest.json",
        "--force",
        "--json",
    ]))?;
    assert!(matches!(
        exp.command,
        Command::Provenance(ProvenanceCommand::Export {
            force: true,
            json: true,
            ..
        })
    ));

    let ver = parse_cli_args(&argv(&[
        "provenance",
        "verify",
        "/tmp/out.tlproof",
        "--trust-manifest",
        "/tmp/manifest.json",
        "--json",
    ]))?;
    assert!(matches!(
        ver.command,
        Command::Provenance(ProvenanceCommand::Verify { json: true, .. })
    ));

    // Offline provenance verify refuses session/keychain flags.
    assert!(matches!(
        parse_cli_args(&argv(&["provenance", "verify", "a.tlproof", "--key-stdin"])),
        Err(CliError::Usage(_))
    ));
    assert!(matches!(
        parse_cli_args(&argv(&[
            "provenance",
            "verify",
            "a.tlproof",
            "--org",
            "org-1"
        ])),
        Err(CliError::Usage(_))
    ));
    assert!(matches!(
        parse_cli_args(&argv(&[
            "provenance",
            "verify",
            "a.tlproof",
            "--identity",
            "abcd"
        ])),
        Err(CliError::Usage(_))
    ));
    // Export requires -o / --output.
    assert!(matches!(
        parse_cli_args(&argv(&["provenance", "export", "doc-1"])),
        Err(CliError::Usage(_))
    ));
    // PR #4700 R4 follow-up: attribution --offline cannot combine with --org.
    assert!(matches!(
        parse_cli_args(&argv(&[
            "attribution",
            "doc-1",
            "--offline",
            "--org",
            "org-1"
        ])),
        Err(CliError::Usage(_))
    ));
    Ok(())
}

#[test]
fn cli_provenance_verify_runs_completely_offline_and_refuses_tampered_bundle()
-> Result<(), CliError> {
    let dir = TempDirGuard::new("cli-prov-verify")?;
    let (bundle_json, manifest_json) = build_cli_tlproof_fixture();
    let bundle_path = dir.path().join("doc.tlproof");
    let manifest_path = dir.path().join("manifest.json");
    fs::write(&bundle_path, &bundle_json).expect("write bundle");
    fs::write(&manifest_path, &manifest_json).expect("write manifest");

    // Empty env with zero keychain credentials and zero network calls.
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::default()),
        http_factory: NativeHttpFactory,
        data_dir: Some(dir.path().to_path_buf()),
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };
    let mut io = MockIo::new();
    run_cli(
        &argv(&[
            "provenance",
            "verify",
            bundle_path.to_str().expect("utf8"),
            "--trust-manifest",
            manifest_path.to_str().expect("utf8"),
            "--json",
        ]),
        &mut env,
        &mut io,
    )?;
    let parsed: Value = serde_json::from_str(&io.stdout_str()).expect("json stdout");
    assert_eq!(parsed["documentId"].as_str(), Some(DOC_ID));
    assert_eq!(parsed["usedEmbeddedTrustManifest"].as_bool(), Some(false));
    assert_eq!(parsed["updates"].as_array().map(Vec::len), Some(1));

    // Human-readable output path works too.
    let mut io_text = MockIo::new();
    run_cli(
        &argv(&[
            "provenance",
            "verify",
            bundle_path.to_str().expect("utf8"),
            "--trust-manifest",
            manifest_path.to_str().expect("utf8"),
        ]),
        &mut env,
        &mut io_text,
    )?;
    assert!(io_text.stdout_str().contains("status           verified"));

    // Tamper Loro plaintext bytes and confirm non-zero CLI error.
    let mut raw_val: Value = serde_json::from_str(&bundle_json).expect("parse bundle");
    let mut pt = decode_canonical_base64(
        raw_val["updates"][0]["plaintextBase64"]
            .as_str()
            .expect("pt"),
    )
    .expect("b64");
    pt[0] ^= 0x01;
    raw_val["updates"][0]["plaintextBase64"] = Value::String(encode_canonical_base64(&pt));
    let tampered_path = dir.path().join("tampered.tlproof");
    fs::write(
        &tampered_path,
        serde_json::to_string(&raw_val).expect("ser"),
    )
    .expect("write");

    let mut io_bad = MockIo::new();
    let res = run_cli(
        &argv(&[
            "provenance",
            "verify",
            tampered_path.to_str().expect("utf8"),
            "--trust-manifest",
            manifest_path.to_str().expect("utf8"),
        ]),
        &mut env,
        &mut io_bad,
    );
    assert!(res.is_err(), "tampered .tlproof must fail non-zero in CLI");
    Ok(())
}
