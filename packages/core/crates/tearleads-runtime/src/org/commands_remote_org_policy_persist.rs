//! Local persistence of committed principal policy bundles into
//! `principal_policy_bundles` and monotonic policy checkpoints.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, get_current_principal_policy_bundle,
    save_current_principal_policy_bundle,
};
use tearleads_engine::admin::granted_folders::{
    CommittedGroupMutationRequestRef, record_folders_without_new_key,
};
use tearleads_engine::admin::policy_history::{
    PersistPolicyHistoryIndexInput, persist_verified_policy_history_index,
    prune_superseded_policy_bundles_for_org,
};
use tearleads_engine::admin::policy_mutations::{PrincipalHeadRef, compute_authored_policy_head};
use tearleads_engine::sync::SyncError;

use crate::remote::remote_tape::run_in_commit_savepoint;

struct CommittedPolicyFields<'a> {
    ciphertext: &'a str,
    projection: &'a Value,
    grants: Value,
    member_envelopes: Value,
    current_state: Value,
}

/// The head of `req_pol`, which the server has to acknowledge in `resp_pol`.
///
/// # Errors
/// Returns [`SyncError`] if the server acknowledged another state than the one that
/// this device signed.
fn acknowledged_head(
    req_pol: &Value,
    resp_pol: Option<&Value>,
) -> Result<PrincipalHeadRef, SyncError> {
    let head = compute_authored_policy_head(req_pol)?;
    let stored = resp_pol.and_then(|it| {
        it.pointer("/head/stateHash")
            .or_else(|| it.pointer("/currentState/stateHash"))
    });
    if stored.and_then(Value::as_str) != Some(head.state_hash.as_str()) {
        return Err(SyncError::protocol(
            "the server acknowledged another policy than the one that was signed",
        ));
    }
    Ok(head)
}

fn extract_committed_policy_fields<'a>(
    req_pol: &'a Value,
    state_hash: &str,
    now_iso: &str,
) -> Option<CommittedPolicyFields<'a>> {
    let state_val = req_pol.get("state")?;
    let ciphertext = req_pol
        .get("encryptedPayload")
        .and_then(|p| p.get("ciphertext"))
        .and_then(Value::as_str)?;
    let projection = req_pol.get("projection")?;
    let grants = req_pol
        .get("grants")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let member_envelopes = req_pol
        .get("memberEnvelopes")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));

    let mut current_state = state_val.clone();
    if let Some(obj) = current_state.as_object_mut() {
        obj.insert("stateHash".to_owned(), Value::String(state_hash.to_owned()));
        if !obj.contains_key("createdAt") {
            let created = obj
                .get("signedAt")
                .and_then(Value::as_str)
                .unwrap_or(now_iso)
                .to_owned();
            obj.insert("createdAt".to_owned(), Value::String(created));
        }
    }

    Some(CommittedPolicyFields {
        ciphertext,
        projection,
        grants,
        member_envelopes,
        current_state,
    })
}

fn load_previous_policy_states<S: StoragePort + ?Sized>(
    storage: &mut S,
    kind: &str,
    pid: &str,
    version: u64,
) -> Option<Vec<Value>> {
    let mut previous_states = Vec::new();
    if version <= 1 {
        return Some(previous_states);
    }
    let prev_stored = get_current_principal_policy_bundle(storage, kind, pid).ok()??;
    let prev_st = serde_json::from_str::<Value>(&prev_stored.current_state_json).ok()?;
    let prev_proj = serde_json::from_str::<Value>(&prev_stored.current_projection_json).ok()?;
    let prev_grants = serde_json::from_str::<Value>(&prev_stored.current_grants_json).ok()?;
    let prev_ver = prev_st.get("version").and_then(Value::as_u64).unwrap_or(0);
    if prev_ver + 1 != version {
        return None;
    }
    if prev_ver > 1 {
        let prior = serde_json::from_str::<Vec<Value>>(&prev_stored.previous_states_json).ok()?;
        if u64::try_from(prior.len()).unwrap_or(0) != prev_ver - 1 {
            return None;
        }
        previous_states.extend(prior);
    }
    previous_states.push(tearleads_engine::json_obj! {
        "state": prev_st,
        "projection": prev_proj,
        "grants": prev_grants,
    });
    Some(previous_states)
}

/// Stores one policy of a commit and returns its ID and state hash, or `None` if
/// this device does not hold the state before it.
fn persist_single_committed_policy<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    req_pol: &Value,
    head: &PrincipalHeadRef,
    now_iso: &str,
) -> Result<Option<(String, String)>, SyncError> {
    let (kind, pid) = (head.principal_type.as_str(), head.principal_id.as_str());
    let Some(fields) = extract_committed_policy_fields(req_pol, &head.state_hash, now_iso) else {
        return Ok(None);
    };
    let Some(previous_states) = load_previous_policy_states(storage, kind, pid, head.version)
    else {
        return Ok(None);
    };
    let version = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?;

    let payload_val = tearleads_engine::json_obj! {
        "principalType": kind,
        "principalId": pid,
        "stateHash": &head.state_hash,
        "ciphertext": fields.ciphertext,
    };
    let (
        Ok(current_state_json),
        Ok(current_payload_json),
        Ok(current_projection_json),
        Ok(current_grants_json),
        Ok(current_member_envelopes_json),
        Ok(previous_states_json),
    ) = (
        serde_json::to_string(&fields.current_state),
        serde_json::to_string(&payload_val),
        serde_json::to_string(fields.projection),
        serde_json::to_string(&fields.grants),
        serde_json::to_string(&fields.member_envelopes),
        serde_json::to_string(&previous_states),
    )
    else {
        return Ok(None);
    };
    let _ = pin_principal_policy_owner(storage, kind, pid, organization_id)?;
    let _ = advance_principal_policy_checkpoint(
        storage,
        kind,
        pid,
        organization_id,
        version,
        &head.state_hash,
        now_iso,
    )?;
    let checkpoint = Some((version, head.state_hash.as_str()));
    let bundle = PrincipalPolicyBundle {
        principal_type: kind.to_owned(),
        principal_id: pid.to_owned(),
        state_hash: head.state_hash.clone(),
        is_current: true,
        identity_bundle_format: 1,
        current_state_json,
        current_payload_json,
        current_projection_json,
        current_grants_json,
        current_member_envelopes_json,
        previous_states_json,
        updated_at: now_iso.to_owned(),
    };
    let _ = save_current_principal_policy_bundle(storage, &bundle, version, None, checkpoint, &[])?;
    prune_superseded_policy_bundles_for_org(storage, organization_id, kind, pid)?;
    let mut all_entries = previous_states;
    all_entries.push(tearleads_engine::json_obj! {
        "state": &fields.current_state,
        "projection": fields.projection,
        "grants": &fields.grants,
    });
    let current_bundle = tearleads_engine::json_obj! {
        "currentState": &fields.current_state,
        "currentProjection": fields.projection,
        "currentGrants": &fields.grants,
        "currentPayload": &payload_val,
        "currentMemberEnvelopes": &fields.member_envelopes,
    };
    // Isolate derived history-index writes in a nested savepoint so an optional
    // index error cannot roll back the acknowledged bundle/checkpoint commit.
    let _ = run_in_commit_savepoint(storage, |index_tx| {
        persist_verified_policy_history_index(
            index_tx,
            &PersistPolicyHistoryIndexInput {
                organization_id,
                principal_type: kind,
                principal_id: pid,
                entries: &all_entries,
                current_bundle: Some(&current_bundle),
                current_payload_ciphertext: Some(fields.ciphertext),
                force_full_rewrite: false,
            },
        )
    });
    Ok(Some((bundle.principal_id, bundle.state_hash)))
}

/// Stores the policies that a commit signed, in one step: those of its groups, and
/// the organization's, which names them. Whatever comes next then goes on from
/// them without asking the server for what this device has just sent it.
///
/// Nothing is stored if the server did not acknowledge exactly what was signed, nor
/// the organization's policy without all of the commit's groups. The next read asks
/// for what is missing. Returns the ID and state hash of each group it stored.
pub(crate) fn persist_committed_policy_bundles<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    request: &Value,
    response: &Value,
    now_iso: &str,
) -> Vec<(String, String)> {
    let stored = run_in_commit_savepoint(storage, |tx| {
        let mut signed = Vec::new();
        for (req_key, resp_key) in [
            ("memberPolicy", "memberPolicy"),
            ("groupPolicy", "groupPolicy"),
            ("initialGroupPolicy", "group"),
            ("organizationPolicy", "organizationPolicy"),
        ] {
            if let Some(req_pol) = request.get(req_key).filter(|it| !it.is_null()) {
                signed.push((req_pol, acknowledged_head(req_pol, response.get(resp_key))?));
            }
        }
        let mut groups = Vec::new();
        for (req_pol, head) in &signed {
            let is_group = head.principal_type == "group";
            let stored =
                persist_single_committed_policy(tx, organization_id, req_pol, head, now_iso)?;
            match stored {
                Some(stored) if is_group => groups.push(stored),
                Some(_) => {}
                // The organization's policy comes last and would name this group.
                None => break,
            }
        }
        Ok(groups)
    });
    match stored {
        Ok(groups) => {
            // The commit stands, whether or not its notice can be stored.
            let _ = record_folders_without_new_key(
                storage,
                organization_id,
                CommittedGroupMutationRequestRef::from_request(request),
                now_iso,
            );
            groups
        }
        Err(_) => Vec::new(),
    }
}
