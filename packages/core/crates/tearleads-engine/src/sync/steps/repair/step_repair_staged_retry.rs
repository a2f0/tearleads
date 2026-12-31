//! Request builders, workflow step estimates, and stale-stage retry tracking
//! for [`super::step_repair_staged`].

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest};
use tearleads_core::canonical::StringSet;

use super::super::step_repair_parse::StageChunkBodyWire;
use crate::sync::mutations::carried_rekey_stages::{
    CarriedRekeyStageTarget, build_create_carried_rekey_stage_body, chunk_staged_carried_rekeys,
};
use crate::sync::mutations::carried_rekey_stages_policy::{
    any_stale_manifest_head_changed, carried_rekey_stage_stale_error_with_citations,
    extract_stage_stale_citations,
};
use crate::sync::mutations::{
    ContainerRotationPlan, MAX_ROTATION_CONTAINER_REKEYS, MAX_STAGED_CARRIED_REKEYS_CHUNK,
};
use crate::sync::proj::projections_citations::MAX_WRITER_PROJECTION_BATCH_ITEMS;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::{SyncError, validate_path_segment};

/// Steps reserved for the caller's own mutation (and a retry) when checking
/// mandatory staged-retry workflow budget against `MAX_WORKFLOW_HTTP_STEPS`.
pub(super) const RESERVED_CALLER_WRITE_STEPS: usize = 12;

/// Conservative HTTP request estimate to query, upload (if staged), and submit
/// `descendant_count` carried descendant rekeys.
pub(in crate::sync) const fn estimated_carried_rekey_steps(descendant_count: usize) -> usize {
    let query_pages = descendant_count.div_ceil(MAX_WRITER_PROJECTION_BATCH_ITEMS);
    let stage_steps = if descendant_count > MAX_ROTATION_CONTAINER_REKEYS {
        1_usize.saturating_add(descendant_count.div_ceil(MAX_STAGED_CARRIED_REKEYS_CHUNK))
    } else {
        0
    };
    query_pages.saturating_add(stage_steps).saturating_add(1)
}

/// Conservative HTTP request estimate to abandon and retry a staged carried-rekey
/// upload using its actual chunk count (covering byte-size staged batches too).
pub(super) const fn estimated_staged_retry_steps(
    descendant_count: usize,
    chunk_count: usize,
) -> usize {
    let query_pages = descendant_count.div_ceil(MAX_WRITER_PROJECTION_BATCH_ITEMS);
    let stage_chunks = if chunk_count == 0 { 1 } else { chunk_count };
    let stage_steps = 1_usize.saturating_add(stage_chunks);
    // abandon + fetch level + initial 409 + query pages + create/chunks + promote + refresh target
    query_pages.saturating_add(stage_steps).saturating_add(5)
}

struct PriorStaleStage {
    stale_ids: Vec<String>,
    prev_requests: BTreeMap<String, Value>,
}

/// Bounded stale-stage retry counter and snapshot of prior stale staged
/// entries so unchanged container heads trigger cited policy/user refreshes.
#[derive(Default)]
pub(in crate::sync) struct StageRetryState {
    pub(super) retries: usize,
    prior_stale: Option<PriorStaleStage>,
}

impl StageRetryState {
    pub(super) fn record_stale(
        &mut self,
        carried_plans: &[ContainerRotationPlan],
        stale_ids: &[String],
    ) {
        if stale_ids.is_empty() {
            self.prior_stale = None;
            return;
        }
        let stale_set: StringSet = stale_ids.iter().cloned().collect();
        let prev_requests = carried_plans
            .iter()
            .filter(|plan| stale_set.contains(&plan.head.container_id))
            .map(|plan| (plan.head.container_id.clone(), plan.request.clone()))
            .collect();
        self.prior_stale = Some(PriorStaleStage {
            stale_ids: stale_ids.to_vec(),
            prev_requests,
        });
    }

    pub(in crate::sync) fn take_unchanged_stale_error(
        &mut self,
        served_by_id: &BTreeMap<String, Value>,
    ) -> Option<SyncError> {
        let prior = self.prior_stale.take()?;
        let prev_req = |cid: &str| prior.prev_requests.get(cid);
        if any_stale_manifest_head_changed(&prior.stale_ids, prev_req, served_by_id) {
            return None;
        }
        let (principal_heads, user_ids) =
            extract_stage_stale_citations(prior.prev_requests.values());
        if principal_heads.is_empty() && user_ids.is_empty() {
            return None;
        }
        Some(carried_rekey_stage_stale_error_with_citations(
            "carried-rekey stage stale due to updated cited policy or user key",
            &prior.stale_ids,
            &principal_heads,
            &user_ids,
        ))
    }
}

pub(super) struct StagedConflictRetry<'a> {
    pub(super) stage_id: &'a str,
    pub(super) chunk_count: usize,
    pub(super) carried_plans: &'a [ContainerRotationPlan],
    pub(super) stale_ids: &'a [String],
}

pub(in crate::sync) fn build_stage_create_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    primary_plan: &ContainerRotationPlan,
    unique_ids: &[String],
) -> Result<HttpRequest, SyncError> {
    let body = build_create_carried_rekey_stage_body(
        &primary_plan.head.organization_id,
        CarriedRekeyStageTarget::ContainerRotation {
            target_container_id: &primary_plan.head.container_id,
        },
        unique_ids,
    );
    deps.env.build_json_request(
        HttpMethod::Post,
        "/containers/carried-rekey-stages",
        Some(&body),
        true,
    )
}

pub(super) fn build_stage_chunk_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    stage_id: &str,
    chunk_body: StageChunkBodyWire<'_>,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    let path = format!("/containers/carried-rekey-stages/{stage_id}/chunks");
    deps.env
        .build_json_request(HttpMethod::Put, &path, Some(chunk_body.0), true)
}

pub(super) fn build_staged_promote_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    endpoint: &str,
    primary_plan: &ContainerRotationPlan,
    stage_id: &str,
) -> Result<HttpRequest, SyncError> {
    let mut body = primary_plan.request.clone();
    if let Some(obj) = body.as_object_mut() {
        let _ = obj.remove("containerRekeys");
        let _ = obj.insert(
            "carriedRekeyStageId".to_owned(),
            Value::String(stage_id.to_owned()),
        );
    }
    deps.env
        .build_json_request(HttpMethod::Post, endpoint, Some(&body), true)
}

pub(super) fn build_stage_abandon_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    stage_id: &str,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(stage_id, "stageId")?;
    let path = format!("/containers/carried-rekey-stages/{stage_id}");
    deps.env
        .build_json_request(HttpMethod::Delete, &path, None, true)
}

pub(in crate::sync) fn build_staged_chunks_for_plans(
    unique_ids: &[String],
    carried_plans: &[ContainerRotationPlan],
) -> Result<Vec<Value>, SyncError> {
    let entries: Vec<(String, Value)> = unique_ids
        .iter()
        .zip(carried_plans.iter())
        .map(|(cid, plan)| (cid.clone(), plan.request.clone()))
        .collect();
    let chunks = chunk_staged_carried_rekeys(&entries);
    if chunks.is_empty() {
        return Err(SyncError::protocol(
            "staged carried-rekey repair produced no upload chunks",
        ));
    }
    Ok(chunks)
}
