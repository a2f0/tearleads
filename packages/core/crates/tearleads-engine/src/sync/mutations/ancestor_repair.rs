//! Standalone parent-first ancestor KEK repair (`shareAncestorRepair.ts` and
//! `syncAutomaticContainerRekeys.ts` parity).

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::projections::query_container_writer_projections;
use super::super::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};
use super::author::GroupPrincipalPolicyRef;
use super::projection_verify::verify_container_writer_projection;
use super::wire_types::MAX_CONTAINER_PATH_LENGTH;
use super::workflows::{ContainerMutationContext, rekey_container};

/// Walks `projection["containerKeks"]` root-to-leaf and returns the shallowest
/// `containerId` whose `parentContainerKeyEpochId` differs from its parent
/// level's current `containerKeyEpochId` (`firstStaleKekLevelId` in `shareAncestorRepair.ts`).
#[must_use]
pub fn first_stale_kek_level_id(projection: &Value) -> Option<String> {
    collect_stale_kek_level_ids(projection).into_iter().next()
}

fn collect_stale_kek_level_ids(projection: &Value) -> Vec<String> {
    let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut stale = Vec::new();
    for idx in 1..keks.len() {
        let Some(parent_ep) = keks
            .get(idx - 1)
            .and_then(|l| l.get("containerKeyEpochId"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        if let Some(level) = keks.get(idx)
            && level
                .get("parentContainerKeyEpochId")
                .and_then(Value::as_str)
                != Some(parent_ep)
            && let Some(cid) = level.get("containerId").and_then(Value::as_str)
        {
            stale.push(cid.to_owned());
        }
    }
    stale
}

/// Returns `true` when the leaf container in `projection` carries at least one
/// direct grant (`carriesDirectGrant` in `shareAncestorRepair.ts:21-29`).
///
/// Mirrors TypeScript's `serverDecidesStaleLevel` (`shareAncestorRepair.ts:78-87`):
/// only a container with zero direct grants (a first grant) is refused by the server
/// when an ancestor is stale; if an anomalous server ever left a level above an
/// already-granted container stale where this caller cannot rekey it, letting the
/// server decide matches TS parity rather than blocking a grant the server accepts.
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
/// stale KEK reference parent-first via [`rekey_container`] until the full path
/// is current (`projectionWithCurrentAncestors` in `shareAncestorRepair.ts`).
///
/// Defensive fallback: when a stale ancestor (`stale_id != container_id`) is
/// inaccessible to this caller (`ContainerAuthorAccess` or
/// `ContainerKekTargetUnreachable`) AND the target container already carries a
/// direct grant, returns the current projection so the server decides whether
/// the share is allowed. Otherwise classifies the failure as
/// [`SyncError::ContainerKekRepairInaccessible`].
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairInaccessible`] if a required stale
/// level cannot be repaired by this caller, [`SyncError::Protocol`] on malformed
/// projections or non-converging loops, or [`SyncError`] on HTTP/storage failure.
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
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (projection, _repaired) = repair_projection_ancestors(
        storage,
        client,
        crypto,
        rng,
        held,
        container_id,
        initial_projection,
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
    initial_projection: Value,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<(Value, Vec<String>), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_container_writer_projection(
        &initial_projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let mut projection = initial_projection;
    let mut repaired_set = BTreeSet::new();
    let mut repaired_order = Vec::new();

    for _ in 0..MAX_CONTAINER_PATH_LENGTH {
        let Some(stale_level_id) = first_stale_kek_level_id(&projection) else {
            return Ok((projection, repaired_order));
        };
        if !repaired_set.insert(stale_level_id.clone()) {
            return Err(SyncError::Protocol(format!(
                "ancestor KEK repair failed to advance stale container {stale_level_id}"
            )));
        }
        let inaccessible_policy =
            if stale_level_id != container_id && carries_direct_grant(&projection) {
                InaccessiblePolicy::ServerDecides
            } else {
                InaccessiblePolicy::Refuse
            };
        let stale_projection = if stale_level_id == container_id {
            projection.clone()
        } else {
            match fetch_single_container_projection(
                client,
                held,
                &stale_level_id,
                ctx.signer_public_keys,
                ctx.group_policies,
            ) {
                Ok(p) => p,
                Err(err) if is_fetch_inaccessible_error(&err) => match inaccessible_policy {
                    InaccessiblePolicy::ServerDecides => return Ok((projection, repaired_order)),
                    InaccessiblePolicy::Refuse => {
                        return Err(SyncError::ContainerKekRepairInaccessible {
                            container_id: stale_level_id,
                        });
                    }
                },
                Err(err) => return Err(err),
            }
        };

        let rekey_res = rekey_container(
            storage,
            client,
            crypto,
            rng,
            held,
            &stale_projection,
            None,
            ctx,
            known_keks,
        );
        match rekey_res {
            Ok(_) => {
                repaired_order.push(stale_level_id);
                projection = fetch_single_container_projection(
                    client,
                    held,
                    container_id,
                    ctx.signer_public_keys,
                    ctx.group_policies,
                )?;
            }
            Err(err) if is_rekey_inaccessible_error(&err) => match inaccessible_policy {
                InaccessiblePolicy::ServerDecides => return Ok((projection, repaired_order)),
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
}

/// One stale container level detected inside a document writer projection's
/// `authorizingContainerPaths`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleDocumentContainer {
    /// Stale container ID (shallowest first).
    pub container_id: String,
    /// Target linked container ID at the leaf of the authorizing path.
    pub target_container_id: String,
}

/// Finds the shallowest stale KEK level across all `authorizingContainerPaths`
/// in a `DocumentWriterProjection` (`firstStaleKekLevelId` across auth paths).
#[must_use]
pub fn first_stale_document_container(doc_projection: &Value) -> Option<StaleDocumentContainer> {
    let paths = doc_projection
        .get("authorizingContainerPaths")?
        .as_array()?;
    for auth_path in paths {
        if let Some(stale_id) = first_stale_kek_level_id(auth_path) {
            let target_id = auth_path
                .get("containerId")
                .and_then(Value::as_str)
                .or_else(|| {
                    auth_path
                        .get("containerKeks")
                        .and_then(Value::as_array)
                        .and_then(|a| a.last())
                        .and_then(|l| l.get("containerId"))
                        .and_then(Value::as_str)
                })
                .unwrap_or(&stale_id)
                .to_owned();
            return Some(StaleDocumentContainer {
                container_id: stale_id,
                target_container_id: target_id,
            });
        }
    }
    None
}

/// Repairs stale container KEK levels named by a document projection's
/// `authorizingContainerPaths` parent-first via standalone [`rekey_container`]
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
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<String>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let targets = collect_stale_levels_for_document(doc_projection, explicit_container_ids);
    let mut repaired = Vec::with_capacity(targets.len());
    let mut visited = BTreeSet::new();

    for container_id in targets {
        if !visited.insert(container_id.clone()) {
            continue;
        }
        let proj = match fetch_single_container_projection(
            client,
            held,
            &container_id,
            ctx.signer_public_keys,
            ctx.group_policies,
        ) {
            Ok(p) => p,
            Err(err) if is_fetch_inaccessible_error(&err) => {
                return Err(SyncError::ContainerKekRepairInaccessible { container_id });
            }
            Err(err) => return Err(err),
        };
        if first_stale_kek_level_id(&proj).is_none() {
            continue;
        }
        let (_, newly_repaired) = repair_projection_ancestors(
            storage,
            client,
            crypto,
            rng,
            held,
            &container_id,
            proj,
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

pub(crate) fn collect_stale_levels_for_document(
    doc_projection: &Value,
    explicit_container_ids: Option<&[String]>,
) -> Vec<String> {
    let mut ordered = Vec::new();
    let mut seen = BTreeSet::new();
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for auth_path in paths {
            for cid in collect_stale_kek_level_ids(auth_path) {
                if seen.insert(cid.clone()) {
                    ordered.push(cid);
                }
            }
        }
    }
    if let Some(ids) = explicit_container_ids {
        for id in ids {
            if !id.is_empty() && seen.insert(id.clone()) {
                ordered.push(id.clone());
            }
        }
    }
    ordered
}

pub(super) fn fetch_single_container_projection<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    signer_public_keys: &super::super::WriterKeyMap,
    group_policies: &tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
) -> Result<Value, SyncError> {
    let ids = vec![container_id.to_owned()];
    let batch = query_container_writer_projections(client, &ids, false, held)?;
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection,
                ..
            } if cid == container_id => {
                verify_container_writer_projection(
                    &projection,
                    &[],
                    signer_public_keys,
                    group_policies,
                )?;
                return Ok(projection);
            }
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
            } if cid == container_id => {
                return Err(SyncError::HttpStatus {
                    status: failure.status,
                    code: failure.code,
                    message: failure.error,
                    retry_after_ms: None,
                    body: None,
                });
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "container writer projection query omitted {container_id}"
    )))
}

pub(crate) fn is_fetch_inaccessible_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::ContainerAuthorAccess(_)
            | SyncError::ContainerKekTargetUnreachable { .. }
            | SyncError::HttpStatus {
                status: 403 | 404,
                ..
            }
    )
}

/// Only access/key-reachability or HTTP 403 refusals on `POST /containers/{id}/rekey`
/// classify as inaccessible; HTTP 404 on the rekey POST propagates as a routing/state error.
pub(crate) fn is_rekey_inaccessible_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::ContainerAuthorAccess(_)
            | SyncError::ContainerKekTargetUnreachable { .. }
            | SyncError::HttpStatus { status: 403, .. }
    )
}
