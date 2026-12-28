//! Organization policy-history and compound policy-commit routes for
//! [`SimOrgReadModel`] and [`SimServer`].

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;
use tearleads_engine::sync::SyncError;

use crate::server_http::{audit_org_access, json_response};
use crate::server_mutations_containers::apply_container_mutation_entry;
use crate::server_org_read_model::SimOrgReadModel;
use crate::server_org_read_model_wire::SimPolicyVersion;
use crate::server_types::SimServer;

impl SimOrgReadModel {
    /// Commits a compound `{ groupPolicy, organizationPolicy }` update from
    /// `PUT /organizations/:orgId/groups/:groupId/policy-commit`, enforcing both
    /// monotonic version numbers and exact predecessor state hashes.
    ///
    /// # Errors
    /// Returns [`SyncError`] if either policy state is invalid or stale.
    pub fn commit_compound_policy(
        &mut self,
        group_id: &str,
        group_req: &Value,
        org_req: &Value,
    ) -> Result<(PrincipalHeadRef, PrincipalHeadRef), SyncError> {
        let next_group = SimPolicyVersion::from_request(group_req)?;
        let next_org = SimPolicyVersion::from_request(org_req)?;
        let prev_org = self
            .current_org()
            .ok_or_else(|| SyncError::protocol("missing org policy"))?;
        require_successor_policy(prev_org, &next_org, "stale organization policy version")?;
        let admin_id = self.current_admins().map(|v| v.head.principal_id.clone());
        let member_id = self.current_members().map(|v| v.head.principal_id.clone());
        let target_chain = if admin_id.as_deref() == Some(group_id) {
            &mut self.admin_versions
        } else if member_id.as_deref() == Some(group_id) {
            &mut self.member_versions
        } else {
            return Err(SyncError::protocol("unknown group id"));
        };
        let prev_group = target_chain
            .last()
            .ok_or_else(|| SyncError::protocol("missing group policy"))?;
        require_successor_policy(prev_group, &next_group, "stale group policy version")?;
        let group_head = next_group.head.clone();
        let org_head = next_org.head.clone();
        target_chain.push(next_group);
        self.org_versions.push(next_org);
        let _ = self.advance_cursor();
        Ok((group_head, org_head))
    }

    /// Serves `GET /organizations/:id/policy-history?stateHash=...&beforeVersion=...`,
    /// returning every organization payload in the window and the highest-version
    /// group heads cited by those payloads (matching `policyHistory.ts`).
    #[must_use]
    pub fn policy_history_page_json(
        &self,
        state_hash: &str,
        before_version: Option<u64>,
    ) -> Option<Value> {
        let org = self
            .org_versions
            .iter()
            .find(|v| v.head.state_hash == state_hash)?;
        let bv = before_version.unwrap_or(org.head.version.saturating_add(1));
        if bv < 2 || bv > org.head.version.saturating_add(1) {
            return None;
        }
        let window: Vec<&SimPolicyVersion> = self
            .org_versions
            .iter()
            .filter(|v| v.head.version < bv && v.head.version <= org.head.version)
            .collect();
        let org_payloads: Vec<Value> = window
            .iter()
            .map(|v| {
                json!({
                    "reference": v.head.to_json(),
                    "payload": v.payload_json,
                })
            })
            .collect();
        let groups_json: Vec<Value> = collect_cited_group_heads(self, &window)
            .into_iter()
            .map(|head| json!({ "head": head.to_json(), "grant": grant_token(&head) }))
            .collect();
        Some(json!({
            "organizationId": self.organization_id,
            "stateHash": org.head.state_hash,
            "beforeVersion": bv,
            "nextBeforeVersion": Value::Null,
            "evidence": {
                "organization": {
                    "head": org.head.to_json(),
                    "grant": grant_token(&org.head),
                },
                "organizationPayloads": org_payloads,
                "groups": groups_json,
            },
        }))
    }

    /// Serves `GET /principals/history?grant=...` for a grant token issued by
    /// [`Self::policy_history_page_json`].
    #[must_use]
    pub fn projection_history_page_json(&self, grant: &str) -> Option<Value> {
        let rest = grant.strip_prefix("sim-grant_")?;
        let (principal_type, id_and_ver) = rest.split_once('_')?;
        let (principal_id, max_version) = match id_and_ver.rsplit_once('.') {
            Some((id, ver)) => (id, ver.parse::<u64>().ok()),
            None => (id_and_ver, None),
        };
        self.policy_page_json_capped(principal_type, principal_id, false, 0, max_version)
    }
}

/// Handles `PUT /organizations/:orgId/groups/:groupId/policy-commit` atomically:
/// validates admin role and compound policy versions before applying carried
/// `containerMutations`, rolling back container state if any mutation fails.
pub(crate) fn commit_group_policy(
    srv: &mut SimServer,
    device_id: &str,
    user_id: &str,
    org_id: &str,
    group_id: &str,
    req: &HttpRequest,
    now_iso: &str,
) -> HttpResponse {
    audit_org_access(srv, device_id, org_id);
    if !srv.has_active_org_membership(user_id, org_id) {
        return json_response(
            403,
            &json!({ "code": "forbidden", "error": "organization access denied" }),
        );
    }
    let Some(mut candidate_rm) = srv.org_read_models.get(org_id).cloned() else {
        return json_response(404, &json!({ "code": "not_found", "error": "not found" }));
    };
    if !candidate_rm.is_org_admin(user_id) {
        srv.audit.access_event_rejections = srv.audit.access_event_rejections.saturating_add(1);
        return json_response(
            403,
            &json!({ "code": "forbidden", "error": "organization admin required" }),
        );
    }
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let group_req = body.get("groupPolicy").unwrap_or(&Value::Null);
    let org_req = body.get("organizationPolicy").unwrap_or(&Value::Null);
    let (group_head, org_head) =
        match candidate_rm.commit_compound_policy(group_id, group_req, org_req) {
            Ok(heads) => heads,
            Err(err) => {
                return json_response(
                    409,
                    &json!({ "code": "principal_policy_conflict", "error": err.to_string() }),
                );
            }
        };
    let container_mutations = group_req
        .get("containerMutations")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let snap = srv.snapshot_mutation_state();
    let mut mutation_acks = Vec::with_capacity(container_mutations.len());
    for m_req in &container_mutations {
        match apply_container_mutation_entry(
            srv,
            device_id,
            user_id,
            None,
            "container.rekey",
            m_req,
            now_iso,
        ) {
            Ok(ack) => mutation_acks.push(ack),
            Err(resp) => {
                srv.restore_mutation_state(snap);
                return resp;
            }
        }
    }
    srv.org_read_models.insert(org_id.to_owned(), candidate_rm);
    json_response(
        200,
        &json!({
            "groupPolicy": {
                "createdAt": now_iso,
                "head": group_head.to_json(),
                "containerMutations": mutation_acks,
            },
            "organizationPolicy": {
                "createdAt": now_iso,
                "head": org_head.to_json(),
                "containerMutations": [],
            },
        }),
    )
}

fn collect_cited_group_heads(
    rm: &SimOrgReadModel,
    window: &[&SimPolicyVersion],
) -> Vec<PrincipalHeadRef> {
    let mut latest: BTreeMap<String, PrincipalHeadRef> = BTreeMap::new();
    for v in window {
        let Some(ct) = v.payload_json.get("ciphertext").and_then(Value::as_str) else {
            continue;
        };
        let Some(raw) = decode_canonical_base64(ct) else {
            continue;
        };
        let Ok(desc) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        for h in desc
            .get("groupHeads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let (Some(pid), Some(ver)) = (
                h.get("principalId").and_then(Value::as_str),
                h.get("version").and_then(Value::as_u64),
            ) else {
                continue;
            };
            if let Some(found) = rm
                .chain_for("group", pid)
                .and_then(|chain| chain.iter().find(|gv| gv.head.version == ver))
            {
                let replace = latest
                    .get(pid)
                    .is_none_or(|prev| found.head.version > prev.version);
                if replace {
                    latest.insert(pid.to_owned(), found.head.clone());
                }
            }
        }
    }
    latest.into_values().collect()
}

fn require_successor_policy(
    prev: &SimPolicyVersion,
    next: &SimPolicyVersion,
    err_msg: &str,
) -> Result<(), SyncError> {
    if next.head.version != prev.head.version + 1
        || next.state_json.get("prevStateHash").and_then(Value::as_str)
            != Some(prev.head.state_hash.as_str())
    {
        return Err(SyncError::protocol(err_msg));
    }
    Ok(())
}

fn grant_token(head: &PrincipalHeadRef) -> String {
    format!(
        "sim-grant_{}_{}.{}",
        head.principal_type, head.principal_id, head.version
    )
}
