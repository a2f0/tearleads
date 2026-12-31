//! Signed online `POST /documents` create-plan assembly for seeded documents.

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, RngPort};
use zeroize::Zeroizing;

use crate::crdt::get_import_blob_metadata;
use crate::sync::crypto_dek::derive_document_content_key_commitment;
use crate::sync::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::crypto_records::{DocumentUpdateRecordMeta, encrypt_document_loro_update};
use crate::sync::document_sync_wire::{
    DocumentOutgoingUpdateWire, MAX_DOCUMENT_SYNC_REQUEST_BYTES,
};
use crate::sync::document_write::{WriteHeaderSignInput, random_uuid_v4, sign_write_header};
use crate::sync::folder_key_currency::FolderPublicKey;
use crate::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use crate::sync::projections_wire::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};

use super::SeedError;
use super::container_metadata::extract_container_path_refs;
use super::document_builder::BuiltSeedDocument;

/// Complete signed `POST /documents` plan ready for
/// [`crate::sync::document_write::create_document_on_server`].
pub struct SeededDocumentCreatePlan {
    /// Target server document ID.
    pub document_id: String,
    /// Freshly minted 32-byte document DEK (zeroized on drop).
    pub document_dek: Zeroizing<[u8; 32]>,
    /// Optional seed update UUID sent inside `initialSync`.
    pub seed_update_id: Option<String>,
    /// Canonical 64-hex `eventHash`.
    pub event_hash: String,
    /// Canonical 64-hex link-set `manifestHash`.
    pub manifest_hash: String,
    /// Canonical 64-hex `bundleDigest`.
    pub bundle_digest: String,
    /// Canonical 64-hex `targetHash`.
    pub target_hash: String,
    /// Full manifest bundle JSON for local verified cache.
    pub manifest_bundle: Value,
    /// Complete JSON body for `POST /documents`.
    pub request: Value,
}

impl std::fmt::Debug for SeededDocumentCreatePlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SeededDocumentCreatePlan")
            .field("document_id", &self.document_id)
            .field("seed_update_id", &self.seed_update_id)
            .field("manifest_hash", &self.manifest_hash)
            .field("document_dek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

struct ExtractedContainerLeaf<'a> {
    organization_id: &'a str,
    container_id: &'a str,
    leaf_manifest_hash: &'a str,
    leaf_key_epoch_id: &'a str,
    leaf_key_pk_b64: String,
    leaf_key_epoch: u32,
    path_refs: Vec<Value>,
    dep_hashes: Vec<String>,
}

fn extract_container_path_leaf(
    container_projection: &Value,
) -> Result<ExtractedContainerLeaf<'_>, SeedError> {
    let organization_id = req_json_str(container_projection, "organizationId")?;
    let container_id = req_json_str(container_projection, "containerId")?;
    let path = container_projection
        .get("path")
        .and_then(Value::as_array)
        .filter(|arr| !arr.is_empty())
        .ok_or_else(|| {
            SeedError::InvalidSpec("container writer projection missing non-empty path".to_owned())
        })?;
    let leaf_bundle = path
        .last()
        .ok_or_else(|| SeedError::InvalidSpec("empty container path".to_owned()))?;
    let leaf_manifest_hash = req_json_str(leaf_bundle, "manifestHash")?;
    let leaf_state = leaf_bundle
        .get("state")
        .ok_or_else(|| SeedError::InvalidSpec("container leaf missing state".to_owned()))?;
    let leaf_key_epoch_id = req_json_str(leaf_state, "containerKeyEpochId")?;
    let keks = container_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let leaf_key_pk_b64 = FolderPublicKey::of_path(path, keks)?
        .for_wrapping()?
        .to_owned();
    let leaf_key_epoch = container_projection
        .get("containerKeks")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|kek| kek.get("containerKeyEpoch"))
        .or_else(|| container_projection.get("containerKeyEpoch"))
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .ok_or_else(|| {
            SeedError::InvalidSpec(
                "container writer projection missing positive containerKeyEpoch".to_owned(),
            )
        })?;

    let (path_refs, dep_hashes) = extract_container_path_refs(container_projection)?;
    Ok(ExtractedContainerLeaf {
        organization_id,
        container_id,
        leaf_manifest_hash,
        leaf_key_epoch_id,
        leaf_key_pk_b64,
        leaf_key_epoch,
        path_refs,
        dep_hashes,
    })
}

struct InitialSyncSeed<'a> {
    document_id: &'a str,
    updates: &'a [u8],
    author: &'a ContainerMutationAuthor,
    signed_at: &'a str,
}

fn build_initial_sync_payload<C, R>(
    crypto: &C,
    rng: &mut R,
    leaf: &ExtractedContainerLeaf<'_>,
    signed: &SignedCreateArtifacts,
    seed: &InitialSyncSeed<'_>,
) -> Result<Option<(String, Value)>, SeedError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if seed.updates.is_empty() {
        return Ok(None);
    }
    let meta = get_import_blob_metadata(seed.updates)?;
    let update_id = random_uuid_v4(rng)?;
    let encrypted = encrypt_document_loro_update(
        crypto,
        rng,
        &signed.document_dek,
        &DocumentUpdateRecordMeta {
            organization_id: leaf.organization_id,
            document_id: seed.document_id,
            content_key_epoch: 1,
            update_id: &update_id,
            partial_start_vv: &meta.partial_start_version_vector,
            partial_end_vv: &meta.partial_end_version_vector,
            dependency_vv: &meta.dependency_version_vector,
        },
        seed.updates,
    )?;
    let write_header = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: leaf.organization_id,
            object_kind: "document",
            object_id: seed.document_id,
            access_manifest_hash: &signed.manifest_hash,
            content_key_epoch: 1,
            target_hash: &signed.target_hash,
            content_record_id: &update_id,
            nonce_domain_hash: &encrypted.nonce_domain_hash,
            metadata_hash: &encrypted.metadata_hash,
            ciphertext_hash: &encrypted.ciphertext_hash,
            dependency_manifest_hashes: &leaf.dep_hashes,
            writer_user_id: &seed.author.signer_user_id,
            writer_device_id: &seed.author.signer_device_id,
            writer_public_key: &seed.author.signer_public_key,
            signed_at: seed.signed_at,
        },
        &seed.author.signer_secret_key,
    )?;
    let outgoing = DocumentOutgoingUpdateWire {
        id: update_id.clone(),
        dependency_version_vector: meta.dependency_version_vector,
        partial_start_version_vector: meta.partial_start_version_vector,
        partial_end_version_vector: meta.partial_end_version_vector,
        plaintext_hash: encrypted.plaintext_hash,
        encrypted_data: encrypted.encrypted_data,
        write_header: write_header.header_json,
    };
    let initial_sync = json!({ "outgoingUpdates": [outgoing.to_json()] });
    let serialized_len = serde_json::to_string(&initial_sync).map_or(usize::MAX, |s| s.len());
    if serialized_len <= MAX_DOCUMENT_SYNC_REQUEST_BYTES {
        Ok(Some((update_id, initial_sync)))
    } else {
        Err(SeedError::InvalidSpec(format!(
            "seeded document {} initialSync payload ({serialized_len} bytes) exceeds MAX_DOCUMENT_SYNC_REQUEST_BYTES ({MAX_DOCUMENT_SYNC_REQUEST_BYTES})",
            seed.document_id
        )))
    }
}

struct SignedCreateArtifacts {
    document_dek: Zeroizing<[u8; 32]>,
    event_hash: String,
    manifest_hash: String,
    bundle_digest: String,
    target_hash: String,
    manifest_bundle: Value,
    request: Value,
}

struct MintedDekBundle {
    document_dek: Zeroizing<[u8; 32]>,
    commitment: String,
    target_hash: String,
    envelope_json: Value,
}

fn mint_and_wrap_document_dek<R: RngPort + ?Sized>(
    rng: &mut R,
    leaf: &ExtractedContainerLeaf<'_>,
    document_id: &str,
) -> Result<MintedDekBundle, SeedError> {
    let mut document_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *document_dek)
        .map_err(|err| SeedError::Sync(err.into()))?;
    let commitment = derive_document_content_key_commitment(document_id, 1, &document_dek)?;
    let envelope = wrap_document_dek_for_container(
        rng,
        &DocumentDekWrapTarget {
            document_id,
            content_key_epoch: 1,
            container_id: leaf.container_id,
            container_manifest_hash: leaf.leaf_manifest_hash,
            container_key_epoch_id: leaf.leaf_key_epoch_id,
            container_key_epoch: leaf.leaf_key_epoch,
            container_public_key_b64: &leaf.leaf_key_pk_b64,
        },
        &document_dek,
    )?;
    let target_hash =
        compute_document_content_key_target_hash(&Value::Array(vec![envelope.target_ref_json()]))?;
    Ok(MintedDekBundle {
        document_dek,
        commitment,
        target_hash,
        envelope_json: envelope.to_json(),
    })
}

fn sign_link_and_key_bundle<R: RngPort + ?Sized>(
    rng: &mut R,
    leaf: &ExtractedContainerLeaf<'_>,
    document_id: &str,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<SignedCreateArtifacts, SeedError> {
    let minted = mint_and_wrap_document_dek(rng, leaf, document_id)?;
    let MintedDekBundle {
        document_dek,
        commitment,
        target_hash,
        envelope_json,
    } = minted;
    let body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": leaf.container_id,
        "containerManifestHash": leaf.leaf_manifest_hash,
    });
    let event_id = random_uuid_v4(rng)?;
    let signed_event = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: document_id,
            organization_id: leaf.organization_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: &leaf.dep_hashes,
            body: &body,
            event_id: &event_id,
            signed_at,
        },
        author,
    )?;
    let derived = derive_document_link_set_manifest_from_state(&json!({
        "version": 1,
        "documentId": document_id,
        "organizationId": leaf.organization_id,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": signed_event.event_hash,
        "linkedContainerIds": [leaf.container_id],
    }))?;
    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &json!({
            "version": 1,
            "documentId": document_id,
            "organizationId": leaf.organization_id,
            "linkSetManifestHash": derived.manifest_hash,
            "openingContainerManifestHashes": [leaf.leaf_manifest_hash],
            "authorizingManifestHashes": leaf.dep_hashes,
            "contentKeyEpoch": 1,
            "contentKeyCommitment": commitment,
            "predecessorBridgeHash": Value::Null,
            "sealedKeyringHash": Value::Null,
            "signerUserId": author.signer_user_id,
            "signerDeviceId": author.signer_device_id,
            "signerKeyFingerprint": author.signer_key_fingerprint(),
            "signedAt": signed_at,
        }),
        &author.signer_secret_key,
    )?;
    let manifest_bundle = json!({
        "event": { "body": body, "event": signed_event.event, "eventHash": signed_event.event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let bundle_digest = compute_access_manifest_bundle_digest(&to_served_access_manifest_bundle(
        &manifest_bundle,
    )?)?;
    let request = json!({
        "body": body,
        "event": signed_event.event,
        "expectedManifestHash": derived.manifest_hash,
        "targetContainerPathRefs": leaf.path_refs,
        "contentKeyBundle": {
            "contentKeyCommitment": commitment,
            "contentKeyEpoch": 1,
            "linkSetManifestHash": derived.manifest_hash,
            "predecessorBridge": Value::Null,
            "sealedKeyring": Value::Null,
            "signedBundle": signed_bundle.signed_bundle,
            "targetHash": target_hash,
            "targets": [envelope_json],
        },
    });
    Ok(SignedCreateArtifacts {
        document_dek,
        event_hash: signed_event.event_hash,
        manifest_hash: derived.manifest_hash,
        bundle_digest,
        target_hash,
        manifest_bundle,
        request,
    })
}

/// Builds a complete signed `POST /documents` create plan (DEK minting, ML-KEM
/// container wrap, `document.link` access event, link-set manifest, signed
/// `contentKeyBundle`, and encrypted `initialSync` seed update with signed
/// `WriteHeader`) from a container `writer_projection` and [`BuiltSeedDocument`].
///
/// # Errors
/// Returns [`SeedError::Sync`] or [`SeedError::Crdt`] on malformed container
/// projection or cryptographic failure.
pub fn build_seeded_document_create_plan<C, R>(
    crypto: &C,
    rng: &mut R,
    container_projection: &Value,
    document_id: &str,
    built: &BuiltSeedDocument,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<SeededDocumentCreatePlan, SeedError>
where
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let leaf = extract_container_path_leaf(container_projection)?;
    let mut signed = sign_link_and_key_bundle(rng, &leaf, document_id, author, signed_at)?;

    let seed_update_id = if let Some((update_id, initial_sync)) = build_initial_sync_payload(
        crypto,
        rng,
        &leaf,
        &signed,
        &InitialSyncSeed {
            document_id,
            updates: &built.updates,
            author,
            signed_at,
        },
    )? {
        if let Some(obj) = signed.request.as_object_mut() {
            obj.insert("initialSync".to_owned(), initial_sync);
        }
        Some(update_id)
    } else {
        None
    };

    Ok(SeededDocumentCreatePlan {
        document_id: document_id.to_owned(),
        document_dek: signed.document_dek,
        seed_update_id,
        event_hash: signed.event_hash,
        manifest_hash: signed.manifest_hash,
        bundle_digest: signed.bundle_digest,
        target_hash: signed.target_hash,
        manifest_bundle: signed.manifest_bundle,
        request: signed.request,
    })
}

fn req_json_str<'a>(val: &'a Value, field: &str) -> Result<&'a str, SeedError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SeedError::InvalidSpec(format!("missing required JSON string '{field}'")))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use crate::sync::SyncError;
    use crate::sync::mutations::rebase_container_writer_projection;
    use crate::sync::tests::sync_container_stale_projection_helpers::{World, folder_in};
    use crate::test_support::TestRng;

    #[test]
    fn a_document_is_seeded_for_a_current_folder_key_only() {
        let world = World::up_to_date();
        let folder = folder_in(&mut TestRng(91), &world.shared, "ctr-sub", &world.alice);
        assert!(extract_container_path_leaf(&folder).is_ok());

        let outdated = rebase_container_writer_projection(&folder, &world.current).unwrap();
        assert!(matches!(
            extract_container_path_leaf(&outdated),
            Err(SeedError::Sync(SyncError::ContainerKekRepairRequired { container_id }))
                if container_id == "ctr-sub"
        ));

        // Without its key levels, nothing says whether the key is current.
        let mut unknown = outdated;
        let levels = unknown["containerKeks"].as_array_mut().unwrap();
        let _ = levels.remove(0);
        assert!(extract_container_path_leaf(&unknown).is_err());
    }
}
