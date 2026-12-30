//! Stale document content-key bundle heal (`syncStaleHealMaterial.ts` &
//! `projectionContentKeys.ts` parity) and automatic ancestor KEK repair +
//! healed document push coordination.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
pub(crate) use crate::sync::documents::document_stale_heal_seal::fetch_single_document_projection;
use crate::sync::documents::document_stale_heal_seal::{
    SealHealedBundleSpec, build_authorizing_path_refs, build_refreshed_frontier,
    collect_authorizing_manifest_hashes, extract_doc_org_id,
    repair_and_refresh_document_projection, seal_and_sign_healed_bundle, wrap_dek_for_targets,
};
use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, is_wrapped_to_verified_heads, recover_prior_document_deks,
    req_field, resolve_verified_wrap_targets, verified_link_set_manifest_hash,
};
use crate::sync::documents::document_sync_wire::{DocumentPullFrontier, DocumentSyncConflictKind};
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, unwrap_document_dek_from_targets,
};
use crate::sync::mutations::author::ContainerMutationAuthor;
#[cfg(test)]
use crate::sync::mutations::author::GroupPrincipalPolicyRef;
#[cfg(test)]
use crate::sync::mutations::projection_verify::verify_document_writer_projection;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::transport::http::SyncHttpClient;

/// Whether the document needs a new key before its next edit: its link set
/// changed, or a linked folder is not at the state that the key is wrapped for.
///
/// Decided from the verified manifests. `documentKekTargets` and the bundle's
/// `targetHash` are only what the server says, and a server that calls an old
/// key current would have this device go on writing with it.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if required fields are missing.
pub(crate) fn is_content_key_bundle_stale(doc_projection: &Value) -> Result<bool, SyncError> {
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    let manifest = doc_projection
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("document projection missing documentManifest"))?;
    let wrapped_at = req_field(bundle, "linkSetManifestHash", "contentKeyBundle")?;
    if wrapped_at != req_field(manifest, "manifestHash", "documentManifest")? {
        return Ok(true);
    }
    Ok(!is_wrapped_to_verified_heads(bundle, doc_projection)?)
}

/// Resolved stale-heal content-key rotation payload ready for
/// [`DocumentPushRequest::content_key_bundle`].
pub(crate) struct ResolvedStaleHealMaterial {
    /// Document identifier.
    pub document_id: String,
    /// Freshly minted 32-byte successor document DEK (zeroized on drop).
    pub new_dek: Zeroizing<[u8; 32]>,
    /// Next content-key epoch (`stale_epoch + 1`).
    pub content_key_epoch: u32,
    /// Verified 64-hex `contentKeyCommitment` for `new_dek`.
    pub content_key_commitment: String,
    /// `DocumentContentKeyBundleRequest` JSON suitable for `POST /documents/{id}/sync`.
    pub request_bundle: Value,
    /// Full `DocumentContentKeyBundleResponse`-shaped JSON (includes `documentId`).
    pub response_bundle: Value,
}

impl fmt::Debug for ResolvedStaleHealMaterial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedStaleHealMaterial")
            .field("document_id", &self.document_id)
            .field("content_key_epoch", &self.content_key_epoch)
            .field("content_key_commitment", &self.content_key_commitment)
            .field("new_dek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

/// Rotates a document's DEK against the repaired, current container KEK targets
/// in `doc_projection`, sealing the rotated DEK predecessor bridge, DEK keyring,
/// and ML-DSA-87 writer-signed `DocumentContentKeyBundle`, and self-verifying
/// via [`verify_signed_document_content_key_bundle`] before returning.
///
/// # Errors
/// Returns [`SyncError`] if any authorizing container KEK path is still stale,
/// prior DEK/history cannot be recovered, target hashes disagree, or signing fails.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn plan_stale_document_content_key_heal<H, K, C, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    doc_projection: &Value,
    author: &ContainerMutationAuthor,
    caller_keys: &CallerUnwrapKeys,
    known_container_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    signer_public_keys: &crate::sync::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    signed_at: &str,
) -> Result<ResolvedStaleHealMaterial, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_document_writer_projection(doc_projection, signer_public_keys, group_policies)?;
    let stale = StaleDocumentFolders::compared_with(doc_projection, group_policies)?;
    assert_linked_folder_keys_current(doc_projection, stale)?;
    plan_stale_document_content_key_heal_verified(
        client,
        crypto,
        rng,
        doc_projection,
        author,
        caller_keys,
        known_container_keks,
        signed_at,
    )
}

/// [`plan_stale_document_content_key_heal`] once the projection and the keys of its
/// folders have been checked.
#[allow(clippy::too_many_arguments)]
fn plan_stale_document_content_key_heal_verified<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    doc_projection: &Value,
    author: &ContainerMutationAuthor,
    caller_keys: &CallerUnwrapKeys,
    known_container_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    signed_at: &str,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let document_id = req_field(doc_projection, "documentId", "document projection")?.to_owned();
    let doc_state = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let organization_id = req_field(doc_state, "organizationId", "documentManifest.state")?;
    let stale_bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    let kek_targets = doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("document projection missing documentKekTargets"))?;

    let stale_epoch_u64 = stale_bundle
        .get("contentKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("contentKeyBundle missing contentKeyEpoch"))?;
    let stale_epoch = u32::try_from(stale_epoch_u64)
        .map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let stale_commitment = req_field(stale_bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let link_set_manifest_hash = verified_link_set_manifest_hash(doc_projection, kek_targets)?;
    let expected_target_hash =
        req_field(kek_targets, "documentKeyTargetHash", "documentKekTargets")?;

    let collected_keks =
        collect_document_container_keks(crypto, doc_projection, caller_keys, known_container_keks)?;
    let prior_entries = recover_prior_document_deks(
        client,
        crypto,
        &document_id,
        stale_epoch,
        stale_commitment,
        stale_bundle,
        &collected_keks,
    )?;
    finish_stale_heal_with_prior_entries(
        crypto,
        rng,
        doc_projection,
        &document_id,
        organization_id,
        link_set_manifest_hash,
        expected_target_hash,
        stale_epoch,
        stale_commitment,
        &prior_entries,
        &collected_keks,
        author,
        signed_at,
    )
}

#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn finish_stale_heal_with_prior_entries<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    doc_projection: &Value,
    document_id: &str,
    organization_id: &str,
    link_set_manifest_hash: &str,
    expected_target_hash: &str,
    stale_epoch: u32,
    stale_commitment: &str,
    prior_entries: &[crate::sync::keys::crypto_dek_seal::DocumentDekKeyringEntryInput],
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    author: &ContainerMutationAuthor,
    signed_at: &str,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let doc_state = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let kek_targets = doc_projection
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("document projection missing documentKekTargets"))?;
    let prior_dek = prior_entries
        .last()
        .filter(|e| e.content_key_epoch == stale_epoch)
        .map(|e| e.key_material.clone())
        .ok_or_else(|| SyncError::crypto("missing prior document DEK for stale heal"))?;

    let verified_targets = resolve_verified_wrap_targets(doc_projection, doc_state, kek_targets)?;
    let next_epoch = stale_epoch
        .checked_add(1)
        .ok_or_else(|| SyncError::protocol("document contentKeyEpoch overflow"))?;
    let mut new_dek = Zeroizing::new([0_u8; 32]);
    rng.fill_bytes(&mut *new_dek)?;
    let next_commitment =
        derive_document_content_key_commitment(document_id, next_epoch, &new_dek)?;

    let (target_envelopes, opening_hashes, computed_target_hash) = wrap_dek_for_targets(
        rng,
        document_id,
        next_epoch,
        &new_dek,
        &verified_targets,
        collected_keks,
        expected_target_hash,
    )?;
    let auth_hashes = collect_authorizing_manifest_hashes(doc_projection)?;
    seal_and_sign_healed_bundle(
        crypto,
        rng,
        SealHealedBundleSpec {
            document_id: document_id.to_owned(),
            organization_id,
            link_set_manifest_hash,
            stale_epoch,
            stale_commitment,
            prior_dek: &prior_dek,
            prior_entries,
            next_epoch,
            next_commitment,
            new_dek,
            computed_target_hash,
            target_envelopes,
            opening_hashes,
            auth_hashes,
            author,
            signed_at,
        },
    )
}

/// Outcome of [`push_queued_document_updates_with_heal`].
#[derive(Debug)]
pub(crate) struct DocumentHealedPushResult {
    /// Underlying [`push_queued_document_updates`] outcome.
    pub(crate) outcome: DocumentPushOutcome,
    /// Containers repaired parent-first before or during the push.
    #[cfg(test)]
    pub(crate) repaired_containers: Vec<String>,
    /// Resolved stale-heal DEK material if the bundle was healed.
    #[cfg(test)]
    pub(crate) healed_material: Option<ResolvedStaleHealMaterial>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PushHealPass {
    Initial,
    After409Repair,
}

/// Coordinates automatic standalone parent-first ancestor KEK repair, stale
/// document content-key bundle heal, and `POST /documents/{id}/sync` push,
/// including automatic recovery from `409 document_sync_descendant_rekeys_required`.
///
/// # Errors
/// Returns [`SyncError`] on repair refusal (`ContainerKekRepairInaccessible`),
/// crypto/healing failure, HTTP error, or SQLite failure.
#[allow(clippy::too_many_arguments)]
pub(crate) fn push_queued_document_updates_with_heal<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    initial_doc_projection: Value,
    base_frontier: &DocumentPullFrontier,
    rekey_only_pass_count: u32,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<DocumentHealedPushResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    ctx.accept_document(storage, &initial_doc_projection)?;
    let mut doc_projection = initial_doc_projection;
    let mut repaired_containers = Vec::new();
    let mut pass = PushHealPass::Initial;

    loop {
        let stale = StaleDocumentFolders::of(storage, &doc_projection, ctx.group_policies)?;
        if !stale.linked.is_empty() {
            doc_projection = repair_and_refresh_document_projection(
                storage,
                client,
                crypto,
                rng,
                held,
                document_id,
                doc_projection,
                ctx,
                known_keks,
                &mut repaired_containers,
            )?;
        }

        let stale = StaleDocumentFolders::of(storage, &doc_projection, ctx.group_policies)?;
        assert_linked_folder_keys_current(&doc_projection, stale)?;
        let active = resolve_active_push_material(
            client,
            crypto,
            rng,
            document_id,
            &doc_projection,
            ctx,
            known_keks,
        )?;
        let doc_org_id = extract_doc_org_id(&doc_projection)?;
        let auth_refs = build_authorizing_path_refs(&doc_projection)?;
        let dep_hashes = collect_authorizing_manifest_hashes(&doc_projection)?;
        let frontier = build_refreshed_frontier(base_frontier, &doc_projection, active.epoch)?;
        let bundle_ref = active.healed.as_ref().map(|h| &h.request_bundle);
        let outcome = push_queued_document_updates(
            storage,
            client,
            crypto,
            rng,
            &DocumentPushRequest {
                app_kind,
                local_id,
                organization_id: &doc_org_id,
                frontier: &frontier,
                current_dek: active.dek,
                authorizing_container_path_refs: &auth_refs,
                dependency_manifest_hashes: &dep_hashes,
                writer_user_id: &ctx.author.signer_user_id,
                writer_device_id: &ctx.author.signer_device_id,
                writer_public_key: &ctx.author.signer_public_key,
                writer_secret_key: ctx.author.signer_secret_key.clone(),
                content_key_bundle: bundle_ref,
                peer_signer_keys: None,
                // Matches `outgoingUpdateSettlement.ts`: `409` settles nothing so
                // `rekey_only_pass_count` stays unchanged on the single bounded retry.
                rekey_only_pass_count,
                now_iso: ctx.now_iso,
            },
        )?;

        if matches!(
            outcome,
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::DescendantRekeysRequired)
        ) && pass == PushHealPass::Initial
        {
            pass = PushHealPass::After409Repair;
            let refreshed =
                fetch_single_document_projection(storage, client, held, document_id, ctx)?;
            doc_projection = repair_and_refresh_document_projection(
                storage,
                client,
                crypto,
                rng,
                held,
                document_id,
                refreshed,
                ctx,
                known_keks,
                &mut repaired_containers,
            )?;
            continue;
        }

        let _ = &repaired_containers;
        return Ok(DocumentHealedPushResult {
            outcome,
            #[cfg(test)]
            repaired_containers,
            #[cfg(test)]
            healed_material: active.healed,
        });
    }
}

struct ActivePushMaterial {
    dek: Zeroizing<[u8; 32]>,
    epoch: u32,
    healed: Option<ResolvedStaleHealMaterial>,
}

fn resolve_active_push_material<H, K, C, R>(
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    document_id: &str,
    doc_projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<ActivePushMaterial, SyncError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if is_content_key_bundle_stale(doc_projection)? {
        // `doc_projection` was already verified by `push_queued_document_updates_with_heal`
        // (and on every refetch via `fetch_single_document_projection`); skip redundant replay.
        let healed = plan_stale_document_content_key_heal_verified(
            client,
            crypto,
            rng,
            doc_projection,
            ctx.author,
            ctx.caller_keys,
            known_keks,
            ctx.now_iso,
        )?;
        let dek = healed.new_dek.clone();
        let epoch = healed.content_key_epoch;
        return Ok(ActivePushMaterial {
            dek,
            epoch,
            healed: Some(healed),
        });
    }
    let collected =
        collect_document_container_keks(crypto, doc_projection, ctx.caller_keys, known_keks)?;
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("bundle missing contentKeyEpoch"))?,
    )
    .map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let comm = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let dek = unwrap_document_dek_from_targets(
        document_id,
        epoch,
        comm,
        bundle.get("targets").and_then(Value::as_array),
        &collected,
    )?
    .ok_or_else(|| SyncError::crypto("unable to unwrap current document DEK"))?;
    Ok(ActivePushMaterial {
        dek,
        epoch,
        healed: None,
    })
}
