//! Command handler for `syncInstallCredentials`, wiring authenticated author,
//! unwrap keys, optional runtime peer seed, and trust maps into
//! `WasmSyncRuntime`'s [`DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SECRET_KEY_BYTES};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::derive_record_peer_id;
use tearleads_engine::sync::document_sync_wire::WriterKeyIdentity;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;

use crate::commands::req_str;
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
    if author.signer_public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerPublicKeyBase64 must be {ML_DSA87_PUBLIC_KEY_BYTES} bytes (got {})",
                author.signer_public_key.len()
            ),
        ));
    }
    if author.signer_secret_key.len() != ML_DSA87_SECRET_KEY_BYTES {
        return Err((
            "invalid_params",
            format!(
                "sync credentials signerSecretKeyBase64 must be {ML_DSA87_SECRET_KEY_BYTES} bytes (got {})",
                author.signer_secret_key.len()
            ),
        ));
    }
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
    let mut signer_public_keys = parse_signer_public_keys(params)?;
    let author_fp = hex_lower(&sha256_bytes(&author.signer_public_key));
    let author_id =
        WriterKeyIdentity::new(&author.signer_user_id, &author.signer_device_id, &author_fp);
    if !signer_public_keys.contains_key(&author_id) {
        let _ = signer_public_keys.insert(author_id, author.signer_public_key.clone());
    }
    let known_keks = parse_known_keks(params)?;
    let runtime_peer_seed = req_str(params, "runtimePeerSeed")?;
    let peer_id = derive_record_peer_id(
        runtime_peer_seed,
        Some(&author.signer_user_id),
        "__executor__",
        None,
    )
    .map_err(|e| ("crdt_error", e.to_string()))?;

    let mut executor =
        DefaultSyncLaneExecutor::new(author, caller_keys, cfg.app_kind.clone(), peer_id);
    executor.set_runtime_peer_seed(Some(runtime_peer_seed.to_owned()));
    for target in user_targets.into_values_vec() {
        executor.register_user_target(target);
    }
    for policy in group_policies.into_values_vec() {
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
