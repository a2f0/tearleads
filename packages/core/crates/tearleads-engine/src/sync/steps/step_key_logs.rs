//! Resumable key-log pagination (`KeyLogFetchStep`) and container KEK
//! path/history hydration (`HydrateContainerKeksStep`).

use std::collections::VecDeque;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use zeroize::Zeroizing;

use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, req_field,
};
use crate::sync::ids::ContainerId;
use crate::sync::keys::crypto_kek::compute_container_kek_material_id;
use crate::sync::mutations::wraps::unwrap_container_kek_path_for_mutation;
use crate::sync::projections::{
    ContainerKekRecoveryInput, KeyLogSpec, MAX_CONTAINER_KEK_WRAPS_PER_EPOCH, MAX_KEY_LOG_PAGES,
    build_key_log_path, parse_container_kek_log_epochs, parse_key_log_page,
    parse_optional_container_kek_keyring, recover_container_kek_epochs,
};
use crate::sync::steps::policy::step_self_keys::SelfKeyEpochRefreshStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::{SyncError, validate_path_segment};

/// Kind of key log fetched by [`KeyLogFetchStep`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum KeyLogKind {
    ContainerKek,
    DocumentDek,
}

/// Resumable paginated key-log fetcher (`GET /containers/{id}/kek-log` or
/// `GET /documents/{id}/dek-log`).
#[derive(Debug)]
pub(in crate::sync) struct KeyLogFetchStep {
    kind: KeyLogKind,
    object_id: String,
    keyring_for_epoch: Option<u32>,
    cursor: Option<u32>,
    last_epoch: u32,
    keyrings_seen: usize,
    pages_fetched: usize,
    all_epochs: Vec<Value>,
    awaiting: bool,
}

impl KeyLogFetchStep {
    pub(in crate::sync) fn new(
        kind: KeyLogKind,
        object_id: String,
        after_key_epoch: Option<u32>,
        keyring_for_epoch: Option<u32>,
    ) -> Result<Self, SyncError> {
        let label = match kind {
            KeyLogKind::ContainerKek => "containerId",
            KeyLogKind::DocumentDek => "documentId",
        };
        validate_path_segment(&object_id, label)?;
        Ok(Self {
            kind,
            object_id,
            keyring_for_epoch,
            cursor: after_key_epoch,
            last_epoch: after_key_epoch.unwrap_or(0),
            keyrings_seen: 0,
            pages_fetched: 0,
            all_epochs: Vec::new(),
            awaiting: false,
        })
    }

    #[inline(never)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Vec<Value>>, SyncError> {
        let spec = match self.kind {
            KeyLogKind::ContainerKek => KeyLogSpec {
                label: "container KEK log",
                base_path: format!("/containers/{}/kek-log", self.object_id),
                id_field: "containerId",
                expected_id: &self.object_id,
                epoch_field: "containerKeyEpoch",
                keyring_field: "keyring",
                max_wraps: Some(MAX_CONTAINER_KEK_WRAPS_PER_EPOCH),
            },
            KeyLogKind::DocumentDek => KeyLogSpec {
                label: "document DEK log",
                base_path: format!("/documents/{}/dek-log", self.object_id),
                id_field: "documentId",
                expected_id: &self.object_id,
                epoch_field: "contentKeyEpoch",
                keyring_field: "sealedKeyring",
                max_wraps: None,
            },
        };
        if self.awaiting {
            let raw = require_incoming_response(incoming.take(), "key_log_fetch")?;
            let resp = decode_step_json_response(raw)?;
            self.awaiting = false;
            self.pages_fetched = self.pages_fetched.saturating_add(1);
            let has_more = parse_key_log_page(
                &spec,
                &resp,
                &mut self.last_epoch,
                &mut self.keyrings_seen,
                &mut self.all_epochs,
            )?;
            if !has_more {
                return Ok(SyncStepProgress::Done(std::mem::take(&mut self.all_epochs)));
            }
            self.cursor = Some(self.last_epoch);
        }
        if self.pages_fetched >= MAX_KEY_LOG_PAGES {
            return Err(SyncError::Protocol(format!(
                "{} pagination exceeded {MAX_KEY_LOG_PAGES} pages",
                spec.label
            )));
        }
        let path = build_key_log_path(&spec.base_path, self.cursor, self.keyring_for_epoch);
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
        self.awaiting = true;
        Ok(SyncStepProgress::NeedHttp(req))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KekHydrationMode {
    CurrentOnly,
    CachedHistory,
    ForceAllLogs,
}

struct PendingKekPathRecovery {
    container_id: String,
    leaf_ep: u32,
    leaf_ep_id: String,
    leaf_kek: Zeroizing<[u8; 32]>,
    leaf_keyring: Option<Value>,
    parent_keks: tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)>,
    record_recovered_epoch: bool,
}

struct HydrateKeksWork {
    queue: VecDeque<Value>,
    any_ok: bool,
    first_err: Option<SyncError>,
}

enum HydrateKeksPhase {
    Init,
    NextPath(HydrateKeksWork),
    FetchLog {
        work: HydrateKeksWork,
        rec: Box<PendingKekPathRecovery>,
        fetch: Box<KeyLogFetchStep>,
    },
    RefreshSelfKeys {
        fallback_err: SyncError,
        refresh: Box<SelfKeyEpochRefreshStep>,
    },
    Done,
}

/// Resumable step sub-machine unwrapping current container KEKs along a
/// verified document projection's `authorizingContainerPaths` and optionally
/// fetching `/containers/{cid}/kek-log` history pages.
pub(in crate::sync) struct HydrateContainerKeksStep {
    mode: KekHydrationMode,
    doc_projection: Value,
    refreshed_self_keys: bool,
    phase: HydrateKeksPhase,
}

impl fmt::Debug for HydrateContainerKeksStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let remaining = match &self.phase {
            HydrateKeksPhase::Init
            | HydrateKeksPhase::RefreshSelfKeys { .. }
            | HydrateKeksPhase::Done => 0,
            HydrateKeksPhase::NextPath(w) | HydrateKeksPhase::FetchLog { work: w, .. } => {
                w.queue.len()
            }
        };
        f.debug_struct("HydrateContainerKeksStep")
            .field("mode", &self.mode)
            .field("remaining_paths", &remaining)
            .finish_non_exhaustive()
    }
}

impl HydrateContainerKeksStep {
    #[must_use]
    pub(in crate::sync) fn new(
        doc_projection: Value,
        recover_history: bool,
        force_all_logs: bool,
    ) -> Self {
        let mode = if force_all_logs {
            KekHydrationMode::ForceAllLogs
        } else if recover_history {
            KekHydrationMode::CachedHistory
        } else {
            KekHydrationMode::CurrentOnly
        };
        Self {
            mode,
            doc_projection,
            refreshed_self_keys: false,
            phase: HydrateKeksPhase::Init,
        }
    }

    #[inline(never)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, HydrateKeksPhase::Done) {
                HydrateKeksPhase::Init => {
                    self.phase = self.init_paths(deps)?;
                }
                HydrateKeksPhase::FetchLog {
                    mut work,
                    rec,
                    mut fetch,
                } => match fetch.step(deps, incoming.take()) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = HydrateKeksPhase::FetchLog { work, rec, fetch };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(log_epochs)) => {
                        Self::apply_recovered_log(deps, &mut work, &rec, &log_epochs)?;
                        self.phase = HydrateKeksPhase::NextPath(work);
                    }
                    Err(err) => {
                        if work.first_err.is_none() {
                            work.first_err = Some(err);
                        }
                        self.phase = HydrateKeksPhase::NextPath(work);
                    }
                },
                HydrateKeksPhase::RefreshSelfKeys {
                    fallback_err,
                    mut refresh,
                } => match refresh.step(deps, incoming.take()) {
                    Ok(SyncStepProgress::NeedHttp(req)) => {
                        self.phase = HydrateKeksPhase::RefreshSelfKeys {
                            fallback_err,
                            refresh,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    Ok(SyncStepProgress::Done(true)) => self.phase = HydrateKeksPhase::Init,
                    Ok(SyncStepProgress::Done(false)) => return Err(fallback_err),
                    Err(err) => return Err(err),
                },
                HydrateKeksPhase::NextPath(mut work) => {
                    if let Some(done) = self.step_next_path(deps, &mut work)? {
                        return Ok(done);
                    }
                }
                HydrateKeksPhase::Done => return Ok(SyncStepProgress::Done(())),
            }
        }
    }

    fn init_paths<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<HydrateKeksPhase, SyncError> {
        let collected = collect_document_container_keks(
            deps.crypto,
            &self.doc_projection,
            deps.exec.caller_keys(),
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in collected {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
        let mut queue = VecDeque::new();
        if let Some(paths) = self
            .doc_projection
            .get("authorizingContainerPaths")
            .and_then(Value::as_array)
        {
            queue.extend(paths.iter().cloned());
        }
        Ok(HydrateKeksPhase::NextPath(HydrateKeksWork {
            queue,
            any_ok: false,
            first_err: None,
        }))
    }

    fn step_next_path<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        work: &mut HydrateKeksWork,
    ) -> Result<Option<SyncStepProgress<()>>, SyncError> {
        let Some(path_proj) = work.queue.pop_front() else {
            if !work.any_ok
                && let Some(err) = work.first_err.take()
            {
                if !self.refreshed_self_keys {
                    self.refreshed_self_keys = true;
                    self.phase = HydrateKeksPhase::RefreshSelfKeys {
                        fallback_err: err,
                        refresh: Box::new(SelfKeyEpochRefreshStep::new()),
                    };
                    return Ok(None);
                }
                return Err(err);
            }
            return Ok(Some(SyncStepProgress::Done(())));
        };
        let owned = std::mem::replace(
            work,
            HydrateKeksWork {
                queue: VecDeque::new(),
                any_ok: false,
                first_err: None,
            },
        );
        self.phase = match self.process_one_path(deps, &path_proj) {
            Ok(Some((rec, fetch))) => HydrateKeksPhase::FetchLog {
                work: owned,
                rec: Box::new(rec),
                fetch: Box::new(fetch),
            },
            Ok(None) => {
                let mut next = owned;
                next.any_ok = true;
                HydrateKeksPhase::NextPath(next)
            }
            Err(err) => {
                let mut next = owned;
                if next.first_err.is_none() {
                    next.first_err = Some(err);
                }
                HydrateKeksPhase::NextPath(next)
            }
        };
        Ok(None)
    }

    fn apply_recovered_log<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        work: &mut HydrateKeksWork,
        rec: &PendingKekPathRecovery,
        log_epochs: &[Value],
    ) -> Result<(), SyncError> {
        let recovered = parse_container_kek_log_epochs(log_epochs).and_then(|parsed_epochs| {
            let keyring = parse_optional_container_kek_keyring(rec.leaf_keyring.as_ref());
            recover_container_kek_epochs(
                deps.crypto,
                &ContainerKekRecoveryInput {
                    container_id: ContainerId::new(&rec.container_id),
                    current_epoch: rec.leaf_ep,
                    current_epoch_id: &rec.leaf_ep_id,
                    current_kek: &rec.leaf_kek,
                    current_keyring: keyring.as_ref(),
                    log_epochs: &parsed_epochs,
                    parent_keks_by_epoch_id: &rec.parent_keks,
                },
            )
        });
        match recovered {
            Ok(recovered) => {
                for (ep, kek) in recovered.by_epoch {
                    let ep_id = compute_container_kek_material_id(&rec.container_id, ep, &kek)?;
                    let _ = deps.exec.known_container_keks_mut().insert(ep_id, kek);
                }
                if rec.record_recovered_epoch {
                    let _ = deps
                        .exec
                        .recovered_kek_log_epochs_mut()
                        .insert(rec.container_id.clone(), rec.leaf_ep);
                }
                work.any_ok = true;
            }
            Err(err) if work.first_err.is_none() => work.first_err = Some(err),
            Err(_) => {}
        }
        Ok(())
    }

    fn process_one_path<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        path_proj: &Value,
    ) -> Result<Option<(PendingKekPathRecovery, KeyLogFetchStep)>, SyncError> {
        let leaf = path_proj
            .get("containerKeks")
            .and_then(Value::as_array)
            .and_then(|a| a.last());
        let cid_opt = leaf
            .and_then(|k| k.get("containerId"))
            .and_then(Value::as_str);
        let ep_opt = leaf
            .and_then(|k| k.get("containerKeyEpoch"))
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let need_log = match self.mode {
            KekHydrationMode::ForceAllLogs => ep_opt.is_some_and(|e| e > 1),
            KekHydrationMode::CachedHistory => ep_opt.is_some_and(|e| {
                e > 1
                    && cid_opt.is_some_and(|id| {
                        deps.exec
                            .recovered_kek_log_epochs_mut()
                            .get(id)
                            .copied()
                            .is_none_or(|prev| prev < e)
                    })
            }),
            KekHydrationMode::CurrentOnly => false,
        };
        if self.mode == KekHydrationMode::CachedHistory && !need_log {
            return Ok(None);
        }
        let caller = deps.exec.caller_keys().clone();
        let unwrapped = unwrap_container_kek_path_for_mutation(
            deps.crypto,
            path_proj,
            &caller,
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in unwrapped {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
        let keks_arr = path_proj
            .get("containerKeks")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
            .ok_or_else(|| SyncError::protocol("container projection missing containerKeks"))?;
        let leaf_kek_level = keks_arr
            .last()
            .ok_or_else(|| SyncError::protocol("container projection missing leaf KEK"))?;
        let cid = req_field(leaf_kek_level, "containerId", "leaf containerKek")?.to_owned();
        let leaf_ep_id =
            req_field(leaf_kek_level, "containerKeyEpochId", "leaf containerKek")?.to_owned();
        let leaf_ep = u32::try_from(
            leaf_kek_level
                .get("containerKeyEpoch")
                .and_then(Value::as_u64)
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    SyncError::protocol("leaf containerKek missing containerKeyEpoch")
                })?,
        )
        .map_err(|_| SyncError::protocol("containerKeyEpoch exceeds u32"))?;
        let leaf_kek = deps
            .exec
            .known_container_keks()
            .get(&leaf_ep_id)
            .cloned()
            .ok_or_else(|| {
                SyncError::Crypto(format!("failed to unwrap leaf KEK for container {cid}"))
            })?;
        if !need_log || leaf_ep <= 1 {
            return Ok(None);
        }
        let mut parent_keks: tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)> =
            tearleads_core::canonical::StringMap::new();
        for anc in keks_arr.iter().take(keks_arr.len().saturating_sub(1)) {
            if let (Some(anc_cid), Some(anc_ep_id)) = (
                anc.get("containerId").and_then(Value::as_str),
                anc.get("containerKeyEpochId").and_then(Value::as_str),
            ) && let Some(anc_kek) = deps.exec.known_container_keks().get(anc_ep_id)
            {
                let _ =
                    parent_keks.insert(anc_ep_id.to_owned(), (anc_cid.to_owned(), anc_kek.clone()));
            }
        }
        let fetch =
            KeyLogFetchStep::new(KeyLogKind::ContainerKek, cid.clone(), None, Some(leaf_ep))?;
        Ok(Some((
            PendingKekPathRecovery {
                container_id: cid,
                leaf_ep,
                leaf_ep_id,
                leaf_kek,
                leaf_keyring: leaf_kek_level.get("keyring").cloned(),
                parent_keks,
                record_recovered_epoch: self.mode != KekHydrationMode::ForceAllLogs,
            },
            fetch,
        )))
    }
}
