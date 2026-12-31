//! Seeded document upload (`POST /documents` with inline `initialSync`)
//! shared by `restore-matrix-secrets` and `restore-keepass`.

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::projectors::project_document_state;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    DocumentRowAttribution, initialize_document_kind, list_document_rows, read_document_text,
    read_raw_structured_fields, to_projector_rows, upsert_document_row, write_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, derive_peer_id, export_all_updates, get_import_blob_metadata,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::crypto_dek::derive_document_content_key_commitment;
use tearleads_engine::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use tearleads_engine::sync::crypto_records::{
    DocumentUpdateRecordMeta, encrypt_document_loro_update,
};
use tearleads_engine::sync::document_sync_wire::{
    DocumentOutgoingUpdateWire, MAX_DOCUMENT_SYNC_REQUEST_BYTES,
};
use tearleads_engine::sync::document_write::{
    DocumentCreatePlanExpectation, WriteHeaderSignInput, create_document_on_server, random_uuid_v4,
    sign_write_header,
};
use tearleads_engine::sync::folder_key_currency::FolderPublicKey;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use tearleads_engine::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use tearleads_host::account_store::NativeAccountStore;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::secrets::documents::RestoreDocumentSpec;
use crate::sync_transfer::{PersonalAccountContext, extract_path_refs_and_hashes};
use crate::sync_transfer_folders::derive_restore_document_id;
use crate::trace::Tracer;

/// Parameters for [`create_restored_documents`].
#[derive(Clone, Copy)]
pub(crate) struct RestoreDocumentsParams<'a> {
    pub(crate) documents: &'a [RestoreDocumentSpec],
    pub(crate) noun: &'a str,
    pub(crate) restore_folder_id: &'a str,
    pub(crate) scope: &'a str,
    pub(crate) now_iso: &'a str,
}

/// Creates each document in `params.documents` sequentially via `POST /documents`
/// with an inline `initialSync` encrypted Loro seed update.
pub(crate) fn create_restored_documents<H, K, R>(
    account: &PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    params: &RestoreDocumentsParams<'_>,
    tracer: &Tracer,
) -> Result<usize, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let total = params.documents.len();
    let mut created = 0_usize;
    for spec in params.documents {
        let ordinal = created + 1;
        let doc_id = derive_restore_document_id(
            &account.author.signer_secret_key,
            params.scope,
            params.restore_folder_id,
            ordinal,
            &spec.source_id,
        )?;
        let label = format!("{} {ordinal} of {total}", params.noun);
        tracer.span(&format!("create {label}"), || {
            let projection = account
                .container_projections
                .get(&spec.folder_id)
                .ok_or_else(|| {
                    CliError::Runtime(format!(
                        "Could not restore {label}: missing target folder projection."
                    ))
                })?;
            create_single_seeded_document(
                store.db_mut(),
                client,
                rng,
                &account.author,
                &SeededDocumentInput {
                    container_projection: projection,
                    document_id: &doc_id,
                    spec,
                    now_iso: params.now_iso,
                },
            )
            .map_err(|err| CliError::Runtime(format!("Could not restore {label}: {err}")))
        })?;
        created = ordinal;
    }
    Ok(created)
}

struct SeededDocumentInput<'a> {
    container_projection: &'a Value,
    document_id: &'a str,
    spec: &'a RestoreDocumentSpec,
    now_iso: &'a str,
}

struct SignedDocCreateArtifacts {
    document_dek: Zeroizing<[u8; 32]>,
    event_hash: String,
    manifest_hash: String,
    bundle_digest: String,
    target_hash: String,
    dep_hashes: Vec<String>,
    request_base: Value,
    org_id: String,
}

struct LeafContainerFields<'a> {
    container_id: &'a str,
    organization_id: &'a str,
    manifest_hash: &'a str,
    key_epoch_id: &'a str,
    key_epoch: u32,
    public_key: FolderPublicKey,
}

struct WrappedDekArtifacts {
    document_dek: Zeroizing<[u8; 32]>,
    commitment: String,
    envelope_json: Value,
    target_hash: String,
}

fn create_single_seeded_document<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    input: &SeededDocumentInput<'_>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let loro_bytes =
        build_validated_seed_loro(rng, &author.signer_user_id, input.spec, input.now_iso)?;
    let plan = build_signed_document_create_plan(
        rng,
        author,
        input.container_projection,
        input.document_id,
        input.now_iso,
    )?;
    let (seed_update_id, outgoing_wire) = encrypt_and_sign_seed_update(
        PureRustBulkCrypto,
        rng,
        author,
        input.document_id,
        &plan,
        &loro_bytes,
        input.now_iso,
    )?;
    let mut request_body = plan.request_base;
    if let Some(obj) = request_body.as_object_mut() {
        let _ = obj.insert(
            "initialSync".to_owned(),
            json!({ "outgoingUpdates": [outgoing_wire.to_json()] }),
        );
    }
    let serialized_len = serde_json::to_vec(&request_body)
        .map_err(|e| CliError::Runtime(format!("failed to serialize create request: {e}")))?
        .len();
    if serialized_len > MAX_DOCUMENT_SYNC_REQUEST_BYTES {
        return Err(CliError::Runtime(
            "The initial document content must fit in one seeded create.".to_owned(),
        ));
    }
    let _ack = create_document_on_server(
        storage,
        client,
        &request_body,
        &DocumentCreatePlanExpectation {
            expected_document_id: input.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: Some(&seed_update_id),
        },
        None,
    )?;
    Ok(())
}

fn generate_wrapped_document_dek<R: RngPort + ?Sized>(
    rng: &mut R,
    leaf: &LeafContainerFields<'_>,
    document_id: &str,
) -> Result<WrappedDekArtifacts, CliError> {
    let mut document_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *document_dek)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let commitment = derive_document_content_key_commitment(document_id, 1, &document_dek)?;
    let envelope = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id,
            content_key_epoch: 1,
            container_id: leaf.container_id,
            container_manifest_hash: leaf.manifest_hash,
            container_key_epoch_id: leaf.key_epoch_id,
            container_key_epoch: leaf.key_epoch,
            container_public_key_b64: leaf.public_key.for_wrapping()?,
        },
        &document_dek,
    )?;
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![envelope.target_ref_json()]))?;
    Ok(WrappedDekArtifacts {
        document_dek,
        commitment,
        envelope_json: envelope.to_json(),
        target_hash,
    })
}

fn build_signed_document_create_plan<R: RngPort + ?Sized>(
    rng: &mut R,
    author: &ContainerMutationAuthor,
    container_projection: &Value,
    document_id: &str,
    now_iso: &str,
) -> Result<SignedDocCreateArtifacts, CliError> {
    let leaf = read_leaf_container_fields(container_projection)?;
    let (path_refs, dep_hashes) = extract_path_refs_and_hashes(container_projection)?;
    let wrapped = generate_wrapped_document_dek(rng, &leaf, document_id)?;
    let body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": leaf.container_id,
        "containerManifestHash": leaf.manifest_hash,
    });
    let event_id = random_uuid_v4(rng)?;
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: leaf.organization_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at: now_iso,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": document_id,
        "organizationId": leaf.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": signed.event_hash,
        "linkedContainerIds": [leaf.container_id],
    }))?;
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1,
            "documentId": document_id,
            "organizationId": leaf.organization_id,
            "linkSetManifestHash": derived.manifest_hash,
            "openingContainerManifestHashes": [leaf.manifest_hash],
            "authorizingManifestHashes": dep_hashes,
            "contentKeyEpoch": 1,
            "contentKeyCommitment": wrapped.commitment,
            "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": author.signer_user_id,
            "signerDeviceId": author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(),
            "signedAt": now_iso,
        }),
        &author.signer_secret_key,
    )?;
    let manifest_bundle = json!({
        "event": { "body": body, "event": signed.event, "eventHash": signed.event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest = compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(
        &manifest_bundle,
    )?)?;
    let request_base = json!({
        "body": body,
        "event": signed.event,
        "expectedManifestHash": derived.manifest_hash,
        "targetContainerPathRefs": path_refs,
        "contentKeyBundle": {
            "contentKeyCommitment": wrapped.commitment,
            "contentKeyEpoch": 1,
            "linkSetManifestHash": derived.manifest_hash,
            "predecessorBridge": Value::Null,
            "sealedKeyring": Value::Null,
            "signedBundle": signed_bundle.signed_bundle,
            "targetHash": wrapped.target_hash,
            "targets": [wrapped.envelope_json],
        },
    });
    Ok(SignedDocCreateArtifacts {
        document_dek: wrapped.document_dek,
        event_hash: signed.event_hash,
        manifest_hash: derived.manifest_hash,
        bundle_digest,
        target_hash: wrapped.target_hash,
        dep_hashes,
        request_base,
        org_id: leaf.organization_id.to_owned(),
    })
}

fn encrypt_and_sign_seed_update<R: RngPort + ?Sized>(
    crypto: PureRustBulkCrypto,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    document_id: &str,
    plan: &SignedDocCreateArtifacts,
    loro_bytes: &[u8],
    now_iso: &str,
) -> Result<(String, DocumentOutgoingUpdateWire), CliError> {
    let seed_update_id = random_uuid_v4(rng)?;
    let blob_meta =
        get_import_blob_metadata(loro_bytes).map_err(|e| CliError::Runtime(e.to_string()))?;
    let enc = encrypt_document_loro_update(
        &crypto,
        rng,
        &plan.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: &plan.org_id,
            document_id,
            content_key_epoch: 1,
            update_id: &seed_update_id,
            partial_start_vv: &blob_meta.partial_start_version_vector,
            partial_end_vv: &blob_meta.partial_end_version_vector,
            dependency_vv: &blob_meta.dependency_version_vector,
        },
        loro_bytes,
    )?;
    let wh = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: &plan.org_id,
            object_kind: "document",
            object_id: document_id,
            access_manifest_hash: &plan.manifest_hash,
            content_key_epoch: 1,
            target_hash: &plan.target_hash,
            content_record_id: &seed_update_id,
            nonce_domain_hash: &enc.nonce_domain_hash,
            metadata_hash: &enc.metadata_hash,
            ciphertext_hash: &enc.ciphertext_hash,
            dependency_manifest_hashes: &plan.dep_hashes,
            writer_user_id: &author.signer_user_id,
            writer_device_id: &author.signer_device_id,
            writer_public_key: &author.signer_public_key,
            signed_at: now_iso,
        },
        &author.signer_secret_key,
    )?;
    let wire = DocumentOutgoingUpdateWire {
        id: seed_update_id.clone(),
        dependency_version_vector: blob_meta.dependency_version_vector,
        partial_start_version_vector: blob_meta.partial_start_version_vector,
        partial_end_version_vector: blob_meta.partial_end_version_vector,
        plaintext_hash: enc.plaintext_hash,
        encrypted_data: enc.encrypted_data,
        write_header: wh.header_json,
    };
    Ok((seed_update_id, wire))
}

fn build_validated_seed_loro<R: RngPort + ?Sized>(
    rng: &mut R,
    user_id: &str,
    spec: &RestoreDocumentSpec,
    now_iso: &str,
) -> Result<Vec<u8>, CliError> {
    let mut peer_seed = [0_u8; 32];
    rng.fill_bytes(&mut peer_seed)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    let peer_id = derive_peer_id(&peer_seed);
    let doc =
        create_document_with_peer_id(peer_id).map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, &spec.kind).map_err(|e| CliError::Runtime(e.to_string()))?;
    if !spec.fields.is_empty() {
        let patch: tearleads_core::canonical::StringMap<Option<String>> = spec
            .fields
            .iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect();
        write_structured_fields(&doc, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    let attr = DocumentRowAttribution {
        user_id: user_id.to_owned(),
        at: now_iso.to_owned(),
    };
    for row in &spec.rows {
        let row_id = random_uuid_v4(rng)?;
        let row_map = tearleads_core::canonical::StringMap::from_pairs(
            row.iter().map(|(k, v)| (k.clone(), v.clone())),
        );
        upsert_document_row(&doc, &row_id, &row_map, &attr)
            .map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    let raw_fields = read_raw_structured_fields(&doc);
    let rows = list_document_rows(&doc);
    let projected = project_document_state(
        &spec.kind,
        &read_document_text(&doc),
        &raw_fields,
        &to_projector_rows(&rows),
    );
    if !projected.field_validation_issues.is_empty() {
        return Err(CliError::Runtime(
            "Invalid initial document fields.".to_owned(),
        ));
    }
    let bytes = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    if bytes.is_empty() {
        return Err(CliError::Runtime(
            "Seeded creation requires initial content.".to_owned(),
        ));
    }
    Ok(bytes)
}

fn read_leaf_container_fields(projection: &Value) -> Result<LeafContainerFields<'_>, CliError> {
    let path = projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| SyncError::Protocol("projection missing path".to_owned()))?;
    let keks = projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .filter(|a| a.len() == path.len())
        .ok_or_else(|| SyncError::Protocol("projection missing containerKeks".to_owned()))?;
    let leaf_bundle = path
        .last()
        .ok_or_else(|| SyncError::Protocol("projection path empty".to_owned()))?;
    let leaf_kek = keks
        .last()
        .ok_or_else(|| SyncError::Protocol("projection containerKeks empty".to_owned()))?;
    let state = leaf_bundle
        .get("state")
        .ok_or_else(|| SyncError::Protocol("leaf bundle missing state".to_owned()))?;
    let ep_u64 = leaf_kek
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Protocol("leaf KEK missing containerKeyEpoch".to_owned()))?;
    let key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::Protocol("containerKeyEpoch exceeds u32".to_owned()))?;
    Ok(LeafContainerFields {
        container_id: req_non_empty(state, "containerId")?,
        organization_id: req_non_empty(state, "organizationId")?,
        manifest_hash: req_non_empty(leaf_bundle, "manifestHash")?,
        key_epoch_id: req_non_empty(leaf_kek, "containerKeyEpochId")?,
        key_epoch,
        public_key: FolderPublicKey::of_path(path, keks)?,
    })
}

fn req_non_empty<'a>(obj: &'a Value, field: &str) -> Result<&'a str, SyncError> {
    obj.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("missing {field}")))
}
