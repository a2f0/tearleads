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
use super::super::group_owners::check_stored_group_owners;
use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::root_founders::{Founders, check_organization};
use super::super::step_projection_checkpoints::{
    accept_container_projection, advance_document_manifest_checkpoint,
    container_projection_is_current,
};
use super::super::ws_codec::percent_encode_query_value;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::{
    persist_acknowledged_container_mutations_atomically, served_bundle_from_plan_head,
};
use super::ack_verify::parse_and_verify_container_mutation_ack;
use super::ancestor_repair::{
    fetch_single_container_projection, projection_for_rotation, projection_with_current_ancestors,
};
use super::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget};
use super::carried_rekeys::submit_rotation_carrying_descendants;
use super::plan_helpers::read_projection_leaf;
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, build_container_rekey_plan,
};
use super::plan_revoke::build_container_revoke_plan;
use super::plan_share::{ContainerShareRecipient, build_container_share_plan};
use super::projection_verify::verify_document_writer_projection;
use super::stale_levels::StaleLevels;
use super::wire_types::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, ContainerMutationAck, ContainerMutationPlanHead,
    ContainerRotationAck, classify_container_mutation_http_error,
};
pub use super::workflows_create::{CreatedContainerResult, create_container};
use super::wraps::CallerUnwrapKeys;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;

/// Shared author identity, unwrap keys, verified recipient directories, and
/// timestamp passed into container mutation workflows.
pub struct ContainerMutationContext<'a> {
    /// Author signer identity and ML-DSA-87 signing keypair.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM-1024 secret keys for unwrapping container KEKs.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Verified current user encryption targets indexed by `userId`.
    pub user_targets: &'a tearleads_core::canonical::StringMap<UserEncryptionTarget>,
    /// Verified user device-chain histories indexed by `userId`, when backed by a live executor.
    pub user_chain_histories:
        Option<&'a tearleads_core::canonical::StringMap<super::super::TrustedUserChainHistory>>,
    /// Verified current group principal policies indexed by `principalId`.
    pub group_policies: &'a tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    /// Trusted ML-DSA-87 public keys indexed by `(userId, deviceId, fingerprint)`
    /// for verifying fetched and caller-supplied container/document projections.
    pub signer_public_keys: &'a super::super::WriterKeyMap,
    /// Current ISO-8601 UTC timestamp for signatures and SQLite rows.
    pub now_iso: &'a str,
}

impl ContainerMutationContext<'_> {
    pub(in crate::sync) fn rotation_input<'b>(
        &'b self,
        projection: &'b Value,
        keyring_entries_override: Option<&'b [ContainerKekKeyringEntryInput]>,
        checkpoints: &'b RecipientCheckpoints,
        known_keks: &'b tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
    ) -> ContainerRotationPlanInput<'b> {
        ContainerRotationPlanInput {
            projection,
            keyring_entries_override,
            author: self.author,
            caller_keys: self.caller_keys,
            user_targets: self.user_targets,
            group_policies: self.group_policies,
            checkpoints,
            known_keks,
            signed_at: self.now_iso,
        }
    }

    /// Loads [`RecipientCheckpoints`] and attaches `user_chain_histories` when available.
    ///
    /// # Errors
    /// Returns [`SyncError::Repo`] if the database cannot be read.
    pub fn load_checkpoints<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
    ) -> Result<RecipientCheckpoints, SyncError> {
        let checkpoints = RecipientCheckpoints::load(storage)?;
        Ok(match self.user_chain_histories {
            Some(histories) => checkpoints.with_user_histories(histories),
            None => checkpoints,
        })
    }

    /// See [`accept_container_projection`].
    pub(crate) fn accept<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: &Value,
    ) -> Result<(), SyncError> {
        accept_container_projection(
            storage,
            projection,
            self.author,
            self.signer_public_keys,
            self.group_policies,
            self.now_iso,
        )
    }

    /// [`Self::accept`] for a document and the containers it is linked to, whose
    /// keys its next key is wrapped to.
    pub(crate) fn accept_document<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        projection: &Value,
    ) -> Result<(), SyncError> {
        verify_document_writer_projection(
            projection,
            self.signer_public_keys,
            self.group_policies,
        )?;
        check_stored_group_owners(storage, projection, self.group_policies)?;
        check_organization(storage, &Founders::known_to(self.author, false), projection)?;
        advance_document_manifest_checkpoint(storage, projection, self.now_iso)
    }

    /// Accepts a projection the caller already held. If this device has moved
    /// past it since, that is not the server's doing, so this asks the server
    /// once more and accepts only that answer.
    pub(super) fn accept_held<'p, S, H, K>(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        held: &mut HeldProjectionCitations,
        projection: Cow<'p, Value>,
    ) -> Result<Cow<'p, Value>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    {
        if !container_projection_is_current(storage, &projection)? {
            let container_id = read_projection_leaf(&projection)?.container_id;
            return fetch_single_container_projection(storage, client, held, container_id, self)
                .map(Cow::Owned);
        }
        self.accept(storage, &projection)?;
        Ok(projection)
    }
}

impl fmt::Debug for ContainerMutationContext<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerMutationContext")
            .field("author", &self.author)
            .field("caller_keys", &self.caller_keys)
            .field("user_targets_count", &self.user_targets.len())
            .field("group_policies_count", &self.group_policies.len())
            .field("signer_public_keys_count", &self.signer_public_keys.len())
            .field("now_iso", &self.now_iso)
            .finish()
    }
}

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
            storage,
            client,
            crypto,
            rng,
            held,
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
            &projection,
            recipient,
            ctx.author,
            ctx.caller_keys,
            ctx.group_policies,
            &checkpoints,
            known_keks,
            ctx.now_iso,
        )?;
        match client
            .post_json(&path, Some(&plan.request), true)
            .map_err(classify_container_mutation_http_error)
        {
            Ok(resp) => {
                let ack = parse_and_verify_container_mutation_ack(&plan.head, &resp)?;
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
                        rm,
                        ctx.now_iso,
                    )?;
                }
                cache_verified_container_projection(held, &projection);
                if let Ok(served) = served_bundle_from_plan_head(&plan.head) {
                    held.insert_served_bundle(served);
                }
                return Ok(ack);
            }
            Err(SyncError::HttpStatus {
                status: 409,
                code: Some(ref code),
                ..
            }) if code == CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED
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
    let projection = &*projection_for_rotation(
        storage, client, crypto, rng, held, accepted, false, ctx, known_keks,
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
/// Returns [`SyncError`] on access refusal, missing grant, a `projection` that is
/// stale, HTTP error, ack mismatch, or SQLite persistence failure.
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
    let outdated = || {
        SyncError::protocol("the container that the remaining recipients were chosen for is stale")
    };
    let accepted = ctx.accept_held(storage, client, held, Cow::Borrowed(projection))?;
    if matches!(accepted, Cow::Owned(_)) {
        return Err(outdated());
    }
    let except_group = (subject_type == "group").then_some(subject_id);
    let renew_leaf = StaleLevels::leaf_has_newer_group_key(
        storage,
        &accepted,
        ctx.group_policies,
        except_group,
    )?;
    let projection = &*projection_for_rotation(
        storage, client, crypto, rng, held, accepted, renew_leaf, ctx, known_keks,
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
    let submitted = submit_rotation_carrying_descendants(
        storage,
        client,
        crypto,
        rng,
        held,
        endpoint_path,
        &plan,
        ctx,
        known_keks,
    )?;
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
