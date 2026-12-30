//! Shared staged carried-rekey driver and mutation partitioning helpers for
//! `principal_policy` commits (`personal_org_rotation_staged` and
//! `commands_remote_org_remat_staged`).

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::canonical::StringSet;

use super::super::SyncError;
use super::super::error::HttpStatusError;
use super::super::http::SyncHttpClient;
use super::carried_rekey_stages::{
    CARRIED_REKEY_STAGE_INLINE_MAX_BYTES, CarriedRekeyStageConflict, CarriedRekeyStageTarget,
    MAX_STAGED_CARRIED_REKEY_RESIGN_ROUNDS, abandon_carried_rekey_stage_best_effort,
    open_carried_rekey_stage, should_skip_stage_abandon, should_stage_carried_rekeys_with_limits,
    upload_carried_rekey_stage_chunks,
};
use super::carried_rekeys::path_container_ids;
use super::wire_types::{
    CODE_CARRIED_REKEY_STAGE_STALE, ContainerMutationPlanHead, MAX_ROTATION_CONTAINER_REKEYS,
};

/// Returns `true` when a `principal_policy` commit should offload its carried
/// descendant rekeys into a carried-rekey stage: at least one carried entry
/// exists AND either the carried count exceeds [`MAX_ROTATION_CONTAINER_REKEYS`]
/// (256) or the combined inline `containerMutations` payload exceeds
/// [`CARRIED_REKEY_STAGE_INLINE_MAX_BYTES`] (16 MiB).
#[must_use]
pub fn should_stage_policy_mutations(
    all_requests: &[Value],
    carried_entries: &[(String, Value)],
) -> bool {
    if carried_entries.is_empty() {
        return false;
    }
    if carried_entries.len() > MAX_ROTATION_CONTAINER_REKEYS {
        return true;
    }
    should_stage_carried_rekeys_with_limits(
        all_requests,
        usize::MAX,
        CARRIED_REKEY_STAGE_INLINE_MAX_BYTES,
    )
}

/// Partitions planned policy container mutations into inline direct mutations
/// and staged carried `(container_id, request)` entries while preserving order.
#[must_use]
pub fn partition_carried_mutations(
    heads: &[ContainerMutationPlanHead],
    requests: &[Value],
    carried_ids: &StringSet,
) -> (Vec<Value>, Vec<(String, Value)>) {
    let mut inline_requests = Vec::new();
    let mut carried_entries = Vec::new();
    for (head, request) in heads.iter().zip(requests.iter()) {
        if carried_ids.contains(&head.container_id) {
            carried_entries.push((head.container_id.clone(), request.clone()));
        } else {
            inline_requests.push(request.clone());
        }
    }
    (inline_requests, carried_entries)
}

/// Expands `stale_ids` across `authored_paths` to every staged carried
/// descendant that sits below a stale ancestor.
///
/// Returns `Ok(None)` if an inline direct mutation sits below a stale staged
/// ancestor (requiring the caller to refresh and rebuild cleanly).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the server named a stale `containerId`
/// outside `carried_ids` or an empty `stale_ids` list.
pub fn expand_policy_staged_resign_targets(
    heads: &[ContainerMutationPlanHead],
    authored_paths: &[Value],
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
    let path_by_cid: BTreeMap<String, Vec<String>> = authored_paths
        .iter()
        .filter_map(|proj| {
            let ids = path_container_ids(proj);
            ids.last().cloned().map(|leaf| (leaf, ids))
        })
        .collect();

    loop {
        let mut changed = false;
        for head in heads {
            let cid = &head.container_id;
            if resign_set.contains(cid) {
                continue;
            }
            let cascades = path_by_cid
                .get(cid)
                .is_some_and(|ids| ids.iter().any(|anc| resign_set.contains(anc)));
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

    let to_resign = heads
        .iter()
        .filter(|h| resign_set.contains(&h.container_id))
        .map(|h| h.container_id.clone())
        .collect();
    Ok(Some(to_resign))
}

/// Collects the staged carried `(container_id, request)` entries requested by
/// an `incomplete` `409` response, returning `None` if any ID is not in
/// `carried_ids` or missing from `heads`.
#[must_use]
pub fn collect_missing_carried_entries(
    heads: &[ContainerMutationPlanHead],
    requests: &[Value],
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
    let entries: Vec<(String, Value)> = heads
        .iter()
        .zip(requests.iter())
        .filter(|(h, _)| missing_set.contains(&h.container_id))
        .map(|(h, r)| (h.container_id.clone(), r.clone()))
        .collect();
    (entries.len() == missing_set.len()).then_some(entries)
}

#[inline(never)]
fn extract_stage_stale_citations_dyn(
    requests: &mut dyn Iterator<Item = &Value>,
) -> (Vec<Value>, Vec<String>) {
    let mut seen_groups = StringSet::new();
    let mut seen_users = StringSet::new();
    let mut principal_heads = Vec::new();
    let mut user_ids = Vec::new();
    for req in requests {
        if let Some(heads) = req.get("principalPolicyRefs").and_then(Value::as_array) {
            for head in heads {
                let is_group = head.get("principalType").and_then(Value::as_str) == Some("group");
                if let Some(pid) = head.get("principalId").and_then(Value::as_str)
                    && is_group
                    && !pid.is_empty()
                    && seen_groups.insert(pid.to_owned())
                {
                    principal_heads.push(head.clone());
                }
            }
        }
        for users in [
            req.get("userRecipientKeys").and_then(Value::as_array),
            req.pointer("/body/referencedUserDeviceHeads")
                .and_then(Value::as_array),
        ]
        .into_iter()
        .flatten()
        {
            for head in users {
                if let Some(uid) = head.get("userId").and_then(Value::as_str)
                    && !uid.is_empty()
                    && seen_users.insert(uid.to_owned())
                {
                    user_ids.push(uid.to_owned());
                }
            }
        }
    }
    (principal_heads, user_ids)
}

/// Extracts deduplicated cited group `principalHeads` and `userIds` from
/// staged container mutation requests so outer refresh loops can refresh
/// advanced policies or user key epochs when container heads did not move.
#[must_use]
pub fn extract_stage_stale_citations<'a>(
    requests: impl IntoIterator<Item = &'a Value>,
) -> (Vec<Value>, Vec<String>) {
    let mut iter = requests.into_iter();
    extract_stage_stale_citations_dyn(&mut iter)
}

#[inline(never)]
fn any_stale_manifest_head_changed_dyn<'a>(
    stale_ids: &[String],
    prev_request: &dyn Fn(&str) -> Option<&'a Value>,
    refreshed: &BTreeMap<String, Value>,
) -> bool {
    for cid in stale_ids {
        let Some(prev_hash) = prev_request(cid)
            .and_then(|req| req.pointer("/event/previousManifestHash"))
            .and_then(Value::as_str)
        else {
            return true;
        };
        let live_hash = refreshed
            .get(cid)
            .and_then(|proj| proj.get("path")?.as_array()?.last())
            .and_then(|leaf| leaf.get("manifestHash"))
            .and_then(Value::as_str);
        if live_hash != Some(prev_hash) {
            return true;
        }
    }
    false
}

/// Returns `true` if at least one container in `stale_ids` has a refreshed leaf
/// `manifestHash` different from the `previousManifestHash` it was signed
/// against (or lacks manifest state metadata). Returns `false` when every stale
/// container's own manifest head is unchanged, meaning staleness came from an
/// advanced cited group policy or user key epoch.
#[must_use]
pub fn any_stale_manifest_head_changed<'a>(
    stale_ids: &[String],
    prev_request: impl Fn(&str) -> Option<&'a Value>,
    refreshed: &BTreeMap<String, Value>,
) -> bool {
    any_stale_manifest_head_changed_dyn(stale_ids, &prev_request, refreshed)
}

/// Builds a retryable `409 carried_rekey_stage_stale` conflict error carrying
/// optional cited group `principalHeads` and `userIds` so outer refresh loops
/// can advance stale recipient policies or user key epochs.
#[must_use]
pub fn carried_rekey_stage_stale_error_with_citations(
    message: &str,
    stale_container_ids: &[String],
    principal_heads: &[Value],
    user_ids: &[String],
) -> SyncError {
    SyncError::HttpStatus(Box::new(HttpStatusError {
        status: 409,
        code: Some(CODE_CARRIED_REKEY_STAGE_STALE.to_owned()),
        message: message.to_owned(),
        retry_after_ms: None,
        body: Some(json!({
            "code": CODE_CARRIED_REKEY_STAGE_STALE,
            "error": message,
            "staleContainerIds": stale_container_ids,
            "principalHeads": principal_heads,
            "userIds": user_ids,
        })),
    }))
}

/// Builds a retryable `409 carried_rekey_stage_stale` conflict error.
#[must_use]
pub(crate) fn carried_rekey_stage_stale_error(
    message: &str,
    stale_container_ids: &[String],
) -> SyncError {
    carried_rekey_stage_stale_error_with_citations(message, stale_container_ids, &[], &[])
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
        inline_requests: &[Value],
    ) -> Result<StagedPolicySubmitOutcome<Self::Outcome>, SyncError>;
}

enum StageLoopEnd<T> {
    KeepStage(T),
    AbandonStage { outcome: T, skip_abandon: bool },
}

fn drive_staged_policy_loop<'c, D: PolicyStageDriver<'c>>(
    driver: &mut D,
    stage_id: &str,
    inline_requests: &[Value],
    carried_entries: &[(String, Value)],
) -> Result<StageLoopEnd<D::Outcome>, SyncError> {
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

        match driver.submit(stage_id, inline_requests)? {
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
    inline_requests: &[Value],
    carried_entries: &[(String, Value)],
) -> Result<D::Outcome, SyncError> {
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

    match drive_staged_policy_loop(driver, &stage_id, inline_requests, carried_entries) {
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
