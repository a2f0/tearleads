//! Seeded Loro document & signed `ProvisionedDocumentRequest` builders for
//! `POST /auth/register` (`provisioningBootstrapBuilders.ts`, `initialSync.ts`).

use loro::CommitOptions;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::wrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::container::access::hash_access_manifest;
use tearleads_core::keying::container::kek::document_content_key_target_hash;
use tearleads_core::keying::document::DocumentContentKeyBundle;
use tearleads_core::keying::document::access::DocumentLinkSetManifestState;
use tearleads_core::keying::read_artifact;
use tearleads_core::pqc::ml_dsa87_sign;
use zeroize::Zeroizing;

use super::register_containers::{BuiltContainerPlan, sign_access_event};
use super::register_policies::RegistrationAuthorContext;
use super::{canonical_domain_bytes, canonical_obj, canonical_u64};
use crate::crdt::document_shape::{initialize_document_kind_at, write_structured_fields_at};
use crate::crdt::{
    create_document, encode_version_vector, export_all_updates, get_import_blob_metadata,
};
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, derive_document_content_key_commitment, encrypt_document_loro_update,
};
use crate::sync::document_write::{WriteHeaderSignInput, random_uuid_v4, sign_write_header};
use crate::sync::{SyncError, artifact_from_json, hex_lower};
use crate::{json_arr, json_obj};

const CONTENT_KEY_KEM_WRAP_AAD_DOMAIN: &str = "tearleads.content-key-kem-wrap.aad";
const DOCUMENT_CONTENT_KEY_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek";

/// Signed & encrypted seeded document ready for provisioning and local persistence.
#[derive(Debug, Clone)]
pub(super) struct BuiltSeededDocument {
    pub(super) document_id: String,
    pub(super) container_id: String,
    pub(super) event_hash: String,
    pub(super) manifest_hash: String,
    pub(super) seed_update_id: String,
    pub(super) snapshot_end_version: String,
    pub(super) initial_update: Vec<u8>,
    pub(super) base_create_json: Value,
    pub(super) initial_sync_json: Value,
    pub(super) provisioned_request_json: Value,
}

/// Creates the initial Loro update for a container's metadata document
/// (`container.name`, optional `container.icon`) with a deterministic commit timestamp.
pub(super) fn build_container_metadata_loro_update(
    rng: &mut dyn RngPort,
    name: &str,
    icon: Option<&str>,
    commit_ts_secs: i64,
) -> Result<(Vec<u8>, String), SyncError> {
    let peer_seed = random_uuid_v4(rng)?;
    let doc = create_document(peer_seed.as_bytes())?;
    let map = doc.get_map("container");
    map.insert("name", name)
        .map_err(|err| SyncError::Protocol(format!("loro metadata name insert failed: {err}")))?;
    if let Some(icon_slug) = icon.filter(|s| !s.is_empty()) {
        map.insert("icon", icon_slug).map_err(|err| {
            SyncError::Protocol(format!("loro metadata icon insert failed: {err}"))
        })?;
    }
    doc.commit_with(CommitOptions::new().timestamp(commit_ts_secs));
    let update = export_all_updates(&doc)?;
    let vv = encode_version_vector(&doc);
    Ok((update, vv))
}

/// Creates the initial Loro update for a structured profile document
/// (`organization_profile` or `contact` self roster profile) with a deterministic
/// commit timestamp so replay never reads wall-clock time.
pub(super) fn build_structured_profile_loro_update(
    rng: &mut dyn RngPort,
    kind: &str,
    fields: &tearleads_core::canonical::StringMap<Option<String>>,
    commit_ts_secs: i64,
) -> Result<(Vec<u8>, String), SyncError> {
    let peer_seed = random_uuid_v4(rng)?;
    let doc = create_document(peer_seed.as_bytes())?;
    initialize_document_kind_at(&doc, kind, Some(commit_ts_secs))?;
    write_structured_fields_at(&doc, fields, Some(commit_ts_secs))?;
    let update = export_all_updates(&doc)?;
    let vv = encode_version_vector(&doc);
    Ok((update, vv))
}

/// Inputs for [`build_provisioned_document`].
#[derive(Clone, Copy)]
pub(super) struct SeededDocumentInput<'a> {
    pub(super) document_id: &'a str,
    pub(super) target_container: &'a BuiltContainerPlan,
    pub(super) target_path_containers: &'a [&'a BuiltContainerPlan],
    pub(super) initial_update: &'a [u8],
    pub(super) snapshot_end_version: &'a str,
}

/// Builds a complete signed `ProvisionedDocumentRequest` (content-key bundle,
/// `document.link` access event, link-set manifest hash, and 1 encrypted+signed
/// `initialSync.outgoingUpdates` entry).
pub(super) fn build_provisioned_document<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    input: &SeededDocumentInput<'_>,
) -> Result<BuiltSeededDocument, SyncError> {
    let (doc_id, target) = (input.document_id, input.target_container);
    let mut dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *dek)?;
    let content_key_commitment = derive_document_content_key_commitment(doc_id, 1, &dek)?;

    let body_json = json_obj! {
        "eventType": "document.link",
        "containerId": &target.container_id,
        "containerManifestHash": &target.manifest_hash,
        "blobRewraps": json_arr![],
    };
    let paths = input.target_path_containers;
    let path_refs: Vec<Value> = paths.iter().map(|c| c.manifest_ref_json()).collect();
    let mut dep_hashes: Vec<String> = paths.iter().map(|c| c.manifest_hash.clone()).collect();
    tearleads_core::canonical::sort_stable(&mut dep_hashes);
    dep_hashes.dedup();

    let (event_json, event_hash) = sign_access_event(
        rng,
        ctx,
        "document.link",
        "document",
        doc_id,
        &dep_hashes,
        &body_json,
    )?;

    let link_state_json = json_obj! {
        "version": 1,
        "documentId": doc_id,
        "organizationId": ctx.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": &event_hash,
        "linkedContainerIds": json_arr![&target.container_id],
    };
    let link_art = artifact_from_json(&link_state_json)?;
    let manifest_hash = read_artifact(Some(&link_art), "documentLinkSetManifestState", |v| {
        let derived = DocumentLinkSetManifestState::normalize(v)?.derive()?;
        let hashed = hash_access_manifest(derived.manifest(), None)?;
        Ok::<_, tearleads_core::keying::KeyingRefusal>(hex_lower(&hashed.manifest_hash))
    })??;

    let (target_envelope, target_hash) =
        wrap_document_dek_for_container(rng, doc_id, target, &dek)?;
    let signed_bundle = build_signed_content_key_bundle(
        rng,
        ctx,
        doc_id,
        &manifest_hash,
        std::slice::from_ref(&target.manifest_hash),
        &dep_hashes,
        &content_key_commitment,
    )?;
    let content_key_bundle = json_obj! {
        "linkSetManifestHash": &manifest_hash,
        "contentKeyEpoch": 1,
        "contentKeyCommitment": content_key_commitment,
        "targetHash": &target_hash,
        "targets": json_arr![target_envelope],
        "predecessorBridge": Value::Null,
        "sealedKeyring": Value::Null,
        "signedBundle": signed_bundle,
    };

    let seed_input = SignedSeedUpdateInput {
        document_id: doc_id,
        manifest_hash: &manifest_hash,
        target_hash: &target_hash,
        dep_hashes: &dep_hashes,
        dek: &dek,
        initial_update: input.initial_update,
    };
    let (update_id, outgoing_update) = build_signed_seed_update(crypto, rng, ctx, &seed_input)?;
    let initial_sync_json = json_obj! { "outgoingUpdates": json_arr![outgoing_update] };
    let base_create_json = json_obj! {
        "event": event_json,
        "body": body_json,
        "expectedManifestHash": &manifest_hash,
        "targetContainerPathRefs": path_refs,
        "contentKeyBundle": content_key_bundle,
    };
    let mut provisioned_map = base_create_json
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("document create request must be object"))?;
    provisioned_map.insert("initialSync".to_owned(), initial_sync_json.clone());

    Ok(BuiltSeededDocument {
        document_id: doc_id.to_owned(),
        container_id: target.container_id.clone(),
        event_hash,
        manifest_hash,
        seed_update_id: update_id,
        snapshot_end_version: input.snapshot_end_version.to_owned(),
        initial_update: input.initial_update.to_vec(),
        base_create_json,
        initial_sync_json,
        provisioned_request_json: Value::Object(provisioned_map),
    })
}

#[inline(never)]
fn wrap_document_dek_for_container(
    rng: &mut dyn RngPort,
    document_id: &str,
    target_container: &BuiltContainerPlan,
    dek: &[u8; 32],
) -> Result<(Value, String), SyncError> {
    let wrap_pair = derive_container_kek_wrapping_key_pair(
        &target_container.container_id,
        &target_container.container_kek,
    )?;
    let pk_fp = hex_lower(&sha256_bytes(&wrap_pair.public_key));
    let aad = canonical_domain_bytes(
        CONTENT_KEY_KEM_WRAP_AAD_DOMAIN,
        canonical_obj(vec![
            (
                "containerId",
                CanonicalJson::from(target_container.container_id.as_str()),
            ),
            (
                "containerKeyEpochId",
                CanonicalJson::from(target_container.container_key_epoch_id.as_str()),
            ),
            (
                "containerKeyPublicKeyFingerprint",
                CanonicalJson::from(pk_fp.as_str()),
            ),
            ("contentKeyEpoch", canonical_u64(1)?),
            ("objectId", CanonicalJson::from(document_id)),
            (
                "suite",
                CanonicalJson::from(DOCUMENT_CONTENT_KEY_WRAP_SUITE),
            ),
            ("version", canonical_u64(1)?),
        ])?,
    )?;
    let mut enc_seed = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *enc_seed)?;
    let wrapped = wrap_content_key(&wrap_pair.public_key, &*enc_seed, dek, &aad)?;
    let target_envelope = json_obj! {
        "containerId": &target_container.container_id,
        "containerManifestHash": &target_container.manifest_hash,
        "containerKeyEpochId": &target_container.container_key_epoch_id,
        "containerKeyEpoch": 1,
        "wrappedKey": encode_canonical_base64(&wrapped.wrapped_key),
        "wrappingMetadata": json_obj! {
            "kemCipherText": encode_canonical_base64(&wrapped.kem_ciphertext),
            "suite": DOCUMENT_CONTENT_KEY_WRAP_SUITE,
        },
    };
    let target_hash_input = json_arr![json_obj! {
        "containerId": &target_container.container_id,
        "containerManifestHash": &target_container.manifest_hash,
        "containerKeyEpochId": &target_container.container_key_epoch_id,
        "containerKeyEpoch": 1,
    }];
    let target_hash = hex_lower(&read_artifact(
        Some(&artifact_from_json(&target_hash_input)?),
        "documentTargets",
        document_content_key_target_hash,
    )??);
    Ok((target_envelope, target_hash))
}

struct SignedSeedUpdateInput<'a> {
    document_id: &'a str,
    manifest_hash: &'a str,
    target_hash: &'a str,
    dep_hashes: &'a [String],
    dek: &'a [u8; 32],
    initial_update: &'a [u8],
}

#[inline(never)]
fn build_signed_seed_update<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    input: &SignedSeedUpdateInput<'_>,
) -> Result<(String, Value), SyncError> {
    let SignedSeedUpdateInput {
        document_id,
        manifest_hash,
        target_hash,
        dep_hashes,
        dek,
        initial_update,
    } = *input;
    let blob_meta = get_import_blob_metadata(initial_update)?;
    let update_id = random_uuid_v4(rng)?;
    let record_meta = DocumentUpdateRecordMeta {
        organization_id: ctx.organization_id,
        document_id,
        content_key_epoch: 1,
        update_id: &update_id,
        partial_start_vv: &blob_meta.partial_start_version_vector,
        partial_end_vv: &blob_meta.partial_end_version_vector,
        dependency_vv: &blob_meta.dependency_version_vector,
    };
    let encrypted = encrypt_document_loro_update(crypto, rng, dek, &record_meta, initial_update)?;
    let write_header = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: ctx.organization_id,
            object_kind: "document",
            object_id: document_id,
            access_manifest_hash: manifest_hash,
            content_key_epoch: 1,
            target_hash,
            content_record_id: &update_id,
            nonce_domain_hash: &encrypted.nonce_domain_hash,
            metadata_hash: &encrypted.metadata_hash,
            ciphertext_hash: &encrypted.ciphertext_hash,
            dependency_manifest_hashes: dep_hashes,
            writer_user_id: ctx.user_id,
            writer_device_id: ctx.signer_device_id,
            writer_public_key: ctx.signer_signing_public_key,
            signed_at: ctx.signed_at,
        },
        ctx.signer_signing_secret_key,
    )?;
    let outgoing_update = json_obj! {
        "id": &update_id,
        "encryptedData": encrypted.encrypted_data,
        "partialStartVersionVector": blob_meta.partial_start_version_vector,
        "partialEndVersionVector": blob_meta.partial_end_version_vector,
        "dependencyVersionVector": blob_meta.dependency_version_vector,
        "plaintextHash": encrypted.plaintext_hash,
        "writeHeader": write_header.header_json,
    };
    Ok((update_id, outgoing_update))
}

#[inline(never)]
fn build_signed_content_key_bundle(
    rng: &mut dyn RngPort,
    ctx: &RegistrationAuthorContext<'_>,
    document_id: &str,
    link_set_manifest_hash: &str,
    opening_hashes: &[String],
    authorizing_hashes: &[String],
    content_key_commitment: &str,
) -> Result<Value, SyncError> {
    let unsigned = json_obj! {
        "version": 1,
        "documentId": document_id,
        "organizationId": ctx.organization_id,
        "linkSetManifestHash": link_set_manifest_hash,
        "openingContainerManifestHashes": opening_hashes,
        "authorizingManifestHashes": authorizing_hashes,
        "contentKeyEpoch": 1,
        "contentKeyCommitment": content_key_commitment,
        "predecessorBridgeHash": Value::Null,
        "sealedKeyringHash": Value::Null,
        "signerUserId": ctx.user_id,
        "signerDeviceId": ctx.signer_device_id,
        "signerKeyFingerprint": ctx.signer_key_fingerprint,
        "signedAt": ctx.signed_at,
    };
    let art = artifact_from_json(&unsigned)?;
    let signing_bytes = read_artifact(Some(&art), "unsignedContentKeyBundle", |v| {
        DocumentContentKeyBundle::normalize_unsigned(v)?.signing_bytes()
    })??;
    let mut hedge = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *hedge)?;
    let sig_b64 = encode_canonical_base64(&ml_dsa87_sign(
        &signing_bytes,
        ctx.signer_signing_secret_key,
        &*hedge,
        &[],
        false,
    )?);
    let mut obj = unsigned
        .as_object()
        .cloned()
        .ok_or_else(|| SyncError::protocol("content key bundle must be object"))?;
    obj.insert("signature".to_owned(), Value::String(sig_b64));
    let signed = Value::Object(obj);
    let signed_art = artifact_from_json(&signed)?;
    read_artifact(Some(&signed_art), "signedContentKeyBundle", |v| {
        DocumentContentKeyBundle::normalize_signed(v).map(|_| ())
    })??;
    Ok(signed)
}
