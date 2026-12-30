//! Batch lane admission, cancellation, and read-only peeking helpers for
//! [`crate::sync::transport::coordinator_lanes::SyncLaneScheduler`].

use tearleads_client::sync::lane::{
    SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRun, SyncLaneRunEvent,
    transition_sync_lane_request, transition_sync_lane_run,
};
use tearleads_core::canonical::StringSet;

use crate::sync::transport::coordinator_lanes::{AdmittedLane, SyncLaneKind, SyncLaneScheduler};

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
    /// tuples from `DocumentSync` and `MetadataDocumentSync` lanes (excluding
    /// `exclude_doc_id`) without admitting or mutating them.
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
        let mut seen = StringSet::new();
        seen.insert(exclude_doc_id.to_owned());
        let mut out = Vec::new();
        for lane in self.lanes.values() {
            if out.len() >= limit {
                break;
            }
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
                } if !local_id.is_empty() => (false, local_id, document_id),
                SyncLaneKind::MetadataDocumentSync {
                    container_id,
                    document_id,
                } => (true, container_id, document_id),
                SyncLaneKind::DocumentSync { .. }
                | SyncLaneKind::ContainerParent { .. }
                | SyncLaneKind::ContainerDocuments { .. }
                | SyncLaneKind::ContainerRestorations
                | SyncLaneKind::HeldPlacements
                | SyncLaneKind::LocalIntents
                | SyncLaneKind::AttachmentSync { .. } => continue,
            };
            if !doc_id.is_empty() && seen.insert(doc_id.clone()) {
                out.push((is_meta, local_id.clone(), doc_id.clone()));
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
