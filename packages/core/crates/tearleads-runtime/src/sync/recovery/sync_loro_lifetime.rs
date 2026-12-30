//! Host-supplied Loro crash-window policy, stable lifetime ID, and positive
//! visibility-marker reconciliation for [`WasmSyncRuntime`]
//! (`VoidUpdateProgress.tla`, `#3194`).

use tearleads_client::repos::document_runtime::{
    delete_loro_windows_for_lifetime, list_foreign_loro_window_lifetimes,
};
use tearleads_client::repos::run_in_savepoint;
use tearleads_core::canonical::StringSet;
use tearleads_engine::sync::document_loro_isolation::LoroWindowPolicy;
use tearleads_engine::sync::document_push::random_uuid_v4;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_proto::engine::v1::{
    LoroWindowPolicy as ProtoLoroWindowPolicy, SyncLoroLifetimeConfig,
};

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::proto_dispatch::{EngineProtoError, require_non_empty, validate_opt_non_empty};
use crate::session_state::WasmEngineState;

/// Parsed host Loro lifetime configuration held by [`crate::sync::sync_runtime::WasmSyncRuntime`]
/// and applied when constructing the sync executor.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SyncLoroLifetimeHostConfig {
    pub(crate) policy: LoroWindowPolicy,
    pub(crate) lifetime_id: Option<String>,
    pub(crate) confirmed_visible_lifetimes: StringSet,
}

impl SyncLoroLifetimeHostConfig {
    /// Carries policy, lifetime ID, and confirmed-visible markers from a prior
    /// `WasmSyncRuntime` in the same process.
    pub(crate) fn carry_from(
        &mut self,
        prev: &Self,
        prev_lifetime_id: Option<String>,
        has_explicit_config: bool,
    ) {
        if !has_explicit_config {
            *self = prev.clone();
            if self.lifetime_id.is_none() {
                self.lifetime_id = prev_lifetime_id;
            }
            return;
        }
        if self.lifetime_id.is_none() {
            self.lifetime_id = prev_lifetime_id;
        }
    }
}

fn parse_policy(raw: i32) -> Result<LoroWindowPolicy, EngineProtoError> {
    match ProtoLoroWindowPolicy::try_from(raw) {
        Ok(ProtoLoroWindowPolicy::Unspecified | ProtoLoroWindowPolicy::IsolateOnly) => {
            Ok(LoroWindowPolicy::IsolateOnly)
        }
        Ok(ProtoLoroWindowPolicy::Disabled) => Ok(LoroWindowPolicy::Disabled),
        Ok(ProtoLoroWindowPolicy::CountVisibleDeaths) => Ok(LoroWindowPolicy::CountVisibleDeaths),
        Err(_) => Err(EngineProtoError::invalid_argument(
            "unsupported loroLifetime.policy enum value",
        )),
    }
}

/// Validates and decodes an optional Protobuf [`SyncLoroLifetimeConfig`].
///
/// Hosts enabling [`LoroWindowPolicy::CountVisibleDeaths`] MUST supply a
/// non-empty `lifetime_id` matching the positive visibility marker they write.
pub(crate) fn parse_loro_lifetime_config(
    raw: Option<&SyncLoroLifetimeConfig>,
) -> Result<Option<SyncLoroLifetimeHostConfig>, EngineProtoError> {
    let Some(cfg) = raw else {
        return Ok(None);
    };
    let policy = parse_policy(cfg.policy)?;
    let lifetime_id =
        validate_opt_non_empty(cfg.lifetime_id.as_deref(), "loroLifetime.lifetimeId")?
            .map(str::to_owned);
    if policy == LoroWindowPolicy::CountVisibleDeaths && lifetime_id.is_none() {
        return Err(EngineProtoError::invalid_argument(
            "loroLifetime.lifetimeId is required when policy is COUNT_VISIBLE_DEATHS",
        ));
    }
    let own = lifetime_id.as_deref();
    let mut confirmed_visible_lifetimes = StringSet::new();
    for entry in &cfg.confirmed_visible_lifetimes {
        let id = require_non_empty(entry, "loroLifetime.confirmedVisibleLifetimes[]")?;
        if Some(id) != own {
            let _ = confirmed_visible_lifetimes.insert(id.to_owned());
        }
    }
    Ok(Some(SyncLoroLifetimeHostConfig {
        policy,
        lifetime_id,
        confirmed_visible_lifetimes,
    }))
}

/// Atomically reconciles positive visibility markers against durable
/// `document_loro_windows` rows under [`LoroWindowPolicy::CountVisibleDeaths`].
///
/// Any foreign row whose `lifetime_id` is NOT in `confirmed_visible_lifetimes`
/// either ended cleanly / while hidden (`HiddenKill`) or lost storage
/// confirmation and is discarded immediately (failing closed so storage errors
/// never count hidden kills). Confirmed foreign rows remain intact and their
/// `lifetime_id`s are returned so the host retains their visibility markers
/// until a later claim consumes the rows.
pub(crate) fn reconcile_loro_lifetimes_in_storage<H: EngineHostCallbacks>(
    host: &H,
    cfg: &SyncLoroLifetimeHostConfig,
) -> Result<Vec<String>, EngineProtoError> {
    if cfg.policy != LoroWindowPolicy::CountVisibleDeaths {
        return Ok(Vec::new());
    }
    let own = cfg.lifetime_id.as_deref().unwrap_or("");
    let mut storage = HostStoragePort::new(host);
    run_in_savepoint(&mut storage, "reconcile_loro_lifetimes", |tx| {
        let foreign_ids = list_foreign_loro_window_lifetimes(tx, own)?;
        let mut retained = Vec::new();
        for id in foreign_ids {
            if cfg.confirmed_visible_lifetimes.contains(&id) {
                retained.push(id);
            } else {
                let _ = delete_loro_windows_for_lifetime(tx, &id)?;
            }
        }
        Ok(retained)
    })
    .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))
}

/// Applies `cfg` (policy and host-supplied or randomly minted `lifetime_id`)
/// to a freshly constructed [`DefaultSyncLaneExecutor`].
pub(crate) fn apply_loro_lifetime_config_to_executor<H: EngineHostCallbacks>(
    host: &H,
    executor: &mut DefaultSyncLaneExecutor,
    cfg: &SyncLoroLifetimeHostConfig,
) {
    executor.set_loro_window_policy(cfg.policy);
    if let Some(id) = cfg.lifetime_id.as_deref() {
        executor.set_loro_lifetime_id(id);
    } else if let Ok(lifetime_id) = random_uuid_v4(&mut HostRng::new(host)) {
        executor.set_loro_lifetime_id(lifetime_id);
    }
}

/// Best-effort clean-exit cleanup of any `document_loro_windows` rows owned by
/// this handle's current Loro lifetime. Native hosts call this ONLY on a clean
/// handle close (never after an unwind/poisoned lock), so a clean OS quit never
/// leaves countable windows behind while an abort or unwind preserves them.
pub fn clear_own_loro_windows_on_clean_close<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
) {
    let lifetime_id = state.sync.as_ref().and_then(|rt| {
        rt.executor
            .as_ref()
            .and_then(|exec| exec.loro_lifetime_id())
            .or(rt.loro_lifetime.lifetime_id.as_deref())
    });
    if let Some(lid) = lifetime_id
        && !lid.is_empty()
    {
        let mut storage = HostStoragePort::new(host);
        let _ = delete_loro_windows_for_lifetime(&mut storage, lid);
    }
}
