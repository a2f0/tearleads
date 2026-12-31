//! Concurrent-device resilience helpers for online Continuity seeding:
//! - On-demand pinned-user device signer warmup for container projections,
//!   document projections, and pulled document updates (matching mobile/web).
//! - Typed `409` classification distinguishing retriable stale-state conflicts
//!   from already-exists, outer policy/user-epoch staleness, and taken system
//!   slots (`systemSlotTaken: true`).
//! - Verified parent-lane crawl adoption for `409 { systemSlotTaken: true }`.
//! - Codeless `409` normalization on principal policy commits.

mod create;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_containers;

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_core::canonical::StringSet;

use crate::sync::document_stale_heal::query_single_document_projection;
use crate::sync::document_sync_wire::DocumentSyncUpdateWire;
use crate::sync::error::HttpStatusError;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, CODE_CONTAINER_MANIFEST_ALREADY_EXISTS,
    CODE_CONTAINER_MUTATION_STATE_STALE, ContainerMutationContext, DocumentProjectionWire,
    VerifiedWriterProjection, query_single_container_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::{
    HistoricalContentKeyBundlesRef, ProjectionSignerWarmup, ProjectionWireSlice, SyncError,
    WriterKeyMap, collect_missing_update_signer_users,
    warm_missing_projection_device_signers_for_org, warm_pinned_users_device_signers_for_org,
};

use super::SeedError;

pub(super) use self::create::{
    SeededDocCreateOutcome, SeededDocCreateTarget, create_seeded_document_with_recovery,
    recover_named_container_conflict, refresh_container_projection_after_stale,
};

/// Bounded retries when a seeded create (`POST /documents` or
/// `POST /containers/with-metadata-document`) loses a race to concurrent
/// container/document state updates.
pub(super) const MAX_SEED_CREATE_STALE_RETRIES: usize = 3;

const CODE_DOCUMENT_MANIFEST_ALREADY_EXISTS: &str = "document_manifest_already_exists";
const CODE_DOCUMENT_PURGED: &str = "purged";
const CODE_DOCUMENT_SYNC_STATE_STALE: &str = "document_sync_state_stale";
const CODE_GENERIC_CONFLICT: &str = "conflict";
const CODE_PRINCIPAL_POLICY_STALE: &str = "principal_policy_stale";

/// Classification of HTTP `409` responses during online seeded container or
/// document creation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Seed409Class {
    /// Container/parent/document head moved concurrently; refetch and replan.
    StaleState { ancestor_rekeys_required: bool },
    /// Another device concurrently claimed the target `systemSlot` under another UUID.
    SystemSlotTaken,
    /// Target deterministic container/document already exists; recover it in place.
    AlreadyExists,
    /// Outer policy/user-epoch staleness or permanent coded `409` refusal; propagate unchanged.
    Propagate,
}

/// Classifies an HTTP `409` status error from `POST /documents` or
/// `POST /containers/with-metadata-document`.
#[must_use]
pub(super) fn classify_seed_create_409(
    http: &HttpStatusError,
    expect_system_slot: bool,
) -> Seed409Class {
    match http.code.as_deref() {
        Some(CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED) => Seed409Class::StaleState {
            ancestor_rekeys_required: true,
        },
        Some(CODE_CONTAINER_MUTATION_STATE_STALE | CODE_DOCUMENT_SYNC_STATE_STALE) => {
            Seed409Class::StaleState {
                ancestor_rekeys_required: false,
            }
        }
        None if expect_system_slot
            && http
                .body
                .as_ref()
                .and_then(|b| b.get("systemSlotTaken"))
                .and_then(Value::as_bool)
                == Some(true) =>
        {
            Seed409Class::SystemSlotTaken
        }
        None
        | Some(
            CODE_CONTAINER_MANIFEST_ALREADY_EXISTS
            | CODE_DOCUMENT_MANIFEST_ALREADY_EXISTS
            | CODE_DOCUMENT_PURGED
            | CODE_GENERIC_CONFLICT,
        ) => Seed409Class::AlreadyExists,
        Some(_) => Seed409Class::Propagate,
    }
}

/// Normalizes a codeless HTTP `409` returned by `PUT /organizations/{org}/groups/{gid}/policy-commit`
/// or `POST /organizations/{org}/groups` (API `state_conflict` / `PrincipalPolicyReferenceError`,
/// matching `tearleads-runtime`'s unexplained-409 race handling) to `principal_policy_stale`
/// while preserving status, message, and response body.
pub(super) fn normalize_policy_commit_error(err: SyncError) -> SeedError {
    match err {
        SyncError::HttpStatus(mut http) if http.status == 409 && http.code.is_none() => {
            http.code = Some(CODE_PRINCIPAL_POLICY_STALE.to_owned());
            SeedError::Sync(SyncError::HttpStatus(http))
        }
        other => SeedError::Sync(other),
    }
}

fn projection_warmup_scope<'a>(
    ctx: &'a ContainerMutationContext<'a>,
) -> ProjectionSignerWarmup<'a> {
    ProjectionSignerWarmup {
        organization_id: Some(ctx.author.organization_id.as_str()),
        only: None,
        now_iso: ctx.now_iso,
    }
}

/// Warms missing pinned-user device signers cited by `projection` into
/// `warmed_slot` (zero allocations / zero HTTP when all signers are already
/// known).
pub(super) fn warm_projection_signers<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<(), SyncError> {
    let current = warmed_slot.as_ref().unwrap_or(ctx.signer_public_keys);
    let refs = [projection];
    let slice = ProjectionWireSlice::from_refs(&refs);
    if slice.collect_missing_device_chain_users(current).is_empty() {
        return Ok(());
    }
    let signers = warmed_slot.get_or_insert_with(|| ctx.signer_public_keys.clone());
    warm_missing_projection_device_signers_for_org(
        storage,
        client,
        projection_warmup_scope(ctx),
        slice,
        signers,
        None,
    )
}

/// Returns a borrowed [`ContainerMutationContext`] backed by `warmed` when
/// populated, or `ctx.signer_public_keys` otherwise.
#[must_use]
pub(super) fn with_warmed_signers<'a>(
    ctx: &'a ContainerMutationContext<'a>,
    warmed: Option<&'a WriterKeyMap>,
) -> ContainerMutationContext<'a> {
    ContainerMutationContext {
        signer_public_keys: warmed.unwrap_or(ctx.signer_public_keys),
        ..*ctx
    }
}

/// Fetches a single container writer projection, lazily warming device chains
/// for any pinned user whose newly enrolled device signer appears on the path
/// (0 allocations / 0 extra HTTP when all signers are already known), and
/// cryptographically verifies it.
pub(super) fn fetch_container_projection_warming<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    ctx: &ContainerMutationContext<'_>,
) -> Result<VerifiedWriterProjection, SyncError> {
    let mut warmed = None;
    fetch_container_projection_warming_into(
        storage,
        client,
        held_citations,
        container_id,
        ctx,
        &mut warmed,
    )
}

/// Like [`fetch_container_projection_warming`], keeping any newly warmed
/// pinned-user device signers in `warmed_slot` for downstream mutation calls.
pub(super) fn fetch_container_projection_warming_into<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    container_id: &str,
    ctx: &ContainerMutationContext<'_>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<VerifiedWriterProjection, SyncError> {
    let fetched = query_single_container_projection(storage, client, held_citations, container_id)?;
    warm_projection_signers(storage, client, &fetched, ctx, warmed_slot)?;
    let warmed_ctx = with_warmed_signers(ctx, warmed_slot.as_ref());
    VerifiedWriterProjection::accept(storage, &warmed_ctx, fetched)
}

/// Fetches a single document writer projection, lazily warming device chains
/// for any pinned user whose newly enrolled device signer appears in the
/// projection (0 allocations / 0 extra HTTP when all signers are already known),
/// keeping any newly warmed signers in `warmed_slot` for downstream calls, and
/// cryptographically verifies it.
pub(super) fn fetch_document_projection_warming_into<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held_citations: &mut HeldProjectionCitations,
    document_id: &str,
    ctx: &ContainerMutationContext<'_>,
    warmed_slot: &mut Option<WriterKeyMap>,
) -> Result<Value, SyncError> {
    let projection =
        query_single_document_projection(storage, client, held_citations, document_id)?;
    warm_projection_signers(storage, client, &projection, ctx, warmed_slot)?;
    let warmed_ctx = with_warmed_signers(ctx, warmed_slot.as_ref());
    warmed_ctx.accept_document(storage, DocumentProjectionWire::from_wire(&projection))?;
    Ok(projection)
}

/// Ensures `warmed_cache` (or `ctx.signer_public_keys` when nothing is missing)
/// contains verified enrolled device keys for any pinned user who authored an
/// update in `updates` or signed an entry in `historical_bundles`.
pub(super) fn warm_missing_update_device_signers<
    'a,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    updates: &[DocumentSyncUpdateWire],
    historical_bundles: &[Value],
    ctx: &'a ContainerMutationContext<'a>,
    warmed_cache: &'a mut Option<WriterKeyMap>,
) -> Result<Cow<'a, WriterKeyMap>, SyncError> {
    let current = warmed_cache.as_ref().unwrap_or(ctx.signer_public_keys);
    let missing: StringSet = collect_missing_update_signer_users(
        updates,
        HistoricalContentKeyBundlesRef::from_slice(historical_bundles),
        current,
    )
    .into_iter()
    .collect();
    if missing.is_empty() {
        return Ok(match warmed_cache.as_ref() {
            Some(map) => Cow::Borrowed(map),
            None => Cow::Borrowed(ctx.signer_public_keys),
        });
    }
    let signers = warmed_cache.get_or_insert_with(|| ctx.signer_public_keys.clone());
    warm_pinned_users_device_signers_for_org(
        storage,
        client,
        projection_warmup_scope(ctx),
        missing,
        signers,
        None,
    )?;
    Ok(Cow::Borrowed(signers))
}
