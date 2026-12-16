use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_core::canonical::{device_signer_name, parse_canonical_json};
use tearleads_core::envelope::dek::{DekRecipient, wrap_dek};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::derive_identity_key_pairs;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::{
    AccessEvent, UnsignedAccessEvent, access_event_body_hash, access_event_hash,
    access_event_signing_bytes, hash_access_manifest,
};
use tearleads_core::keying::container::grants::ContainerAccessManifestState;
use tearleads_core::keying::device::envelopes::{
    normalize_user_key_envelopes, user_key_envelopes_hash,
};
use tearleads_core::keying::device::state::UserDeviceState;
use tearleads_core::keying::limits::USER_DEVICE_STATE_SUITE;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_kem1024_keygen};
use tearleads_engine::crdt::export_all_updates;
use tearleads_engine::sync::crypto::{
    compute_user_encryption_key_fingerprint, derive_user_encryption_key_pair,
};
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
    wrap_container_kek_for_parent,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
    derive_user_recipient_key_epoch_id,
};
use tearleads_engine::sync::mutations::author::build_container_key_epoch_json;
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use tearleads_host::clock_rng::NativeRng;
use zeroize::Zeroizing;

use crate::cli_transfer_mock_write::compute_sorted_wrap_targets;
use crate::error::CliError;
use crate::online_sync_mock_docs::{BuildDocSpec, BuiltDoc, build_document};

pub(crate) const NOW: &str = "2026-04-01T12:00:00.000Z";
pub(crate) const USER_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const DEVICE_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const ORG_PERSONAL: &str = "org-personal";
pub(crate) const ORG_TEAM: &str = "org-team";
pub(crate) const ORG_PAUSED: &str = "org-paused";
pub(crate) const CTR_ROOT: &str = "ctr-root";
pub(crate) const CTR_CHILD: &str = "ctr-child";
pub(crate) const CTR_TEAM: &str = "ctr-team";
pub(crate) const DOC_NOTE: &str = "doc-note";
pub(crate) const DOC_TEAM: &str = "doc-team";
pub(crate) const BLOB_ATT_ID: &str = "44444444-4444-4444-8444-444444444444";
pub(crate) const ATTACHMENT_BYTES: &[u8] = b"synced-online-attachment-payload-v2";

fn rt_err<E: std::fmt::Display>(err: E) -> CliError {
    CliError::Runtime(err.to_string())
}

pub(crate) struct CryptoFixture {
    pub(crate) root_sign_pk: Vec<u8>,
    pub(crate) root_sign_fp: String,
    pub(crate) dev_sign_pk: Vec<u8>,
    pub(crate) dev_sign_sk: Vec<u8>,
    pub(crate) dev_sign_fp: String,
    pub(crate) user_enc_pk: Vec<u8>,
    pub(crate) user_enc_fp: String,
    pub(crate) device_state_hash: String,
    pub(crate) device_link_v1: Value,
    pub(crate) device_key_envelopes: Value,
}

impl CryptoFixture {
    pub(crate) fn from_entropy(fill: u8) -> Result<Self, CliError> {
        let keys = derive_identity_key_pairs(&[fill; 32])?;
        let root_sign_fp = hex_lower(&sha256_bytes(&keys.signing_public_key));
        let root_rec_fp = hex_lower(&sha256_bytes(&keys.encapsulation_public_key));
        let (dev_verify_pk, dev_sign_sk) =
            ml_dsa87_keygen(&[fill.wrapping_add(1); 32]).map_err(rt_err)?;
        let (dev_kem_pk, _) = ml_kem1024_keygen(&[fill.wrapping_add(2); 64]).map_err(rt_err)?;
        let dev_sign_fp = hex_lower(&sha256_bytes(&dev_verify_pk));
        let dev_kem_fp = hex_lower(&sha256_bytes(&dev_kem_pk));

        let ep1_secret = [fill.wrapping_add(3); 32];
        let ep1_pair = derive_user_encryption_key_pair(&ep1_secret)?;
        let user_enc_fp = compute_user_encryption_key_fingerprint(&ep1_secret)?;
        let (envs, envs_hash) = build_user_key_envelopes(
            &ep1_secret,
            &dev_kem_pk,
            &dev_kem_fp,
            &keys.encapsulation_public_key,
            &root_rec_fp,
        )?;
        let unsigned_state = json!({
            "suite": USER_DEVICE_STATE_SUITE, "userId": USER_ID,
            "version": 1, "prevStateHash": Value::Null, "keyEpoch": 1,
            "rootSigningKeyFingerprint": root_sign_fp,
            "rootRecoveryKeyFingerprint": root_rec_fp,
            "userEncryptionKeyFingerprint": user_enc_fp,
            "devices": [{
                "deviceId": DEVICE_ID,
                "signingKeyFingerprint": dev_sign_fp,
                "encapsulationKeyFingerprint": dev_kem_fp,
                "addedAt": NOW, "encryptedLabel": Value::Null,
                "encryptedDescriptor": Value::Null,
            }],
            "keyEnvelopesHash": envs_hash, "sealedUserKeyringHash": Value::Null,
            "signedAt": NOW, "signerKind": "root",
            "signerDeviceId": Value::Null, "signerKeyFingerprint": root_sign_fp,
        });
        let (signed_state, state_hash) =
            sign_device_state_v1(unsigned_state, &keys.signing_secret_key)?;
        let link1 = json!({
            "state": signed_state,
            "addedDeviceKeys": [{
                "deviceId": DEVICE_ID,
                "signingPublicKey": encode_canonical_base64(&dev_verify_pk),
                "encapsulationPublicKey": encode_canonical_base64(&dev_kem_pk),
            }],
            "userEncryptionPublicKey": encode_canonical_base64(&ep1_pair.public_key),
        });
        Ok(Self {
            root_sign_pk: keys.signing_public_key,
            root_sign_fp,
            dev_sign_pk: dev_verify_pk,
            dev_sign_sk,
            dev_sign_fp,
            user_enc_pk: ep1_pair.public_key,
            user_enc_fp,
            device_state_hash: state_hash,
            device_link_v1: link1,
            device_key_envelopes: envs,
        })
    }

    pub(crate) fn device_signer_id(&self) -> Result<String, CliError> {
        device_signer_name(DEVICE_ID, &self.device_state_hash)
            .ok_or_else(|| CliError::Runtime("invalid mock device signer name".to_owned()))
    }

    pub(crate) fn sign_access_event(
        &self,
        object_kind: &str,
        object_id: &str,
        org_id: &str,
        event_type: &str,
        deps: &[&str],
        body: &Value,
    ) -> Result<(Value, String), CliError> {
        let body_str = serde_json::to_string(body).map_err(|e| CliError::Runtime(e.to_string()))?;
        let body_hash = hex_lower(&access_event_body_hash(
            &parse_canonical_json(&body_str).map_err(|e| CliError::Runtime(e.to_string()))?,
        ));
        let mut sorted_deps: Vec<&str> = deps.to_vec();
        sorted_deps.sort_unstable();
        let signer_device_id = self.device_signer_id()?;
        let mut ev_json = json!({
            "version": 1,
            "eventId": format!("ev-{object_id}-{event_type}"),
            "objectKind": object_kind,
            "objectId": object_id,
            "organizationId": org_id,
            "eventType": event_type,
            "previousManifestHash": Value::Null,
            "bodyHash": body_hash,
            "dependencyManifestHashes": sorted_deps,
            "signerUserId": USER_ID,
            "signerDeviceId": signer_device_id,
            "signerKeyFingerprint": self.dev_sign_fp,
            "signedAt": NOW,
        });
        let u_art = artifact_from_json(&ev_json)?;
        let frame = read_artifact(Some(&u_art), "unsigned", |v| {
            let ev = UnsignedAccessEvent::normalize(v)?;
            access_event_signing_bytes(&ev)
        })
        .map_err(rt_err)?
        .map_err(rt_err)?;
        let sig =
            ml_dsa87_sign(&frame, &self.dev_sign_sk, &[0x51; 32], &[], false).map_err(rt_err)?;
        if let Some(obj) = ev_json.as_object_mut() {
            let _ = obj.insert(
                "signature".to_owned(),
                Value::String(encode_canonical_base64(&sig)),
            );
        }
        let s_art = artifact_from_json(&ev_json)?;
        let ev_hash = hex_lower(
            &read_artifact(Some(&s_art), "signed", |v| {
                let ev = AccessEvent::normalize(v)?;
                access_event_hash(&ev)
            })
            .map_err(rt_err)?
            .map_err(rt_err)?,
        );
        Ok((ev_json, ev_hash))
    }
}

pub(crate) struct BuiltContainer {
    pub(crate) id: String,
    pub(crate) org_id: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) meta_doc_id: String,
    pub(crate) kek_epoch_id: String,
    pub(crate) kek: Zeroizing<[u8; 32]>,
    pub(crate) kek_pk: Vec<u8>,
    pub(crate) manifest_hash: String,
    pub(crate) bundle: Value,
    pub(crate) kek_level: Value,
    pub(crate) meta_doc: BuiltDoc,
}

pub(crate) fn build_container(
    fx: &CryptoFixture,
    id: &str,
    org_id: &str,
    parent: Option<&BuiltContainer>,
    kek_seed: u8,
    display_name: &str,
) -> Result<BuiltContainer, CliError> {
    let kek = Zeroizing::new([kek_seed; 32]);
    let kek_epoch_id = compute_container_kek_material_id(id, 1, &kek)?;
    let kek_kp = derive_container_kek_wrapping_key_pair(id, &kek)?;
    let kek_pk_b64 = encode_canonical_base64(&kek_kp.public_key);
    let (direct_grants, user_heads) = if parent.is_none() {
        (
            json!([{ "subjectType": "user", "subjectId": USER_ID, "accessLevel": "admin" }]),
            json!([{
                "userId": USER_ID, "userDeviceStateHash": fx.device_state_hash,
                "userKeyEpoch": 1, "keyFingerprint": fx.user_enc_fp,
            }]),
        )
    } else {
        (json!([]), json!([]))
    };
    let meta_doc_id = format!("meta-{id}");
    let parent_id = parent.map(|p| p.id.as_str());
    let parent_mh = parent.map(|p| p.manifest_hash.as_str());
    let body = json!({
        "eventType": "container.create", "metadataDocumentId": meta_doc_id,
        "parentContainerId": parent_id, "parentManifestHash": parent_mh,
        "systemSlot": Value::Null, "directGrants": direct_grants,
        "referencedPrincipalHeads": [], "referencedUserDeviceHeads": user_heads,
        "containerKeyEpochId": kek_epoch_id, "containerKeyPublicKey": kek_pk_b64,
    });
    let deps: Vec<&str> = parent_mh.into_iter().collect();
    let (event, event_hash) =
        fx.sign_access_event("container", id, org_id, "container.create", &deps, &body)?;
    let state = json!({
        "version": 1, "containerId": id, "organizationId": org_id, "epoch": 1,
        "previousManifestHash": Value::Null, "eventHash": event_hash,
        "metadataDocumentId": meta_doc_id, "parentContainerId": parent_id,
        "parentManifestHash": parent_mh, "systemSlot": Value::Null,
        "directGrants": direct_grants, "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": user_heads,
        "containerKeyEpochId": kek_epoch_id, "containerKeyPublicKey": kek_pk_b64,
    });
    let st_art = artifact_from_json(&state)?;
    let (manifest_val, manifest_hash) = read_artifact(Some(&st_art), "state", |v| {
        let derived = ContainerAccessManifestState::normalize(v)?.derive()?;
        let hashed = hash_access_manifest(derived.manifest(), None)?;
        let m = json!({
            "version": 1, "objectKind": "container", "objectId": id,
            "organizationId": org_id, "epoch": 1,
            "previousManifestHash": Value::Null, "eventHash": event_hash,
            "structuralHash": derived.structural_hash, "grantRoot": derived.grant_root,
            "referencedPrincipalHeads": [], "referencedUserDeviceHeads": user_heads,
            "keyTargetHash": derived.key_target_hash,
        });
        Ok::<_, tearleads_core::keying::KeyingRefusal>((m, hex_lower(&hashed.manifest_hash)))
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;

    let kek_level = build_container_kek_level(
        fx,
        id,
        parent,
        (&kek_epoch_id, &kek, kek_seed),
        (&manifest_hash, &event_hash),
    )?;

    let meta_doc = build_container_meta_doc(
        fx,
        &MetaDocBuild {
            id,
            org_id,
            parent_hash: parent.map(|p| p.manifest_hash.as_str()),
            manifest_hash: &manifest_hash,
            kek_epoch_id: &kek_epoch_id,
            kek_pk: &kek_kp.public_key,
            kek_seed,
            display_name,
        },
    )?;

    Ok(BuiltContainer {
        id: id.to_owned(),
        org_id: org_id.to_owned(),
        parent_id: parent.map(|p| p.id.clone()),
        meta_doc_id,
        kek_epoch_id,
        kek,
        kek_pk: kek_kp.public_key,
        manifest_hash: manifest_hash.clone(),
        bundle: json!({
            "event": { "event": event, "body": body, "eventHash": event_hash },
            "manifest": manifest_val,
            "manifestHash": manifest_hash,
            "state": state,
        }),
        kek_level,
        meta_doc,
    })
}

fn build_user_key_envelopes(
    ep1_secret: &[u8; 32],
    dev_kem_pk: &[u8],
    dev_kem_fp: &str,
    root_rec_pk: &[u8],
    root_rec_fp: &str,
) -> Result<(Value, String), CliError> {
    let wrap_dev = wrap_dek(
        ep1_secret,
        &[DekRecipient {
            public_key: dev_kem_pk,
            encapsulation_seed: &[0x21; 32],
        }],
    )
    .map_err(|e| CliError::Runtime(format!("{e:?}")))?;
    let wrap_rec = wrap_dek(
        ep1_secret,
        &[DekRecipient {
            public_key: root_rec_pk,
            encapsulation_seed: &[0x22; 32],
        }],
    )
    .map_err(|e| CliError::Runtime(format!("{e:?}")))?;
    let (Some(wd), Some(wr)) = (wrap_dev.first(), wrap_rec.first()) else {
        return Err(CliError::Runtime("missing wrapped user key".to_owned()));
    };
    let envs = json!([
        {
            "recipientKind": "device", "deviceId": DEVICE_ID,
            "recipientKeyFingerprint": dev_kem_fp,
            "kemCipherText": encode_canonical_base64(&wd.kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wd.wrapped_key),
        },
        {
            "recipientKind": "recovery", "deviceId": Value::Null,
            "recipientKeyFingerprint": root_rec_fp,
            "kemCipherText": encode_canonical_base64(&wr.kem_ciphertext),
            "wrappedKey": encode_canonical_base64(&wr.wrapped_key),
        }
    ]);
    let envs_art = artifact_from_json(&envs)?;
    let envs_hash = read_artifact(Some(&envs_art), "envs", |v| {
        let norm = normalize_user_key_envelopes(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&user_key_envelopes_hash(&norm)?))
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    Ok((envs, envs_hash))
}

fn sign_device_state_v1(
    mut state: Value,
    root_sign_sk: &[u8],
) -> Result<(Value, String), CliError> {
    let st_art = artifact_from_json(&state)?;
    let (sign_bytes, state_hash) = read_artifact(Some(&st_art), "state", |v| {
        let st = UserDeviceState::normalize(v)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>((
            st.signing_bytes()?,
            hex_lower(&st.hash()?),
        ))
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    let sig = ml_dsa87_sign(&sign_bytes, root_sign_sk, &[], &[], true).map_err(rt_err)?;
    if let Some(obj) = state.as_object_mut() {
        let _ = obj.insert(
            "signature".to_owned(),
            Value::String(encode_canonical_base64(&sig)),
        );
    }
    Ok((state, state_hash))
}

struct MetaDocBuild<'a> {
    id: &'a str,
    org_id: &'a str,
    parent_hash: Option<&'a str>,
    manifest_hash: &'a str,
    kek_epoch_id: &'a str,
    kek_pk: &'a [u8],
    kek_seed: u8,
    display_name: &'a str,
}

fn build_container_meta_doc(
    fx: &CryptoFixture,
    spec: &MetaDocBuild<'_>,
) -> Result<BuiltDoc, CliError> {
    let meta_loro = LoroDoc::new();
    meta_loro.set_peer_id(101).map_err(rt_err)?;
    meta_loro
        .get_map("container")
        .insert("name", spec.display_name)
        .map_err(rt_err)?;
    meta_loro.commit();
    let meta_bytes =
        export_all_updates(&meta_loro).map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut path_hashes: Vec<&str> = spec.parent_hash.into_iter().collect();
    path_hashes.push(spec.manifest_hash);
    build_document(
        fx,
        &BuildDocSpec {
            doc_id: &format!("meta-{}", spec.id),
            org_id: spec.org_id,
            container_id: spec.id,
            container_manifest_hash: spec.manifest_hash,
            container_kek_epoch_id: spec.kek_epoch_id,
            container_kek_pk: spec.kek_pk,
            authorizing_hashes: &path_hashes,
            dek_seed: spec.kek_seed.wrapping_add(0x40),
            loro_bytes: &meta_bytes,
            update_id: &format!("55555555-5555-4555-8555-{:012x}", u64::from(spec.kek_seed)),
        },
    )
}

fn build_container_kek_level(
    fx: &CryptoFixture,
    id: &str,
    parent: Option<&BuiltContainer>,
    (kek_epoch_id, kek, kek_seed): (&str, &[u8; 32], u8),
    (manifest_hash, event_hash): (&str, &str),
) -> Result<Value, CliError> {
    let (wraps, parent_epoch_id) = if let Some(p) = parent {
        let mut rng = NativeRng;
        let (kem_ct, wrapped_key) = wrap_container_kek_for_parent(&mut rng, &p.id, &p.kek, kek)?;
        let parent_pk_fp = hex_lower(&sha256_bytes(&p.kek_pk));
        (
            vec![json!({
                "containerKeyEpochId": kek_epoch_id, "recipientKind": "container",
                "recipientId": p.id, "recipientKeyEpochId": p.kek_epoch_id,
                "recipientKeyFingerprint": parent_pk_fp, "kemCipherText": kem_ct, "wrappedKey": wrapped_key,
            })],
            Value::String(p.kek_epoch_id.clone()),
        )
    } else {
        let uw = wrap_dek(
            kek.as_slice(),
            &[DekRecipient {
                public_key: &fx.user_enc_pk,
                encapsulation_seed: &[kek_seed.wrapping_add(7); 32],
            }],
        )
        .map_err(|e| CliError::Runtime(format!("{e:?}")))?;
        let first = uw
            .first()
            .ok_or_else(|| CliError::Runtime("missing container wrap".to_owned()))?;
        let user_ep_id = derive_user_recipient_key_epoch_id(USER_ID, 1, &fx.device_state_hash);
        (
            vec![json!({
                "containerKeyEpochId": kek_epoch_id, "recipientKind": "user",
                "recipientId": USER_ID, "recipientKeyEpochId": user_ep_id,
                "recipientKeyFingerprint": fx.user_enc_fp,
                "kemCipherText": encode_canonical_base64(&first.kem_ciphertext),
                "wrappedKey": encode_canonical_base64(&first.wrapped_key),
            })],
            Value::Null,
        )
    };
    let key_epoch = build_container_key_epoch_json(
        id,
        kek_epoch_id,
        1,
        manifest_hash,
        event_hash,
        parent.map(|p| p.kek_epoch_id.as_str()),
    );
    let key_epoch_hash = compute_container_key_epoch_hash(&key_epoch)?;
    let recipient_targets = compute_sorted_wrap_targets(&wraps);
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&Value::Array(recipient_targets.clone()))?;
    Ok(json!({
        "accessManifestHash": manifest_hash, "containerId": id, "containerKeyEpoch": 1,
        "containerKeyEpochId": kek_epoch_id, "containerManifestHistory": [],
        "keyEpoch": key_epoch, "keyEpochHash": key_epoch_hash, "keyring": Value::Null,
        "keyTargetHash": key_target_hash, "parentContainerKeyEpochId": parent_epoch_id,
        "recipientTargets": recipient_targets, "wraps": wraps,
    }))
}
