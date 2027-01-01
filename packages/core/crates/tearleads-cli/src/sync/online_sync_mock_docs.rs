use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::canonical::canonicalize_json;
use tearleads_core::envelope::content_key::wrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::hash_access_manifest;
use tearleads_core::keying::document::DocumentContentKeyBundle;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind, set_document_text,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, export_all_updates, get_import_blob_metadata,
};
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::compute_document_content_key_target_hash;
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_write::{WriteHeaderSignInput, sign_write_header};
use tearleads_engine::sync::{artifact_from_json, hex_lower};
use tearleads_host::clock_rng::NativeRng;

use crate::error::CliError;
use crate::online_sync_mock_answers::{MockSignIn, ServedDocument};
use crate::online_sync_mock_attachments::{BuiltAttachment, build_signed_attachment};
use crate::online_sync_mock_crypto::{
    ATTACHMENT_BYTES, BuiltContainer, CTR_CHILD, CTR_ROOT, CTR_TEAM, CryptoFixture, DOC_NOTE,
    DOC_TEAM, NOW, ORG_PERSONAL, ORG_TEAM, USER_ID, build_container,
};

pub(crate) struct BuiltDoc {
    pub(crate) id: String,
    pub(crate) org_id: String,
    pub(crate) container_id: String,
    pub(crate) manifest_hash: String,
    pub(crate) bundle: Value,
    pub(crate) kek_targets: Value,
    pub(crate) content_key_bundle: Value,
    pub(crate) sync_update: Value,
}

impl BuiltDoc {
    pub(crate) fn served(&self) -> ServedDocument<'_> {
        ServedDocument {
            id: &self.id,
            bundle: &self.bundle,
            history: &[],
            kek_targets: &self.kek_targets,
            content_key_bundle: &self.content_key_bundle,
        }
    }
}

pub(crate) struct BuildDocSpec<'a> {
    pub(crate) doc_id: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) container_id: &'a str,
    pub(crate) container_manifest_hash: &'a str,
    pub(crate) container_kek_epoch_id: &'a str,
    pub(crate) container_kek_pk: &'a [u8],
    pub(crate) authorizing_hashes: &'a [&'a str],
    pub(crate) dek_seed: u8,
    pub(crate) loro_bytes: &'a [u8],
    pub(crate) update_id: &'a str,
}

pub(crate) struct MockSyncDataset {
    pub(crate) sign_in: MockSignIn,
    pub(crate) fx: CryptoFixture,
    pub(crate) containers: BTreeMap<String, BuiltContainer>,
    pub(crate) docs: BTreeMap<String, BuiltDoc>,
    pub(crate) attachment: BuiltAttachment,
}

pub(crate) fn build_dataset(
    entropy_fill: u8,
    sign_origin: String,
) -> Result<MockSyncDataset, CliError> {
    let fx = CryptoFixture::from_entropy(entropy_fill)?;
    let ctr_root = build_container(&fx, CTR_ROOT, ORG_PERSONAL, None, 0x61, "My Vault")?;
    let ctr_child = build_container(
        &fx,
        CTR_CHILD,
        ORG_PERSONAL,
        Some(&ctr_root),
        0x62,
        "Projects",
    )?;
    let ctr_team = build_container(&fx, CTR_TEAM, ORG_TEAM, None, 0x63, "Team Space")?;

    let att_sha = hex_lower(&sha256_bytes(ATTACHMENT_BYTES));
    let note_bytes = build_note_loro(
        "Roadmap\n\nSynced online body\n",
        &[DocumentAttachment {
            slot_id: "slot-att-1".to_owned(),
            name: "spec.bin".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: u64::try_from(ATTACHMENT_BYTES.len()).unwrap_or(0),
            content_sha256: att_sha,
        }],
    )?;
    let auth_child = [
        ctr_root.manifest_hash.as_str(),
        ctr_child.manifest_hash.as_str(),
    ];
    let doc_note = build_document(
        &fx,
        &BuildDocSpec {
            doc_id: DOC_NOTE,
            org_id: ORG_PERSONAL,
            container_id: CTR_CHILD,
            container_manifest_hash: &ctr_child.manifest_hash,
            container_kek_epoch_id: &ctr_child.kek_epoch_id,
            container_kek_pk: &ctr_child.kek_pk,
            authorizing_hashes: &auth_child,
            dek_seed: 0x71,
            loro_bytes: &note_bytes,
            update_id: "33333333-3333-4333-8333-333333333301",
        },
    )?;

    let team_bytes = build_note_loro("Standup\n\nTeam notes\n", &[])?;
    let auth_team = [ctr_team.manifest_hash.as_str()];
    let doc_team = build_document(
        &fx,
        &BuildDocSpec {
            doc_id: DOC_TEAM,
            org_id: ORG_TEAM,
            container_id: CTR_TEAM,
            container_manifest_hash: &ctr_team.manifest_hash,
            container_kek_epoch_id: &ctr_team.kek_epoch_id,
            container_kek_pk: &ctr_team.kek_pk,
            authorizing_hashes: &auth_team,
            dek_seed: 0x72,
            loro_bytes: &team_bytes,
            update_id: "33333333-3333-4333-8333-333333333302",
        },
    )?;

    let attachment = build_signed_attachment(
        &fx,
        &ctr_child,
        &[
            ctr_root.manifest_hash.clone(),
            ctr_child.manifest_hash.clone(),
        ],
        &doc_note,
        "slot-att-1",
        ATTACHMENT_BYTES,
    )?;

    let mut docs = BTreeMap::new();
    let _ = docs.insert(doc_note.id.clone(), doc_note);
    let _ = docs.insert(doc_team.id.clone(), doc_team);
    let mut containers = BTreeMap::new();
    let _ = containers.insert(ctr_root.id.clone(), ctr_root);
    let _ = containers.insert(ctr_child.id.clone(), ctr_child);
    let _ = containers.insert(ctr_team.id.clone(), ctr_team);

    Ok(MockSyncDataset {
        sign_in: MockSignIn {
            origin: sign_origin,
            challenge_hex: "b".repeat(64),
            token: "tok-sync",
        },
        fx,
        containers,
        docs,
        attachment,
    })
}

pub(crate) fn build_document(
    fx: &CryptoFixture,
    spec: &BuildDocSpec<'_>,
) -> Result<BuiltDoc, CliError> {
    let dek = [spec.dek_seed; 32];
    let (bundle, manifest_hash) = build_doc_manifest_bundle(fx, spec)?;
    let target_ref = json!({
        "containerId": spec.container_id,
        "containerManifestHash": spec.container_manifest_hash,
        "containerKeyEpochId": spec.container_kek_epoch_id,
        "containerKeyEpoch": 1,
    });
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![target_ref.clone()]))?;
    let kek_targets = json!({
        "documentId": spec.doc_id,
        "linkSetManifestHash": manifest_hash,
        "documentKeyTargetHash": target_hash,
        "linkedContainerManifestHashes": [spec.container_manifest_hash],
        "linkedContainerKeyEpochIds": [spec.container_kek_epoch_id],
        "targets": [target_ref],
    });
    let content_key_bundle =
        build_doc_content_key_bundle(fx, spec, &dek, &manifest_hash, &target_hash)?;
    let sync_update = build_doc_sync_update(fx, spec, &dek, &manifest_hash, &target_hash)?;
    Ok(BuiltDoc {
        id: spec.doc_id.to_owned(),
        org_id: spec.org_id.to_owned(),
        container_id: spec.container_id.to_owned(),
        manifest_hash,
        bundle,
        kek_targets,
        content_key_bundle,
        sync_update,
    })
}

fn build_doc_manifest_bundle(
    fx: &CryptoFixture,
    spec: &BuildDocSpec<'_>,
) -> Result<(Value, String), CliError> {
    let body = json!({
        "eventType": "document.link",
        "containerId": spec.container_id,
        "containerManifestHash": spec.container_manifest_hash,
        "blobRewraps": [],
    });
    let (event, event_hash) = fx.sign_access_event(
        "document",
        spec.doc_id,
        spec.org_id,
        "document.link",
        spec.authorizing_hashes,
        &body,
    )?;
    let state = json!({
        "version": 1, "documentId": spec.doc_id, "organizationId": spec.org_id,
        "epoch": 1, "previousManifestHash": Value::Null, "eventHash": event_hash,
        "linkedContainerIds": [spec.container_id],
    });
    let st_art = artifact_from_json(&state)?;
    let (manifest_val, manifest_hash) = read_artifact(Some(&st_art), "docState", |v| {
        let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
        let hashed = hash_access_manifest(derived.manifest(), None)?;
        let m = json!({
            "version": 1, "objectKind": "document", "objectId": spec.doc_id,
            "organizationId": spec.org_id, "epoch": 1,
            "previousManifestHash": Value::Null, "eventHash": event_hash,
            "structuralHash": derived.structural_hash, "grantRoot": derived.grant_root,
            "referencedPrincipalHeads": [], "referencedUserDeviceHeads": [],
            "keyTargetHash": derived.key_target_hash,
        });
        Ok::<_, tearleads_core::keying::KeyingRefusal>((m, hex_lower(&hashed.manifest_hash)))
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    let bundle = json!({
        "event": { "event": event, "body": body, "eventHash": event_hash },
        "manifest": manifest_val,
        "manifestHash": manifest_hash,
        "state": state,
    });
    Ok((bundle, manifest_hash))
}

fn build_doc_content_key_bundle(
    fx: &CryptoFixture,
    spec: &BuildDocSpec<'_>,
    dek: &[u8; 32],
    manifest_hash: &str,
    target_hash: &str,
) -> Result<Value, CliError> {
    let commitment = derive_document_content_key_commitment(spec.doc_id, 1, dek)?;
    let mut sorted_auth: Vec<&str> = spec.authorizing_hashes.to_vec();
    sorted_auth.sort_unstable();
    let signer_device_id = fx.device_signer_id()?;
    let mut unsigned_ckb = json!({
        "version": 1, "documentId": spec.doc_id, "organizationId": spec.org_id,
        "linkSetManifestHash": manifest_hash,
        "openingContainerManifestHashes": [spec.container_manifest_hash],
        "authorizingManifestHashes": sorted_auth,
        "contentKeyEpoch": 1, "contentKeyCommitment": commitment,
        "predecessorBridgeHash": Value::Null, "sealedKeyringHash": Value::Null,
        "signerUserId": USER_ID, "signerDeviceId": signer_device_id,
        "signerKeyFingerprint": fx.dev_sign_fp, "signedAt": NOW,
    });
    let u_art = artifact_from_json(&unsigned_ckb)?;
    let frame = read_artifact(Some(&u_art), "ckb", |v| {
        DocumentContentKeyBundle::normalize_unsigned(v)?.signing_bytes()
    })
    .map_err(|e| CliError::Runtime(e.to_string()))?
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    let ckb_sig = ml_dsa87_sign(&frame, &fx.dev_sign_sk, &[0x55; 32], &[], false)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    if let Some(obj) = unsigned_ckb.as_object_mut() {
        let _ = obj.insert(
            "signature".to_owned(),
            Value::String(encode_canonical_base64(&ckb_sig)),
        );
    }
    let pk_fp = hex_lower(&sha256_bytes(spec.container_kek_pk));
    let aad_json = json!({
        "domain": "tearleads.content-key-kem-wrap.aad",
        "payload": {
            "containerId": spec.container_id,
            "containerKeyEpochId": spec.container_kek_epoch_id,
            "containerKeyPublicKeyFingerprint": pk_fp,
            "contentKeyEpoch": 1,
            "objectId": spec.doc_id,
            "suite": "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek",
            "version": 1,
        },
    });
    let wrap_aad = canonicalize_json(&aad_json.to_string())
        .map_err(|e| CliError::Runtime(e.to_string()))?
        .into_bytes();
    let wrapped_dek = wrap_content_key(
        spec.container_kek_pk,
        &[spec.dek_seed.wrapping_add(11); 32],
        dek,
        &wrap_aad,
    )?;
    Ok(json!({
        "documentId": spec.doc_id, "contentKeyEpoch": 1,
        "contentKeyCommitment": commitment, "linkSetManifestHash": manifest_hash,
        "targetHash": target_hash,
        "signedBundle": unsigned_ckb,
        "targets": [{
            "containerId": spec.container_id,
            "containerManifestHash": spec.container_manifest_hash,
            "containerKeyEpochId": spec.container_kek_epoch_id,
            "containerKeyEpoch": 1,
            "wrappingMetadata": {
                "kemCipherText": encode_canonical_base64(&wrapped_dek.kem_ciphertext),
            },
            "wrappedKey": encode_canonical_base64(&wrapped_dek.wrapped_key),
        }],
    }))
}

pub(crate) fn build_doc_sync_update(
    fx: &CryptoFixture,
    spec: &BuildDocSpec<'_>,
    dek: &[u8; 32],
    manifest_hash: &str,
    target_hash: &str,
) -> Result<Value, CliError> {
    let crypto = PureRustBulkCrypto;
    let mut rng = NativeRng;
    let blob_meta =
        get_import_blob_metadata(spec.loro_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
    let enc = encrypt_document_loro_update(
        &crypto,
        &mut rng,
        dek,
        &DocumentUpdateRecordMeta {
            organization_id: spec.org_id,
            document_id: spec.doc_id,
            content_key_epoch: 1,
            update_id: spec.update_id,
            partial_start_vv: &blob_meta.partial_start_version_vector,
            partial_end_vv: &blob_meta.partial_end_version_vector,
            dependency_vv: &blob_meta.dependency_version_vector,
        },
        spec.loro_bytes,
    )?;
    let dep_hashes: Vec<String> = spec
        .authorizing_hashes
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let writer_device_id = fx.device_signer_id()?;
    let wh = sign_write_header(
        &mut rng,
        &WriteHeaderSignInput {
            organization_id: spec.org_id,
            object_kind: "document",
            object_id: spec.doc_id,
            access_manifest_hash: manifest_hash,
            content_key_epoch: 1,
            target_hash,
            content_record_id: spec.update_id,
            nonce_domain_hash: &enc.nonce_domain_hash,
            metadata_hash: &enc.metadata_hash,
            ciphertext_hash: &enc.ciphertext_hash,
            dependency_manifest_hashes: &dep_hashes,
            writer_user_id: USER_ID,
            writer_device_id: &writer_device_id,
            writer_public_key: &fx.dev_sign_pk,
            signed_at: NOW,
        },
        &fx.dev_sign_sk,
    )?;
    Ok(json!({
        "id": spec.update_id,
        "documentId": spec.doc_id,
        "accessEpoch": 1,
        "authorFingerprint": fx.dev_sign_fp,
        "createdAt": NOW,
        "dependencyVersionVector": blob_meta.dependency_version_vector,
        "partialStartVersionVector": blob_meta.partial_start_version_vector,
        "partialEndVersionVector": blob_meta.partial_end_version_vector,
        "plaintextHash": enc.plaintext_hash,
        "encryptedData": enc.encrypted_data,
        "writeHeader": wh.header_json,
    }))
}

fn build_note_loro(text: &str, attachments: &[DocumentAttachment]) -> Result<Vec<u8>, CliError> {
    let doc = create_document_with_peer_id(202).map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, "note").map_err(|e| CliError::Runtime(e.to_string()))?;
    set_document_text(&doc, text).map_err(|e| CliError::Runtime(e.to_string()))?;
    if !attachments.is_empty() {
        add_document_attachments(&doc, attachments)
            .map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))
}
