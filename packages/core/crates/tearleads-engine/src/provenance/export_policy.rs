//! Paginated `GET /principals/history` policy-chain harvesting for `.tlproof`
//! v1 export, driven by the scoped `policyEvidence` grants on decoded document
//! writer projections.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::provenance::ProvenancePrincipalPolicy;

use super::export_bundle::{ExportWork, canonical_json_of_value, encode_log_id_segment};
use crate::sync::SyncError;
use crate::sync::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};

const MAX_POLICY_HISTORY_PAGES: u32 = 256;
const MAX_POLICY_PREP_ATTEMPTS: u32 = 32;

pub(super) struct PendingPolicySource {
    pub(super) organization_id: String,
    pub(super) principal_type: ManagedPrincipalKind,
    pub(super) principal_id: String,
    pub(super) grant: String,
    pub(super) after_version: u64,
    pub(super) pages_fetched: u32,
    pub(super) progress_token: Option<String>,
    pub(super) prep_attempts: u32,
    pub(super) states_by_version: BTreeMap<u64, String>,
}

fn parse_one_source(
    raw: &Value,
    default_org_id: &str,
) -> Result<Option<(u64, PendingPolicySource)>, SyncError> {
    let Some(obj) = raw.as_object() else {
        return Ok(None);
    };
    let Some(grant) = obj
        .get("grant")
        .and_then(Value::as_str)
        .filter(|g| !g.is_empty())
    else {
        return Ok(None);
    };
    let head = obj
        .get("head")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::protocol("policyEvidence source missing head"))?;
    let kind_str = head
        .get("principalType")
        .and_then(Value::as_str)
        .ok_or_else(|| SyncError::protocol("policyEvidence head missing principalType"))?;
    let principal_type = ManagedPrincipalKind::parse(kind_str)
        .ok_or_else(|| SyncError::protocol("policyEvidence head invalid principalType"))?;
    let principal_id = head
        .get("principalId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("policyEvidence head missing principalId"))?;
    let organization_id = head
        .get("organizationId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_org_id);
    let head_version = head.get("version").and_then(Value::as_u64).unwrap_or(1);
    Ok(Some((
        head_version,
        PendingPolicySource {
            organization_id: organization_id.to_owned(),
            principal_type,
            principal_id: principal_id.to_owned(),
            grant: grant.to_owned(),
            after_version: 0,
            pages_fetched: 0,
            progress_token: None,
            prep_attempts: 0,
            states_by_version: BTreeMap::new(),
        },
    )))
}

pub(super) fn extract_policy_history_sources(
    doc_projection: &Value,
    default_org_id: &str,
) -> Result<VecDeque<PendingPolicySource>, SyncError> {
    let Some(ev) = doc_projection
        .get("policyEvidence")
        .and_then(Value::as_object)
    else {
        return Ok(VecDeque::new());
    };
    let mut best: BTreeMap<(String, &'static str, String), (u64, PendingPolicySource)> =
        BTreeMap::new();
    let mut raw_sources: Vec<&Value> = Vec::new();
    if let Some(org_src) = ev.get("organization") {
        raw_sources.push(org_src);
    }
    if let Some(groups) = ev.get("groups").and_then(Value::as_array) {
        raw_sources.extend(groups.iter());
    }
    for raw in raw_sources {
        let Some((ver, src)) = parse_one_source(raw, default_org_id)? else {
            continue;
        };
        let key = (
            src.organization_id.clone(),
            src.principal_type.as_str(),
            src.principal_id.clone(),
        );
        match best.get(&key) {
            Some((existing_ver, _)) if *existing_ver >= ver => {}
            _ => {
                let _ = best.insert(key, (ver, src));
            }
        }
    }
    Ok(best.into_values().map(|(_, src)| src).collect())
}

pub(super) fn build_policy_history_req<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    active: &PendingPolicySource,
) -> Result<HttpRequest, SyncError> {
    let encoded_grant = encode_log_id_segment(&active.grant);
    let mut path = format!(
        "/principals/history?grant={encoded_grant}&afterVersion={}",
        active.after_version
    );
    if let Some(ref token) = active.progress_token {
        path.push_str("&progressToken=");
        path.push_str(&encode_log_id_segment(token));
    }
    deps.env
        .build_json_request(HttpMethod::Get, &path, None, true)
}

fn record_policy_state(
    state: &Value,
    states_by_version: &mut BTreeMap<u64, String>,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<(), SyncError> {
    let ver = state
        .get("version")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .ok_or_else(|| SyncError::protocol("principal policy state missing positive version"))?;
    if let Some(uid) = state.get("signerUserId").and_then(Value::as_str)
        && !uid.is_empty()
    {
        cited_user_ids.insert(uid.to_owned());
    }
    let canonical = canonical_json_of_value(state)?;
    let _ = states_by_version.entry(ver).or_insert(canonical);
    Ok(())
}

/// Ingests one `GET /principals/history` page. Returns `Ok(None)` when another
/// page must be fetched, or `Ok(Some(policy))` when the chain is complete.
pub(super) fn ingest_policy_history_page(
    active: &mut PendingPolicySource,
    resp: &Value,
    cited_user_ids: &mut BTreeSet<String>,
) -> Result<Option<ProvenancePrincipalPolicy>, SyncError> {
    if let Some(prev_arr) = resp.get("previousStates").and_then(Value::as_array) {
        for entry in prev_arr {
            let state = entry.get("state").unwrap_or(entry);
            record_policy_state(state, &mut active.states_by_version, cited_user_ids)?;
        }
    }
    if let Some(cur) = resp.get("currentState").filter(|v| v.is_object()) {
        record_policy_state(cur, &mut active.states_by_version, cited_user_ids)?;
    }
    let next_after = resp
        .get("historyPage")
        .and_then(|p| p.get("nextAfterVersion"))
        .and_then(Value::as_u64);
    if let Some(next_ver) = next_after {
        if next_ver <= active.after_version {
            return Err(SyncError::protocol(
                "principal policy history pagination made no forward version progress",
            ));
        }
        active.pages_fetched = active.pages_fetched.saturating_add(1);
        if active.pages_fetched >= MAX_POLICY_HISTORY_PAGES {
            return Err(SyncError::protocol(
                "principal policy history pagination exceeded page limit",
            ));
        }
        active.after_version = next_ver;
        active.progress_token = None;
        active.prep_attempts = 0;
        return Ok(None);
    }
    if active.states_by_version.is_empty() {
        return Err(SyncError::protocol(
            "principal policy history response contained no signed states",
        ));
    }
    Ok(Some(ProvenancePrincipalPolicy {
        organization_id: active.organization_id.clone(),
        principal_type: active.principal_type,
        principal_id: active.principal_id.clone(),
        state_chain: active.states_by_version.values().cloned().collect(),
    }))
}

pub(super) fn advance_policy_history_step<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    work: &mut ExportWork,
    incoming: Option<Result<HttpResponse, PortError>>,
) -> Result<Option<HttpRequest>, SyncError> {
    if let Some(http_res) = incoming {
        let mut active = work
            .active_policy
            .take()
            .ok_or_else(|| SyncError::protocol("unexpected principal history response"))?;
        let resp = match decode_step_json_response(http_res) {
            Ok(v) => v,
            Err(SyncError::PreparationExhausted(ex)) => {
                active.prep_attempts = active.prep_attempts.saturating_add(1);
                if active.prep_attempts >= MAX_POLICY_PREP_ATTEMPTS {
                    return Err(SyncError::preparation_exhausted(
                        active.prep_attempts,
                        ex.progress_token,
                        ex.retry_after_ms,
                    ));
                }
                active.progress_token = ex.progress_token;
                work.active_policy = Some(active);
                return Ok(None);
            }
            Err(err) => return Err(err),
        };
        if let Some(finished) =
            ingest_policy_history_page(&mut active, &resp, &mut work.proj.cited_user_ids)?
        {
            work.proj.principal_policies.push(finished);
        } else {
            work.active_policy = Some(active);
        }
        return Ok(None);
    }
    if work.active_policy.is_none() {
        work.active_policy = work.pending_policy_sources.pop_front();
    }
    if let Some(ref active) = work.active_policy {
        return Ok(Some(build_policy_history_req(deps, active)?));
    }
    Ok(None)
}
