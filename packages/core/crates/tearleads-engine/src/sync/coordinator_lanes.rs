//! Deterministic sync lane scheduler composing
//! `tearleads_client::sync::lane::{select_coordinator_lane, transition_sync_lane_run, transition_sync_lane_request}`
//! (`SyncLaneConcurrency.tla`: `BoundedWorkers`, `ExclusiveLane`,
//! `StructuralBarrier`, `BackoffIsLocal`, `TrailingRequestSurvives`).

use std::borrow::Cow;

use tearleads_core::canonical::StringMap;

use tearleads_client::sync::lane::{
    CoordinatorLaneInput, SyncLanePhase, SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRun,
    SyncLaneRunEvent, select_coordinator_lane, transition_sync_lane_request,
    transition_sync_lane_run,
};

/// Default local backoff delay applied to a failed lane (`2_000 ms`).
pub const DEFAULT_LANE_BACKOFF_MS: u64 = 2_000;
/// Maximum local backoff delay (`60_000 ms`).
pub const MAX_LANE_BACKOFF_MS: u64 = 60_000;

/// Run order of a failed lane moved to the front of its priority on reconnect.
const RETRY_FIRST_RUN_ORDER: u64 = 0;
/// Run order of a lane that has not run yet.
const NEVER_RUN_ORDER: u64 = 1;
/// Run order given to the first lane that starts.
const FIRST_RUN_ORDER: u64 = 2;

/// Typed work kind owned by one coordinator lane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncLaneKind {
    /// Structural container parent-lane crawl (`None` = root lane).
    ContainerParent {
        /// Parent container ID, or `None` for the root lane.
        parent_id: Option<String>,
    },
    /// Structural container document-listing crawl.
    ContainerDocuments {
        /// Container ID whose documents are listed.
        container_id: String,
    },
    /// Structural lane that reads the signed state of every removed folder that
    /// a listing has named again (`container_restorations`).
    ContainerRestorations,
    /// Structural local-intent replay lane (`container.create`, `container.move`, `document.placement`).
    LocalIntents,
    /// Document pull/push/tail-settlement lane (`app_kind = "documents"`).
    DocumentSync {
        /// Local document ID.
        local_id: String,
        /// Server document ID.
        document_id: String,
    },
    /// Container metadata document sync lane (`app_kind = "container-metadata"`).
    MetadataDocumentSync {
        /// Container ID (`local_id` of the metadata document).
        container_id: String,
        /// Server metadata document ID.
        document_id: String,
    },
    /// Attachment upload/hydration/detach lane.
    AttachmentSync {
        /// Local document ID.
        local_id: String,
        /// Server document ID.
        document_id: String,
    },
}

/// Names the read of the roles listed under `parent_id` in the sync status while
/// it fails. One answer can list several parents, and a parent whose roles were
/// read must not hide the failure of another.
#[must_use]
pub fn claimed_roles_failure_key(parent_id: Option<&str>) -> String {
    format!("{CLAIMED_ROLES_FAILURE}{}", parent_id.unwrap_or("root"))
}

const CLAIMED_ROLES_FAILURE: &str = "containers:claimed_roles:";

/// Names the release of held documents in the sync status while a document cannot
/// be released. Every pass over local changes looks again and clears it.
pub const HELD_BIRTHS_FAILURE_KEY: &str = "local_intents:held_births";

/// The lane whose next run settles the failure `key`.
pub(super) fn lane_key_of_failure(key: &str) -> Cow<'_, str> {
    key.strip_prefix(CLAIMED_ROLES_FAILURE)
        .map_or(Cow::Borrowed(key), |parent| {
            Cow::Owned(format!("struct:parent:{parent}"))
        })
}

impl SyncLaneKind {
    /// Canonical stable lane key.
    #[must_use]
    pub fn key(&self) -> String {
        match self {
            Self::ContainerParent { parent_id: None } => "struct:parent:root".to_owned(),
            Self::ContainerParent {
                parent_id: Some(pid),
            } => format!("struct:parent:{pid}"),
            Self::ContainerDocuments { container_id } => format!("struct:docs:{container_id}"),
            Self::ContainerRestorations => "struct:restorations".to_owned(),
            Self::LocalIntents => "struct:intents".to_owned(),
            Self::DocumentSync { document_id, .. } => format!("doc:{document_id}"),
            // A listing can give two folders one name document, and each needs
            // its own signed head.
            Self::MetadataDocumentSync {
                container_id,
                document_id,
            } => format!("meta:{container_id}:{document_id}"),
            Self::AttachmentSync { document_id, .. } => format!("blob:{document_id}"),
        }
    }

    /// Scheduling phase rank (`Structural < Document < Blob`).
    #[must_use]
    pub const fn phase(&self) -> SyncLanePhase {
        match self {
            Self::ContainerParent { .. }
            | Self::ContainerDocuments { .. }
            | Self::ContainerRestorations
            | Self::LocalIntents => SyncLanePhase::Structural,
            Self::DocumentSync { .. } | Self::MetadataDocumentSync { .. } => {
                SyncLanePhase::Document
            }
            Self::AttachmentSync { .. } => SyncLanePhase::Blob,
        }
    }

    /// Default priority within phase (lower runs first).
    #[must_use]
    pub const fn default_priority(&self) -> f64 {
        match self {
            Self::ContainerParent { parent_id: Some(_) } => 1.0,
            Self::ContainerRestorations => 1.5,
            Self::ContainerDocuments { .. } => 2.0,
            Self::LocalIntents => 2.5,
            Self::ContainerParent { parent_id: None }
            | Self::DocumentSync { .. }
            | Self::MetadataDocumentSync { .. }
            | Self::AttachmentSync { .. } => 0.0,
        }
    }
}

/// Token proving ownership of an admitted running lane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmittedLane {
    /// Stable lane key.
    pub key: String,
    /// Work kind to execute.
    pub kind: SyncLaneKind,
    /// Unique run token for settlement.
    pub token: u64,
}

#[derive(Debug, Clone)]
pub(super) struct ScheduledLane {
    pub(super) kind: SyncLaneKind,
    pub(super) run: SyncLaneRun,
    pub(super) request: SyncLaneRequest,
    priority: f64,
    pub(super) last_run_order: u64,
    registration_index: u64,
    consecutive_failures: u32,
    backoff_until_ms: Option<u64>,
}

impl ScheduledLane {
    pub(super) const fn is_running(&self) -> bool {
        matches!(self.run, SyncLaneRun::Running { .. })
    }
}

/// Deterministic coordinator lane scheduler wrapping `select_coordinator_lane`.
#[derive(Debug, Default, Clone)]
pub struct SyncLaneScheduler {
    pub(super) lanes: StringMap<ScheduledLane>,
    next_registration_index: u64,
    pub(super) next_run_order: u64,
    pub(super) next_token: u64,
    pub(super) disposed: bool,
}

impl SyncLaneScheduler {
    /// Creates an empty lane scheduler.
    #[must_use]
    pub fn new() -> Self {
        Self {
            lanes: StringMap::new(),
            next_registration_index: 1,
            next_run_order: FIRST_RUN_ORDER,
            next_token: 1,
            disposed: false,
        }
    }

    /// Removes any queued non-running document or attachment sync lanes matching
    /// `local_id` or `server_doc_id` and clears any trailing request on matching
    /// running lanes so a deleted or reset document is not re-admitted on settle.
    pub fn cancel_document_lanes(&mut self, local_id: &str, server_doc_id: Option<&str>) {
        self.lanes.retain(|_, lane| {
            let matches = match &lane.kind {
                SyncLaneKind::DocumentSync {
                    local_id: lid,
                    document_id: did,
                }
                | SyncLaneKind::AttachmentSync {
                    local_id: lid,
                    document_id: did,
                } => {
                    (!local_id.is_empty() && lid == local_id)
                        || server_doc_id.is_some_and(|sid| did == sid)
                }
                SyncLaneKind::ContainerParent { .. }
                | SyncLaneKind::ContainerDocuments { .. }
                | SyncLaneKind::ContainerRestorations
                | SyncLaneKind::LocalIntents
                | SyncLaneKind::MetadataDocumentSync { .. } => false,
            };
            if !matches {
                return true;
            }
            if lane.is_running() {
                lane.request =
                    transition_sync_lane_request(lane.request, SyncLaneRequestEvent::Clear);
                return true;
            }
            false
        });
    }

    /// Removes any queued non-running `ContainerParent` or `ContainerDocuments`
    /// lanes targeting a container ID in `deleted_ids`.
    pub fn cancel_container_lanes(&mut self, deleted_ids: &tearleads_core::canonical::StringSet) {
        self.lanes.retain(|_, lane| {
            if lane.is_running() {
                return true;
            }
            match &lane.kind {
                SyncLaneKind::ContainerParent {
                    parent_id: Some(id),
                }
                | SyncLaneKind::ContainerDocuments { container_id: id }
                | SyncLaneKind::MetadataDocumentSync {
                    container_id: id, ..
                } => !deleted_ids.contains(id),
                SyncLaneKind::ContainerParent { parent_id: None }
                | SyncLaneKind::ContainerRestorations
                | SyncLaneKind::LocalIntents
                | SyncLaneKind::DocumentSync { .. }
                | SyncLaneKind::AttachmentSync { .. } => true,
            }
        });
    }

    /// Marks the scheduler disposed (refuses new admissions).
    pub fn dispose(&mut self) {
        self.disposed = true;
    }

    /// Registers `kind` if absent (updating `kind` if refreshed) and queues an immediate pass.
    pub fn request_immediate(&mut self, kind: SyncLaneKind, priority_override: Option<f64>) {
        let default_prio = priority_override.unwrap_or_else(|| kind.default_priority());
        if let Some(entry) = self.get_or_insert_lane(kind, default_prio) {
            if let Some(p) = priority_override {
                entry.priority = p;
            }
            entry.request =
                transition_sync_lane_request(entry.request, SyncLaneRequestEvent::Request);
        }
    }

    /// Schedules a delayed pass for `kind` no earlier than `not_before_at_ms`.
    pub fn request_after(&mut self, kind: SyncLaneKind, not_before_at_ms: u64) {
        let default_prio = kind.default_priority();
        if let Some(entry) = self.get_or_insert_lane(kind, default_prio) {
            #[allow(clippy::cast_precision_loss)]
            let ts = not_before_at_ms as f64;
            entry.request = transition_sync_lane_request(
                entry.request,
                SyncLaneRequestEvent::RequestAfter {
                    not_before_at_ms: ts,
                },
            );
        }
    }

    fn get_or_insert_lane(
        &mut self,
        kind: SyncLaneKind,
        default_prio: f64,
    ) -> Option<&mut ScheduledLane> {
        let key = kind.key();
        if !self.lanes.contains_key(&key) {
            let reg = self.next_registration_index;
            self.next_registration_index = self.next_registration_index.saturating_add(1);
            let _ = self.lanes.insert(
                key.clone(),
                ScheduledLane {
                    kind: kind.clone(),
                    run: SyncLaneRun::Idle,
                    request: SyncLaneRequest::None,
                    priority: default_prio,
                    last_run_order: NEVER_RUN_ORDER,
                    registration_index: reg,
                    consecutive_failures: 0,
                    backoff_until_ms: None,
                },
            );
        }
        let entry = self.lanes.get_mut(&key)?;
        if !super::false_deletions::preserves_existing_local_id(&entry.kind, &kind) {
            entry.kind = kind;
        }
        Some(entry)
    }

    /// Advances backoff timers and delayed requests that are due at `now_ms`.
    pub fn expire_timers(&mut self, now_ms: u64) {
        #[allow(clippy::cast_precision_loss)]
        let now_f64 = now_ms as f64;
        for lane in self.lanes.values_mut_unordered() {
            if let (SyncLaneRun::BackingOff { token }, Some(until)) =
                (lane.run, lane.backoff_until_ms)
                && now_ms >= until
            {
                lane.run =
                    transition_sync_lane_run(lane.run, SyncLaneRunEvent::BackoffExpire { token });
                lane.backoff_until_ms = None;
            }
            if let SyncLaneRequest::Delayed { not_before_at_ms } = lane.request
                && not_before_at_ms <= now_f64
            {
                lane.request = transition_sync_lane_request(
                    lane.request,
                    SyncLaneRequestEvent::DelayElapse { not_before_at_ms },
                );
            }
        }
    }

    fn lane_inputs(&self) -> Vec<CoordinatorLaneInput> {
        self.lanes
            .iter()
            .map(|(key, lane)| CoordinatorLaneInput {
                key: key.clone(),
                phase: lane.kind.phase(),
                pump_driven: true,
                run: lane.run,
                request: lane.request,
                priority: lane.priority,
                last_run_order: lane.last_run_order,
                registration_index: lane.registration_index,
                is_active_worker: lane.is_running(),
            })
            .collect()
    }

    /// Evaluates `select_coordinator_lane` and admits at most one runnable lane
    /// respecting `StructuralBarrier`, `BoundedWorkers` (`<= 4`), `ExclusiveLane`,
    /// and fairness ordering.
    pub fn admit_next(&mut self, now_ms: u64) -> Option<AdmittedLane> {
        self.expire_timers(now_ms);
        let inputs = self.lane_inputs();
        #[allow(clippy::cast_precision_loss)]
        let sel = select_coordinator_lane(&inputs, now_ms as f64, self.disposed);
        let admitted_key = sel.admitted_lane_key?;
        let lane = self.lanes.get_mut(&admitted_key)?;
        let token = self.next_token;
        self.next_token = self.next_token.saturating_add(1);
        lane.run = transition_sync_lane_run(lane.run, SyncLaneRunEvent::Start { token });
        lane.request = transition_sync_lane_request(lane.request, SyncLaneRequestEvent::Clear);
        lane.last_run_order = self.next_run_order;
        self.next_run_order = self.next_run_order.saturating_add(1);
        Some(AdmittedLane {
            key: admitted_key,
            kind: lane.kind.clone(),
            token,
        })
    }

    /// Clears any local backoff timer on `key` when an explicit caller trigger
    /// (such as a fresh local edit or manual sync retry) requests an immediate run.
    pub fn clear_backoff(&mut self, key: &str) {
        if let Some(lane) = self.lanes.get_mut(key)
            && let SyncLaneRun::BackingOff { token } = lane.run
        {
            lane.run =
                transition_sync_lane_run(lane.run, SyncLaneRunEvent::BackoffExpire { token });
            lane.backoff_until_ms = None;
        }
    }

    /// Clears backoff timers on all lanes (e.g. after installing a fresh auth session).
    pub fn clear_all_backoff(&mut self) {
        let keys: Vec<String> = self
            .lanes
            .iter()
            .filter(|(_, lane)| matches!(lane.run, SyncLaneRun::BackingOff { .. }))
            .map(|(k, _)| k.clone())
            .collect();
        for key in keys {
            self.clear_backoff(&key);
        }
    }

    /// Clears every backoff and moves the lanes whose last run failed ahead of
    /// their equals, so a reconnect settles the failures the outage caused
    /// before it starts new work. One attempt each: the retry sets the lane's
    /// run order again.
    pub fn retry_failed_lanes_first(&mut self) {
        self.clear_all_backoff();
        for lane in self.lanes.values_mut_unordered() {
            if lane.consecutive_failures > 0 {
                lane.last_run_order = RETRY_FIRST_RUN_ORDER;
            }
        }
    }

    /// Releases a running lane whose request was cut short locally. The run
    /// neither succeeded nor failed, so the failure count stands.
    pub fn settle_interrupted(&mut self, key: &str, token: u64) {
        if let Some(lane) = self.lanes.get_mut(key) {
            lane.run = transition_sync_lane_run(lane.run, SyncLaneRunEvent::Settle { token });
        }
    }

    /// Settles a running lane as succeeded, clearing failure backoff count.
    pub fn settle_success(&mut self, key: &str, token: u64) {
        let Some(lane) = self.lanes.get_mut(key) else {
            return;
        };
        lane.run = transition_sync_lane_run(lane.run, SyncLaneRunEvent::Settle { token });
        lane.consecutive_failures = 0;
        lane.backoff_until_ms = None;
    }

    /// Settles a running lane as failed, entering lane-local exponential backoff
    /// (`BackoffIsLocal`) and optionally re-queuing a follow-up attempt.
    pub fn settle_failure(&mut self, key: &str, token: u64, now_ms: u64, requeue: bool) {
        let Some(lane) = self.lanes.get_mut(key) else {
            return;
        };
        lane.run = transition_sync_lane_run(lane.run, SyncLaneRunEvent::Settle { token });
        let shift = lane.consecutive_failures.min(6);
        lane.consecutive_failures = lane.consecutive_failures.saturating_add(1);
        let delay = DEFAULT_LANE_BACKOFF_MS
            .saturating_mul(1_u64 << shift)
            .min(MAX_LANE_BACKOFF_MS);
        let backoff_token = self.next_token;
        self.next_token = self.next_token.saturating_add(1);
        lane.run = transition_sync_lane_run(
            lane.run,
            SyncLaneRunEvent::BackOff {
                token: backoff_token,
            },
        );
        lane.backoff_until_ms = Some(now_ms.saturating_add(delay));
        if requeue {
            lane.request =
                transition_sync_lane_request(lane.request, SyncLaneRequestEvent::Request);
        }
    }

    /// Returns `true` when at least one lane is runnable at `now_ms`.
    #[must_use]
    pub fn has_runnable_work(&self, now_ms: u64) -> bool {
        let inputs = self.lane_inputs();
        #[allow(clippy::cast_precision_loss)]
        select_coordinator_lane(&inputs, now_ms as f64, self.disposed).has_runnable_work
    }

    /// Returns the earliest backoff/timer wake-up timestamp across queued lanes, if any.
    #[must_use]
    pub fn next_wakeup_ms(&self) -> Option<u64> {
        self.lanes
            .values()
            .filter_map(|lane| {
                let delayed = match lane.request {
                    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                    SyncLaneRequest::Delayed { not_before_at_ms } if not_before_at_ms >= 0.0 => {
                        Some(not_before_at_ms as u64)
                    }
                    _ => None,
                };
                match (lane.backoff_until_ms, delayed) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) | (None, Some(a)) => Some(a),
                    (None, None) => None,
                }
            })
            .min()
    }

    /// Returns the number of lanes currently occupying an active worker slot.
    #[must_use]
    pub fn active_worker_count(&self) -> usize {
        self.lanes.values().filter(|l| l.is_running()).count()
    }
}
