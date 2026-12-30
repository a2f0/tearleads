//! Local `clearRemoteSyncState` command executing atomic SQLite remote-sync
//! reset / purged personal-organization replacement rebind and clearing
//! in-memory engine projection caches.

#[cfg(test)]
use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_client::repos::org_anchors::get_organization_founder;
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::remote_reset::{
    ClearRemoteSyncStateResult, RemoteResetInput, RemoteResetReplacement, clear_remote_sync_state,
};

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

pub(crate) struct RemoteResetReplacementCore<'a> {
    pub(crate) organization_id: &'a str,
    pub(crate) root_container_id: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) identity_trust_domain: Option<&'a str>,
}

fn resolve_replacement_core<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    state: &WasmEngineState,
    rep: &RemoteResetReplacementCore<'_>,
) -> Result<RemoteResetReplacement, (&'static str, String)> {
    let trust_domain = match rep.identity_trust_domain {
        Some(td) => td.to_owned(),
        None => state
            .sync
            .as_ref()
            .map(|s| s.engine.config().api_origin.clone())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "Purged organization recovery requires an identity trust domain".to_owned(),
                )
            })?,
    };
    let row = get_user_device_enrollment(storage, &trust_domain, rep.user_id)
        .map_err(crate::cmd_errors::repo_err)?
        .filter(|r| r.status == DeviceEnrollmentStatus::Enrolled)
        .ok_or_else(|| {
            (
                "enrollment_required",
                "Purged organization recovery requires an enrolled user device encryption key"
                    .to_owned(),
            )
        })?;
    let secrets = decode_key_epoch_secrets(&row.key_epoch_secrets)
        .map_err(|e| ("crypto_error", e.to_string()))?;
    let id_derivation_secret = secrets.into_iter().next().ok_or_else(|| {
        (
            "enrollment_required",
            "Purged organization recovery requires an enrolled user device encryption key"
                .to_owned(),
        )
    })?;
    // Its founder is stored once this device has verified who signed the replacement.
    let founder = get_organization_founder(storage, rep.organization_id)
        .map_err(crate::cmd_errors::repo_err)?;
    if founder.is_none_or(|pin| pin.user_id != rep.user_id) {
        return Err((
            "replacement_unverified",
            "This device has not verified that the user founded the replacement organization"
                .to_owned(),
        ));
    }
    Ok(RemoteResetReplacement {
        organization_id: rep.organization_id.to_owned(),
        root_container_id: rep.root_container_id.to_owned(),
        id_derivation_secret,
    })
}

/// Drops queued, parked, and in-flight sync lanes whose target document or
/// metadata record was cleared by `clearRemoteSyncState`.
fn drop_reset_sync_lanes<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    sync: &mut crate::sync::sync_runtime::WasmSyncRuntime,
) {
    let app_kind = sync.engine.config().app_kind.clone();
    let meta_kind = tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
    let mut tracked: Vec<(String, String, String)> = sync
        .engine
        .tracked_document_lane_pairs(true)
        .into_iter()
        .map(|(is_meta, lid, did)| {
            (
                if is_meta {
                    meta_kind.to_owned()
                } else {
                    app_kind.clone()
                },
                lid,
                did,
            )
        })
        .collect();
    for (op_kind, lid, did) in sync.driver.in_flight_live_document_ops() {
        let lookup_kind = if op_kind.is_empty() {
            app_kind.clone()
        } else {
            op_kind.to_owned()
        };
        let entry = (lookup_kind, lid.to_owned(), did.to_owned());
        if !tracked.contains(&entry) {
            tracked.push(entry);
        }
    }
    let mut reset_meta_cids = tearleads_core::canonical::StringSet::new();
    for (lookup_kind, lid, did) in tracked {
        let is_metadata = lookup_kind == meta_kind;
        let reset_in_storage = if is_metadata {
            tearleads_client::repos::containers::get_container(storage, &lid).is_ok_and(|ctr| {
                ctr.is_none_or(|c| c.metadata_document_id.as_deref() != Some(did.as_str()))
            })
        } else {
            tearleads_client::repos::documents::get_document(storage, &lookup_kind, &lid).is_ok_and(
                |doc| doc.is_none_or(|doc| doc.document_id.as_deref() != Some(did.as_str())),
            )
        };
        let drop_lane = reset_in_storage
            && tearleads_engine::sync::false_deletions::doubtful_deletion_organizations(
                storage, &did,
            )
            .is_ok_and(|orgs| orgs.is_empty());
        if drop_lane {
            if is_metadata {
                let _ = reset_meta_cids.insert(lid.clone());
            } else {
                sync.engine.drop_document_lanes(&lid, Some(&did));
            }
            sync.driver.cancel_inflight_document_op(&lid, Some(&did));
        }
    }
    if !reset_meta_cids.is_empty() {
        sync.engine.drop_container_lanes(&reset_meta_cids);
    }
}

/// Core pure-local `clearRemoteSyncState` shared by Protobuf and JSON handlers.
pub(crate) fn clear_remote_sync_state_core<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    organization_id: &str,
    now_iso: Option<&str>,
    replacement_in: Option<&RemoteResetReplacementCore<'_>>,
) -> Result<ClearRemoteSyncStateResult, (&'static str, String)> {
    let _ = crate::documents::commands_sessions_history::flush_deferred_search_indexes_core(
        host,
        &mut state.editing_sessions,
    );
    let effective_now = now_iso.map_or_else(|| format_epoch_ms_iso(host.now_ms()), str::to_owned);
    let mut storage = HostStoragePort::new(host);
    let replacement = match replacement_in {
        Some(rep) => Some(resolve_replacement_core(&mut storage, state, rep)?),
        None => None,
    };
    let mut rng = HostRng::new(host);
    let res = clear_remote_sync_state(
        &mut storage,
        &mut rng,
        &RemoteResetInput {
            organization_id: organization_id.to_owned(),
            replacement,
        },
        &effective_now,
    )
    .map_err(|e| crate::cmd_errors::tagged_err("remote_reset_error", e))?;

    state.primary_doc_cache.clear();
    state.slice_badge_counts.clear();
    if let Some(sync) = state.sync.as_mut() {
        sync.pending_document_syncs.clear();
        sync.pending_metadata_syncs.clear();
        sync.pending_attachment_syncs.clear();
        drop_reset_sync_lanes(&mut storage, sync);
        sync.held_by_moves.clear();
        sync.org_read_model_syncs.clear_org(organization_id);
        let pause_unread = matches!(
            sync.engine.pause_read_state(),
            tearleads_client::sync::pauses::OrganizationSyncPauseRead::Unread
        );
        if replacement_in.is_none()
            && sync.is_realtime_acknowledged()
            && sync.active_organization_id() == Some(organization_id)
            && (pause_unread || !sync.engine.is_organization_sync_blocked(organization_id))
        {
            sync.org_read_model_syncs
                .enqueue_hint(organization_id, None);
        }
        let _ = sync.checks.leave_requests.remove(organization_id);
        sync.checks.group_names.start_over(organization_id);
        sync.checks.org_policy_warm.start_over(organization_id);
        *sync.engine.held_citations_mut() = HeldProjectionCitations::default();
        // The replaced organization is gone, and its root with it.
        if replacement_in.is_some()
            && sync
                .session_root_binding
                .as_ref()
                .is_some_and(|(_, bound, _)| bound == organization_id)
        {
            sync.session_root_binding = None;
        }
        if let Some(exec) = sync.executor.as_mut() {
            exec.clear_prefetched_doc_caches();
        }
    }
    Ok(res)
}

/// Pure-local command: `clearRemoteSyncState`.
#[cfg(test)]
pub(crate) fn cmd_clear_remote_sync_state<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let organization_id = req_str(params, "organizationId")?;
    let now_iso = opt_str(params, "nowIso")?;
    let replacement = match params.get("replacement") {
        None | Some(Value::Null) => None,
        Some(rep_val) if rep_val.is_object() => Some(RemoteResetReplacementCore {
            organization_id: req_str(rep_val, "organizationId")?,
            root_container_id: req_str(rep_val, "rootContainerId")?,
            user_id: req_str(rep_val, "userId")?,
            identity_trust_domain: opt_str(rep_val, "identityTrustDomain")?,
        }),
        Some(_) => {
            return Err((
                "invalid_params",
                "optional field 'replacement' must be a JSON object".to_owned(),
            ));
        }
    };
    let res =
        clear_remote_sync_state_core(host, state, organization_id, now_iso, replacement.as_ref())?;
    Ok(json!({
        "clearedContainerCreateIntentCount": res.cleared_container_create_intent_count,
        "clearedContainerMoveIntentCount": res.cleared_container_move_intent_count,
        "clearedDocumentMoveIntentCount": res.cleared_document_move_intent_count,
        "clearedPrincipalPolicyCount": res.cleared_principal_policy_count,
        "clearedSyncCursorCount": res.cleared_sync_cursor_count,
        "queuedAttachmentUploadCount": res.queued_attachment_upload_count,
        "queuedContainerCreateCount": res.queued_container_create_count,
        "queuedDocumentUpdateCount": res.queued_document_update_count,
        "resetContainerCount": res.reset_container_count,
        "resetDocumentCount": res.reset_document_count,
    }))
}
