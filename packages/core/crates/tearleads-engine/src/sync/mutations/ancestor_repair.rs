//! Standalone parent-first ancestor KEK repair (`shareAncestorRepair.ts` and
//! `syncAutomaticContainerRekeys.ts` parity).

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::plan_helpers::read_projection_leaf;
use super::stale_document_folders::StaleDocumentFolders;
use super::stale_levels::{StaleLevels, report_older_group_keys};
use super::wire_types::{MAX_CONTAINER_PATH_LENGTH, is_forbidden_error};
use super::workflows::{ContainerMutationContext, rekey_container};
pub(crate) use super::workflows_context::fetch_single_container_projection;
use super::workflows_move_recite::rotation_changed_ids;
use super::workflows_recite_pinned::finish_repaired_ancestors;

/// Returns `true` when the leaf container in `projection` carries at least one
/// direct grant (`carriesDirectGrant` in `shareAncestorRepair.ts`).
#[must_use]
pub fn carries_direct_grant(projection: &Value) -> bool {
    projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .and_then(|b| b.get("state"))
        .and_then(|s| s.get("directGrants"))
        .and_then(Value::as_array)
        .is_some_and(|grants| !grants.is_empty())
}

/// Walks the ancestor chain of `container_id` root-to-leaf, repairing every
/// stale KEK reference parent-first via [`rekey_container`] until the path is
/// current (`projectionWithCurrentAncestors` in `shareAncestorRepair.ts`).
///
/// If a stale ancestor (`stale_id != container_id`) is inaccessible AND the
/// target already carries a direct grant (and lacks no newer group key), lets
/// the server decide; otherwise classifies it as [`SyncError::ContainerKekRepairInaccessible`].
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairInaccessible`], [`SyncError::Protocol`],
/// or an HTTP/storage error.
#[allow(clippy::too_many_arguments)]
pub fn projection_with_current_ancestors<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    initial_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let projection = ctx
        .accept_held(storage, client, held, Cow::Owned(initial_projection))?
        .into_owned();
    repair_held_projection(
        storage,
        client,
        crypto,
        rng,
        held,
        container_id,
        projection,
        RepairPurpose::Share,
        ctx,
        known_keks,
    )
}

/// The verified `projection` of a folder with all keys on its path current, for a new key
/// or new content in the folder. Refuses if one of them stays outdated. Returns `None`,
/// and sends nothing, if they are current already.
#[allow(clippy::too_many_arguments)]
pub(crate) fn projection_for_wrapping<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    projection: &Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Option<Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let stale = StaleLevels::of(storage, projection, ctx.group_policies)?;
    if stale.container_ids.is_empty() {
        return Ok(None);
    }
    repair_held_projection(
        storage,
        client,
        crypto,
        rng,
        held,
        read_projection_leaf(projection)?.container_id,
        projection.clone(),
        RepairPurpose::Wrap,
        ctx,
        known_keks,
    )
    .map(Some)
}

/// What the keys on a path are made current for.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RepairPurpose {
    /// Giving the folder's present key to someone else.
    Share,
    /// Renewing a returned ancestor during org/group rotation; caller recites only committed folders.
    RenewAncestor,
    /// Encrypting something new for the folder's key.
    Wrap,
    /// Giving the folder itself a new key, so only those above must be current.
    Rekey,
    /// Renewing the folder and its path immediately before rotating the folder itself.
    RenewForRotation,
}

impl RepairPurpose {
    const fn skip_subtree(self, container_id: &str) -> Option<&str> {
        match self {
            Self::Wrap | Self::RenewAncestor => None,
            Self::Share | Self::Rekey | Self::RenewForRotation => Some(container_id),
        }
    }
}

/// How [`projection_for_rotation`] treats the leaf folder itself.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum RotationLeaf {
    /// Keep the leaf as-is (only repair outdated ancestors).
    AncestorsOnly,
    /// Do not pre-rekey the leaf, but refetch and report if it cites an older group key.
    ReportIfBehind,
    /// Pre-rekey the leaf as well as any outdated ancestors.
    RenewLeaf,
}

/// `projection` with keys on its path current before a rotation.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn projection_for_rotation<'p, S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    projection: Cow<'p, Value>,
    leaf: RotationLeaf,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Cow<'p, Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if leaf == RotationLeaf::RenewLeaf {
        let stale = StaleLevels::of(storage, &projection, ctx.group_policies)?;
        if stale.container_ids.is_empty() {
            return Ok(projection);
        }
        let cid = read_projection_leaf(&projection)?.container_id.to_owned();
        return repair_held_projection(
            storage,
            client,
            crypto,
            rng,
            held,
            &cid,
            projection.into_owned(),
            RepairPurpose::RenewForRotation,
            ctx,
            known_keks,
        )
        .map(Cow::Owned);
    }
    let cid = read_projection_leaf(&projection)?.container_id.to_owned();
    let stale = StaleLevels::of(storage, &projection, ctx.group_policies)?;
    if stale.container_ids.first().is_none_or(|id| *id == cid) {
        if leaf != RotationLeaf::ReportIfBehind || stale.newer_group_keys.is_empty() {
            return Ok(projection);
        }
        let live = fetch_single_container_projection(storage, client, held, &cid, ctx)?;
        let api = client.api_origin();
        report_older_group_keys(storage, &live, &stale.newer_group_keys, api, ctx.now_iso);
        let live_stale = StaleLevels::of(storage, &live, ctx.group_policies)?;
        if live_stale.container_ids.first().is_none_or(|id| *id == cid) {
            return Ok(Cow::Owned(live));
        }
        let (repaired, _) = repair_projection_ancestors(
            storage,
            client,
            crypto,
            rng,
            held,
            &cid,
            live,
            RepairPurpose::Rekey,
            ctx,
            known_keks,
        )?;
        return Ok(Cow::Owned(repaired));
    }
    repair_held_projection(
        storage,
        client,
        crypto,
        rng,
        held,
        &cid,
        projection.into_owned(),
        RepairPurpose::Rekey,
        ctx,
        known_keks,
    )
    .map(Cow::Owned)
}

/// [`repair_projection_ancestors`] for a verified copy that this device holds.
#[allow(clippy::too_many_arguments)]
pub(crate) fn repair_held_projection<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    mut projection: Value,
    purpose: RepairPurpose,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let known = StaleLevels::of(storage, &projection, ctx.group_policies)?.newer_group_keys;
    if !known.is_empty() {
        // It may be from before the group's key change.
        projection = fetch_single_container_projection(storage, client, held, container_id, ctx)?;
        let api = client.api_origin();
        report_older_group_keys(storage, &projection, &known, api, ctx.now_iso);
    }
    let (projection, _repaired) = repair_projection_ancestors(
        storage,
        client,
        crypto,
        rng,
        held,
        container_id,
        projection,
        purpose,
        ctx,
        known_keks,
    )?;
    Ok(projection)
}

#[derive(Clone, Copy)]
enum InaccessiblePolicy {
    ServerDecides,
    Refuse,
}

#[allow(clippy::too_many_arguments)]
fn repair_projection_ancestors<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    mut projection: Value,
    purpose: RepairPurpose,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(Value, Vec<String>), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut repaired_set = StringSet::new();
    let mut repaired_order = Vec::new();
    let mut changed_ids = Vec::new();
    let loop_res: Result<Value, SyncError> = (|| {
        for _ in 0..MAX_CONTAINER_PATH_LENGTH {
            let stale = StaleLevels::of(storage, &projection, ctx.group_policies)?;
            let Some(stale_level_id) = stale.container_ids.into_iter().next() else {
                return Ok(projection);
            };
            if purpose == RepairPurpose::Rekey && stale_level_id == container_id {
                return Ok(projection);
            }
            if !repaired_set.insert(stale_level_id.clone()) {
                return Err(SyncError::Protocol(format!(
                    "ancestor KEK repair failed to advance stale container {stale_level_id}"
                )));
            }
            let inaccessible_policy =
                if matches!(purpose, RepairPurpose::Share | RepairPurpose::RenewAncestor)
                    && stale.newer_group_keys.is_empty()
                    && stale_level_id != container_id
                    && carries_direct_grant(&projection)
                {
                    InaccessiblePolicy::ServerDecides
                } else {
                    InaccessiblePolicy::Refuse
                };
            let stale_projection = if stale_level_id == container_id {
                projection.clone()
            } else {
                match fetch_single_container_projection(storage, client, held, &stale_level_id, ctx)
                {
                    Ok(p) => p,
                    Err(err) if is_fetch_inaccessible_error(&err) => match inaccessible_policy {
                        InaccessiblePolicy::ServerDecides => return Ok(projection),
                        InaccessiblePolicy::Refuse => {
                            return Err(SyncError::ContainerKekRepairInaccessible {
                                container_id: stale_level_id,
                            });
                        }
                    },
                    Err(err) => return Err(err),
                }
            };
            match rekey_container(
                storage,
                client,
                crypto,
                rng,
                held,
                &stale_projection,
                None,
                ctx,
                known_keks,
            ) {
                Ok(rotated) => {
                    repaired_order.push(stale_level_id);
                    extend_unique(&mut changed_ids, rotation_changed_ids(&rotated.ack));
                    projection = fetch_single_container_projection(
                        storage,
                        client,
                        held,
                        container_id,
                        ctx,
                    )?;
                }
                Err(err) if is_rekey_inaccessible_error(&err) => match inaccessible_policy {
                    InaccessiblePolicy::ServerDecides => return Ok(projection),
                    InaccessiblePolicy::Refuse => {
                        return Err(SyncError::ContainerKekRepairInaccessible {
                            container_id: stale_level_id,
                        });
                    }
                },
                Err(err) => return Err(err),
            }
        }
        Err(SyncError::Protocol(format!(
            "ancestor KEK repair exceeded MAX_CONTAINER_PATH_LENGTH ({MAX_CONTAINER_PATH_LENGTH})"
        )))
    })();
    finish_repaired_ancestors(
        storage,
        client,
        rng,
        held,
        container_id,
        loop_res,
        repaired_order,
        &changed_ids,
        purpose.skip_subtree(container_id),
        ctx,
    )
}

fn extend_unique(dst: &mut Vec<String>, ids: Vec<String>) {
    for cid in ids {
        if !dst.iter().any(|existing| existing == &cid) {
            dst.push(cid);
        }
    }
}

/// Repairs the paths of the folders that a document is in, and of
/// `explicit_container_ids`, parent-first via standalone [`rekey_container`]
/// calls (handling carried descendant rekeys automatically on `409`).
///
/// Returns the IDs of the containers repaired in execution order.
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairInaccessible`] if a stale level cannot
/// be repaired by this caller, or [`SyncError`] on HTTP/storage/crypto failure.
#[allow(clippy::too_many_arguments)]
pub fn repair_document_ancestors_standalone<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    doc_projection: &Value,
    explicit_container_ids: Option<&[String]>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut targets = StaleDocumentFolders::of(storage, doc_projection, ctx.group_policies)?.linked;
    targets.extend(explicit_container_ids.into_iter().flatten().cloned());
    targets.retain(|id| !id.is_empty());
    let mut repaired = Vec::with_capacity(targets.len());
    let mut visited = StringSet::new();

    for container_id in targets {
        if !visited.insert(container_id.clone()) {
            continue;
        }
        let proj =
            match fetch_single_container_projection(storage, client, held, &container_id, ctx) {
                Ok(p) => p,
                Err(err) if is_fetch_inaccessible_error(&err) => {
                    return Err(SyncError::ContainerKekRepairInaccessible { container_id });
                }
                Err(err) => return Err(err),
            };
        let (_, newly_repaired) = repair_projection_ancestors(
            storage,
            client,
            crypto,
            rng,
            held,
            &container_id,
            proj,
            RepairPurpose::Wrap,
            ctx,
            known_keks,
        )?;
        for cid in newly_repaired {
            if !repaired.contains(&cid) {
                repaired.push(cid);
            }
        }
    }
    Ok(repaired)
}

pub(crate) fn is_fetch_inaccessible_error(err: &SyncError) -> bool {
    is_rekey_inaccessible_error(err)
        || matches!(err, SyncError::HttpStatus(http) if http.status == 404)
}

/// Only access/key-reachability or HTTP 403 refusals on `POST /containers/{id}/rekey`
/// classify as inaccessible; HTTP 404 on the rekey POST propagates as a routing/state error.
/// A missing second factor is no such refusal: the user can do something about it.
pub(crate) fn is_rekey_inaccessible_error(err: &SyncError) -> bool {
    is_forbidden_error(err)
        || matches!(
            err,
            SyncError::ContainerAuthorAccess(_) | SyncError::ContainerKekTargetUnreachable { .. }
        )
}
