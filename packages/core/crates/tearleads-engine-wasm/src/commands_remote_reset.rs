//! Local `clearRemoteSyncState` command executing atomic SQLite remote-sync
//! reset / purged personal-organization replacement rebind and clearing
//! in-memory engine projection caches.

use serde_json::{Value, json};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::decode_key_epoch_secrets;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::remote_reset::{
    RemoteResetInput, RemoteResetReplacement, clear_remote_sync_state,
};

use crate::commands::{opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort, format_epoch_ms_iso};
use crate::session_state::WasmEngineState;

fn resolve_replacement<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    state: &WasmEngineState,
    rep_val: &Value,
) -> Result<RemoteResetReplacement, (&'static str, String)> {
    let organization_id = req_str(rep_val, "organizationId")?.to_owned();
    let root_container_id = req_str(rep_val, "rootContainerId")?.to_owned();
    let user_id = req_str(rep_val, "userId")?;
    let trust_domain = match opt_str(rep_val, "identityTrustDomain")? {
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
    let row = get_user_device_enrollment(storage, &trust_domain, user_id)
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
    Ok(RemoteResetReplacement {
        organization_id,
        root_container_id,
        id_derivation_secret,
    })
}

/// Pure-local command: `clearRemoteSyncState`.
pub(crate) fn cmd_clear_remote_sync_state<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let organization_id = req_str(params, "organizationId")?.to_owned();
    let now_iso = opt_str(params, "nowIso")?
        .map_or_else(|| format_epoch_ms_iso(host.now_ms()), str::to_owned);
    let mut storage = HostStoragePort::new(host);
    let replacement = match params.get("replacement") {
        None | Some(Value::Null) => None,
        Some(rep_val) if rep_val.is_object() => {
            Some(resolve_replacement(&mut storage, state, rep_val)?)
        }
        Some(_) => {
            return Err((
                "invalid_params",
                "optional field 'replacement' must be a JSON object".to_owned(),
            ));
        }
    };
    let mut rng = HostRng::new(host);
    let res = clear_remote_sync_state(
        &mut storage,
        &mut rng,
        &RemoteResetInput {
            organization_id: organization_id.clone(),
            replacement,
        },
        &now_iso,
    )
    .map_err(|e| ("remote_reset_error", e.to_string()))?;

    state.primary_doc_cache.clear();
    state.slice_badge_counts.clear();
    if let Some(sync) = state.sync.as_mut() {
        sync.pending_document_syncs.clear();
        sync.pending_metadata_syncs.clear();
        sync.pending_attachment_syncs.clear();
        let _ = sync.pending_org_read_model_syncs.remove(&organization_id);
        *sync.engine.held_citations_mut() = HeldProjectionCitations::default();
        if let Some(exec) = sync.executor.as_mut() {
            exec.clear_prefetched_doc_caches();
        }
    }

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
