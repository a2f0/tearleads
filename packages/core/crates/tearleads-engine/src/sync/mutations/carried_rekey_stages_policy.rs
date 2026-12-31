//! Shared staged carried-rekey driver and mutation partitioning helpers for
//! `principal_policy` commits (`personal_org_rotation_staged` and
//! `commands_remote_org_remat_staged`).

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::canonical::StringSet;

use super::super::SyncError;
use super::super::http::SyncHttpClient;
pub(crate) use super::carried_rekey_parse::carried_rekey_stage_stale_error;
pub use super::carried_rekey_parse::{
    StageStaleCitations, any_stale_manifest_head_changed,
    carried_rekey_stage_stale_error_with_citations, extract_stage_stale_citations,
    require_stale_manifest_head_changed,
};
use super::carried_rekey_stages::{
    CarriedRekeyStageConflict, CarriedRekeyStageTarget, MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS,
    abandon_carried_rekey_stage_best_effort, open_carried_rekey_stage, should_skip_stage_abandon,
    upload_carried_rekey_stage_chunks,
};
pub use super::carried_rekey_stages_wire::should_stage_policy_mutations;
use super::verified_projection::VerifiedWriterProjection;
use super::wire_types::ContainerMutationPlanHead;

/// One locally planned container mutation paired with its signed request JSON
/// so mutation heads and requests cannot drift out of sync.
#[derive(Debug, Clone)]
pub struct PlannedContainerMutation {
    /// Locally signed mutation head metadata.
    pub head: ContainerMutationPlanHead,
    /// Locally authored wire request JSON (`rekey`, `revoke`, or `share`).
    pub request: Value,
}

impl PlannedContainerMutation {
    /// Pairs a planned container mutation head with its signed request JSON.
    #[must_use]
    pub const fn new(head: ContainerMutationPlanHead, request: Value) -> Self {
        Self { head, request }
    }

    /// Clones the ordered [`ContainerMutationPlanHead`] list from `mutations`.
    #[must_use]
    pub fn heads_of(mutations: &[Self]) -> Vec<ContainerMutationPlanHead> {
        let mut out = Vec::with_capacity(mutations.len());
        for m in mutations {
            out.push(m.head.clone());
        }
        out
    }

    /// Clones the ordered wire request JSON list from `mutations`.
    #[must_use]
    pub fn requests_of(mutations: &[Self]) -> Vec<Value> {
        let mut out = Vec::with_capacity(mutations.len());
        for m in mutations {
            out.push(m.request.clone());
        }
        out
    }

    /// Splits owned `mutations` into parallel `(heads, requests)` vectors without cloning.
    #[must_use]
    pub fn split_into(mutations: Vec<Self>) -> (Vec<ContainerMutationPlanHead>, Vec<Value>) {
        let mut heads = Vec::with_capacity(mutations.len());
        let mut requests = Vec::with_capacity(mutations.len());
        for m in mutations {
            heads.push(m.head);
            requests.push(m.request);
        }
        (heads, requests)
    }
}

/// Fails with a retryable `409 carried_rekey_stage_stale` carrying cited group
/// policy heads and recipient user IDs if none of `stale_ids` in `mutations`
/// moved its own manifest head in `refreshed_projections`.
///
/// # Errors
/// Returns a retryable `409 carried_rekey_stage_stale` [`SyncError::HttpStatus`]
/// with citations when every stale container's manifest head is unchanged.
pub fn require_stale_policy_mutations_changed(
    stale_ids: &[String],
    mutations: &[PlannedContainerMutation],
    refreshed_projections: &BTreeMap<String, VerifiedWriterProjection>,
) -> Result<(), SyncError> {
    require_stale_manifest_head_changed(
        stale_ids,
        |cid| {
            mutations
                .iter()
                .find(|m| m.head.container_id == cid)
                .map(|m| &m.request)
        },
        |cid| {
            refreshed_projections
                .get(cid)
                .map(VerifiedWriterProjection::as_value)
        },
    )
}

/// Partitions planned policy container mutations into inline direct mutations
/// and staged carried `(container_id, request)` entries while preserving order.
#[must_use]
pub fn partition_carried_mutations(
    mutations: &[PlannedContainerMutation],
    carried_ids: &StringSet,
) -> (Vec<Value>, Vec<(String, Value)>) {
    let mut inline_requests = Vec::new();
    let mut carried_entries = Vec::new();
    for mutation in mutations {
        if carried_ids.contains(&mutation.head.container_id) {
            carried_entries.push((mutation.head.container_id.clone(), mutation.request.clone()));
        } else {
            inline_requests.push(mutation.request.clone());
        }
    }
    (inline_requests, carried_entries)
}

/// Expands `stale_ids` across `authored_path_ids` (each entry being the ordered
/// root-to-leaf container ID path of an authored projection) to every staged
/// carried descendant that sits below a stale ancestor.
///
/// Returns `Ok(None)` if an inline direct mutation sits below a stale staged
/// ancestor (requiring the caller to refresh and rebuild cleanly).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server named a stale `containerId`
/// outside `carried_ids` or an empty `stale_ids` list.
pub fn expand_policy_staged_resign_targets(
    mutations: &[PlannedContainerMutation],
    authored_path_ids: &[Vec<String>],
    carried_ids: &StringSet,
    stale_ids: &[String],
) -> Result<Option<Vec<String>>, SyncError> {
    if stale_ids.is_empty() {
        return Err(SyncError::protocol(
            "carried-rekey stage reported empty staleContainerIds",
        ));
    }
    let mut resign_set = StringSet::new();
    for cid in stale_ids {
        if !carried_ids.contains(cid) {
            return Err(SyncError::Protocol(format!(
                "carried-rekey stage reported unexpected stale containerId {cid}"
            )));
        }
        let _ = resign_set.insert(cid.clone());
    }
    loop {
        let mut changed = false;
        for mutation in mutations {
            let cid = &mutation.head.container_id;
            if resign_set.contains(cid) {
                continue;
            }
            let cascades = authored_path_ids
                .iter()
                .rev()
                .find_map(|ids| {
                    (ids.last() == Some(cid))
                        .then(|| ids.iter().any(|anc| resign_set.contains(anc)))
                })
                .unwrap_or(false);
            if !cascades {
                continue;
            }
            if !carried_ids.contains(cid) {
                return Ok(None);
            }
            let _ = resign_set.insert(cid.clone());
            changed = true;
        }
        if !changed {
            break;
        }
    }

    let to_resign = mutations
        .iter()
        .filter(|m| resign_set.contains(&m.head.container_id))
        .map(|m| m.head.container_id.clone())
        .collect();
    Ok(Some(to_resign))
}

/// Collects the staged carried `(container_id, request)` entries requested by
/// an `incomplete` `409` response, returning `None` if any ID is not in
/// `carried_ids` or missing from `mutations`.
#[must_use]
pub fn collect_missing_carried_entries(
    mutations: &[PlannedContainerMutation],
    carried_ids: &StringSet,
    missing_ids: &[String],
) -> Option<Vec<(String, Value)>> {
    if missing_ids.is_empty() {
        return None;
    }
    let missing_set: StringSet = missing_ids.iter().cloned().collect();
    if missing_set.iter().any(|cid| !carried_ids.contains(cid)) {
        return None;
    }
    let entries: Vec<(String, Value)> = mutations
        .iter()
        .filter(|m| missing_set.contains(&m.head.container_id))
        .map(|m| (m.head.container_id.clone(), m.request.clone()))
        .collect();
    (entries.len() == missing_set.len()).then_some(entries)
}

/// Outcome returned by [`PolicyStageDriver::submit`].
#[derive(Debug)]
pub enum StagedPolicySubmitOutcome<T> {
    /// Server committed the policy mutation (and consumed the stage).
    Committed(T),
    /// Network or ambiguous failure: keep stage alive for journal replay.
    OutcomeUnknown(T),
    /// Definite server refusal before commit, with any parsed stage conflict.
    InitialRefusal {
        /// Original caller outcome value to return if unrecoverable.
        outcome: T,
        /// Parsed carried-rekey stage conflict (`stale` / `incomplete` / ...), if any.
        conflict: Option<CarriedRekeyStageConflict>,
        /// True when sending a best-effort `DELETE` abandon would fail against
        /// an unusable session/account/storage (e.g. 401, 2FA, deleted account).
        skip_abandon: bool,
    },
}

/// Host callbacks driving a staged `principal_policy` commit lifecycle.
pub trait PolicyStageDriver<'c> {
    /// Underlying HTTP port.
    type Http: HttpPort + ?Sized + 'c;
    /// Underlying clock port.
    type Clock: ClockPort + ?Sized + 'c;
    /// Caller outcome type (typically `JournalSubmitOutcome`).
    type Outcome;

    /// Returns a mutable reference to the authenticated sync HTTP client.
    fn sync_client_mut(&mut self) -> &mut SyncHttpClient<'c, Self::Http, Self::Clock>;

    /// Re-fetches and re-signs `stale_ids` plus cascading staged descendants,
    /// returning `Ok(None)` if an inline mutation was invalidated.
    ///
    /// # Errors
    /// Returns [`SyncError`] on fetch, verification, or signing failure.
    fn resign_stale(
        &mut self,
        stale_ids: &[String],
    ) -> Result<Option<Vec<(String, Value)>>, SyncError>;

    /// Looks up already-planned staged entries for `missing_ids`.
    fn collect_missing(&self, missing_ids: &[String]) -> Option<Vec<(String, Value)>>;

    /// Submits the committing `principal_policy` mutation referencing `stage_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on local authoring or pre-submit failure.
    fn submit(
        &mut self,
        stage_id: &str,
    ) -> Result<StagedPolicySubmitOutcome<Self::Outcome>, SyncError>;
}

enum StageLoopEnd<T> {
    KeepStage(T),
    AbandonStage { outcome: T, skip_abandon: bool },
}

fn drive_staged_policy_loop<'c, H, K, O>(
    driver: &mut dyn PolicyStageDriver<'c, Http = H, Clock = K, Outcome = O>,
    stage_id: &str,
    carried_entries: &[(String, Value)],
) -> Result<StageLoopEnd<O>, SyncError>
where
    H: HttpPort + ?Sized + 'c,
    K: ClockPort + ?Sized + 'c,
{
    let initial_status =
        upload_carried_rekey_stage_chunks(driver.sync_client_mut(), stage_id, carried_entries)?;
    let mut pending_stale = initial_status.stale_container_ids;

    for round in 0..=MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS {
        if !pending_stale.is_empty() {
            if round == MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS {
                return Err(carried_rekey_stage_stale_error(
                    "carried-rekey stage remained stale after max re-sign rounds",
                    &pending_stale,
                ));
            }
            let Some(to_upload) = driver.resign_stale(&pending_stale)? else {
                return Err(carried_rekey_stage_stale_error(
                    "stale staged ancestor invalidated inline principal policy mutation",
                    &pending_stale,
                ));
            };
            let status =
                upload_carried_rekey_stage_chunks(driver.sync_client_mut(), stage_id, &to_upload)?;
            pending_stale = status.stale_container_ids;
            continue;
        }

        match driver.submit(stage_id)? {
            StagedPolicySubmitOutcome::Committed(outcome)
            | StagedPolicySubmitOutcome::OutcomeUnknown(outcome) => {
                return Ok(StageLoopEnd::KeepStage(outcome));
            }
            StagedPolicySubmitOutcome::InitialRefusal {
                outcome,
                conflict,
                skip_abandon,
            } if round < MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS => {
                if let Some(conflict) = conflict {
                    match conflict {
                        CarriedRekeyStageConflict::Stale {
                            stale_container_ids,
                        } => {
                            pending_stale = stale_container_ids;
                            continue;
                        }
                        CarriedRekeyStageConflict::Incomplete {
                            missing_container_ids,
                        } => {
                            if let Some(missing_entries) =
                                driver.collect_missing(&missing_container_ids)
                            {
                                let status = upload_carried_rekey_stage_chunks(
                                    driver.sync_client_mut(),
                                    stage_id,
                                    &missing_entries,
                                )?;
                                pending_stale = status.stale_container_ids;
                                continue;
                            }
                        }
                        CarriedRekeyStageConflict::Expired
                        | CarriedRekeyStageConflict::LimitReached
                        | CarriedRekeyStageConflict::NotFound
                        | CarriedRekeyStageConflict::TargetMismatch => {}
                    }
                }
                return Ok(StageLoopEnd::AbandonStage {
                    outcome,
                    skip_abandon,
                });
            }
            StagedPolicySubmitOutcome::InitialRefusal {
                outcome,
                skip_abandon,
                ..
            } => {
                return Ok(StageLoopEnd::AbandonStage {
                    outcome,
                    skip_abandon,
                });
            }
        }
    }
    Err(carried_rekey_stage_stale_error(
        "staged principal policy commit exhausted retry rounds",
        &pending_stale,
    ))
}

fn run_staged_policy_commit_dyn<'c, H, K, O>(
    driver: &mut dyn PolicyStageDriver<'c, Http = H, Clock = K, Outcome = O>,
    organization_id: &str,
    group_id: &str,
    carried_entries: &[(String, Value)],
) -> Result<O, SyncError>
where
    H: HttpPort + ?Sized + 'c,
    K: ClockPort + ?Sized + 'c,
{
    let expected_ids: Vec<String> = carried_entries.iter().map(|(id, _)| id.clone()).collect();
    let opened = open_carried_rekey_stage(
        driver.sync_client_mut(),
        organization_id,
        CarriedRekeyStageTarget::PrincipalPolicy {
            target_principal_id: group_id,
        },
        &expected_ids,
    )?;
    let stage_id = opened.stage_id;

    match drive_staged_policy_loop(driver, &stage_id, carried_entries) {
        Ok(StageLoopEnd::KeepStage(outcome)) => Ok(outcome),
        Ok(StageLoopEnd::AbandonStage {
            outcome,
            skip_abandon,
        }) => {
            if !skip_abandon {
                abandon_carried_rekey_stage_best_effort(driver.sync_client_mut(), &stage_id)?;
            }
            Ok(outcome)
        }
        Err(err) => {
            if !should_skip_stage_abandon(&err) {
                abandon_carried_rekey_stage_best_effort(driver.sync_client_mut(), &stage_id)?;
            }
            Err(err)
        }
    }
}

/// Executes the full `principal_policy` carried-rekey stage lifecycle:
/// open -> chunked upload -> promote with bounded `stale` / `incomplete`
/// recovery -> best-effort `DELETE` abandon on every definite refusal or error
/// (never on `Committed` or `OutcomeUnknown`).
///
/// # Errors
/// Returns [`SyncError`] if opening, uploading, re-signing, or submitting fails.
pub fn run_staged_policy_commit<'c, D: PolicyStageDriver<'c>>(
    driver: &mut D,
    organization_id: &str,
    group_id: &str,
    carried_entries: &[(String, Value)],
) -> Result<D::Outcome, SyncError> {
    run_staged_policy_commit_dyn(driver, organization_id, group_id, carried_entries)
}
