//! Container HTTP mutation workflows (`create_container`, `share_container`,
//! `rekey_container`, `revoke_container`) with ack correlation and
//! savepoint-atomic SQLite persistence.

use std::borrow::Cow;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::crypto_kek_seal::ContainerKekKeyringEntryInput;
use super::super::executor_trust::cache_verified_container_projection;
use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::ws_codec::percent_encode_query_value;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::{
    persist_acknowledged_container_mutations_atomically, served_bundle_from_plan_head,
};
use super::ack_verify::{ContainerMutationAckWire, parse_and_verify_container_mutation_ack};
use super::ancestor_repair::{
    RotationLeaf, fetch_single_container_projection, projection_for_rotation,
    projection_with_current_ancestors,
};
use super::carried_rekeys::{CarriedRekeyPorts, submit_rotation_carrying_descendants};
use super::plan_helpers::read_projection_leaf;
use super::plan_rekey::{ContainerRotationPlan, build_container_rekey_plan};
use super::plan_revoke::build_container_revoke_plan;
use super::plan_share::{
    ContainerSharePlanInput, ContainerShareRecipient, build_container_share_plan,
};
use super::projection_verify::ContainerProjectionWire;
use super::stale_levels::StaleLevels;
use super::wire_types::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, ContainerMutationAck, ContainerMutationPlanHead,
    ContainerRotationAck, classify_container_mutation_http_error,
};
pub use super::workflows_context::ContainerMutationContext;
pub use super::workflows_create::{CreatedContainerResult, create_container};
use crate::sync::recipient_checkpoints::{Recipient, RecipientCheckpoints};
use crate::sync::transport::lane_ports::SyncLanePorts;

/// Output of [`rekey_container`], [`revoke_container`], and fresh move mutations.
pub struct RotatedContainerResult {
    /// Verified server acknowledgement for primary + carried descendant rekeys.
    pub ack: ContainerRotationAck,
    /// Newly minted 32-byte primary container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Committed v2 `containerKeyEpochId` of the primary container.
    pub container_key_epoch_id: String,
    /// Speculative writer projection for the primary container after rotation.
    pub writer_projection: Value,
}

impl fmt::Debug for RotatedContainerResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotatedContainerResult")
            .field("container_id", &self.ack.primary.container_id)
            .field("carried_count", &self.ack.carried_rekeys.len())
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("container_kek", &"[REDACTED]")
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ShareAttempt {
    Initial,
    AfterAncestor409,
}

/// Shares a container with a user or group via `POST /containers/{id}/share`,
/// running standalone parent-first ancestor KEK repair (and retrying once on
/// `409 container_ancestor_rekeys_required`), then correlating and persisting.
///
/// # Errors
/// Returns [`SyncError::ContainerKekRepairInaccessible`] if a required stale
/// ancestor cannot be repaired, or [`SyncError`] on HTTP/ack/storage failure.
#[allow(clippy::too_many_arguments)]
pub fn share_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    initial_projection: Value,
    recipient: &ContainerShareRecipient<'_>,
    read_model_cursor: Option<&str>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<ContainerMutationAck, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    validate_path_segment(container_id, "containerId")?;
    let path = match read_model_cursor.filter(|s| !s.is_empty()) {
        Some(c) => format!(
            "/containers/{container_id}/share?readModelCursor={}",
            percent_encode_query_value(c)
        ),
        None => format!("/containers/{container_id}/share"),
    };
    let (mut attempt, mut current_projection) = (ShareAttempt::Initial, initial_projection);
    loop {
        let projection = projection_with_current_ancestors(
            &mut SyncLanePorts::new(storage, client, crypto, rng, held),
            container_id,
            current_projection,
            ctx,
            known_keks,
        )?;
        let leaf_cid = read_projection_leaf(&projection)?.container_id;
        if leaf_cid != container_id {
            return Err(SyncError::Protocol(format!(
                "share_container target {container_id} disagrees with projection leaf {leaf_cid}"
            )));
        }
        let checkpoints = RecipientCheckpoints::load(storage)?;
        let plan = build_container_share_plan(
            crypto,
            rng,
            &ContainerSharePlanInput::from_context(
                ContainerProjectionWire::from_wire(&projection),
                recipient,
                ctx,
                &checkpoints,
                known_keks,
            ),
        )?;
        match client
            .post_json_verified(storage, &path, Some(&plan.request), true)
            .map_err(classify_container_mutation_http_error)
        {
            Ok(resp) => {
                let ack = parse_and_verify_container_mutation_ack(
                    &plan.head,
                    ContainerMutationAckWire::from_wire(&resp),
                )?;
                persist_acknowledged_container_mutations_atomically(
                    storage,
                    &[(&plan.head, &ack)],
                    ctx.now_iso,
                )?;
                if let (Some(cursor), Some(rm)) = (
                    read_model_cursor.filter(|s| !s.is_empty()),
                    resp.get("readModel").filter(|v| !v.is_null()),
                ) {
                    let _applied = crate::admin::org_read_model::apply_committed_read_model_delta(
                        storage,
                        &ctx.author.organization_id,
                        &ctx.author.signer_user_id,
                        cursor,
                        crate::admin::org_read_model::OrgReadModelPageWire::from_wire(rm),
                        ctx.now_iso,
                    )?;
                }
                cache_verified_container_projection(
                    held,
                    crate::sync::executor::VerifiedContainerProjectionRef::from_verified(
                        &projection,
                    ),
                );
                if let Ok(served) = served_bundle_from_plan_head(&plan.head) {
                    held.insert_served_bundle(served);
                }
                return Ok(ack);
            }
            Err(SyncError::HttpStatus(http))
                if http.status == 409
                    && http.code.as_deref() == Some(CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED)
                    && attempt == ShareAttempt::Initial =>
            {
                attempt = ShareAttempt::AfterAncestor409;
                current_projection =
                    fetch_single_container_projection(storage, client, held, container_id, ctx)?;
            }
            Err(err) => return Err(err),
        }
    }
}

/// Rekeys a container via `POST /containers/{id}/rekey` (handling `409
/// container_descendant_rekeys_required` carried descendant rekeys and optional
/// `keyring_entries_override` lineage validation), correlating all batch acks,
/// and persisting primary + carried mutations atomically in SQLite.
///
/// # Errors
/// Returns [`SyncError`] on stale/forged override, `ContainerCarriedRekeyLimit`,
/// HTTP error, ack mismatch, or SQLite persistence failure.
#[allow(clippy::too_many_arguments)]
pub fn rekey_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    projection: &Value,
    keyring_entries_override: Option<&[ContainerKekKeyringEntryInput]>,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let accepted = ctx.accept_held(storage, client, held, Cow::Borrowed(projection))?;
    let leaf = RotationLeaf::AncestorsOnly;
    let projection = &*projection_for_rotation(
        &mut SyncLanePorts::new(storage, client, crypto, rng, held),
        accepted,
        leaf,
        ctx,
        known_keks,
    )?;
    let checkpoints = ctx.load_checkpoints(storage)?;
    let input = ctx.rotation_input(
        projection,
        keyring_entries_override,
        &checkpoints,
        known_keks,
    );
    let plan = build_container_rekey_plan(crypto, rng, &input)?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    finish_rotation_workflow(
        storage, client, crypto, rng, held, &endpoint, plan, ctx, known_keks,
    )
}

fn direct_grants(projection: &Value) -> Option<&Value> {
    projection
        .get("path")
        .and_then(Value::as_array)?
        .last()?
        .pointer("/state/directGrants")
}

/// Revokes a direct user or group grant via `POST /containers/{id}/revoke`
/// (handling carried descendant rekeys on `409`), correlating all batch acks,
/// and persisting atomically in SQLite.
///
/// The caller chooses `ctx.user_targets` and `ctx.group_policies` for the grants
/// in `projection`. If this device has moved past that copy, they may not fit the
/// current one, so the caller has to load both again.
///
/// # Errors
/// Returns [`SyncError::RecipientBehind`] if `projection` is stale, and otherwise
/// [`SyncError`] on access refusal, missing grant, HTTP error, ack mismatch, or SQLite
/// persistence failure.
#[allow(clippy::too_many_arguments)]
pub fn revoke_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    projection: &Value,
    subject_type: &str,
    subject_id: &str,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let chosen_for = projection;
    let container_id = read_projection_leaf(projection)?.container_id.to_owned();
    let outdated = || SyncError::RecipientBehind(Recipient::Folder(container_id.clone()));
    let accepted = ctx.accept_held(storage, client, held, Cow::Borrowed(projection))?;
    if matches!(accepted, Cow::Owned(_)) {
        return Err(outdated());
    }
    let except = (subject_type == "group").then_some(subject_id);
    let leaf = if StaleLevels::leaf_has_newer_group_key(
        storage,
        ContainerProjectionWire::from_wire(&accepted),
        ctx.group_policies,
        except,
    )? {
        RotationLeaf::RenewLeaf
    } else {
        RotationLeaf::ReportIfBehind
    };
    let projection = &*projection_for_rotation(
        &mut SyncLanePorts::new(storage, client, crypto, rng, held),
        accepted,
        leaf,
        ctx,
        known_keks,
    )?;
    if direct_grants(projection) != direct_grants(chosen_for) {
        return Err(outdated());
    }
    let checkpoints = ctx.load_checkpoints(storage)?;
    let input = ctx.rotation_input(projection, None, &checkpoints, known_keks);
    let plan = build_container_revoke_plan(crypto, rng, &input, subject_type, subject_id)?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/revoke", plan.head.container_id);
    finish_rotation_workflow(
        storage, client, crypto, rng, held, &endpoint, plan, ctx, known_keks,
    )
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finish_rotation_workflow<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    endpoint_path: &str,
    plan: ContainerRotationPlan,
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut ports = CarriedRekeyPorts::new(storage, client, crypto, rng, held);
    let submitted =
        submit_rotation_carrying_descendants(&mut ports, endpoint_path, &plan, ctx, known_keks)?;
    let entries: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        std::iter::once((&plan.head, &submitted.ack.primary))
            .chain(
                submitted
                    .carried_plans
                    .iter()
                    .map(|p| &p.head)
                    .zip(submitted.ack.carried_rekeys.iter()),
            )
            .collect();
    persist_acknowledged_container_mutations_atomically(storage, &entries, ctx.now_iso)?;
    for proj in std::iter::once(&plan.writer_projection)
        .chain(submitted.carried_plans.iter().map(|c| &c.writer_projection))
    {
        ctx.confirm_signed_access(storage, proj)?;
    }
    for (head, _) in &entries {
        if let Ok(served) = served_bundle_from_plan_head(head) {
            held.insert_served_bundle(served);
        }
    }
    for (ep_id, kek) in std::iter::once((&plan.container_key_epoch_id, &plan.container_kek)).chain(
        submitted
            .carried_plans
            .iter()
            .map(|c| (&c.container_key_epoch_id, &c.container_kek)),
    ) {
        let _ = known_keks.insert(ep_id.clone(), kek.clone());
    }
    Ok(RotatedContainerResult {
        ack: submitted.ack,
        container_kek: plan.container_kek,
        container_key_epoch_id: plan.container_key_epoch_id,
        writer_projection: plan.writer_projection,
    })
}
