//! Carried descendant rekey planning and `409 container_descendant_rekeys_required`
//! submission (`carriedDescendantRekeys.ts` and `mutationSubmit.ts` parity).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
use super::super::projections::query_container_writer_projections;
use super::super::projections_wire::{DecodedContainerProjectionItem, HeldProjectionCitations};
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_rotation_ack};
use super::author::UserEncryptionTarget;
pub use super::carried_rekey_parse::{
    ancestor_projection, check_served_descendant_placement, outdated_folder_above,
    path_container_ids, rebase_container_writer_projection,
};
use super::carried_rekey_stages::should_stage_carried_rekeys;
use super::carried_rekey_stages_submit::{
    StagedRotationContext, StagedRotationState, submit_staged_rotation_carrying_descendants,
};
use super::codec::plan_wire::DirectGrantsWire;
use super::plan_helpers::read_projection_leaf;
use super::plan_kek_rotate::refresh_user_device_heads;
use super::plan_rekey::{ContainerRotationPlan, build_container_rekey_plan};
use super::projection_verify::is_missing_projection_signer;
pub use super::verified_projection::VerifiedWriterProjection;
use super::wire_types::{
    ContainerMutationPlanHead, ContainerRotationAck, MAX_STAGED_CARRIED_REKEYS,
    classify_container_mutation_http_error, parse_descendant_rekeys_required,
};
use super::workflows::ContainerMutationContext;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::sync::trust::served_organization::{ServedProjectionRef, hold_to_known_organization};

/// Host I/O ports required for carried descendant rekey planning and staged submission.
pub struct CarriedRekeyPorts<
    'a,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
> {
    /// Local client SQLite storage port.
    pub storage: &'a mut S,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, H, K>,
    /// Bulk symmetric/PQC crypto port.
    pub crypto: &'a C,
    /// Cryptographic RNG port.
    pub rng: &'a mut R,
    /// Held projection citations accumulated across queries in this pass.
    pub held: &'a mut HeldProjectionCitations,
}

impl<'a, 'c, S, H, K, C, R> CarriedRekeyPorts<'a, 'c, S, H, K, C, R>
where
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
{
    /// Constructs a [`CarriedRekeyPorts`] bundle from host I/O references.
    #[must_use]
    pub const fn new(
        storage: &'a mut S,
        client: &'a mut SyncHttpClient<'c, H, K>,
        crypto: &'a C,
        rng: &'a mut R,
        held: &'a mut HeldProjectionCitations,
    ) -> Self {
        Self {
            storage,
            client,
            crypto,
            rng,
            held,
        }
    }
}

impl<S, H, K, C, R> std::fmt::Debug for CarriedRekeyPorts<'_, '_, S, H, K, C, R>
where
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: ?Sized,
    R: ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CarriedRekeyPorts").finish_non_exhaustive()
    }
}

/// Inputs for [`plan_served_descendant_rekeys`].
pub(in crate::sync) struct ServedDescendantRekeyInput<'a> {
    pub(in crate::sync) primary_plan: &'a ContainerRotationPlan,
    pub(in crate::sync) unique_ids: &'a [String],
    pub(in crate::sync) served_by_id: &'a BTreeMap<String, Value>,
    pub(in crate::sync) ctx: &'a ContainerMutationContext<'a>,
    pub(in crate::sync) base_known_keks: &'a StringMap<Zeroizing<[u8; 32]>>,
}

pub(super) fn fetch_served_descendant_projections<S, H, K>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    unique_ids: &[String],
    held: &mut HeldProjectionCitations,
) -> Result<BTreeMap<String, Value>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let batch = query_container_writer_projections(storage, client, unique_ids, held)?;
    let mut served_by_id: BTreeMap<String, Value> = BTreeMap::new();
    for item in batch.results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id,
                projection,
                ..
            } => {
                let _ = served_by_id.insert(container_id, projection);
            }
            DecodedContainerProjectionItem::Failure { failure, .. } => {
                return Err(failure.into());
            }
        }
    }
    Ok(served_by_id)
}

/// Plans carried descendant rekeys in server-named parent-first order for a
/// primary rotation (`planCarriedDescendantRekeys` in `carriedDescendantRekeys.ts`).
///
/// Enforces:
/// - deduplicated non-empty `required_container_ids` <= `MAX_STAGED_CARRIED_REKEYS`
/// - every served projection matches its requested `containerId`
/// - every served projection sits strictly below the primary rotation (or a
///   deeper already-planned carried descendant)
/// - every descendant belongs to the same organization as the primary rotation
///
/// # Errors
/// Returns [`SyncError::ContainerCarriedRekeyLimit`] if the cap is exceeded,
/// [`SyncError::Protocol`] if a served projection is unrelated or cross-org, or
/// [`SyncError`] on HTTP/crypto/access failure.
pub fn plan_carried_descendant_rekeys<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
>(
    ports: &mut CarriedRekeyPorts<'_, '_, S, H, K, C, R>,
    primary_plan: &ContainerRotationPlan,
    required_container_ids: &[String],
    ctx: &ContainerMutationContext<'_>,
    base_known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<Vec<ContainerRotationPlan>, SyncError> {
    let unique_ids = validate_descendant_ids(required_container_ids)?;
    if unique_ids.is_empty() {
        return Ok(Vec::new());
    }
    let served_by_id =
        fetch_served_descendant_projections(ports.storage, ports.client, &unique_ids, ports.held)?;
    plan_served_descendant_rekeys(
        ports.storage,
        ports.crypto,
        ports.rng,
        &ServedDescendantRekeyInput {
            primary_plan,
            unique_ids: &unique_ids,
            served_by_id: &served_by_id,
            ctx,
            base_known_keks,
        },
    )
}

/// The container ids in `required_ids`, each once.
pub(in crate::sync) fn validate_descendant_ids(
    required_ids: &[String],
) -> Result<Vec<String>, SyncError> {
    let mut seen = StringSet::new();
    let mut unique = Vec::with_capacity(required_ids.len());
    for id in required_ids {
        if id.is_empty() {
            return Err(SyncError::protocol(
                "requiredContainerIds contains empty container ID",
            ));
        }
        if seen.insert(id.clone()) {
            unique.push(id.clone());
        }
    }
    if unique.len() > MAX_STAGED_CARRIED_REKEYS {
        return Err(SyncError::ContainerCarriedRekeyLimit);
    }
    Ok(unique)
}

/// Checks that `user_targets` and `checkpoints` cover every direct user grant across all
/// verified `projections`, returning every unread or outdated person at once.
///
/// # Errors
/// Returns [`SyncError::PeopleUnread`] if any direct user recipient is unread or outdated,
/// or [`SyncError::Protocol`] if a projection leaf is malformed.
pub fn check_unread_people_of_folders<'a>(
    projections: impl IntoIterator<Item = &'a VerifiedWriterProjection>,
    author_user_id: &str,
    user_targets: &StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<(), SyncError> {
    let list: Vec<&'a VerifiedWriterProjection> = projections.into_iter().collect();
    check_unread_people_of_folder_slice(&list, author_user_id, user_targets, checkpoints)
}

fn check_unread_people_of_folder_slice(
    projections: &[&VerifiedWriterProjection],
    author_user_id: &str,
    user_targets: &StringMap<UserEncryptionTarget>,
    checkpoints: &RecipientCheckpoints,
) -> Result<(), SyncError> {
    let mut unread: StringMap<Vec<String>> = StringMap::new();
    for projection in projections {
        let leaf = read_projection_leaf(projection.as_value())?;
        let grants = leaf.direct_grants_json();
        match refresh_user_device_heads(
            &leaf,
            DirectGrantsWire::from_slice(&grants),
            author_user_id,
            user_targets,
            checkpoints,
        ) {
            Err(SyncError::PeopleUnread(people)) => {
                for (id, states) in *people {
                    if let Some(entry) = unread.get_or_insert_default(&id) {
                        for state in states {
                            if !entry.contains(&state) {
                                entry.push(state);
                            }
                        }
                    }
                }
            }
            read => drop(read?),
        }
    }
    if unread.is_empty() {
        Ok(())
    } else {
        Err(SyncError::people_unread(unread))
    }
}

/// Plans the rekeys of `input.unique_ids`, which `input.primary_plan` carries, from what
/// the server sent for them.
pub(in crate::sync) fn plan_served_descendant_rekeys<S, C, R>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    input: &ServedDescendantRekeyInput<'_>,
) -> Result<Vec<ContainerRotationPlan>, SyncError>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    plan_served_descendant_rekeys_verified(storage, crypto, rng, input).map(|(plans, _)| plans)
}

/// Plans carried descendant rekeys and returns the verified served projections
/// keyed by `container_id` so staged re-sign rounds reuse accepted wrappers.
pub(in crate::sync) fn plan_served_descendant_rekeys_verified<S, C, R>(
    storage: &mut S,
    crypto: &C,
    rng: &mut R,
    input: &ServedDescendantRekeyInput<'_>,
) -> Result<
    (
        Vec<ContainerRotationPlan>,
        BTreeMap<String, VerifiedWriterProjection>,
    ),
    SyncError,
>
where
    S: StoragePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let primary_plan = input.primary_plan;
    let primary_org_id = &primary_plan.head.organization_id;
    let checkpoints = input.ctx.load_checkpoints(storage)?;
    let mut speculative_paths = vec![VerifiedWriterProjection::from_rotation_plan(primary_plan)];
    let mut known_keks = input.base_known_keks.clone();
    let _ = known_keks.insert(
        primary_plan.container_key_epoch_id.clone(),
        primary_plan.container_kek.clone(),
    );
    let mut planned = Vec::with_capacity(input.unique_ids.len());

    // Check every served descendant's identity, organization, and placement under the
    // primary rotation before verifying signatures or asking to read unknown signers.
    let mut placed = Vec::with_capacity(input.unique_ids.len());
    for container_id in input.unique_ids {
        let served = input.served_by_id.get(container_id).ok_or_else(|| {
            SyncError::Protocol(format!(
                "missing served writer projection for required descendant {container_id}"
            ))
        })?;
        // Refuse a folder already known in another organization before placement or reads.
        let _ = hold_to_known_organization(storage, ServedProjectionRef::from_wire(served))?;
        check_served_descendant_placement(
            served,
            container_id,
            primary_org_id,
            &speculative_paths,
        )?;
        placed.push((container_id, served));
    }

    let mut unread_signers = Vec::new();
    let mut verified_placed: Vec<(&String, VerifiedWriterProjection)> =
        Vec::with_capacity(placed.len());
    for (container_id, served) in placed {
        match VerifiedWriterProjection::accept(storage, input.ctx, served.clone()) {
            Ok(verified) => verified_placed.push((container_id, verified)),
            Err(err) if is_missing_projection_signer(&err) => {
                unread_signers.push(container_id.clone());
            }
            Err(err) => return Err(err),
        }
    }
    if !unread_signers.is_empty() {
        return Err(SyncError::SignersUnread(unread_signers));
    }

    // All the people to read are named at once, so that each folder costs no request.
    check_unread_people_of_folders(
        verified_placed.iter().map(|(_, verified)| verified),
        &input.ctx.author.signer_user_id,
        input.ctx.user_targets,
        &checkpoints,
    )?;

    let mut verified_by_id = BTreeMap::new();
    for (container_id, verified) in verified_placed {
        let rebased =
            verified.place_descendant(container_id, primary_org_id, &speculative_paths)?;
        let _ = verified_by_id.insert(container_id.clone(), verified);
        let rot_input =
            input
                .ctx
                .rotation_input(rebased.as_value(), None, &checkpoints, &known_keks);
        let rekey_plan = build_container_rekey_plan(crypto, rng, &rot_input)?;
        let _ = known_keks.insert(
            rekey_plan.container_key_epoch_id.clone(),
            rekey_plan.container_kek.clone(),
        );
        speculative_paths.push(VerifiedWriterProjection::from_rotation_plan(&rekey_plan));
        planned.push(rekey_plan);
    }

    Ok((planned, verified_by_id))
}

/// Output of [`submit_rotation_carrying_descendants`].
#[derive(Debug)]
pub struct SubmittedContainerRotation {
    /// Verified server acknowledgement for primary + carried descendant rekeys.
    pub ack: ContainerRotationAck,
    /// Carried descendant rekey plans submitted with the rotation (in request order).
    pub carried_plans: Vec<ContainerRotationPlan>,
}

/// Submits a rotation (`rekey`, `revoke`, or `move`) to `endpoint_path`.
/// If the server replies `409 container_descendant_rekeys_required` with
/// `requiredContainerIds`, plans those carried descendant rekeys via
/// [`plan_carried_descendant_rekeys`], attaches `containerRekeys`, resubmits once,
/// and cryptographically correlates every acknowledgement in the batch.
///
/// # Errors
/// Returns [`SyncError`] on HTTP failure, `ContainerCarriedRekeyLimit`,
/// `ContainerPathTooDeep`, or ack correlation mismatch.
pub fn submit_rotation_carrying_descendants<S, H, K, C, R>(
    ports: &mut CarriedRekeyPorts<'_, '_, S, H, K, C, R>,
    endpoint_path: &str,
    primary_plan: &ContainerRotationPlan,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &StringMap<Zeroizing<[u8; 32]>>,
) -> Result<SubmittedContainerRotation, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    match ports.client.post_json_verified(
        ports.storage,
        endpoint_path,
        Some(&primary_plan.request),
        true,
    ) {
        Ok(resp) => {
            let ack = parse_and_verify_container_rotation_ack(
                &primary_plan.head,
                &[],
                ContainerMutationAckWire::from_wire(&resp),
            )?;
            Ok(SubmittedContainerRotation {
                ack,
                carried_plans: Vec::new(),
            })
        }
        Err(err) => {
            let Some(required_ids) = parse_descendant_rekeys_required(&err)? else {
                return Err(classify_container_mutation_http_error(err));
            };
            if required_ids.is_empty() {
                return Err(classify_container_mutation_http_error(err));
            }
            let unique_ids = validate_descendant_ids(&required_ids)?;
            let served_by_id = fetch_served_descendant_projections(
                ports.storage,
                ports.client,
                &unique_ids,
                ports.held,
            )?;
            let (carried_plans, verified_by_id) = plan_served_descendant_rekeys_verified(
                ports.storage,
                ports.crypto,
                ports.rng,
                &ServedDescendantRekeyInput {
                    primary_plan,
                    unique_ids: &unique_ids,
                    served_by_id: &served_by_id,
                    ctx,
                    base_known_keks: known_keks,
                },
            )?;
            let carried_reqs: Vec<Value> =
                carried_plans.iter().map(|p| p.request.clone()).collect();
            if should_stage_carried_rekeys(&carried_reqs) {
                return submit_staged_rotation_carrying_descendants(
                    ports,
                    &StagedRotationContext {
                        endpoint_path,
                        primary_plan,
                        expected_ids: &unique_ids,
                        ctx,
                        base_known_keks: known_keks,
                    },
                    StagedRotationState {
                        served_by_id: verified_by_id,
                        carried_plans,
                    },
                );
            }
            let mut body = primary_plan.request.clone();
            if let Some(obj) = body.as_object_mut() {
                let _ = obj.insert("containerRekeys".to_owned(), Value::Array(carried_reqs));
            }
            let resp = ports
                .client
                .post_json_verified(ports.storage, endpoint_path, Some(&body), true)
                .map_err(classify_container_mutation_http_error)?;
            let carried_heads: Vec<ContainerMutationPlanHead> =
                carried_plans.iter().map(|p| p.head.clone()).collect();
            let ack = parse_and_verify_container_rotation_ack(
                &primary_plan.head,
                &carried_heads,
                ContainerMutationAckWire::from_wire(&resp),
            )?;
            Ok(SubmittedContainerRotation { ack, carried_plans })
        }
    }
}
