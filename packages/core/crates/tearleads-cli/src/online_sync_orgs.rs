//! Organization membership fetching, `--org` / paused-org selection
//! (`selectTargetOrganizations` parity), and principal policy synchronization
//! for [`crate::online_sync`].

use serde_json::{Value, json};
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::principal_sync::{
    PrincipalPolicySyncOutcome, PrincipalPolicySyncRequest, sync_principal_policy,
};

use crate::error::CliError;
use crate::online_sync_keys::SyncKeyContext;

/// Parsed organization membership row from `GET /organization-memberships`
/// (or legacy `GET /organizations`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OrganizationMembership {
    /// Organization identifier.
    pub(crate) organization_id: String,
    /// Optional server-supplied organization display name.
    pub(crate) name: Option<String>,
    /// True for the caller's own personal organization (never skipped when paused).
    pub(crate) is_personal_organization_owner: bool,
    /// True when sync is paused for this organization on the user's devices.
    pub(crate) sync_paused: bool,
    /// Optional ISO-8601 timestamp when a leave request was filed.
    pub(crate) leave_requested_at: Option<String>,
}

/// Result of applying `--org` filtering and paused-org skipping rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SelectedOrganizations {
    /// Active target organizations to synchronize.
    pub(crate) selected: Vec<OrganizationMembership>,
    /// Non-personal paused organizations skipped because `--org` was not passed.
    pub(crate) skipped_paused_organization_ids: Vec<String>,
}

/// Fetches organization memberships via `GET /organization-memberships`
/// (falling back to `GET /organizations` on HTTP 404 for compatibility).
///
/// # Errors
/// Returns [`CliError`] on HTTP or protocol failure.
pub(crate) fn fetch_organization_memberships<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
) -> Result<Vec<OrganizationMembership>, CliError> {
    let body = match client.get_json("/organization-memberships", true) {
        Ok(val) => val,
        Err(SyncError::HttpStatus { status: 404, .. }) => {
            client.get_json("/organizations", true)?
        }
        Err(err) => return Err(err.into()),
    };
    Ok(parse_organizations_response(&body))
}

/// Parses memberships from `{ memberships: [...] }`, `{ organizations: [...] }`,
/// or a bare JSON array.
#[must_use]
pub(crate) fn parse_organizations_response(body: &Value) -> Vec<OrganizationMembership> {
    let Some(rows) = body
        .get("memberships")
        .or_else(|| body.get("organizations"))
        .and_then(Value::as_array)
        .or_else(|| body.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(org_id) = row
            .get("organizationId")
            .or_else(|| row.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = row
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned);
        let is_personal_organization_owner = row
            .get("isPersonalOrganizationOwner")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let sync_paused = row
            .get("syncPaused")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let leave_requested_at = row
            .get("leaveRequestedAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        out.push(OrganizationMembership {
            organization_id: org_id.to_owned(),
            name,
            is_personal_organization_owner,
            sync_paused,
            leave_requested_at,
        });
    }
    out
}

/// Selects target organizations for sync, matching `selectTargetOrganizations`
/// in `packages/cli/src/syncAccountForBackup.ts`:
/// - Explicit `--org <id>` must belong to `memberships` and must not be paused
///   (unless personal owner).
/// - Without `--org`, paused non-personal organizations are skipped and reported.
///
/// # Errors
/// Returns [`CliError::Runtime`] when `--org` is unknown or sync-paused.
pub(crate) fn select_target_organizations(
    memberships: &[OrganizationMembership],
    requested_org_id: Option<&str>,
) -> Result<SelectedOrganizations, CliError> {
    if let Some(req_id) = requested_org_id {
        let Some(matched) = memberships
            .iter()
            .find(|m| m.organization_id == req_id)
            .cloned()
        else {
            return Err(CliError::Runtime(format!(
                "You are not a member of organization {req_id}."
            )));
        };
        if matched.sync_paused && !matched.is_personal_organization_owner {
            return Err(CliError::Runtime(format!(
                "Sync of organization {req_id} is paused for your devices; resume it in the app to sync it here."
            )));
        }
        return Ok(SelectedOrganizations {
            selected: vec![matched],
            skipped_paused_organization_ids: Vec::new(),
        });
    }

    let mut selected = Vec::new();
    let mut skipped_paused = Vec::new();
    for membership in memberships {
        if membership.sync_paused && !membership.is_personal_organization_owner {
            skipped_paused.push(membership.organization_id.clone());
        } else {
            selected.push(membership.clone());
        }
    }
    Ok(SelectedOrganizations {
        selected,
        skipped_paused_organization_ids: skipped_paused,
    })
}

/// Syncs a principal policy bundle (`organization` or `group`), checkpoints and
/// caches it locally, and unwraps our member envelope into `keys`.
pub(crate) fn sync_principal_and_unwrap<S, H, K>(
    keys: &mut SyncKeyContext,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    organization_id: &str,
    principal_type: &str,
    principal_id: &str,
    now_iso: &str,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let signers = keys.collect_policy_signers();
    let outcome = match sync_principal_policy(
        storage,
        client,
        &PrincipalPolicySyncRequest {
            organization_id,
            principal_type,
            principal_id,
            signers: &signers,
            external_authority: None,
            expected_reference: None,
            now_iso,
        },
    ) {
        Ok(outcome) => outcome,
        Err(SyncError::HttpStatus { status: 404, .. })
            if get_current_principal_policy_bundle(storage, principal_type, principal_id)?
                .is_none() =>
        {
            return Ok(());
        }
        Err(err) => return Err(err.into()),
    };
    match outcome {
        PrincipalPolicySyncOutcome::Updated { head, bundle, .. } => {
            let ver_i64 = i64::try_from(head.version).map_err(|_| {
                SyncError::Protocol("principal policy version exceeds i64".to_owned())
            })?;
            let persisted = PrincipalPolicyBundle {
                principal_type: principal_type.to_owned(),
                principal_id: principal_id.to_owned(),
                state_hash: head.state_hash.clone(),
                is_current: true,
                identity_bundle_format: 1,
                current_state_json: json_field_str(&bundle, "currentState"),
                current_payload_json: json_field_str(&bundle, "currentPayload"),
                current_projection_json: json_field_str(&bundle, "currentProjection"),
                current_grants_json: json_field_str(&bundle, "currentGrants"),
                current_member_envelopes_json: json_field_str(&bundle, "currentMemberEnvelopes"),
                previous_states_json: json_field_str(&bundle, "previousStates"),
                updated_at: now_iso.to_owned(),
            };
            let _ = save_current_principal_policy_bundle(
                storage,
                &persisted,
                ver_i64,
                None,
                Some((ver_i64, head.state_hash.as_str())),
                &[],
            )?;
            if let Some(envs) = bundle
                .get("currentMemberEnvelopes")
                .and_then(|m| m.get("envelopes"))
                .and_then(Value::as_array)
            {
                keys.try_unwrap_principal_envelopes(&head.key_fingerprint, envs);
            }
            if let Some(state_val) = bundle.get("currentState") {
                keys.record_principal_policy(
                    principal_type,
                    principal_id,
                    build_policy_directory_entry(
                        state_val,
                        bundle.get("currentProjection").unwrap_or(&Value::Null),
                        bundle.get("previousStates"),
                    ),
                );
            }
        }
        PrincipalPolicySyncOutcome::Unchanged { .. } => {
            if let Some(cached) =
                get_current_principal_policy_bundle(storage, principal_type, principal_id)?
                && let Ok(state_val) = serde_json::from_str::<Value>(&cached.current_state_json)
            {
                let proj_val = serde_json::from_str::<Value>(&cached.current_projection_json)
                    .unwrap_or(Value::Null);
                let prev_val = serde_json::from_str::<Value>(&cached.previous_states_json).ok();
                keys.record_principal_policy(
                    principal_type,
                    principal_id,
                    build_policy_directory_entry(&state_val, &proj_val, prev_val.as_ref()),
                );
                if let Ok(envs_val) =
                    serde_json::from_str::<Value>(&cached.current_member_envelopes_json)
                    && let (Some(key_fp), Some(envs)) = (
                        state_val.get("keyFingerprint").and_then(Value::as_str),
                        envs_val.get("envelopes").and_then(Value::as_array),
                    )
                {
                    keys.try_unwrap_principal_envelopes(key_fp, envs);
                }
            }
        }
    }
    Ok(())
}

fn policy_head_json(state: &Value) -> Value {
    json!({
        "principalType": state.get("principalType").cloned().unwrap_or(Value::Null),
        "principalId": state.get("principalId").cloned().unwrap_or(Value::Null),
        "version": state.get("version").cloned().unwrap_or(Value::Null),
        "keyEpoch": state.get("keyEpoch").cloned().unwrap_or(Value::Null),
        "stateHash": state.get("stateHash").cloned().unwrap_or(Value::Null),
        "keyFingerprint": state.get("keyFingerprint").cloned().unwrap_or(Value::Null),
    })
}

fn projection_member_ids(projection: &Value) -> Value {
    Value::Array(
        projection
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|m| m.get("userId").and_then(Value::as_str))
                    .map(|uid| Value::String(uid.to_owned()))
                    .collect()
            })
            .unwrap_or_default(),
    )
}

fn build_policy_directory_entry(
    state: &Value,
    projection: &Value,
    previous_states: Option<&Value>,
) -> Value {
    let history: Vec<Value> = previous_states
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let st = item.get("state")?;
                    Some(json!({
                        "head": policy_head_json(st),
                        "members": projection_member_ids(
                            item.get("projection").unwrap_or(&Value::Null),
                        ),
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    json!({
        "current": policy_head_json(state),
        "currentMembers": projection_member_ids(projection),
        "history": history,
    })
}

fn json_field_str(obj: &Value, field: &str) -> String {
    obj.get(field)
        .map_or_else(|| "null".to_owned(), Value::to_string)
}
