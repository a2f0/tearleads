//! Container HTTP mutation workflows (`create_container`, `share_container`,
//! `rekey_container`, `revoke_container`) with ack correlation and
//! savepoint-atomic SQLite persistence.

use std::collections::BTreeMap;
use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use zeroize::Zeroizing;

use super::super::crypto_kek_seal::ContainerKekKeyringEntryInput;
use super::super::document_sync_types::WriterKeyIdentity;
use super::super::document_write::DocumentCreatePlanExpectation;
use super::super::http::SyncHttpClient;
use super::super::projections_wire::HeldProjectionCitations;
use super::super::ws_codec::percent_encode_query_value;
use super::super::{SyncError, validate_path_segment};
use super::ack_persist::{
    persist_acknowledged_container_create_atomically,
    persist_acknowledged_container_mutations_atomically,
};
use super::ack_verify::{
    parse_and_verify_container_create_ack, parse_and_verify_container_mutation_ack,
};
use super::ancestor_repair::{
    fetch_single_container_projection, projection_with_current_ancestors,
};
use super::author::{ContainerMutationAuthor, GroupPrincipalPolicyRef, UserEncryptionTarget};
use super::carried_rekeys::submit_rotation_carrying_descendants;
use super::plan_create::{ChildContainerCreateInput, build_child_container_create_plan};
use super::plan_metadata_doc::build_metadata_document_create_plan;
use super::plan_rekey::{
    ContainerRotationPlan, ContainerRotationPlanInput, build_container_rekey_plan,
};
use super::plan_revoke::build_container_revoke_plan;
use super::plan_share::{ContainerShareRecipient, build_container_share_plan};
use super::projection_verify::verify_container_writer_projection;
use super::wire_types::{
    CODE_CONTAINER_ANCESTOR_REKEYS_REQUIRED, ContainerCreateWithMetadataAck, ContainerMutationAck,
    ContainerMutationPlanHead, ContainerRotationAck, classify_container_mutation_http_error,
};
use super::wraps::CallerUnwrapKeys;

/// Shared author identity, unwrap keys, verified recipient directories, and
/// timestamp passed into container mutation workflows.
pub struct ContainerMutationContext<'a> {
    /// Author signer identity and ML-DSA-87 signing keypair.
    pub author: &'a ContainerMutationAuthor,
    /// Caller ML-KEM-1024 secret keys for unwrapping container KEKs.
    pub caller_keys: &'a CallerUnwrapKeys,
    /// Verified current user encryption targets indexed by `userId`.
    pub user_targets: &'a BTreeMap<String, UserEncryptionTarget>,
    /// Verified current group principal policies indexed by `principalId`.
    pub group_policies: &'a BTreeMap<String, GroupPrincipalPolicyRef>,
    /// Trusted ML-DSA-87 public keys indexed by `(userId, deviceId, fingerprint)`
    /// for verifying fetched and caller-supplied container/document projections.
    pub signer_public_keys: &'a BTreeMap<WriterKeyIdentity, Vec<u8>>,
    /// Current ISO-8601 UTC timestamp for signatures and SQLite rows.
    pub now_iso: &'a str,
}

impl ContainerMutationContext<'_> {
    pub(super) fn rotation_input<'b>(
        &'b self,
        projection: &'b Value,
        keyring_entries_override: Option<&'b [ContainerKekKeyringEntryInput]>,
        known_keks: &'b BTreeMap<String, Zeroizing<[u8; 32]>>,
    ) -> ContainerRotationPlanInput<'b> {
        ContainerRotationPlanInput {
            projection,
            keyring_entries_override,
            author: self.author,
            caller_keys: self.caller_keys,
            user_targets: self.user_targets,
            group_policies: self.group_policies,
            known_keks,
            signed_at: self.now_iso,
        }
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

/// Output of [`create_container`].
pub struct CreatedContainerResult {
    /// Verified server acknowledgement for both container and metadata document.
    pub ack: ContainerCreateWithMetadataAck,
    /// Newly minted 32-byte container KEK (zeroized on drop).
    pub container_kek: Zeroizing<[u8; 32]>,
    /// Newly minted 32-byte metadata document DEK (zeroized on drop).
    pub metadata_document_dek: Zeroizing<[u8; 32]>,
    /// Committed v2 `containerKeyEpochId`.
    pub container_key_epoch_id: String,
    /// Speculative writer projection for the created container.
    pub writer_projection: Value,
}

impl fmt::Debug for CreatedContainerResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedContainerResult")
            .field("container_id", &self.ack.container.container_id)
            .field("metadata_document_id", &self.ack.metadata_document.id)
            .field("container_key_epoch_id", &self.container_key_epoch_id)
            .field("container_kek", &"[REDACTED]")
            .field("metadata_document_dek", &"[REDACTED]")
            .finish_non_exhaustive()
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

/// Creates a child container and its paired metadata document via
/// `POST /containers/with-metadata-document`, repairing any stale parent KEK
/// chain first, correlating both acknowledgements, and persisting checkpoints,
/// verified bundles, and container row transactionally in SQLite.
///
/// # Errors
/// Returns [`SyncError`] on ancestor repair refusal, HTTP error, ack mismatch,
/// or SQLite persistence failure.
#[allow(clippy::too_many_arguments)]
pub fn create_container<S, H, K, C, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    parent_projection: Value,
    container_id: Option<&str>,
    metadata_document_id: Option<&str>,
    system_slot: Option<&str>,
    initial_group_grants: &[(&GroupPrincipalPolicyRef, &str)],
    ctx: &ContainerMutationContext<'_>,
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<CreatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let parent_id = parent_projection
        .get("containerId")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::Protocol("parent projection missing containerId".to_owned()))?
        .to_owned();
    let current_parent = projection_with_current_ancestors(
        storage,
        client,
        crypto,
        rng,
        held,
        &parent_id,
        parent_projection,
        ctx,
        known_keks,
    )?;
    let ctr_plan = build_child_container_create_plan(
        crypto,
        rng,
        &ChildContainerCreateInput {
            container_id,
            metadata_document_id,
            system_slot,
            parent_projection: &current_parent,
            initial_group_grants,
            author: ctx.author,
            caller_keys: ctx.caller_keys,
            group_policies: ctx.group_policies,
            known_keks,
            signed_at: ctx.now_iso,
        },
    )?;
    let meta_plan = build_metadata_document_create_plan(rng, &ctr_plan, ctx.author, ctx.now_iso)?;
    let mut payload = json!({
        "container": ctr_plan.request,
        "metadataDocument": meta_plan.request,
    });
    if let (Some(slot), Some(obj)) = (system_slot, payload.as_object_mut()) {
        obj.insert("systemSlot".to_owned(), Value::String(slot.to_owned()));
    }
    let resp = client
        .post_json("/containers/with-metadata-document", Some(&payload), true)
        .map_err(classify_container_mutation_http_error)?;
    let ack = parse_and_verify_container_create_ack(
        &ctr_plan.head,
        &DocumentCreatePlanExpectation {
            expected_document_id: &meta_plan.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &meta_plan.bundle_digest,
            expected_event_hash: &meta_plan.event_hash,
            expected_manifest_hash: &meta_plan.manifest_hash,
            expected_target_hash: &meta_plan.target_hash,
            expected_seed_update_id: None,
        },
        &resp,
    )?;
    persist_acknowledged_container_create_atomically(
        storage,
        &ctr_plan.head,
        &meta_plan.manifest_bundle,
        &ack,
        ctx.now_iso,
    )?;
    let _ = known_keks.insert(
        ctr_plan.container_key_epoch_id.clone(),
        ctr_plan.container_kek.clone(),
    );
    Ok(CreatedContainerResult {
        ack,
        container_kek: ctr_plan.container_kek,
        metadata_document_dek: meta_plan.document_dek,
        container_key_epoch_id: ctr_plan.container_key_epoch_id,
        writer_projection: ctr_plan.writer_projection,
    })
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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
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
        let leaf_cid = super::plan_helpers::read_projection_leaf(&projection)?.container_id;
        if leaf_cid != container_id {
            return Err(SyncError::Protocol(format!(
                "share_container target {container_id} disagrees with projection leaf {leaf_cid}"
            )));
        }
        let plan = build_container_share_plan(
            crypto,
            rng,
            &projection,
            recipient,
            ctx.author,
            ctx.caller_keys,
            ctx.group_policies,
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
                current_projection = fetch_single_container_projection(
                    client,
                    held,
                    container_id,
                    ctx.signer_public_keys,
                    ctx.group_policies,
                )?;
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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_container_writer_projection(
        projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let input = ctx.rotation_input(projection, keyring_entries_override, known_keks);
    let plan = build_container_rekey_plan(crypto, rng, &input)?;
    validate_path_segment(&plan.head.container_id, "containerId")?;
    let endpoint = format!("/containers/{}/rekey", plan.head.container_id);
    finish_rotation_workflow(
        storage, client, crypto, rng, held, &endpoint, plan, ctx, known_keks,
    )
}

/// Revokes a direct user or group grant via `POST /containers/{id}/revoke`
/// (handling carried descendant rekeys on `409`), correlating all batch acks,
/// and persisting atomically in SQLite.
///
/// # Errors
/// Returns [`SyncError`] on access refusal, missing grant, HTTP error, ack mismatch,
/// or SQLite persistence failure.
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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    verify_container_writer_projection(
        projection,
        &[],
        ctx.signer_public_keys,
        ctx.group_policies,
    )?;
    let input = ctx.rotation_input(projection, None, known_keks);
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
    known_keks: &mut BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<RotatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let submitted = submit_rotation_carrying_descendants(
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
