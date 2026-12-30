//! Reusable cryptographic fixture builder for `.tlproof` v1 verification tests.

use std::collections::BTreeMap;

use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_core::provenance::{
    ProvenanceBundle, ProvenanceHistoricalCheckpoint, ProvenancePrincipalPolicy,
    ProvenanceUserIdentity, serialize_provenance_bundle,
};
use tearleads_core::transparency::{
    DocumentContentKeyBundleLeaf, GenesisSnapshotAnchor, LogProofBundle, PinnedWitnessKey,
    SignedTransparencyCheckpoint, TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyProofEnvelope,
    TransparencyTrustManifest, TrustedTransparencyLog, UnsignedRootIdentityPop,
    UnsignedTransparencyCheckpoint, UserDeviceStateHeadLeaf, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_merkle_root, serialize_transparency_trust_manifest, sign_root_identity_pop,
    sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
};

use super::test_fixture_updates::{
    DocManifestEpochInput, PolicyStateFixtureInput, SecondUpdateInput,
    build_container_access_manifest_part, build_doc_access_manifest_epoch, build_first_update,
    build_second_update, build_signed_policy_state,
};
use crate::sync::crypto_records::derive_document_content_key_commitment;

pub(super) const API_ORIGIN: &str = "https://api.tearleads.test";
pub(super) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(super) const DOC_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(super) const ALICE_ID: &str = "33333333-3333-4333-8333-333333333333";
pub(super) const DEV_A_ID: &str = "44444444-4444-4444-8444-444444444444";
pub(super) const DEV_B_ID: &str = "55555555-5555-4555-8555-555555555555";
pub(super) const U1_ID: &str = "66666666-6666-4666-8666-666666666666";
pub(super) const U2_ID: &str = "77777777-7777-4777-8777-777777777777";
pub(super) const LOG_ID: &str = "transparency.tearleads.com/v1/local";
pub(super) const WITNESS_ID: &str = "witness.tearleads.test";

pub(super) struct TestFixture {
    pub(super) bundle: ProvenanceBundle,
    pub(super) manifest: TransparencyTrustManifest,
    pub(super) manifest_json: String,
    pub(super) bundle_json: String,
    pub(super) alpha_sig_sec: Vec<u8>,
    pub(super) log_sk: Vec<u8>,
    pub(super) witness_seed: [u8; 32],
    pub(super) leaves: Vec<TransparencyLeaf>,
    pub(super) witnessed_ts_early: u64,
    pub(super) witnessed_ts_final: u64,
}

pub(super) fn sign_canonical_domain(
    domain: KeyingHashDomain,
    payload: &serde_json::Value,
    sk: &[u8],
) -> String {
    let canonical = crate::sync::artifact_from_json(payload).expect("canonical payload");
    let parsed = tearleads_core::canonical::parse_canonical_json(&canonical.json).expect("parse");
    let frame = tearleads_core::canonical::encode_domain_payload(domain, &parsed);
    let sig = ml_dsa87_sign(&frame, sk, &[], &[], true).expect("sign");
    encode_canonical_base64(&sig)
}

pub(super) fn hash_canonical_domain(
    domain: KeyingHashDomain,
    payload: &serde_json::Value,
) -> String {
    let canonical = crate::sync::artifact_from_json(payload).expect("canonical payload");
    let parsed = tearleads_core::canonical::parse_canonical_json(&canonical.json).expect("parse");
    encode_lower_hex(&keying_domain_hash(domain, &parsed))
}

pub(super) struct DeviceLinkInput<'a> {
    pub(super) user_id: &'a str,
    pub(super) root_sig_fp: &'a str,
    pub(super) root_rec_fp: &'a str,
    pub(super) root_sk: &'a [u8],
    pub(super) version: u64,
    pub(super) key_epoch: u64,
    pub(super) prev_state_hash: Option<&'a str>,
    pub(super) devices: &'a [(&'a str, &'a [u8], &'a [u8], &'a str)],
    pub(super) added_keys: &'a [(&'a str, &'a [u8], &'a [u8])],
    pub(super) enc_pk: &'a [u8],
    pub(super) key_epoch_opened: bool,
}

pub(super) fn make_device_link(input: &DeviceLinkInput<'_>) -> (String, String, TransparencyLeaf) {
    let enc_fp = encode_lower_hex(&sha256_bytes(input.enc_pk));
    let zero_h = encode_lower_hex(&[0x11; 32]);
    let dev_entries: Vec<serde_json::Value> = input
        .devices
        .iter()
        .map(|(did, spk, epk, added_at)| {
            serde_json::json!({
                "addedAt": added_at,
                "deviceId": did,
                "encapsulationKeyFingerprint": encode_lower_hex(&sha256_bytes(epk)),
                "encryptedDescriptor": serde_json::Value::Null,
                "encryptedLabel": serde_json::Value::Null,
                "signingKeyFingerprint": encode_lower_hex(&sha256_bytes(spk)),
            })
        })
        .collect();
    let unsigned = serde_json::json!({
        "devices": dev_entries,
        "keyEnvelopesHash": zero_h,
        "keyEpoch": input.key_epoch,
        "prevStateHash": input.prev_state_hash,
        "rootRecoveryKeyFingerprint": input.root_rec_fp,
        "rootSigningKeyFingerprint": input.root_sig_fp,
        "sealedUserKeyringHash": if input.key_epoch > 1 {
            serde_json::Value::String(zero_h.clone())
        } else {
            serde_json::Value::Null
        },
        "signedAt": format!("2026-06-01T00:00:0{}.000Z", input.version),
        "signerDeviceId": serde_json::Value::Null,
        "signerKeyFingerprint": input.root_sig_fp,
        "signerKind": "root",
        "suite": "tearleads.user-device-state.ml-dsa87-ml-kem1024.v1",
        "userEncryptionKeyFingerprint": enc_fp,
        "userId": input.user_id,
        "version": input.version,
    });
    let state_hash = hash_canonical_domain(KeyingHashDomain::UserDeviceState, &unsigned);
    let sig = sign_canonical_domain(
        KeyingHashDomain::UserDeviceStateSigning,
        &unsigned,
        input.root_sk,
    );
    let mut signed = unsigned;
    signed["signature"] = serde_json::Value::String(sig);
    let added_list: Vec<serde_json::Value> = input
        .added_keys
        .iter()
        .map(|(did, spk, epk)| {
            serde_json::json!({
                "deviceId": did,
                "encapsulationPublicKey": encode_canonical_base64(epk),
                "signingPublicKey": encode_canonical_base64(spk),
            })
        })
        .collect();
    let link = serde_json::json!({
        "addedDeviceKeys": added_list,
        "state": signed,
        "userEncryptionPublicKey": if input.key_epoch_opened {
            serde_json::Value::String(encode_canonical_base64(input.enc_pk))
        } else {
            serde_json::Value::Null
        },
    });
    let link_json = crate::sync::artifact_from_json(&link)
        .expect("link json")
        .json;
    let leaf = TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
        user_id: input.user_id.to_owned(),
        device_state_version: input.version,
        prev_hash: input.prev_state_hash.map(ToOwned::to_owned),
        state_hash: state_hash.clone(),
        key_epoch: input.key_epoch,
        user_encryption_key_fingerprint: enc_fp,
    });
    (link_json, state_hash, leaf)
}

pub(super) fn sign_witnessed_checkpoint(
    leaves: &[TransparencyLeaf],
    tree_size: usize,
    log_pub: &[u8],
    log_sec: &[u8],
    witness_seed: &[u8; 32],
    ts: u64,
    issued_at: &str,
) -> SignedTransparencyCheckpoint {
    let leaf_hashes: Vec<[u8; 32]> = leaves[..tree_size]
        .iter()
        .map(|l| l.leaf_hash().expect("leaf hash"))
        .collect();
    let root = rfc6962_merkle_root(&leaf_hashes);
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: LOG_ID.to_owned(),
        tree_size: tree_size as u64,
        log_root: encode_lower_hex(&root),
        map_root: None,
        issued_at: issued_at.to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(log_pub)),
    };
    let mut cp =
        sign_transparency_checkpoint(unsigned, log_sec, &[], true, None).expect("sign checkpoint");
    let note_body = cp.unsigned.to_c2sp_note_body().expect("note body");
    let cosig =
        sign_witness_cosignature_ed25519(WITNESS_ID, witness_seed, &note_body, ts).expect("cosign");
    cp.witness_cosignatures.push(cosig);
    cp
}

pub(super) struct FixtureKeys {
    pub(super) log_pub: Vec<u8>,
    pub(super) log_sec: Vec<u8>,
    pub(super) witness_seed: [u8; 32],
    pub(super) witness_pub: [u8; 32],
    pub(super) root_pub: Vec<u8>,
    pub(super) root_sec: Vec<u8>,
    pub(super) recovery_pub: Vec<u8>,
    pub(super) alpha_sig_pub: Vec<u8>,
    pub(super) alpha_sig_sec: Vec<u8>,
    pub(super) alpha_kem_pub: Vec<u8>,
    pub(super) beta_sig_pub: Vec<u8>,
    pub(super) beta_sig_sec: Vec<u8>,
    pub(super) beta_kem_pub: Vec<u8>,
    pub(super) user_enc_epoch1: Vec<u8>,
    pub(super) user_enc_epoch2: Vec<u8>,
}

impl FixtureKeys {
    pub(super) fn generate() -> Self {
        let (log_pub, log_sec) = ml_dsa87_keygen(&[0x01; 32]).expect("log kg");
        let witness_seed = [0x02_u8; 32];
        let witness_pub = ed25519_public_key_from_seed(&witness_seed);
        let (root_pub, root_sec) = ml_dsa87_keygen(&[0x03; 32]).expect("root sig kg");
        let (recovery_pub, _) = ml_kem1024_keygen(&[0x04; 64]).expect("root rec kg");
        let (alpha_sig_pub, alpha_sig_sec) = ml_dsa87_keygen(&[0x05; 32]).expect("dev a kg");
        let (alpha_kem_pub, _) = ml_kem1024_keygen(&[0x06; 64]).expect("dev a epk");
        let (beta_sig_pub, beta_sig_sec) = ml_dsa87_keygen(&[0x07; 32]).expect("dev b kg");
        let (beta_kem_pub, _) = ml_kem1024_keygen(&[0x08; 64]).expect("dev b epk");
        let (user_enc_epoch1, _) = ml_kem1024_keygen(&[0x09; 64]).expect("user enc pk");
        let (user_enc_epoch2, _) = ml_kem1024_keygen(&[0x0b; 64]).expect("user enc pk2");
        Self {
            log_pub,
            log_sec,
            witness_seed,
            witness_pub,
            root_pub,
            root_sec,
            recovery_pub,
            alpha_sig_pub,
            alpha_sig_sec,
            alpha_kem_pub,
            beta_sig_pub,
            beta_sig_sec,
            beta_kem_pub,
            user_enc_epoch1,
            user_enc_epoch2,
        }
    }
}

pub(super) struct IdentityFixturePart {
    pub(super) pop_json: String,
    pub(super) device_chain: Vec<String>,
    pub(super) alpha_signer_id: String,
    pub(super) beta_signer_id: String,
    pub(super) beta_state_hash: String,
    pub(super) leaves: Vec<TransparencyLeaf>,
}

fn build_root_pop_part(
    keys: &FixtureKeys,
    root_sig_fp: &str,
    root_rec_fp: &str,
) -> (String, TransparencyLeaf) {
    let bundle_fp =
        user_identity_bundle_fingerprint(API_ORIGIN, ALICE_ID, &keys.root_pub, &keys.recovery_pub);
    let pop = sign_root_identity_pop(
        UnsignedRootIdentityPop {
            user_id: ALICE_ID.to_owned(),
            identity_trust_domain: API_ORIGIN.to_owned(),
            root_signing_key_fingerprint: root_sig_fp.to_owned(),
            root_recovery_key_fingerprint: root_rec_fp.to_owned(),
            identity_bundle_fingerprint: bundle_fp,
            signed_at: "2026-06-01T00:00:00.000Z".to_owned(),
        },
        &keys.root_sec,
        &[],
        true,
    )
    .expect("sign pop");
    let pop_json = pop.to_canonical_json().expect("pop json");
    let pop_verified = tearleads_core::transparency::verify_root_identity_pop(
        &pop_json,
        &keys.root_pub,
        &keys.recovery_pub,
        API_ORIGIN,
        Some(ALICE_ID),
    )
    .expect("verify pop");
    (pop_json, pop_verified.to_transparency_leaf())
}

fn build_identity_part(keys: &FixtureKeys, revoke_dev_b_in_v3: bool) -> IdentityFixturePart {
    let root_sig_fp = encode_lower_hex(&sha256_bytes(&keys.root_pub));
    let root_rec_fp = encode_lower_hex(&sha256_bytes(&keys.recovery_pub));
    let (pop_json, pop_leaf) = build_root_pop_part(keys, &root_sig_fp, &root_rec_fp);

    let (link1, hash1, leaf_d1) = make_device_link(&DeviceLinkInput {
        user_id: ALICE_ID,
        root_sig_fp: &root_sig_fp,
        root_rec_fp: &root_rec_fp,
        root_sk: &keys.root_sec,
        version: 1,
        key_epoch: 1,
        prev_state_hash: None,
        devices: &[(
            DEV_A_ID,
            &keys.alpha_sig_pub,
            &keys.alpha_kem_pub,
            "2026-06-01T00:00:01.000Z",
        )],
        added_keys: &[(DEV_A_ID, &keys.alpha_sig_pub, &keys.alpha_kem_pub)],
        enc_pk: &keys.user_enc_epoch1,
        key_epoch_opened: true,
    });
    let (link2, hash2, leaf_d2) = make_device_link(&DeviceLinkInput {
        user_id: ALICE_ID,
        root_sig_fp: &root_sig_fp,
        root_rec_fp: &root_rec_fp,
        root_sk: &keys.root_sec,
        version: 2,
        key_epoch: 1,
        prev_state_hash: Some(&hash1),
        devices: &[
            (
                DEV_A_ID,
                &keys.alpha_sig_pub,
                &keys.alpha_kem_pub,
                "2026-06-01T00:00:01.000Z",
            ),
            (
                DEV_B_ID,
                &keys.beta_sig_pub,
                &keys.beta_kem_pub,
                "2026-06-01T00:00:02.000Z",
            ),
        ],
        added_keys: &[(DEV_B_ID, &keys.beta_sig_pub, &keys.beta_kem_pub)],
        enc_pk: &keys.user_enc_epoch1,
        key_epoch_opened: false,
    });
    let mut device_chain = vec![link1, link2];
    let mut leaves = vec![pop_leaf, leaf_d1, leaf_d2];
    let mut revoked_hash = None;
    if revoke_dev_b_in_v3 {
        let (link3, h3, leaf_d3) = make_device_link(&DeviceLinkInput {
            user_id: ALICE_ID,
            root_sig_fp: &root_sig_fp,
            root_rec_fp: &root_rec_fp,
            root_sk: &keys.root_sec,
            version: 3,
            key_epoch: 2,
            prev_state_hash: Some(&hash2),
            devices: &[(
                DEV_A_ID,
                &keys.alpha_sig_pub,
                &keys.alpha_kem_pub,
                "2026-06-01T00:00:01.000Z",
            )],
            added_keys: &[],
            enc_pk: &keys.user_enc_epoch2,
            key_epoch_opened: true,
        });
        device_chain.push(link3);
        leaves.push(leaf_d3);
        revoked_hash = Some(h3);
    }
    let alpha_signer_id = format!("device:{DEV_A_ID}:{hash1}");
    let beta_signer_id = revoked_hash.as_ref().map_or_else(
        || format!("device:{DEV_B_ID}:{hash2}"),
        |h3| format!("device:{DEV_B_ID}:{h3}"),
    );
    IdentityFixturePart {
        pop_json,
        device_chain,
        alpha_signer_id,
        beta_signer_id,
        beta_state_hash: hash2,
        leaves,
    }
}

struct CkbPartInput<'a> {
    keys: &'a FixtureKeys,
    dek: &'a [u8; 32],
    alpha_signer_id: &'a str,
    epoch: u64,
    prev_ckb_hash: Option<&'a str>,
    manifest_hash: &'a str,
    ctr_manifest_hash: &'a str,
}

fn build_ckb_part(input: &CkbPartInput<'_>) -> (String, String, TransparencyLeaf) {
    let commitment = derive_document_content_key_commitment(
        DOC_ID,
        u32::try_from(input.epoch).expect("epoch"),
        input.dek,
    )
    .expect("commitment");
    let alpha_fp = encode_lower_hex(&sha256_bytes(&input.keys.alpha_sig_pub));
    let rot_hash = if input.epoch > 1 {
        serde_json::Value::String(encode_lower_hex(&[0x66; 32]))
    } else {
        serde_json::Value::Null
    };
    let ckb_unsigned = serde_json::json!({
        "authorizingManifestHashes": [input.ctr_manifest_hash],
        "contentKeyCommitment": commitment,
        "contentKeyEpoch": input.epoch,
        "documentId": DOC_ID,
        "linkSetManifestHash": input.manifest_hash,
        "openingContainerManifestHashes": [input.ctr_manifest_hash],
        "organizationId": ORG_ID,
        "predecessorBridgeHash": rot_hash,
        "sealedKeyringHash": rot_hash,
        "signedAt": format!("2026-06-01T00:00:0{}.000Z", 3 + input.epoch),
        "signerDeviceId": input.alpha_signer_id,
        "signerKeyFingerprint": alpha_fp,
        "signerUserId": ALICE_ID,
        "version": 1,
    });
    let ckb_sig = sign_canonical_domain(
        KeyingHashDomain::DocumentContentKeyBundleSigning,
        &ckb_unsigned,
        &input.keys.alpha_sig_sec,
    );
    let mut ckb_signed = ckb_unsigned;
    ckb_signed["signature"] = serde_json::Value::String(ckb_sig);
    let ckb_hash = hash_canonical_domain(KeyingHashDomain::DocumentContentKeyBundle, &ckb_signed);
    let ckb_json = crate::sync::artifact_from_json(&ckb_signed)
        .expect("ckb")
        .json;
    let leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        content_key_epoch: input.epoch,
        prev_hash: input.prev_ckb_hash.map(ToOwned::to_owned),
        bundle_hash: ckb_hash.clone(),
        link_set_manifest_hash: input.manifest_hash.to_owned(),
        content_key_commitment: commitment,
    });
    (ckb_json, ckb_hash, leaf)
}

fn build_transparency_part(
    keys: &FixtureKeys,
    leaves: &[TransparencyLeaf],
    early_tree_size: usize,
    witnessed_ts_early: u64,
    witnessed_ts_final: u64,
) -> (
    TransparencyTrustManifest,
    String,
    Vec<ProvenanceHistoricalCheckpoint>,
    TransparencyProofEnvelope,
) {
    let cp_early = sign_witnessed_checkpoint(
        leaves,
        early_tree_size,
        &keys.log_pub,
        &keys.log_sec,
        &keys.witness_seed,
        witnessed_ts_early,
        "2026-06-01T00:01:00.000Z",
    );
    let cp_final = sign_witnessed_checkpoint(
        leaves,
        leaves.len(),
        &keys.log_pub,
        &keys.log_sec,
        &keys.witness_seed,
        witnessed_ts_final,
        "2026-06-01T00:03:00.000Z",
    );
    let all_hashes: Vec<[u8; 32]> = leaves.iter().map(|l| l.leaf_hash().expect("lh")).collect();
    let inclusions: Vec<TransparencyInclusionProofEntry> = all_hashes
        .iter()
        .enumerate()
        .map(|(idx, lh)| {
            let path = rfc6962_create_inclusion_proof(&all_hashes, idx as u64).expect("inc");
            TransparencyInclusionProofEntry {
                leaf_hash: encode_lower_hex(lh),
                leaf_index: idx as u64,
                audit_path: path.iter().map(|h| encode_lower_hex(h)).collect(),
                canonical_leaf_json: None,
            }
        })
        .collect();
    let hist_proof = rfc6962_create_consistency_proof(&all_hashes, early_tree_size as u64)
        .expect("consistency")
        .iter()
        .map(|h| encode_lower_hex(h))
        .collect();
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Local,
        global_log: TrustedTransparencyLog {
            log_id: LOG_ID.to_owned(),
            log_ml_dsa87_public_key: keys.log_pub.clone(),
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
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    let historical = vec![ProvenanceHistoricalCheckpoint {
        log_id: LOG_ID.to_owned(),
        checkpoint: cp_early,
        consistency_proof: hist_proof,
    }];
    let envelope = TransparencyProofEnvelope {
        logs: vec![LogProofBundle {
            log_id: LOG_ID.to_owned(),
            current_checkpoint: cp_final.clone(),
            witnessed_checkpoint: cp_final,
            witness_consistency_proof: Vec::new(),
            client_consistency_proof: Vec::new(),
            client_witness_consistency_proof: Vec::new(),
            inclusions,
        }],
    };
    (manifest, manifest_json, historical, envelope)
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) enum RevokeDevBMode {
    #[default]
    None,
    WriteHeader,
    PeerClaimOnly,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(super) enum DocManifestChainMode {
    #[default]
    SingleEpoch,
    TwoEpochs,
}

#[derive(Debug, Default, Clone, Copy)]
pub(super) struct FixtureOptions {
    pub(super) revoke_dev_b: RevokeDevBMode,
    pub(super) doc_manifest_chain: DocManifestChainMode,
    pub(super) forge_peer_claim_b: bool,
    pub(super) foreign_overwrite_peer_a_claim: bool,
    pub(super) empty_epoch1_rotated_to_epoch2: bool,
    pub(super) extra_padding_leaves: usize,
}

pub(super) fn build_valid_fixture(
    revoke_dev_b_in_v3: bool,
    forge_peer_claim_b: bool,
) -> TestFixture {
    build_valid_fixture_with_options(FixtureOptions {
        revoke_dev_b: if revoke_dev_b_in_v3 {
            RevokeDevBMode::WriteHeader
        } else {
            RevokeDevBMode::None
        },
        forge_peer_claim_b,
        ..FixtureOptions::default()
    })
}

fn build_ckb_epochs_part(
    keys: &FixtureKeys,
    alpha_signer_id: &str,
    doc_manifest_hash: &str,
    ctr_manifest_hash: &str,
    empty_epoch1_rotated_to_epoch2: bool,
    leaves: &mut Vec<TransparencyLeaf>,
) -> (u64, [u8; 32], Vec<String>, BTreeMap<u64, String>) {
    let dek1 = [0x88_u8; 32];
    let dek2 = [0x99_u8; 32];
    if empty_epoch1_rotated_to_epoch2 {
        let (ckb1_json, ckb1_hash, ckb1_leaf) = build_ckb_part(&CkbPartInput {
            keys,
            dek: &dek1,
            alpha_signer_id,
            epoch: 1,
            prev_ckb_hash: None,
            manifest_hash: doc_manifest_hash,
            ctr_manifest_hash,
        });
        let (ckb2_json, _, ckb2_leaf) = build_ckb_part(&CkbPartInput {
            keys,
            dek: &dek2,
            alpha_signer_id,
            epoch: 2,
            prev_ckb_hash: Some(&ckb1_hash),
            manifest_hash: doc_manifest_hash,
            ctr_manifest_hash,
        });
        leaves.push(ckb1_leaf);
        leaves.push(ckb2_leaf);
        let mut ck = BTreeMap::new();
        let _ = ck.insert(2_u64, encode_canonical_base64(&dek2));
        (2_u64, dek2, vec![ckb1_json, ckb2_json], ck)
    } else {
        let (ckb1_json, _, ckb1_leaf) = build_ckb_part(&CkbPartInput {
            keys,
            dek: &dek2,
            alpha_signer_id,
            epoch: 1,
            prev_ckb_hash: None,
            manifest_hash: doc_manifest_hash,
            ctr_manifest_hash,
        });
        leaves.push(ckb1_leaf);
        let mut ck = BTreeMap::new();
        let _ = ck.insert(1_u64, encode_canonical_base64(&dek2));
        (1_u64, dek2, vec![ckb1_json], ck)
    }
}

fn push_padding_leaves(leaves: &mut Vec<TransparencyLeaf>, count: usize) {
    for pad_idx in 0..count {
        let mut h = [0_u8; 32];
        h[..8].copy_from_slice(&(pad_idx as u64).to_be_bytes());
        leaves.push(TransparencyLeaf::UserDeviceStateHead(
            UserDeviceStateHeadLeaf {
                user_id: format!("pad-user-{pad_idx}"),
                device_state_version: 1,
                prev_hash: None,
                state_hash: encode_lower_hex(&h),
                key_epoch: 1,
                user_encryption_key_fingerprint: encode_lower_hex(&[0x55; 32]),
            },
        ));
    }
}

struct PolicyAndManifestsPart {
    org_policy_json: String,
    ctr_manifest_json: String,
    ctr_manifest_hash: String,
    document_manifests: Vec<String>,
    doc_manifest_hash: String,
}

fn build_policy_and_manifests_part(
    keys: &FixtureKeys,
    alpha_signer_id: &str,
    mode: DocManifestChainMode,
    leaves: &mut Vec<TransparencyLeaf>,
) -> PolicyAndManifestsPart {
    let org_policy = build_signed_policy_state(&PolicyStateFixtureInput {
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: ORG_ID,
        version: 1,
        prev_state_hash: None,
        signer_device_id: alpha_signer_id,
        signer_pub: &keys.alpha_sig_pub,
        signer_sec: &keys.alpha_sig_sec,
        enc_pub: &keys.user_enc_epoch1,
    });
    leaves.push(org_policy.leaf);
    let (ctr_manifest_json, ctr_manifest_hash, ctr_manifest_leaf) =
        build_container_access_manifest_part(keys, alpha_signer_id);
    leaves.push(ctr_manifest_leaf);
    let refs = std::slice::from_ref(&org_policy.referenced_head);
    let (doc_m1_json, doc_m1_hash, doc_m1_leaf) =
        build_doc_access_manifest_epoch(&DocManifestEpochInput {
            keys,
            alpha_signer_id,
            ctr_manifest_hash: &ctr_manifest_hash,
            epoch: 1,
            previous_manifest_hash: None,
            referenced_principal_heads: refs,
        });
    leaves.push(doc_m1_leaf);
    let (document_manifests, doc_manifest_hash) = if mode == DocManifestChainMode::TwoEpochs {
        let (doc_m2_json, doc_m2_hash, doc_m2_leaf) =
            build_doc_access_manifest_epoch(&DocManifestEpochInput {
                keys,
                alpha_signer_id,
                ctr_manifest_hash: &ctr_manifest_hash,
                epoch: 2,
                previous_manifest_hash: Some(&doc_m1_hash),
                referenced_principal_heads: refs,
            });
        leaves.push(doc_m2_leaf);
        (vec![doc_m1_json, doc_m2_json], doc_m2_hash)
    } else {
        (vec![doc_m1_json], doc_m1_hash)
    };
    PolicyAndManifestsPart {
        org_policy_json: org_policy.state_json,
        ctr_manifest_json,
        ctr_manifest_hash,
        document_manifests,
        doc_manifest_hash,
    }
}

pub(super) fn build_valid_fixture_with_options(opts: FixtureOptions) -> TestFixture {
    let keys = FixtureKeys::generate();
    let identity = build_identity_part(&keys, opts.revoke_dev_b != RevokeDevBMode::None);
    let mut leaves = identity.leaves.clone();
    let pm = build_policy_and_manifests_part(
        &keys,
        &identity.alpha_signer_id,
        opts.doc_manifest_chain,
        &mut leaves,
    );
    let (active_epoch, active_dek, content_key_bundles, content_keys) = build_ckb_epochs_part(
        &keys,
        &identity.alpha_signer_id,
        &pm.doc_manifest_hash,
        &pm.ctr_manifest_hash,
        opts.empty_epoch1_rotated_to_epoch2,
        &mut leaves,
    );
    let (u1_entry, u1_leaf, u1_bytes, u1_frontier, u1_wh_hash, u1_peer_id) = build_first_update(
        &keys,
        &active_dek,
        active_epoch,
        &pm.doc_manifest_hash,
        &identity.alpha_signer_id,
    );
    leaves.push(u1_leaf);
    let early_tree_size = leaves.len();
    let (u2_entry, u2_leaf) = build_second_update(&SecondUpdateInput {
        keys: &keys,
        dek: &active_dek,
        content_key_epoch: active_epoch,
        access_manifest_hash: &pm.doc_manifest_hash,
        identity: &identity,
        u1_bytes: &u1_bytes,
        u1_frontier: &u1_frontier,
        u1_wh_hash: &u1_wh_hash,
        u1_peer_id,
        revoke_dev_b: opts.revoke_dev_b,
        forge_peer_claim_b: opts.forge_peer_claim_b,
        foreign_overwrite_peer_a_claim: opts.foreign_overwrite_peer_a_claim,
    });
    leaves.push(u2_leaf);
    push_padding_leaves(&mut leaves, opts.extra_padding_leaves);

    let (witnessed_ts_early, witnessed_ts_final) = (1_780_272_060_u64, 1_780_272_180_u64);
    let (manifest, manifest_json, historical_checkpoints, transparency_proof) =
        build_transparency_part(
            &keys,
            &leaves,
            early_tree_size,
            witnessed_ts_early,
            witnessed_ts_final,
        );
    let bundle = ProvenanceBundle {
        api_origin: API_ORIGIN.to_owned(),
        document_id: DOC_ID.to_owned(),
        organization_id: ORG_ID.to_owned(),
        exported_at: "2026-06-01T00:03:05.000Z".to_owned(),
        trust_manifest: Some(manifest.clone()),
        user_identities: vec![ProvenanceUserIdentity {
            user_id: ALICE_ID.to_owned(),
            root_signing_public_key: encode_canonical_base64(&keys.root_pub),
            root_recovery_public_key: encode_canonical_base64(&keys.recovery_pub),
            root_identity_pop_json: identity.pop_json,
            device_state_chain: identity.device_chain,
        }],
        principal_policies: vec![ProvenancePrincipalPolicy {
            organization_id: ORG_ID.to_owned(),
            principal_type: ManagedPrincipalKind::Organization,
            principal_id: ORG_ID.to_owned(),
            state_chain: vec![pm.org_policy_json],
        }],
        container_manifests: vec![pm.ctr_manifest_json],
        document_manifests: pm.document_manifests,
        content_key_bundles,
        content_keys,
        updates: vec![u1_entry, u2_entry],
        historical_checkpoints,
        transparency_proof,
    };
    let bundle_json = serialize_provenance_bundle(&bundle).expect("serialize bundle");
    TestFixture {
        bundle,
        manifest,
        manifest_json,
        bundle_json,
        alpha_sig_sec: keys.alpha_sig_sec,
        log_sk: keys.log_sec,
        witness_seed: keys.witness_seed,
        leaves,
        witnessed_ts_early,
        witnessed_ts_final,
    }
}
