//! Target-wrapping, predecessor-bridge/keyring sealing, and writer-signed
//! `DocumentContentKeyBundle` assembly for stale document content-key healing.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal::ResolvedStaleHealMaterial;
use crate::sync::documents::document_stale_heal_support::{
    VerifiedDocWrapTarget, req_field, verified_link_set_manifest_hash, verified_targets,
};
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::keys::crypto_dek_seal::{
    DocumentDekKeyringEntryInput, SealDocumentDekBridgeInput, seal_document_dek_keyring,
    seal_document_dek_predecessor_bridge,
};
use crate::sync::keys::crypto_dek_wrap::{
    DocumentDekWrapTarget, compute_document_content_key_target_hash,
    compute_document_dek_bridge_hash, compute_document_dek_keyring_hash,
    sign_document_content_key_bundle, wrap_document_dek_for_container,
};
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::mutations::ancestor_repair::repair_document_ancestors_standalone;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::stale_document_folders::{StaleDocumentFolders, linked_paths};
use crate::sync::mutations::stale_levels::report_older_group_keys;
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::proj::projections_wire::{DecodedDocumentProjectionItem, HeldProjectionCitations};
use crate::sync::projections::{
    parse_document_content_key_bundle_wire, query_document_writer_projections,
    verify_signed_document_content_key_bundle,
};
use crate::sync::transport::coordinator_types::SyncLanePorts;
use crate::sync::transport::http::SyncHttpClient;

/// Identifies the stale DEK epoch being recovered from a document's DEK log.
#[derive(Clone, Copy)]
pub(in crate::sync) struct StaleDekLogSpec<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
}

impl<'a> StaleDekLogSpec<'a> {
    pub(in crate::sync) const fn new(
        document_id: DocumentId<'a>,
        stale_epoch: u32,
        stale_commitment: &'a str,
    ) -> Self {
        Self {
            document_id,
            stale_epoch,
            stale_commitment,
        }
    }
}

pub(in crate::sync) fn wrap_dek_for_targets<R: RngPort + ?Sized>(
    rng: &mut R,
    document_id: &str,
    next_epoch: u32,
    new_dek: &[u8; 32],
    verified_targets: &[VerifiedDocWrapTarget],
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    expected_target_hash: &str,
) -> Result<(Vec<Value>, Vec<String>, String), SyncError> {
    let mut target_envelopes = Vec::with_capacity(verified_targets.len());
    let mut target_refs = Vec::with_capacity(verified_targets.len());
    let mut opening_hashes = StringSet::new();
    for target in verified_targets {
        let public_key = target.public_key.for_wrapping()?;
        if let Some(kek) = collected_keks.get(&target.key_epoch_id) {
            let pair = derive_container_kek_wrapping_key_pair(&target.id, kek)?;
            if encode_canonical_base64(&pair.public_key) != public_key {
                return Err(SyncError::Crypto(format!(
                    "container {} public key disagrees with held KEK",
                    target.id
                )));
            }
        }
        let env = wrap_document_dek_for_container(
            rng,
            &DocumentDekWrapTarget {
                document_id,
                content_key_epoch: next_epoch,
                container_id: &target.id,
                container_manifest_hash: &target.manifest_hash,
                container_key_epoch_id: &target.key_epoch_id,
                container_key_epoch: target.key_epoch,
                container_public_key_b64: public_key,
            },
            new_dek,
        )?;
        let _ = opening_hashes.insert(target.manifest_hash.clone());
        target_refs.push(env.target_ref_json());
        target_envelopes.push(env.to_json());
    }
    let computed_target_hash =
        compute_document_content_key_target_hash(&Value::Array(target_refs))?;
    if computed_target_hash != expected_target_hash {
        return Err(SyncError::crypto(
            "document stale-heal targetHash disagrees with documentKekTargets",
        ));
    }
    Ok((
        target_envelopes,
        opening_hashes.into_iter().collect(),
        computed_target_hash,
    ))
}

pub(in crate::sync) struct SealHealedBundleSpec<'a> {
    pub(in crate::sync) document_id: String,
    pub(in crate::sync) organization_id: &'a str,
    pub(in crate::sync) link_set_manifest_hash: &'a str,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
    pub(in crate::sync) prior_dek: &'a [u8; 32],
    pub(in crate::sync) prior_entries: &'a [DocumentDekKeyringEntryInput],
    pub(in crate::sync) next_epoch: u32,
    pub(in crate::sync) next_commitment: String,
    pub(in crate::sync) new_dek: Zeroizing<[u8; 32]>,
    pub(in crate::sync) computed_target_hash: String,
    pub(in crate::sync) target_envelopes: Vec<Value>,
    pub(in crate::sync) opening_hashes: Vec<String>,
    pub(in crate::sync) auth_hashes: Vec<String>,
    pub(in crate::sync) author: &'a ContainerMutationAuthor,
    pub(in crate::sync) signed_at: &'a str,
}

pub(in crate::sync) fn seal_and_sign_healed_bundle<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    spec: SealHealedBundleSpec<'_>,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let bridge = seal_document_dek_predecessor_bridge(
        crypto,
        rng,
        &SealDocumentDekBridgeInput {
            document_id: &spec.document_id,
            predecessor_epoch: spec.stale_epoch,
            predecessor_commitment: spec.stale_commitment,
            predecessor_dek: spec.prior_dek,
            successor_epoch: spec.next_epoch,
            successor_commitment: &spec.next_commitment,
            successor_dek: &spec.new_dek,
        },
    )?;
    let bridge_json = bridge.to_json();
    let bridge_hash = compute_document_dek_bridge_hash(&bridge_json)?;

    let keyring = seal_document_dek_keyring(
        crypto,
        rng,
        &spec.document_id,
        spec.next_epoch,
        &spec.next_commitment,
        &spec.new_dek,
        spec.prior_entries,
    )?;
    let keyring_json = keyring.to_json();
    let keyring_hash = compute_document_dek_keyring_hash(&keyring_json)?;

    let signed_bundle = sign_document_content_key_bundle(
        rng,
        &crate::json_obj! {
            "version": 1,
            "documentId": &spec.document_id,
            "organizationId": spec.organization_id,
            "linkSetManifestHash": spec.link_set_manifest_hash,
            "openingContainerManifestHashes": spec.opening_hashes,
            "authorizingManifestHashes": spec.auth_hashes,
            "contentKeyEpoch": spec.next_epoch,
            "contentKeyCommitment": &spec.next_commitment,
            "predecessorBridgeHash": bridge_hash,
            "sealedKeyringHash": keyring_hash,
            "signerUserId": &spec.author.signer_user_id,
            "signerDeviceId": &spec.author.signer_device_id,
            "signerKeyFingerprint": spec.author.signer_key_fingerprint(),
            "signedAt": spec.signed_at,
        },
        &spec.author.signer_secret_key,
    )?;
    let request_bundle = crate::json_obj! {
        "contentKeyCommitment": &spec.next_commitment,
        "contentKeyEpoch": spec.next_epoch,
        "linkSetManifestHash": spec.link_set_manifest_hash,
        "predecessorBridge": bridge_json,
        "sealedKeyring": keyring_json,
        "signedBundle": signed_bundle.signed_bundle,
        "targetHash": spec.computed_target_hash,
        "targets": spec.target_envelopes,
    };
    let mut response_bundle = request_bundle.clone();
    if let Some(obj) = response_bundle.as_object_mut() {
        obj.insert(
            "documentId".to_owned(),
            Value::String(spec.document_id.clone()),
        );
    }
    let bundle_wire = parse_document_content_key_bundle_wire(&response_bundle)?;
    let _ = verify_signed_document_content_key_bundle(
        &bundle_wire,
        &spec.author.signer_public_key,
        OrganizationId::new(spec.organization_id),
        true,
    )?;
    Ok(ResolvedStaleHealMaterial {
        document_id: spec.document_id,
        new_dek: spec.new_dek,
        content_key_epoch: spec.next_epoch,
        content_key_commitment: spec.next_commitment,
        request_bundle,
        response_bundle,
    })
}

pub(crate) fn fetch_single_document_projection<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let ids = vec![document_id.to_owned()];
    let batch = query_document_writer_projections(storage, client, &ids, held)?;
    for item in batch.results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id: did,
                projection,
            } if did == document_id => {
                ctx.accept_document(storage, &projection)?;
                return Ok(projection);
            }
            DecodedDocumentProjectionItem::Failure {
                document_id: did,
                failure,
            } if did == document_id => {
                return Err(failure.into());
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "document projection query omitted {document_id}"
    )))
}

pub(in crate::sync) fn build_authorizing_path_refs(
    doc_projection: &Value,
) -> Result<Value, SyncError> {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    let mut all_refs = Vec::with_capacity(paths.len());
    for auth in paths {
        let arr = auth
            .get("path")
            .and_then(Value::as_array)
            .ok_or_else(|| SyncError::protocol("authorizing path missing path"))?;
        let mut refs = Vec::with_capacity(arr.len());
        for b in arr {
            let cid = b
                .get("state")
                .and_then(|s| s.get("containerId"))
                .and_then(Value::as_str)
                .ok_or_else(|| SyncError::protocol("auth path bundle missing containerId"))?;
            let mh = req_field(b, "manifestHash", "auth path bundle")?;
            refs.push(crate::json_obj! { "containerId": cid, "manifestHash": mh });
        }
        all_refs.push(Value::Array(refs));
    }
    Ok(Value::Array(all_refs))
}

pub(in crate::sync) fn collect_authorizing_manifest_hashes(
    doc_projection: &Value,
) -> Result<Vec<String>, SyncError> {
    let mut set = StringSet::new();
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("doc projection missing authorizingContainerPaths"))?;
    for auth in paths {
        if let Some(arr) = auth.get("path").and_then(Value::as_array) {
            for b in arr {
                let mh = req_field(b, "manifestHash", "auth path bundle")?;
                let _ = set.insert(mh.to_owned());
            }
        }
    }
    Ok(set.into_iter().collect())
}

pub(in crate::sync) fn repair_and_refresh_document_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    document_id: DocumentId<'_>,
    mut current_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SyncError> {
    let document_id = document_id.as_str();
    let mut stale =
        StaleDocumentFolders::of(ports.storage, &current_projection, ctx.group_policies)?;
    if !stale.newer_group_keys.is_empty() {
        // The copy held here may be from before the group's key change.
        current_projection = fetch_single_document_projection(
            ports.storage,
            ports.client,
            ports.held_citations,
            document_id,
            ctx,
        )?;
        let (origin, known) = (ports.client.api_origin(), &stale.newer_group_keys);
        for path in linked_paths(&current_projection) {
            report_older_group_keys(ports.storage, path, known, origin, ctx.now_iso);
        }
        stale = StaleDocumentFolders::of(ports.storage, &current_projection, ctx.group_policies)?;
    }
    let was_stale = !stale.linked.is_empty();
    let newly = repair_document_ancestors_standalone(
        ports.storage,
        ports.client,
        ports.crypto,
        ports.rng,
        ports.held_citations,
        &current_projection,
        None,
        ctx,
        known_keks,
    )?;
    if newly.is_empty() && !was_stale {
        return Ok(current_projection);
    }
    fetch_single_document_projection(
        ports.storage,
        ports.client,
        ports.held_citations,
        document_id,
        ctx,
    )
}

pub(crate) fn extract_doc_org_id(doc_projection: &Value) -> Result<String, SyncError> {
    doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| SyncError::protocol("doc projection missing organizationId"))
}

pub(in crate::sync) fn build_refreshed_frontier(
    base_frontier: &DocumentPullFrontier,
    doc_projection: &Value,
    content_key_epoch: u32,
) -> Result<DocumentPullFrontier, SyncError> {
    let kek_targets = doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("doc projection missing documentKekTargets"))?;
    let mut frontier = base_frontier.clone();
    frontier.content_key_epoch = content_key_epoch;
    verified_link_set_manifest_hash(doc_projection, kek_targets)?
        .clone_into(&mut frontier.expected_link_set_manifest_hash);
    frontier.expected_target_hash = verified_target_hash(doc_projection)?;
    Ok(frontier)
}

/// The hash of the folder keys that the document's key has to be wrapped for, as
/// a write header signs it. The one in `documentKekTargets` is the server's word.
fn verified_target_hash(doc_projection: &Value) -> Result<String, SyncError> {
    compute_document_content_key_target_hash(&Value::Array(verified_targets(doc_projection)?))
}
