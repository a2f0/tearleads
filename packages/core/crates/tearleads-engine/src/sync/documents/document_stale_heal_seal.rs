//! Target-wrapping, predecessor-bridge/keyring sealing, and writer-signed
//! `DocumentContentKeyBundle` assembly for stale document content-key healing.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal::ResolvedStaleHealMaterial;
pub(crate) use crate::sync::documents::document_stale_heal_parse::extract_doc_org_id;
pub(in crate::sync) use crate::sync::documents::document_stale_heal_parse::{
    ParsedRefreshedFrontier, VerifiedDocWrapTarget, VerifiedTargetEntry,
    build_authorizing_path_refs, collect_authorizing_manifest_hashes,
};
use crate::sync::documents::document_sync_wire::DocumentPullFrontier;
use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::keys::crypto_dek::derive_document_content_key_commitment;
use crate::sync::keys::crypto_dek_seal::{
    seal_document_dek_keyring, seal_document_dek_predecessor_bridge,
};
use crate::sync::keys::crypto_dek_wrap::{
    DocumentContentKeyTargetEnvelopeWire, DocumentDekWrapTarget, UnsignedDocumentContentKeyBundle,
    compute_document_content_key_target_hash, wrap_document_dek_for_container,
};
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::keys::epoch_keys::KeyringEntry;
use crate::sync::mutations::DocumentProjectionWire;
use crate::sync::mutations::ancestor_repair::repair_document_ancestors_standalone;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::mutations::stale_levels::report_older_group_keys;
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::proj::projections_wire::{DecodedDocumentProjectionItem, HeldProjectionCitations};
use crate::sync::projections::{
    parse_document_content_key_bundle_wire, query_document_writer_projections,
    verify_signed_document_content_key_bundle,
};
use crate::sync::sealing::{EpochKey, SealBridgeInput};
use crate::sync::transport::coordinator_types::SyncLanePorts;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::lane_ports::PortTypes;

/// Identifies the stale DEK epoch being recovered from a document's DEK log.
#[derive(Clone, Copy)]
pub(in crate::sync) struct StaleDekLogSpec<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
}

impl<'a> StaleDekLogSpec<'a> {
    #[inline]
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

/// A new DEK for a document, and what it replaces.
#[derive(Clone, Copy)]
pub(in crate::sync) struct DekRotation<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) organization_id: OrganizationId<'a>,
    pub(in crate::sync) link_set_manifest_hash: ManifestHash<'a>,
    /// The epoch of the DEK that is replaced, and the name that commits to it.
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
    /// The DEKs of all epochs so far.
    pub(in crate::sync) prior_entries: &'a [KeyringEntry],
    /// The folders that can open the new DEK, and the hash that names them.
    pub(in crate::sync) targets: &'a [VerifiedDocWrapTarget],
    pub(in crate::sync) target_hash: &'a str,
    pub(in crate::sync) collected_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
    pub(in crate::sync) auth_hashes: &'a [String],
    pub(in crate::sync) author: &'a ContainerMutationAuthor,
    pub(in crate::sync) signed_at: &'a str,
}

/// Wraps the new DEK of a rotation to its folders. Returns the envelopes, and the manifest
/// hashes of the folders.
fn wrap_dek_for_targets<R: RngPort + ?Sized>(
    rng: &mut R,
    rotation: &DekRotation<'_>,
    next_epoch: u32,
    new_dek: &[u8; 32],
) -> Result<(Vec<Value>, Vec<String>), SyncError> {
    let mut envelopes = Vec::with_capacity(rotation.targets.len());
    let mut opening_hashes = StringSet::new();
    for target in rotation.targets {
        let public_key = target.public_key.for_wrapping()?;
        if let Some(kek) = rotation.collected_keks.get(&target.key_epoch_id) {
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
                document_id: rotation.document_id.as_str(),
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
        envelopes.push(env);
    }
    if DocumentContentKeyTargetEnvelopeWire::compute_target_hash(&envelopes)?
        != rotation.target_hash
    {
        return Err(SyncError::crypto(
            "document stale-heal targetHash disagrees with documentKekTargets",
        ));
    }
    let envelopes = envelopes
        .iter()
        .map(DocumentContentKeyTargetEnvelopeWire::to_json);
    Ok((envelopes.collect(), opening_hashes.into_iter().collect()))
}

/// Gives a document a new DEK, and seals the earlier ones under it. The author signs the
/// bundle, which is then checked as a received one would be.
pub(in crate::sync) fn rotate_document_dek<C: BulkCryptoPort + ?Sized, R: RngPort + ?Sized>(
    crypto: &C,
    rng: &mut R,
    rotation: &DekRotation<'_>,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let document_id = rotation.document_id.as_str();
    let prior = rotation.prior_entries.last();
    let prior = prior
        .filter(|entry| entry.epoch == rotation.stale_epoch)
        .ok_or_else(|| SyncError::crypto("missing prior document DEK"))?;
    let next_epoch = rotation
        .stale_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("document contentKeyEpoch overflow"))?;
    let mut new_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *new_dek)?;
    let next_commitment =
        derive_document_content_key_commitment(document_id, next_epoch, &new_dek)?;
    let (target_envelopes, opening_hashes) =
        wrap_dek_for_targets(rng, rotation, next_epoch, &new_dek)?;
    let bridge = seal_document_dek_predecessor_bridge(
        crypto,
        rng,
        &SealBridgeInput {
            object_id: document_id,
            predecessor: EpochKey {
                epoch: rotation.stale_epoch,
                name: rotation.stale_commitment,
                key: &prior.key,
            },
            successor: EpochKey {
                epoch: next_epoch,
                name: &next_commitment,
                key: &new_dek,
            },
        },
    )?;
    let (bridge_json, bridge_hash) = bridge.to_json_with_hash()?;
    let keyring = seal_document_dek_keyring(
        crypto,
        rng,
        document_id,
        next_epoch,
        &next_commitment,
        &new_dek,
        rotation.prior_entries,
    )?;
    let (keyring_json, keyring_hash) = keyring.to_json_with_hash()?;

    let signed_bundle = UnsignedDocumentContentKeyBundle {
        document_id: rotation.document_id,
        organization_id: rotation.organization_id,
        link_set_manifest_hash: rotation.link_set_manifest_hash,
        opening_container_manifest_hashes: &opening_hashes,
        authorizing_manifest_hashes: rotation.auth_hashes,
        content_key_epoch: next_epoch,
        content_key_commitment: &next_commitment,
        predecessor_bridge_hash: Some(&bridge_hash),
        sealed_keyring_hash: Some(&keyring_hash),
        signer_user_id: &rotation.author.signer_user_id,
        signer_device_id: &rotation.author.signer_device_id,
        signer_key_fingerprint: &rotation.author.signer_key_fingerprint(),
        signed_at: rotation.signed_at,
    }
    .sign(rng, &rotation.author.signer_secret_key)?;
    let request_bundle = crate::json_obj! {
        "contentKeyCommitment": &next_commitment,
        "contentKeyEpoch": next_epoch,
        "linkSetManifestHash": rotation.link_set_manifest_hash.as_str(),
        "predecessorBridge": bridge_json,
        "sealedKeyring": keyring_json,
        "signedBundle": signed_bundle.signed_bundle,
        "targetHash": rotation.target_hash,
        "targets": target_envelopes,
    };
    let mut response_bundle = request_bundle.clone();
    if let Some(obj) = response_bundle.as_object_mut() {
        obj.insert("documentId".to_owned(), document_id.into());
    }
    let bundle_wire = parse_document_content_key_bundle_wire(&response_bundle)?;
    let _ = verify_signed_document_content_key_bundle(
        &bundle_wire,
        &rotation.author.signer_public_key,
        rotation.organization_id,
        true,
    )?;
    Ok(ResolvedStaleHealMaterial {
        document_id: document_id.to_owned(),
        new_dek,
        content_key_epoch: next_epoch,
        content_key_commitment: next_commitment,
        request_bundle,
        response_bundle,
    })
}

/// Fetches a single raw document writer projection without verifying signatures.
pub(crate) fn query_single_document_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
) -> Result<Value, SyncError> {
    let ids = vec![document_id.to_owned()];
    let batch = query_document_writer_projections(storage, client, &ids, held)?;
    batch
        .results
        .into_iter()
        .find_map(|item| match item {
            DecodedDocumentProjectionItem::Projection {
                document_id: did,
                projection,
            } if did == document_id => Some(Ok(projection)),
            DecodedDocumentProjectionItem::Failure {
                document_id: did,
                failure,
            } if did == document_id => Some(Err(failure.into())),
            _ => None,
        })
        .unwrap_or_else(|| {
            Err(SyncError::Protocol(format!(
                "document projection query omitted {document_id}"
            )))
        })
}

pub(crate) fn fetch_single_document_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<Value, SyncError> {
    let projection = query_single_document_projection(storage, client, held, document_id)?;
    ctx.accept_document(
        storage,
        crate::sync::mutations::DocumentProjectionWire::from_wire(&projection),
    )?;
    Ok(projection)
}

pub(in crate::sync) fn repair_and_refresh_document_projection<P: PortTypes>(
    ports: &mut SyncLanePorts<'_, '_, P>,
    document_id: DocumentId<'_>,
    mut current_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SyncError> {
    let document_id = document_id.as_str();
    let mut stale = StaleDocumentFolders::of(
        ports.storage,
        DocumentProjectionWire::from_wire(&current_projection),
        ctx.group_policies,
    )?;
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
        let cur_wire = DocumentProjectionWire::from_wire(&current_projection);
        for path in cur_wire.linked_container_paths() {
            report_older_group_keys(ports.storage, path, known, origin, ctx.now_iso);
        }
        stale = StaleDocumentFolders::of(ports.storage, cur_wire, ctx.group_policies)?;
    }
    let was_stale = !stale.linked.is_empty();
    let newly = repair_document_ancestors_standalone(
        ports,
        DocumentProjectionWire::from_wire(&current_projection),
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

pub(in crate::sync) fn build_refreshed_frontier(
    base_frontier: &DocumentPullFrontier,
    input: &ParsedRefreshedFrontier<'_>,
    content_key_epoch: u32,
) -> Result<DocumentPullFrontier, SyncError> {
    let mut frontier = base_frontier.clone();
    frontier.content_key_epoch = content_key_epoch;
    input
        .link_set_manifest_hash
        .as_str()
        .clone_into(&mut frontier.expected_link_set_manifest_hash);
    frontier.expected_target_hash = verified_target_hash(&input.verified_targets)?;
    Ok(frontier)
}

/// The hash of the folder keys that the document's key has to be wrapped for, as
/// a write header signs it. The one in `documentKekTargets` is the server's word.
fn verified_target_hash(targets: &[VerifiedTargetEntry<'_>]) -> Result<String, SyncError> {
    let json_targets = targets.iter().map(VerifiedTargetEntry::to_json).collect();
    compute_document_content_key_target_hash(&Value::Array(json_targets))
}

#[cfg(test)]
#[path = "document_stale_heal_seal_tests.rs"]
mod tests;
