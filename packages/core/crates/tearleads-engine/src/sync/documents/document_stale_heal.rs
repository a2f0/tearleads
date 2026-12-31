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
pub(crate) use crate::sync::documents::document_stale_heal_parse::is_content_key_bundle_stale;
use crate::sync::documents::document_stale_heal_parse::{
    ParsedBundleStaleness, StaleHealWrapPlan, parse_active_bundle, parse_push_projection,
    parse_stale_heal_input,
};
use crate::sync::documents::document_stale_heal_seal::{
    SealHealedBundleSpec, build_refreshed_frontier, repair_and_refresh_document_projection,
    seal_and_sign_healed_bundle, wrap_dek_for_targets,
};
pub(crate) use crate::sync::documents::document_stale_heal_seal::{
    fetch_single_document_projection, query_single_document_projection,
};
use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, recover_prior_document_deks, targets_match_verified_heads,
};
use crate::sync::documents::document_sync_wire::{DocumentPullFrontier, DocumentSyncConflictKind};
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::folders::folder_key_parse::parse_linked_folder_keys_check;
use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, unwrap_document_dek_from_parsed_targets,
};
use crate::sync::mutations::DocumentProjectionWire;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::mutations::workflows::ContainerMutationContext;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::transport::coordinator_types::SyncLanePorts;

/// Pure staleness decision over parsed document-projection bundle inputs.
pub(in crate::sync) fn is_content_key_bundle_stale_input(
    input: &ParsedBundleStaleness<'_>,
) -> bool {
    match input {
        ParsedBundleStaleness::LinkSetChanged => true,
        ParsedBundleStaleness::CheckHeads {
            verified_targets,
            bundle_targets,
        } => !targets_match_verified_heads(verified_targets, bundle_targets),
    }
}

/// Document projection that has passed [`ContainerMutationContext::accept_document`]
/// (either via [`Self::accept`] or via `fetch_single_document_projection` inside
/// `repair_and_refresh_document_projection`), so stale-heal helpers cannot
/// receive unverified JSON.
#[repr(transparent)]
struct VerifiedStaleHealProjection(Value);

impl VerifiedStaleHealProjection {
    #[inline]
    fn accept<S: StoragePort + ?Sized>(
        storage: &mut S,
        projection: Value,
        ctx: &ContainerMutationContext<'_>,
    ) -> Result<Self, SyncError> {
        ctx.accept_document(
            storage,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&projection),
        )?;
        Ok(Self(projection))
    }

    #[inline]
    const fn as_value(&self) -> &Value {
        &self.0
    }

    #[inline]
    fn into_value(self) -> Value {
        self.0
    }
}

/// Resolved stale-heal content-key rotation payload ready for
/// [`DocumentPushRequest::content_key_bundle`].
pub(crate) struct ResolvedStaleHealMaterial {
    pub document_id: String,
    pub new_dek: Zeroizing<[u8; 32]>,
    pub content_key_epoch: u32,
    pub content_key_commitment: String,
    pub request_bundle: Value,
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

/// Scope and stale-bundle coordinates for [`finish_stale_heal_with_prior_entries`].
pub(in crate::sync) struct StaleHealTarget<'a> {
    pub(in crate::sync) document_id: DocumentId<'a>,
    pub(in crate::sync) organization_id: OrganizationId<'a>,
    pub(in crate::sync) link_set_manifest_hash: ManifestHash<'a>,
    pub(in crate::sync) expected_target_hash: &'a str,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: &'a str,
    pub(in crate::sync) author: &'a ContainerMutationAuthor,
    pub(in crate::sync) signed_at: &'a str,
}

/// Push target coordinates for [`push_queued_document_updates_with_heal`].
pub(crate) struct StaleHealPushSpec<'a> {
    pub(crate) app_kind: &'a str,
    pub(crate) local_id: &'a str,
    pub(crate) document_id: DocumentId<'a>,
    pub(crate) base_frontier: &'a DocumentPullFrontier,
}

impl<'a> StaleHealPushSpec<'a> {
    #[inline]
    pub(crate) const fn new(
        app_kind: &'a str,
        local_id: &'a str,
        document_id: DocumentId<'a>,
        base_frontier: &'a DocumentPullFrontier,
    ) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            base_frontier,
        }
    }
}

/// Rotates a document's DEK against the repaired, current container KEK targets
/// in `doc_projection` once the projection and the keys of its folders have been
/// checked, sealing the rotated DEK predecessor bridge, DEK keyring, and
/// ML-DSA-87 writer-signed `DocumentContentKeyBundle`, and self-verifying before
/// returning.
fn plan_stale_document_content_key_heal_verified<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    doc_projection: &VerifiedStaleHealProjection,
    author: &ContainerMutationAuthor,
    caller_keys: &CallerUnwrapKeys,
    known_container_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    signed_at: &str,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let raw = doc_projection.as_value();
    let parsed = parse_stale_heal_input(raw)?;
    let collected_keks = collect_document_container_keks(
        ports.crypto,
        DocumentProjectionWire::from_wire(raw),
        caller_keys,
        known_container_keks,
    )?;
    let prior_entries = recover_prior_document_deks(
        ports.storage,
        ports.client,
        ports.crypto,
        (
            parsed.document_id.as_str(),
            parsed.stale_epoch,
            parsed.stale_commitment,
        ),
        &parsed.stale_bundle,
        &collected_keks,
    )?;
    finish_stale_heal_with_prior_entries(
        ports.crypto,
        ports.rng,
        parsed.wrap_plan,
        &StaleHealTarget {
            document_id: parsed.document_id,
            organization_id: parsed.organization_id,
            link_set_manifest_hash: parsed.link_set_manifest_hash,
            expected_target_hash: parsed.expected_target_hash,
            stale_epoch: parsed.stale_epoch,
            stale_commitment: parsed.stale_commitment,
            author,
            signed_at,
        },
        &prior_entries,
        &collected_keks,
    )
}

pub(in crate::sync) fn finish_stale_heal_with_prior_entries<
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    crypto: &C,
    rng: &mut R,
    plan: StaleHealWrapPlan,
    target: &StaleHealTarget<'_>,
    prior_entries: &[crate::sync::keys::crypto_dek_seal::DocumentDekKeyringEntryInput],
    collected_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<ResolvedStaleHealMaterial, SyncError> {
    let document_id = target.document_id.as_str();
    let prior_dek = prior_entries
        .last()
        .filter(|e| e.content_key_epoch == target.stale_epoch)
        .map(|e| e.key_material.clone())
        .ok_or_else(|| SyncError::crypto("missing prior document DEK for stale heal"))?;

    let next_epoch = target
        .stale_epoch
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
        &plan.verified_targets,
        collected_keks,
        target.expected_target_hash,
    )?;
    seal_and_sign_healed_bundle(
        crypto,
        rng,
        SealHealedBundleSpec {
            document_id: document_id.to_owned(),
            organization_id: target.organization_id.as_str(),
            link_set_manifest_hash: target.link_set_manifest_hash.as_str(),
            stale_epoch: target.stale_epoch,
            stale_commitment: target.stale_commitment,
            prior_dek: &prior_dek,
            prior_entries,
            next_epoch,
            next_commitment,
            new_dek,
            computed_target_hash,
            target_envelopes,
            opening_hashes,
            auth_hashes: plan.auth_hashes,
            author: target.author,
            signed_at: target.signed_at,
        },
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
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
pub(crate) fn push_queued_document_updates_with_heal<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    spec: &StaleHealPushSpec<'_>,
    initial_doc_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<DocumentPushOutcome, SyncError> {
    let document_id = spec.document_id.as_str();
    let mut doc_projection =
        VerifiedStaleHealProjection::accept(ports.storage, initial_doc_projection, ctx)?;
    let mut pass = PushHealPass::Initial;

    loop {
        let stale = StaleDocumentFolders::of(
            ports.storage,
            DocumentProjectionWire::from_wire(doc_projection.as_value()),
            ctx.group_policies,
        )?;
        if !stale.linked.is_empty() {
            let refreshed = repair_and_refresh_document_projection(
                ports,
                spec.document_id,
                doc_projection.into_value(),
                ctx,
                known_keks,
            )?;
            // Invariant: `repair_and_refresh_document_projection` returns either
            // the accepted input projection or a projection re-accepted via
            // `fetch_single_document_projection`.
            doc_projection = VerifiedStaleHealProjection(refreshed);
        }

        let stale = StaleDocumentFolders::of(
            ports.storage,
            DocumentProjectionWire::from_wire(doc_projection.as_value()),
            ctx.group_policies,
        )?;
        let linked_check = parse_linked_folder_keys_check(doc_projection.as_value())?;
        assert_linked_folder_keys_current(&linked_check, stale)?;
        let active = resolve_active_push_material(
            ports,
            spec.document_id,
            &doc_projection,
            ctx,
            known_keks,
        )?;
        let push = parse_push_projection(doc_projection.as_value())?;
        let frontier =
            build_refreshed_frontier(spec.base_frontier, &push.frontier_input, active.epoch)?;
        let bundle_ref = active.healed.as_ref().map(|h| &h.request_bundle);
        let outcome = push_queued_document_updates(
            ports.storage,
            ports.client,
            ports.crypto,
            ports.rng,
            &DocumentPushRequest {
                app_kind: spec.app_kind,
                local_id: spec.local_id,
                organization_id: &push.organization_id,
                frontier: &frontier,
                current_dek: active.dek,
                authorizing_container_path_refs: &push.auth_refs,
                dependency_manifest_hashes: &push.dep_hashes,
                writer_user_id: &ctx.author.signer_user_id,
                writer_device_id: &ctx.author.signer_device_id,
                writer_public_key: &ctx.author.signer_public_key,
                writer_secret_key: ctx.author.signer_secret_key.clone(),
                content_key_bundle: bundle_ref,
                peer_signer_keys: None,
                // Matches `outgoingUpdateSettlement.ts`: `409` settles nothing so
                // `rekey_only_pass_count` stays unchanged on the single bounded retry.
                rekey_only_pass_count: 0,
                now_iso: ctx.now_iso,
            },
        )?;

        if matches!(
            outcome,
            DocumentPushOutcome::Conflict(DocumentSyncConflictKind::DescendantRekeysRequired)
        ) && pass == PushHealPass::Initial
        {
            pass = PushHealPass::After409Repair;
            let refreshed = fetch_single_document_projection(
                ports.storage,
                ports.client,
                ports.held_citations,
                document_id,
                ctx,
            )?;
            let repaired = repair_and_refresh_document_projection(
                ports,
                spec.document_id,
                refreshed,
                ctx,
                known_keks,
            )?;
            // Invariant: both `fetch_single_document_projection` and
            // `repair_and_refresh_document_projection` pass `ctx.accept_document`.
            doc_projection = VerifiedStaleHealProjection(repaired);
            continue;
        }

        return Ok(outcome);
    }
}

struct ActivePushMaterial {
    dek: Zeroizing<[u8; 32]>,
    epoch: u32,
    healed: Option<ResolvedStaleHealMaterial>,
}

fn resolve_active_push_material<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    document_id: DocumentId<'_>,
    doc_projection: &VerifiedStaleHealProjection,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<ActivePushMaterial, SyncError> {
    let raw = doc_projection.as_value();
    if is_content_key_bundle_stale(raw)? {
        let healed = plan_stale_document_content_key_heal_verified(
            ports,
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
    let collected = collect_document_container_keks(
        ports.crypto,
        DocumentProjectionWire::from_wire(raw),
        ctx.caller_keys,
        known_keks,
    )?;
    let active = parse_active_bundle(raw)?;
    let dek = unwrap_document_dek_from_parsed_targets(
        document_id,
        active.epoch,
        active.commitment,
        &active.targets,
        &collected,
    )?
    .ok_or_else(|| SyncError::crypto("unable to unwrap current document DEK"))?;
    Ok(ActivePushMaterial {
        dek,
        epoch: active.epoch,
        healed: None,
    })
}
