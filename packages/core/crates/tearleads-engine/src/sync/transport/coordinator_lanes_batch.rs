//! Batch lane admission, cancellation, and read-only peeking helpers for
//! [`crate::sync::transport::coordinator_lanes::SyncLaneScheduler`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::sync::lane::{
    LaneOrderKey, SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRun, SyncLaneRunEvent,
    compare_lane_order, transition_sync_lane_request, transition_sync_lane_run,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::container::{
    derive_organization_metadata_container_system_slot,
    derive_organization_roster_profile_container_system_slot,
};

use crate::sync::transport::coordinator_lanes::{AdmittedLane, SyncLaneKind, SyncLaneScheduler};

/// Priority for data-root folder metadata (`parent_id: None`, non-reserved) so
/// Explorer unblocks before any child folder or regular document download.
pub const PRIORITY_ROOT_DATA_METADATA: f64 = 0.0;
/// Priority for direct children of a root folder (top-level Explorer folders).
pub const PRIORITY_TOP_LEVEL_METADATA: f64 = 0.2;
/// Default priority for nested subfolder metadata (still strictly ahead of `DocumentSync` at `1.0`).
pub const PRIORITY_NESTED_METADATA: f64 = 0.3;
/// Priority for hidden reserved org-root metadata (`Organization Metadata`, `Roster Profiles`).
pub const PRIORITY_RESERVED_ROOT_METADATA: f64 = 0.4;

fn is_reserved_org_root_slot(organization_id: &str, system_slot: &str) -> bool {
    derive_organization_metadata_container_system_slot(organization_id)
        .is_ok_and(|slot| slot == system_slot)
        || derive_organization_roster_profile_container_system_slot(organization_id)
            .is_ok_and(|slot| slot == system_slot)
}

/// Computes the structural scheduling priority for a folder's `MetadataDocumentSync`
/// lane so data roots hydrate first, followed by top-level folders, nested folders,
/// and finally hidden reserved organization roots.
#[must_use]
pub fn metadata_sync_priority<S: StoragePort + ?Sized>(storage: &mut S, container_id: &str) -> f64 {
    let Ok(Some(ctr)) = get_container(storage, container_id) else {
        return PRIORITY_NESTED_METADATA;
    };
    let Some(parent_id) = ctr.parent_id.as_deref() else {
        let reserved = ctr
            .system_slot
            .as_deref()
            .is_some_and(|slot| is_reserved_org_root_slot(&ctr.organization_id, slot));
        return if reserved {
            PRIORITY_RESERVED_ROOT_METADATA
        } else {
            PRIORITY_ROOT_DATA_METADATA
        };
    };
    if get_container(storage, parent_id)
        .ok()
        .flatten()
        .is_some_and(|parent| parent.parent_id.is_none())
    {
        PRIORITY_TOP_LEVEL_METADATA
    } else {
        PRIORITY_NESTED_METADATA
    }
}

impl SyncLaneScheduler {
    fn cancel_matching_lanes(&mut self, matches_kind: impl Fn(&SyncLaneKind) -> bool) {
        self.lanes.retain(|_, lane| {
            if !matches_kind(&lane.kind) {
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

    /// Removes any queued non-running document or attachment sync lanes matching
    /// `local_id` or `server_doc_id` and clears any trailing request on matching
    /// running lanes so a deleted or reset document is not re-admitted on settle.
    pub fn cancel_document_lanes(&mut self, local_id: &str, server_doc_id: Option<&str>) {
        self.cancel_matching_lanes(|kind| match kind {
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
            _ => false,
        });
    }

    /// Removes any queued non-running `ContainerParent`, `ContainerDocuments`,
    /// or `MetadataDocumentSync` lanes targeting a container ID in `deleted_ids`
    /// and clears any trailing request on matching running lanes.
    pub fn cancel_container_lanes(&mut self, deleted_ids: &StringSet) {
        self.cancel_matching_lanes(|kind| {
            kind.target_container_id()
                .is_some_and(|id| deleted_ids.contains(id))
        });
    }

    /// Whether a read of the name of `container_id` is running or still to come.
    #[must_use]
    pub fn will_read_container_name(&self, container_id: &str) -> bool {
        self.lanes.values().any(|lane| {
            matches!(&lane.kind, SyncLaneKind::MetadataDocumentSync { container_id: id, .. } if id == container_id)
                && !matches!(
                    (&lane.run, &lane.request),
                    (SyncLaneRun::Idle | SyncLaneRun::BackingOff { .. }, SyncLaneRequest::None)
                )
        })
    }

    /// Admits up to `limit` additional idle, runnable `ContainerParent` lanes
    /// so a single batched `POST /containers/parent-lanes/query` can serve them together.
    pub fn admit_ready_container_parents(
        &mut self,
        now_ms: u64,
        limit: usize,
    ) -> Vec<AdmittedLane> {
        self.admit_ready_matching(now_ms, limit, |kind| {
            matches!(kind, SyncLaneKind::ContainerParent { .. })
        })
    }

    /// Admits up to `limit` additional idle, runnable `ContainerDocuments` lanes
    /// so a single batched `POST /containers/documents/query` can serve them together.
    pub fn admit_ready_container_documents(
        &mut self,
        now_ms: u64,
        limit: usize,
    ) -> Vec<AdmittedLane> {
        self.admit_ready_matching(now_ms, limit, |kind| {
            matches!(kind, SyncLaneKind::ContainerDocuments { .. })
        })
    }

    fn admit_ready_matching<F>(
        &mut self,
        now_ms: u64,
        limit: usize,
        matches_kind: F,
    ) -> Vec<AdmittedLane>
    where
        F: Fn(&SyncLaneKind) -> bool,
    {
        if self.disposed || limit == 0 {
            return Vec::new();
        }
        self.expire_timers(now_ms);
        let ready_keys: Vec<String> = self
            .lanes
            .iter()
            .filter(|(_, lane)| {
                matches_kind(&lane.kind)
                    && matches!(lane.run, SyncLaneRun::Idle)
                    && matches!(lane.request, SyncLaneRequest::Queued)
            })
            .take(limit)
            .map(|(key, _)| key.clone())
            .collect();
        let mut admitted = Vec::with_capacity(ready_keys.len());
        for key in ready_keys {
            if let Some(lane) = self.lanes.get_mut(&key) {
                let token = self.next_token;
                self.next_token = self.next_token.saturating_add(1);
                lane.run = transition_sync_lane_run(lane.run, SyncLaneRunEvent::Start { token });
                lane.request =
                    transition_sync_lane_request(lane.request, SyncLaneRequestEvent::Clear);
                lane.last_run_order = self.next_run_order;
                self.next_run_order = self.next_run_order.saturating_add(1);
                admitted.push(AdmittedLane {
                    key,
                    kind: lane.kind.clone(),
                    token,
                });
            }
        }
        admitted
    }

    /// Peeks up to `limit` distinct runnable `(is_metadata, local_id, document_id)`
    /// tuples from `MetadataDocumentSync` and `DocumentSync` lanes (excluding
    /// `exclude_doc_id`) in scheduler priority order without admitting or mutating them.
    #[must_use]
    pub fn peek_ready_doc_lanes(
        &self,
        now_ms: u64,
        exclude_doc_id: &str,
        limit: usize,
    ) -> Vec<(bool, String, String)> {
        if self.disposed || limit == 0 {
            return Vec::new();
        }
        #[allow(clippy::cast_precision_loss)]
        let now_f64 = now_ms as f64;
        let mut candidates = Vec::new();
        for lane in self.lanes.values() {
            if !matches!(lane.run, SyncLaneRun::Idle) {
                continue;
            }
            let due = match lane.request {
                SyncLaneRequest::Queued => true,
                SyncLaneRequest::Delayed { not_before_at_ms } => not_before_at_ms <= now_f64,
                SyncLaneRequest::None => false,
            };
            if !due {
                continue;
            }
            let (is_meta, local_id, doc_id) = match &lane.kind {
                SyncLaneKind::DocumentSync {
                    local_id,
                    document_id,
                } if !local_id.is_empty() => (false, local_id.as_str(), document_id.as_str()),
                SyncLaneKind::MetadataDocumentSync {
                    container_id,
                    document_id,
                } => (true, container_id.as_str(), document_id.as_str()),
                SyncLaneKind::DocumentSync { .. }
                | SyncLaneKind::ContainerParent { .. }
                | SyncLaneKind::ContainerDocuments { .. }
                | SyncLaneKind::ContainerRestorations
                | SyncLaneKind::HeldPlacements
                | SyncLaneKind::LocalIntents
                | SyncLaneKind::AttachmentSync { .. } => continue,
            };
            if !doc_id.is_empty() {
                candidates.push((lane, is_meta, local_id, doc_id));
            }
        }
        tearleads_core::canonical::sort_stable_by(&mut candidates, |(left, ..), (right, ..)| {
            compare_lane_order(
                LaneOrderKey {
                    phase: left.kind.phase(),
                    priority: left.priority,
                    last_run_order: left.last_run_order,
                    registration_index: left.registration_index,
                },
                LaneOrderKey {
                    phase: right.kind.phase(),
                    priority: right.priority,
                    last_run_order: right.last_run_order,
                    registration_index: right.registration_index,
                },
            )
        });
        let mut seen = StringSet::new();
        seen.insert(exclude_doc_id.to_owned());
        let mut out = Vec::new();
        for (_, is_meta, local_id, doc_id) in candidates {
            if out.len() >= limit {
                break;
            }
            if seen.insert(doc_id.to_owned()) {
                out.push((is_meta, local_id.to_owned(), doc_id.to_owned()));
            }
        }
        out
    }

    /// Lists immediately queued (`Idle` or `Running` with a `Queued` request)
    /// `(local_id, document_id)` pairs for `DocumentSync` lanes in
    /// deterministic key order, excluding backed-off, delayed, abandoned,
    /// settled, and synthetic empty-`local_id` deletion-check lanes.
    #[must_use]
    pub fn queued_document_syncs(&self) -> Vec<(&str, &str)> {
        self.queued_sync_pairs(false)
    }

    /// Lists immediately queued (`Idle` or `Running` with a `Queued` request)
    /// `(local_id, document_id)` pairs for `AttachmentSync` lanes in
    /// deterministic key order, excluding backed-off, delayed, abandoned, and
    /// settled lanes.
    #[must_use]
    pub fn queued_attachment_syncs(&self) -> Vec<(&str, &str)> {
        self.queued_sync_pairs(true)
    }

    fn queued_sync_pairs(&self, attachments: bool) -> Vec<(&str, &str)> {
        if self.disposed {
            return Vec::new();
        }
        self.lanes
            .values()
            .filter_map(|lane| {
                if !matches!(lane.run, SyncLaneRun::Idle | SyncLaneRun::Running { .. })
                    || !matches!(lane.request, SyncLaneRequest::Queued)
                {
                    return None;
                }
                match (&lane.kind, attachments) {
                    (
                        SyncLaneKind::DocumentSync {
                            local_id,
                            document_id,
                        },
                        false,
                    )
                    | (
                        SyncLaneKind::AttachmentSync {
                            local_id,
                            document_id,
                        },
                        true,
                    ) if !local_id.is_empty() => Some((local_id.as_str(), document_id.as_str())),
                    _ => None,
                }
            })
            .collect()
    }

    /// Requests a container metadata sync with depth/root priority computed from `storage`.
    pub fn request_prioritized_metadata_sync<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        container_id: String,
        document_id: String,
    ) {
        let priority = metadata_sync_priority(storage, &container_id);
        self.request_immediate(
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            },
            Some(priority),
        );
    }

    /// Peeks up to `limit` distinct `document_id`s from runnable `DocumentSync`
    /// and `MetadataDocumentSync` lanes (excluding `exclude_doc_id`) for batched
    /// writer-projection prefetching without admitting or mutating them.
    #[must_use]
    pub fn peek_ready_doc_sync_ids(
        &self,
        now_ms: u64,
        exclude_doc_id: &str,
        limit: usize,
    ) -> Vec<String> {
        self.peek_ready_doc_lanes(now_ms, exclude_doc_id, limit)
            .into_iter()
            .map(|(_, _, doc_id)| doc_id)
            .collect()
    }
}
