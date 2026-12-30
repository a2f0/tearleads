//! Cryptographic verification of `RootIdentityPop` and `UserDeviceState`
//! chains plus signer revocation-window enforcement for `.tlproof` v1 bundles.

use std::collections::{BTreeMap, BTreeSet};

use hkdf::Hkdf;
use sha2::Sha256;
use tearleads_proto::v1 as proto;
use zeroize::Zeroizing;

use super::bundle::{ProvenanceUserIdentity, VerifiedProvenanceSigner};
use crate::canonical::parse_canonical_json_within;
use crate::encode_lower_hex;
use crate::hash::{hmac_sha256, sha256_bytes};
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::device::chain::{ChainMode, ChainRun, RootIdentity};
use crate::keying::limits::MAX_KEYING_ARTIFACT_VALUES;
use crate::keying::{
    Draft, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations, canonical_text,
    read_artifact, refuse,
};
use crate::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES, ml_dsa87_verify};
use crate::transparency::{TransparencyLeaf, UserDeviceStateHeadLeaf, verify_root_identity_pop};

pub(super) struct VerifiedSignerIndex {
    pub(super) signers: Vec<VerifiedProvenanceSigner>,
    by_user_fp: BTreeMap<(String, String), usize>,
    active_state_hashes: BTreeMap<(String, String), BTreeSet<String>>,
    active_at_head: BTreeSet<(String, String)>,
}

impl VerifiedSignerIndex {
    pub(super) fn new() -> Self {
        Self {
            signers: Vec::new(),
            by_user_fp: BTreeMap::new(),
            active_state_hashes: BTreeMap::new(),
            active_at_head: BTreeSet::new(),
        }
    }

    fn insert_signer(&mut self, signer: VerifiedProvenanceSigner) {
        let key = (signer.user_id.clone(), signer.key_fingerprint.clone());
        if self.by_user_fp.contains_key(&key) {
            return;
        }
        let idx = self.signers.len();
        self.signers.push(signer);
        let _ = self.by_user_fp.insert(key, idx);
    }

    pub(super) fn resolve_authorized_signer(
        &self,
        user_id: &str,
        device_id: &str,
        key_fingerprint: &str,
    ) -> KeyingResult<&VerifiedProvenanceSigner> {
        let Some(signer) = self
            .by_user_fp
            .get(&(user_id.to_owned(), key_fingerprint.to_owned()))
            .and_then(|&idx| self.signers.get(idx))
        else {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                "signer key is not verified in any provenance user identity or device chain",
            );
        };
        if device_id == "root" {
            if signer.raw_device_uuid.is_some() {
                return refuse(
                    KeyingVerificationCode::SignerMismatch,
                    "root deviceId cannot use an enrolled device signing key",
                );
            }
            return Ok(signer);
        }
        let Some(expected_uuid) = signer.raw_device_uuid.as_deref() else {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "device signer cannot use a root signing key",
            );
        };
        if let Some(rest) = device_id.strip_prefix("device:") {
            let (claimed_uuid, claimed_state_hash) = match rest.split_once(':') {
                Some((u, h)) => (u, Some(h)),
                None => (rest, None),
            };
            if claimed_uuid != expected_uuid {
                return refuse(
                    KeyingVerificationCode::SignerMismatch,
                    "signer deviceId does not match verified device key",
                );
            }
            if let Some(state_hash) = claimed_state_hash {
                let valid = self
                    .active_state_hashes
                    .get(&(user_id.to_owned(), expected_uuid.to_owned()))
                    .is_some_and(|set| set.contains(state_hash));
                if !valid {
                    return refuse(
                        KeyingVerificationCode::Unauthorized,
                        "signer device was not active at the cited UserDeviceState hash",
                    );
                }
                return Ok(signer);
            }
            if !self
                .active_at_head
                .contains(&(user_id.to_owned(), expected_uuid.to_owned()))
            {
                return refuse(
                    KeyingVerificationCode::Unauthorized,
                    "signer device is revoked at head and cited no active historical state hash",
                );
            }
            return Ok(signer);
        }
        if device_id != expected_uuid {
            return refuse(
                KeyingVerificationCode::SignerMismatch,
                "signer deviceId does not match verified device key",
            );
        }
        if !self
            .active_at_head
            .contains(&(user_id.to_owned(), expected_uuid.to_owned()))
        {
            return refuse(
                KeyingVerificationCode::Unauthorized,
                "signer device is revoked in verified UserDeviceState chain",
            );
        }
        Ok(signer)
    }

    pub(super) fn lookup_by_fp_any_user(&self, fp: &str) -> Option<&VerifiedProvenanceSigner> {
        self.signers.iter().find(|s| s.key_fingerprint == fp)
    }
}

pub(super) fn verify_obligations(obligations: &Obligations) -> KeyingResult<()> {
    for ob in obligations.as_slice() {
        if !ml_dsa87_verify(&ob.signature, &ob.message, &ob.public_key, &[]) {
            return Err(ob.failure.clone());
        }
    }
    Ok(())
}

pub(super) fn artifact(json: &str) -> proto::ArtifactJson {
    proto::ArtifactJson {
        json: json.to_owned(),
        notes: Vec::new(),
    }
}

pub(super) fn read_core_err(err: &crate::CoreError) -> KeyingRefusal {
    KeyingRefusal::verification(KeyingVerificationCode::InvalidShape, err.to_string())
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub(super) fn f64_to_pos_u64(v: f64, label: &str) -> KeyingResult<u64> {
    if !v.is_finite() || v < 1.0 || v.fract() != 0.0 {
        return refuse(
            KeyingVerificationCode::InvalidShape,
            format!("{label} must be a positive integer"),
        );
    }
    Ok(v as u64)
}

fn parse_device_link_meta(link_json: &str) -> KeyingResult<(u64, u64, String, Option<String>)> {
    let parsed = parse_canonical_json_within(link_json, MAX_KEYING_ARTIFACT_VALUES)?;
    let state_obj = parsed
        .as_object()
        .and_then(|o| o.get("state"))
        .and_then(crate::canonical::CanonicalJson::as_object)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "deviceStateChain link missing state object",
            )
        })?;
    let ver = state_obj
        .get("version")
        .and_then(crate::canonical::CanonicalJson::as_number)
        .map(crate::canonical::CanonicalNumber::get)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "deviceStateChain state missing version",
            )
        })?;
    let epoch = state_obj
        .get("keyEpoch")
        .and_then(crate::canonical::CanonicalJson::as_number)
        .map(crate::canonical::CanonicalNumber::get)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "deviceStateChain state missing keyEpoch",
            )
        })?;
    let enc_fp = state_obj
        .get("userEncryptionKeyFingerprint")
        .and_then(crate::canonical::CanonicalJson::as_str)
        .ok_or_else(|| {
            KeyingRefusal::verification(
                KeyingVerificationCode::InvalidShape,
                "deviceStateChain state missing userEncryptionKeyFingerprint",
            )
        })?
        .to_owned();
    let prev = state_obj
        .get("prevStateHash")
        .and_then(crate::canonical::CanonicalJson::as_str)
        .map(ToOwned::to_owned);
    Ok((
        f64_to_pos_u64(ver, "deviceStateVersion")?,
        f64_to_pos_u64(epoch, "keyEpoch")?,
        enc_fp,
        prev,
    ))
}

fn verify_device_chain(
    identity: &ProvenanceUserIdentity,
    root_sig_pk: &[u8],
    root_rec_pk: &[u8],
    index: &mut VerifiedSignerIndex,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<()> {
    let root_id = RootIdentity::new(&identity.user_id, root_sig_pk, root_rec_pk);
    let mut run = ChainRun::start(&root_id, None, ChainMode::Chain)?;
    let mut obligations = Obligations::new();
    let mut link_meta = Vec::with_capacity(identity.device_state_chain.len());
    for link_json in &identity.device_state_chain {
        let art = artifact(link_json);
        read_artifact(Some(&art), "deviceStateLink", |val| {
            run.advance(val, &mut obligations)
        })
        .map_err(|err| read_core_err(&err))??;
        link_meta.push(parse_device_link_meta(link_json)?);
    }
    verify_obligations(&obligations)?;
    let advance = run.finish()?;

    let mut state_hash_by_version = Vec::with_capacity(advance.state_hashes.len());
    for ((ver, key_epoch, enc_fp, prev_hash), hash_bytes) in
        link_meta.into_iter().zip(advance.state_hashes.iter())
    {
        let state_hash = encode_lower_hex(hash_bytes);
        state_hash_by_version.push((ver, state_hash.clone()));
        leaves.push(TransparencyLeaf::UserDeviceStateHead(
            UserDeviceStateHeadLeaf {
                user_id: identity.user_id.clone(),
                device_state_version: ver,
                prev_hash,
                state_hash,
                key_epoch,
                user_encryption_key_fingerprint: enc_fp,
            },
        ));
    }

    for dev in &advance.added_devices {
        let added_v = f64_to_pos_u64(dev.added_version, "added_version")?;
        let removed_v = match dev.removed_version {
            Some(rv) => Some(f64_to_pos_u64(rv, "removed_version")?),
            None => None,
        };
        let pk =
            decode_canonical_base64_of_length(&dev.signing_public_key, ML_DSA87_PUBLIC_KEY_BYTES)
                .ok_or_else(|| {
                KeyingRefusal::verification(
                    KeyingVerificationCode::InvalidShape,
                    "verified device signing public key decode failed",
                )
            })?;
        let active_set = index
            .active_state_hashes
            .entry((identity.user_id.clone(), dev.device_id.clone()))
            .or_default();
        for (v, hash) in &state_hash_by_version {
            if *v >= added_v && removed_v.is_none_or(|rem| *v < rem) {
                active_set.insert(hash.clone());
            }
        }
        if removed_v.is_none() {
            index
                .active_at_head
                .insert((identity.user_id.clone(), dev.device_id.clone()));
        }
        index.insert_signer(VerifiedProvenanceSigner {
            user_id: identity.user_id.clone(),
            device_id: format!("device:{}", dev.device_id),
            raw_device_uuid: Some(dev.device_id.clone()),
            device_label: None,
            key_fingerprint: dev.signing_key_fingerprint.clone(),
            signing_public_key: pk,
        });
    }
    Ok(())
}

pub(super) fn verify_one_identity(
    identity: &ProvenanceUserIdentity,
    api_origin: &str,
    index: &mut VerifiedSignerIndex,
    leaves: &mut Vec<TransparencyLeaf>,
) -> KeyingResult<()> {
    let root_sig_pk = decode_canonical_base64_of_length(
        &identity.root_signing_public_key,
        ML_DSA87_PUBLIC_KEY_BYTES,
    )
    .ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance identity rootSigningPublicKey must be 2592-byte canonical base64",
        )
    })?;
    let root_rec_pk = decode_canonical_base64_of_length(
        &identity.root_recovery_public_key,
        ML_KEM1024_PUBLIC_KEY_BYTES,
    )
    .ok_or_else(|| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "provenance identity rootRecoveryPublicKey must be 1568-byte canonical base64",
        )
    })?;

    let verified_pop = verify_root_identity_pop(
        &identity.root_identity_pop_json,
        &root_sig_pk,
        &root_rec_pk,
        api_origin,
        Some(&identity.user_id),
    )?;
    leaves.push(verified_pop.to_transparency_leaf());

    let root_fp = encode_lower_hex(&sha256_bytes(&root_sig_pk));
    index.insert_signer(VerifiedProvenanceSigner {
        user_id: identity.user_id.clone(),
        device_id: "root".to_owned(),
        raw_device_uuid: None,
        device_label: None,
        key_fingerprint: root_fp,
        signing_public_key: root_sig_pk.clone(),
    });

    if !identity.device_state_chain.is_empty() {
        verify_device_chain(identity, &root_sig_pk, &root_rec_pk, index, leaves)?;
    }
    Ok(())
}

const DOCUMENT_CONTENT_RECORD_HKDF_SALT: &[u8] = b"tearleads.document.content-record-hkdf-salt";
const DOCUMENT_PLAINTEXT_HASH_DOMAIN: &[u8] = b"tearleads.document.content-record-plaintext";
const CONTENT_RECORD_ENCRYPTION_SUITE: &str = "aes-256-gcm-hkdf-sha256-record-key";

fn epoch_to_f64(content_key_epoch: u64) -> KeyingResult<f64> {
    let epoch_u32 = u32::try_from(content_key_epoch).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "contentKeyEpoch exceeds u32 range",
        )
    })?;
    Ok(f64::from(epoch_u32))
}

fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> KeyingResult<Zeroizing<[u8; 32]>> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut out = Zeroizing::new([0_u8; 32]);
    hk.expand(info, &mut *out).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "HKDF-SHA-256 expand failed",
        )
    })?;
    Ok(out)
}

pub(super) fn derive_document_content_key_commitment(
    document_id: &str,
    content_key_epoch: u64,
    dek: &[u8; 32],
) -> KeyingResult<String> {
    let info = canonical_text(Draft::object([
        ("domain", "tearleads.document.content-key-commitment".into()),
        (
            "payload",
            Draft::object([
                ("contentKeyEpoch", epoch_to_f64(content_key_epoch)?.into()),
                ("objectId", document_id.into()),
                ("objectKind", "document".into()),
                ("version", 1.0_f64.into()),
            ]),
        ),
    ]))?;
    let out = hkdf_sha256_32(dek, DOCUMENT_CONTENT_RECORD_HKDF_SALT, info.as_bytes())?;
    Ok(encode_lower_hex(&*out))
}

pub(super) fn compute_keyed_plaintext_hash(
    dek: &[u8; 32],
    organization_id: &str,
    document_id: &str,
    content_key_epoch: u64,
    update_id: &str,
    plaintext: &[u8],
) -> KeyingResult<String> {
    let info = canonical_text(Draft::object([
        (
            "domain",
            "tearleads.document.content-record-plaintext-hash-key-info".into(),
        ),
        (
            "payload",
            Draft::object([
                ("contentKeyEpoch", epoch_to_f64(content_key_epoch)?.into()),
                ("contentRecordId", update_id.into()),
                ("encryptionSuite", CONTENT_RECORD_ENCRYPTION_SUITE.into()),
                ("objectId", document_id.into()),
                ("objectKind", "document".into()),
                ("organizationId", organization_id.into()),
                ("version", 1.0_f64.into()),
            ]),
        ),
    ]))?;
    let mac_key = hkdf_sha256_32(dek, DOCUMENT_CONTENT_RECORD_HKDF_SALT, info.as_bytes())?;
    let domain_len = u32::try_from(DOCUMENT_PLAINTEXT_HASH_DOMAIN.len()).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "plaintext hash domain overflow",
        )
    })?;
    let mut framed = Zeroizing::new(Vec::with_capacity(
        4 + DOCUMENT_PLAINTEXT_HASH_DOMAIN.len() + plaintext.len(),
    ));
    framed.extend_from_slice(&domain_len.to_be_bytes());
    framed.extend_from_slice(DOCUMENT_PLAINTEXT_HASH_DOMAIN);
    framed.extend_from_slice(plaintext);
    let mac = hmac_sha256(&*mac_key, &framed).map_err(|_| {
        KeyingRefusal::verification(
            KeyingVerificationCode::InvalidShape,
            "HMAC-SHA-256 plaintext hash computation failed",
        )
    })?;
    Ok(encode_lower_hex(&*mac))
}
