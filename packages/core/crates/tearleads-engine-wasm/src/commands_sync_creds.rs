//! Command handler for `syncInstallCredentials`, wiring authenticated author,
//! unwrap keys, optional runtime peer seed, and trust maps into
//! `WasmSyncRuntime`'s [`DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::derive_record_peer_id;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;

use crate::commands::opt_str;
use crate::commands_remote_containers_parse::{
    parse_author, parse_caller_keys, parse_group_policies, parse_known_keks,
    parse_signer_public_keys, parse_user_targets,
};
use crate::session_state::WasmEngineState;

pub(crate) fn cmd_sync_install_credentials(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let runtime = state.sync.as_mut().ok_or_else(|| {
        (
            "sync_not_initialized",
            "sync runtime is not initialized; call syncInit first".to_owned(),
        )
    })?;
    if runtime.engine.lifecycle() != SyncEngineLifecycle::Active {
        return Err((
            "sync_logged_out",
            "cannot install sync credentials after logout".to_owned(),
        ));
    }
    let author = parse_author(params)?;
    let cfg = runtime.engine.config();
    if author.signer_user_id != cfg.user_id {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerUserId '{}' does not match syncInit userId '{}'",
                author.signer_user_id, cfg.user_id
            ),
        ));
    }
    if author.signer_device_id != cfg.device_id {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerDeviceId '{}' does not match syncInit deviceId '{}'",
                author.signer_device_id, cfg.device_id
            ),
        ));
    }
    let caller_keys = parse_caller_keys(params)?;
    let user_targets = parse_user_targets(params)?;
    let group_policies = parse_group_policies(params)?;
    let signer_public_keys = parse_signer_public_keys(params)?;
    let known_keks = parse_known_keks(params)?;
    let runtime_peer_seed = opt_str(params, "runtimePeerSeed")?;
    let explicit_peer_id = match params.get("peerId") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(raw.as_u64().filter(|&id| id > 0).ok_or_else(|| {
            (
                "invalid_params",
                "'peerId' must be a positive integer".to_owned(),
            )
        })?),
    };
    let peer_id = match (explicit_peer_id, runtime_peer_seed) {
        (Some(id), _) => id,
        (None, Some(seed)) => {
            derive_record_peer_id(seed, Some(&author.signer_user_id), "__executor__", None)
                .map_err(|e| ("crdt_error", e.to_string()))?
        }
        (None, None) => {
            return Err((
                "invalid_params",
                "syncInstallCredentials requires non-empty 'runtimePeerSeed' or positive 'peerId'"
                    .to_owned(),
            ));
        }
    };

    let mut executor =
        DefaultSyncLaneExecutor::new(author, caller_keys, cfg.app_kind.clone(), peer_id);
    if let Some(seed) = runtime_peer_seed {
        executor.set_runtime_peer_seed(Some(seed.to_owned()));
    }
    for target in user_targets.into_values() {
        executor.register_user_target(target);
    }
    for policy in group_policies.into_values() {
        executor.register_group_policy(policy);
    }
    for (identity, pk) in signer_public_keys {
        executor
            .register_trusted_signer_key(identity, pk)
            .map_err(|e| ("invalid_params", e.to_string()))?;
    }
    for (epoch_id, kek) in known_keks {
        let _ = executor.known_container_keks_mut().insert(epoch_id, kek);
    }

    runtime.install_credentials(executor);
    Ok(runtime.status_json(&[]))
}
