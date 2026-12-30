//! Host-supplied Loro crash-window policy, stable lifetime ID, and ended-lifetime
//! reconciliation for [`WasmSyncRuntime`] (`VoidUpdateProgress.tla`, `#3194`).

use tearleads_client::repos::document_runtime::{
    delete_loro_windows_for_lifetime, mark_loro_windows_not_counting,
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
    pub(crate) ended_hidden_lifetimes: StringSet,
    pub(crate) ended_failed_lifetimes: StringSet,
}

fn foreign_ids<'a>(ids: &'a StringSet, own: Option<&'a str>) -> impl Iterator<Item = &'a str> {
    ids.iter()
        .map(String::as_str)
        .filter(move |id| Some(*id) != own)
}

fn extend_excluding_own(target: &mut StringSet, source: &StringSet, own: Option<&str>) {
    for id in foreign_ids(source, own) {
        let _ = target.insert(id.to_owned());
    }
}

fn parse_ended_lifetime_ids(
    entries: &[String],
    field: &str,
    own: Option<&str>,
) -> Result<StringSet, EngineProtoError> {
    let mut set = StringSet::new();
    for entry in entries {
        let id = require_non_empty(entry, field)?;
        if Some(id) != own {
            let _ = set.insert(id.to_owned());
        }
    }
    Ok(set)
}

impl SyncLoroLifetimeHostConfig {
    /// Carries policy, lifetime ID, and ended-lifetime markers from a prior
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
        let own = self.lifetime_id.as_deref();
        extend_excluding_own(
            &mut self.ended_hidden_lifetimes,
            &prev.ended_hidden_lifetimes,
            own,
        );
        extend_excluding_own(
            &mut self.ended_failed_lifetimes,
            &prev.ended_failed_lifetimes,
            own,
        );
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
/// non-empty `lifetime_id` matching the clean-exit / hidden markers they write.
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
    let ended_hidden_lifetimes = parse_ended_lifetime_ids(
        &cfg.ended_hidden_lifetimes,
        "loroLifetime.endedHiddenLifetimes[]",
        own,
    )?;
    let ended_failed_lifetimes = parse_ended_lifetime_ids(
        &cfg.ended_failed_lifetimes,
        "loroLifetime.endedFailedLifetimes[]",
        own,
    )?;
    Ok(Some(SyncLoroLifetimeHostConfig {
        policy,
        lifetime_id,
        ended_hidden_lifetimes,
        ended_failed_lifetimes,
    }))
}

/// Atomically reconciles ended-hidden (`HiddenKill`) and ended-failed
/// (`failedInLife`) lifetime markers against durable `document_loro_windows`
/// rows so hidden orphans are discarded immediately and failed-lifetime orphans
/// are downgraded to non-counting (`counts = 0`).
pub(crate) fn reconcile_ended_loro_lifetimes_in_storage<H: EngineHostCallbacks>(
    host: &H,
    cfg: &SyncLoroLifetimeHostConfig,
) -> Result<(), EngineProtoError> {
    if cfg.ended_hidden_lifetimes.is_empty() && cfg.ended_failed_lifetimes.is_empty() {
        return Ok(());
    }
    let own = cfg.lifetime_id.as_deref();
    let mut storage = HostStoragePort::new(host);
    run_in_savepoint(&mut storage, "reconcile_ended_loro_lifetimes", |tx| {
        for id in foreign_ids(&cfg.ended_hidden_lifetimes, own) {
            let _ = delete_loro_windows_for_lifetime(tx, id)?;
        }
        for id in foreign_ids(&cfg.ended_failed_lifetimes, own) {
            let _ = mark_loro_windows_not_counting(tx, id)?;
        }
        Ok(())
    })
    .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))
}

/// Applies `cfg` (policy, host-supplied or randomly minted `lifetime_id`, and
/// ended-lifetime marker sets) to a freshly constructed [`DefaultSyncLaneExecutor`].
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
    let own = executor.loro_lifetime_id().map(str::to_owned);
    for id in foreign_ids(&cfg.ended_hidden_lifetimes, own.as_deref()) {
        executor.note_ended_hidden_lifetime(id.to_owned());
    }
    for id in foreign_ids(&cfg.ended_failed_lifetimes, own.as_deref()) {
        executor.note_ended_failed_lifetime(id.to_owned());
    }
}

/// Best-effort clean-exit cleanup of any `document_loro_windows` rows owned by
/// this handle's current Loro lifetime. Native hosts call this ONLY on a clean
/// handle close (never after an unwind/poisoned lock), so a clean OS quit never
/// leaves countable windows behind while a panic preserves them.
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
