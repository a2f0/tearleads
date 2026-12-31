//! `container.create` local-intent replay with `#3950` verified self-authored
//! conflict adoption, `#3946` system-slot hold, and permanent 4xx parking.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, get_container_tombstone,
};
use tearleads_client::repos::intent_ops::{
    SettleContainerCreateInput, record_local_intent_hold_cas, settle_container_create_intent_cas,
    settle_quarantined_container_create_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
};

use super::super::SyncError;
use super::super::executor::DefaultSyncLaneExecutor;
use super::super::http::SyncHttpClient;
use super::super::step_projection_checkpoints::container_projection_is_current;
#[cfg(test)]
use super::create_adoption_verify::verify_adoptable_self_authored_create;
use super::create_adoption_verify::{park_create_intent_cas, try_adopt_existing_container_create};
use super::wire_types::{
    CODE_CONTAINER_MANIFEST_ALREADY_EXISTS, CODE_CONTAINER_PATH_TOO_DEEP, is_outdated_state_error,
    park_or_propagate_intent_http_error,
};
use super::workflows::{CreatedContainerResult, create_container};
use crate::sync::crawl::places::places_parse::parse_signed_child_projection_places;
use crate::sync::crawl::refuted_roles::fetch_and_verify_destination;
use crate::sync::crawl::signed_places::would_wait_for_signed_child_place;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_recipient_refresh::MutationPorts;

const CODE_CONTAINER_ALREADY_EXISTS: &str = "container_already_exists";
const CODE_SYSTEM_SLOT_EXISTS: &str = "container_system_slot_exists";
const CODE_SYSTEM_SLOT_TAKEN: &str = "system_slot_exists";

/// Outcome of replaying one `container.create` local intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerCreateReplayOutcome {
    /// Intent accepted or self-authored create adopted; returns metadata doc id to sync.
    Settled {
        /// Container id.
        container_id: String,
        /// Remote metadata document id to enqueue for `container-metadata` sync.
        metadata_document_id: String,
    },
    /// Parent is still local-only or intent is held; wait without error.
    Deferred,
    /// Server reported the requested system slot is already taken; parent lane should crawl.
    SlotTaken {
        /// Parent container id whose child listing should reconcile.
        parent_container_id: String,
    },
    /// Conflicted create returned `404 container_not_found` during adoption;
    /// intent is parked as unavailable and parent-lane discovery should crawl
    /// target, source, and cached synced org parents to observe a tombstone or
    /// live re-hydration.
    ParentCrawlNeeded {
        /// Parent container ids whose child listings should crawl.
        parent_container_ids: Vec<String>,
    },
    /// Recoverable read/policy refusal during adoption (e.g. 403/2FA, uncoded
    /// 404, 409 projection error); diagnostic refusal code is recorded while
    /// keeping `sync_status = Pending`, and the lane backs off cleanly.
    RetryWithBackoff,
    /// Permanent 4xx / foreign-create refusal parked in `local_intents`.
    Parked,
}

enum CreateReplayPrep {
    Outcome(ContainerCreateReplayOutcome),
    AdoptHydrated {
        container: Box<ContainerRecord>,
    },
    Ready {
        container: Box<ContainerRecord>,
        parent_org_id: String,
    },
}

fn prepare_create_replay<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    adopt_hydrated: bool,
    now_iso: &str,
) -> Result<CreateReplayPrep, SyncError> {
    let Some(container) = get_container(storage, &intent.subject_id)? else {
        let active_access_revoked = get_container_tombstone(storage, &intent.subject_id)?
            .is_some_and(|t| !t.cleared && t.reason == TombstoneReason::AccessRevoked);
        if !active_access_revoked {
            let retain_birth_seed =
                intent.failure_code.as_deref() == Some("foreign_container_create");
            if !settle_quarantined_container_create_cas(
                storage,
                intent,
                None,
                retain_birth_seed,
                now_iso,
            )? {
                return Ok(CreateReplayPrep::Outcome(park_missing_parent_create(
                    storage, intent, now_iso,
                )?));
            }
        }
        return Ok(CreateReplayPrep::Outcome(
            ContainerCreateReplayOutcome::Deferred,
        ));
    };
    if adopt_hydrated {
        return Ok(CreateReplayPrep::AdoptHydrated {
            container: Box::new(container),
        });
    }
    let Some(parent) = get_container(storage, &intent.target_container_id)? else {
        return Ok(CreateReplayPrep::Outcome(park_missing_parent_create(
            storage, intent, now_iso,
        )?));
    };
    if parent.server_created_at.is_none() {
        return Ok(CreateReplayPrep::Outcome(
            ContainerCreateReplayOutcome::Deferred,
        ));
    }
    Ok(CreateReplayPrep::Ready {
        container: Box::new(container),
        parent_org_id: parent.organization_id,
    })
}

fn fetch_or_prime_parent_projection<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    target_container_id: &str,
    allow_cached: bool,
    child_id: Option<&str>,
    now_iso: &str,
) -> Result<(Value, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if allow_cached
        && let Some(cached) = ports
            .exec
            .cached_container_projection(ports.storage, target_container_id)?
    {
        let cached = cached.clone();
        if let Some(cid) = child_id {
            let places = parse_signed_child_projection_places(&cached, cid)?;
            if would_wait_for_signed_child_place(ports.exec, ports.storage, &places)? {
                ports
                    .exec
                    .remove_verified_container_projection(target_container_id);
            } else {
                return Ok((cached, true));
            }
        } else {
            return Ok((cached, true));
        }
    }
    let proj = fetch_and_verify_destination(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        target_container_id,
        now_iso,
    )?;
    Ok((proj, false))
}

fn submit_container_create<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    parent_org_id: &str,
    container: &ContainerRecord,
    parent_proj: &Value,
    now_iso: &str,
) -> Result<CreatedContainerResult, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let author = ports.exec.author_for_organization(parent_org_id);
    ports.retry_with_current_in(Some(parent_org_id), now_iso, |ports| {
        // The attempt before may have shown that the parent has changed.
        let parent_ref = crate::sync::ServedProjectionRef::from_wire(parent_proj);
        let parent_proj = if container_projection_is_current(ports.storage, parent_ref)? {
            parent_proj.clone()
        } else {
            let id = req_field(parent_proj, "containerId", "parent projection")?;
            fetch_or_prime_parent_projection(ports, id, false, None, now_iso)?.0
        };
        let parent_proj = ports.folder_for_child_place(&container.id, parent_proj, now_iso)?;
        ports
            .exec
            .with_org_mutation_context(&author, now_iso, |ctx, known_keks| {
                create_container(
                    ports.storage,
                    ports.client,
                    ports.crypto,
                    ports.rng,
                    ports.held,
                    parent_proj,
                    Some(&container.id),
                    None,
                    container.system_slot.as_deref(),
                    &[],
                    ctx,
                    known_keks,
                )
            })
    })
}

fn settle_created_container<S: StoragePort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    container_id: String,
    intent: &LocalIntentRecord,
    created: CreatedContainerResult,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    exec.insert_verified_container_projection(container_id.clone(), created.writer_projection);
    let settled = settle_container_create_intent_cas(
        storage,
        &SettleContainerCreateInput {
            container_id: &container_id,
            expected_id: &intent.id,
            expected_updated_at: &intent.updated_at,
            remote_container_id: &created.ack.container.container_id,
            remote_metadata_document_id: &created.ack.metadata_document.id,
            remote_metadata_access_state_hash: &created.ack.metadata_document.manifest_hash,
            server_timestamp: &created.ack.container.created_at,
            now_iso,
            adoption_placement: None,
        },
    )?;
    if settled {
        Ok(ContainerCreateReplayOutcome::Settled {
            container_id,
            metadata_document_id: created.ack.metadata_document.id,
        })
    } else {
        Ok(ContainerCreateReplayOutcome::Deferred)
    }
}

/// Replays one pending `container.create` local intent against the API.
///
/// `adopt_hydrated` must be captured once before starting a tape-replayed pass
/// (`container.server_created_at.is_some()` at lane start) so concurrent
/// parent-lane hydration mid-pass never flips the tape's initial HTTP branch.
///
/// # Errors
/// Returns [`SyncError`] only on transient network/5xx/storage failures.
#[allow(clippy::too_many_arguments)]
pub fn replay_container_create_intent<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    intent: &LocalIntentRecord,
    adopt_hydrated: bool,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (container, parent_org_id) =
        match prepare_create_replay(storage, intent, adopt_hydrated, now_iso)? {
            CreateReplayPrep::Outcome(outcome) => return Ok(outcome),
            CreateReplayPrep::AdoptHydrated { container } => {
                return try_adopt_existing_container_create(
                    exec, storage, client, rng, held, &container, intent, now_iso,
                );
            }
            CreateReplayPrep::Ready {
                container,
                parent_org_id,
            } => (*container, parent_org_id),
        };
    let mut ports = MutationPorts {
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
    };
    let (parent_proj, used_primed_parent) = match fetch_or_prime_parent_projection(
        &mut ports,
        &intent.target_container_id,
        true,
        Some(&container.id),
        now_iso,
    ) {
        Ok(pair) => pair,
        Err(err) => return park_or_propagate_create_error(ports.storage, intent, err, now_iso),
    };
    let mut create_res = submit_container_create(
        &mut ports,
        &parent_org_id,
        &container,
        &parent_proj,
        now_iso,
    );
    // Without a copy of its own, a lane has just read the parent, and only a change
    // since then is a reason to read it again.
    let read_again = matches!(
        &create_res,
        Err(err) if err.is_http_status(409) && (used_primed_parent || is_outdated_state_error(err))
    );
    if read_again {
        ports
            .exec
            .remove_verified_container_projection(&intent.target_container_id);
        let (fresh_parent, _) = match fetch_or_prime_parent_projection(
            &mut ports,
            &intent.target_container_id,
            false,
            None,
            now_iso,
        ) {
            Ok(pair) => pair,
            Err(err) => return park_or_propagate_create_error(ports.storage, intent, err, now_iso),
        };
        create_res = submit_container_create(
            &mut ports,
            &parent_org_id,
            &container,
            &fresh_parent,
            now_iso,
        );
    }
    match create_res {
        Ok(created) => settle_created_container(
            ports.exec,
            ports.storage,
            container.id,
            intent,
            created,
            now_iso,
        ),
        Err(err) => handle_create_replay_error(
            ports.exec,
            ports.storage,
            ports.client,
            ports.rng,
            ports.held,
            &container,
            intent,
            err,
            now_iso,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_create_replay_error<S, H, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    container: &ContainerRecord,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    match err {
        SyncError::HttpStatus(ref http)
            if http.status == 409
                && (http
                    .body
                    .as_ref()
                    .and_then(|b| b.get("systemSlotTaken"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    || matches!(
                        http.code.as_deref(),
                        Some(CODE_SYSTEM_SLOT_EXISTS | CODE_SYSTEM_SLOT_TAKEN)
                    )) =>
        {
            let _ = record_local_intent_hold_cas(
                storage,
                LocalIntentLane::ContainerCreate,
                &intent.subject_id,
                &intent.id,
                &intent.updated_at,
                &LocalIntentHold::Held {
                    kind: "slot_taken".to_owned(),
                    since: now_iso.to_owned(),
                },
                now_iso,
            )?;
            Ok(ContainerCreateReplayOutcome::SlotTaken {
                parent_container_id: intent.target_container_id.clone(),
            })
        }
        SyncError::ContainerPathTooDeep => park_path_too_deep_create(storage, intent, now_iso),
        SyncError::HttpStatus(ref http)
            if http.status == 409 && http.code.as_deref() == Some(CODE_CONTAINER_PATH_TOO_DEEP) =>
        {
            park_path_too_deep_create(storage, intent, now_iso)
        }
        SyncError::HttpStatus(ref http)
            if http.status == 409
                && matches!(
                    http.code.as_deref(),
                    Some(CODE_CONTAINER_MANIFEST_ALREADY_EXISTS | CODE_CONTAINER_ALREADY_EXISTS)
                ) =>
        {
            try_adopt_existing_container_create(
                exec, storage, client, rng, held, container, intent, now_iso,
            )
        }
        SyncError::HeldByPlace => Ok(ContainerCreateReplayOutcome::Parked),
        other => park_or_propagate_create_error(storage, intent, other, now_iso),
    }
}

pub(super) fn park_missing_parent_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Unavailable,
        "missing_local_container",
        "Parent container is missing locally",
        None,
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

fn park_path_too_deep_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let depth_hold = LocalIntentHold::Held {
        kind: "path_too_deep".to_owned(),
        since: now_iso.to_owned(),
    };
    park_create_intent_cas(
        storage,
        intent,
        LocalIntentSyncStatus::Blocked,
        "path_too_deep",
        "Folder depth exceeds maximum server path length",
        Some(&depth_hold),
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

fn park_or_propagate_create_error<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
    err: SyncError,
    now_iso: &str,
) -> Result<ContainerCreateReplayOutcome, SyncError> {
    let _ = park_or_propagate_intent_http_error(
        storage,
        LocalIntentLane::ContainerCreate,
        intent,
        err,
        "write_access_denied",
        now_iso,
    )?;
    Ok(ContainerCreateReplayOutcome::Parked)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
#[path = "create_adoption_tests.rs"]
pub(crate) mod tests;
