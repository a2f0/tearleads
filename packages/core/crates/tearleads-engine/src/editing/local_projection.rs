//! Device-first local projection coordinator (`LocalProjectionStore` port):
//! container summary hydration cache & incremental delta updates,
//! `active_container_id`, `ReconcileSignalState`, remote container growth,
//! and `discovered_document_primer` shell identification.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::sync::reconciliation::{
    OwedDiscoveryResumeEvent, OwedDiscoveryResumeState, transition_owed_discovery_resume,
};
use tearleads_core::canonical::StringMap;

use super::error::EditingError;
use super::local_projection_queries::{
    ContainerProjectionDelta, ProjectionContainerNode, ProjectionDocumentSummary,
    load_container_projection_nodes, query_container_document_summaries,
};
pub use super::local_projection_queries::{DiscoveredDocumentTarget, LocalProjectionSnapshot};
pub use super::reconcile_signals::{
    LocalProjectionHydrationStatus, LocalProjectionReconcileReason, LocalProjectionReconcileSignal,
    ReconcileSignalState, has_remote_backed_container_membership_growth,
    is_reconcilable_container_node, is_remote_backed_container_node,
};

/// Stateful device-first local projection coordinator (`LocalProjectionStore`).
#[derive(Debug, Clone, Default)]
pub struct LocalProjectionCoordinator {
    hydration: LocalProjectionHydrationStatus,
    home_organization_id: Option<String>,
    connection_generation: u64,
    document_revision: u64,
    containers: Vec<ProjectionContainerNode>,
    summaries_by_container_id: StringMap<Vec<ProjectionDocumentSummary>>,
    summary_generation_by_container_id: StringMap<u64>,
    primed_generation_by_container_id: StringMap<u64>,
    linked_container_ids_by_document_id: StringMap<Vec<String>>,
    hydrated_container_ids: BTreeSet<String>,
    signals: ReconcileSignalState,
}

impl LocalProjectionCoordinator {
    /// Creates an unhydrated local projection coordinator.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the currently selected active container ID.
    #[must_use]
    pub fn active_container_id(&self) -> Option<&str> {
        self.signals.active_container_id.as_deref()
    }

    /// Returns the monotonic local document mutation revision.
    #[must_use]
    pub const fn document_revision(&self) -> u64 {
        self.document_revision
    }

    /// Borrows the current [`ReconcileSignalState`].
    #[must_use]
    pub const fn reconcile_signals(&self) -> &ReconcileSignalState {
        &self.signals
    }

    /// Returns the explicit hydration lifecycle status.
    #[must_use]
    pub const fn hydration_status(&self) -> LocalProjectionHydrationStatus {
        self.hydration
    }

    /// Returns a cloned read-only [`LocalProjectionSnapshot`].
    #[must_use]
    pub fn snapshot(&self) -> LocalProjectionSnapshot {
        LocalProjectionSnapshot {
            ready: self.hydration.is_ready(),
            hydrated_container_summaries: self.hydration.is_hydrated(),
            active_container_id: self.signals.active_container_id.clone(),
            containers: self.containers.clone(),
            document_summaries_by_container_id: self.summaries_by_container_id.clone(),
            linked_container_ids_by_document_id: self.linked_container_ids_by_document_id.clone(),
        }
    }

    /// Changes the active container and raises `ActiveChanged` when it moves.
    pub fn set_active_container(
        &mut self,
        container_id: Option<String>,
    ) -> Vec<LocalProjectionReconcileSignal> {
        if self.signals.active_container_id == container_id {
            return Vec::new();
        }
        self.signals.active_container_id.clone_from(&container_id);
        if let Some(ref cid) = container_id {
            self.hydrated_container_ids.remove(cid);
        }
        vec![LocalProjectionReconcileSignal {
            reason: LocalProjectionReconcileReason::ActiveChanged,
            active_container_id: container_id,
        }]
    }

    /// Marks the start of foreground editing or sync work, pausing idle backfill.
    pub fn begin_foreground_activity(&mut self) {
        self.signals.foreground_busy_count = self.signals.foreground_busy_count.saturating_add(1);
    }

    /// Marks the end of foreground editing or sync work; once the counter hits
    /// zero, flushes any held `IdleBackfill` signal if hydrated.
    pub fn end_foreground_activity(&mut self) -> Vec<LocalProjectionReconcileSignal> {
        self.signals.foreground_busy_count = self.signals.foreground_busy_count.saturating_sub(1);
        if self.signals.foreground_busy_count == 0 && self.hydration.is_hydrated() {
            self.signals.flush_pending()
        } else {
            Vec::new()
        }
    }

    /// Resets the projection cache and latches (e.g., on DB detach or scope switch).
    pub fn reset(&mut self) {
        self.document_revision = self.document_revision.saturating_add(1);
        self.hydration = LocalProjectionHydrationStatus::Uninitialized;
        self.containers.clear();
        self.summaries_by_container_id.clear();
        self.summary_generation_by_container_id.clear();
        self.primed_generation_by_container_id.clear();
        self.linked_container_ids_by_document_id.clear();
        self.hydrated_container_ids.clear();
        self.signals.owed_discovery_resume = OwedDiscoveryResumeState::AwaitingHydration;
        self.signals
            .clear_pending(LocalProjectionReconcileReason::OwedDiscovery);
        self.signals.reset_idle_backfill();
    }

    /// Updates runtime state (database readiness, home org, sync prerequisite
    /// regain, connection generation, and pending connect attempt).
    pub fn update_runtime(
        &mut self,
        db_ready: bool,
        home_organization_id: Option<String>,
        prerequisites_regained: bool,
        connection_generation: u64,
        pending_connect_attempt: Option<u32>,
    ) -> Vec<LocalProjectionReconcileSignal> {
        self.home_organization_id = home_organization_id;
        self.signals.pending_connect_attempt = pending_connect_attempt;

        if prerequisites_regained {
            self.signals
                .latch(LocalProjectionReconcileReason::PrerequisitesRegained);
        }
        let acknowledged = connection_generation > self.connection_generation;
        self.connection_generation = connection_generation;
        if acknowledged {
            self.signals
                .latch(LocalProjectionReconcileReason::ConnectionAcknowledged);
        }

        if !db_ready {
            self.reset();
            return Vec::new();
        }

        let (next_hydration, became_hydrated) = self.hydration.on_db_ready(true);
        self.hydration = next_hydration;

        let (next_resume, should_resume) = transition_owed_discovery_resume(
            self.signals.owed_discovery_resume,
            OwedDiscoveryResumeEvent::Runtime {
                acknowledged,
                pending_connect_attempt: pending_connect_attempt.map(u64::from),
            },
        );
        self.signals.owed_discovery_resume = next_resume;
        if should_resume {
            self.signals
                .latch(LocalProjectionReconcileReason::OwedDiscovery);
        }
        self.signals.observe_idle_backfill(acknowledged);
        self.publish_hydration(became_hydrated)
    }

    /// Replaces the container tree (e.g., loaded from SQLite or updated by sync),
    /// computing hydration and `RemoteContainersAdded` signals.
    pub fn apply_containers(
        &mut self,
        containers: Vec<ProjectionContainerNode>,
    ) -> Vec<LocalProjectionReconcileSignal> {
        let previous = std::mem::replace(&mut self.containers, containers);
        let (next_hydration, became_hydrated) = self.hydration.on_containers_loaded();
        self.hydration = next_hydration;
        let mut emitted = self.publish_hydration(became_hydrated);
        if !became_hydrated
            && !self.signals.is_idle_backfill_held()
            && has_remote_backed_container_membership_growth(
                &previous,
                &self.containers,
                self.home_organization_id.as_deref(),
                self.signals.active_container_id.as_deref(),
            )
        {
            emitted.push(LocalProjectionReconcileSignal {
                reason: LocalProjectionReconcileReason::RemoteContainersAdded,
                active_container_id: self.signals.active_container_id.clone(),
            });
        }
        emitted
    }

    /// Hydrates the container tree and the active container's summaries directly
    /// from SQLite.
    ///
    /// # Errors
    /// Returns [`EditingError`] on SQLite query failure.
    pub fn hydrate_from_storage<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        require_hydrated: bool,
    ) -> Result<Vec<LocalProjectionReconcileSignal>, EditingError> {
        let (next_hydration, _) = self.hydration.on_db_ready(true);
        self.hydration = next_hydration;
        let nodes = load_container_projection_nodes(storage)?;
        let signals = self.apply_containers(nodes);
        if let Some(active_id) = self.signals.active_container_id.clone() {
            let delta = self.load_container_delta(storage, &active_id, require_hydrated)?;
            let _ = self.apply_reconciled(delta);
        }
        Ok(signals)
    }

    /// Loads one container's summary delta tagged with the current `document_revision`.
    ///
    /// # Errors
    /// Returns [`EditingError`] on SQLite query failure.
    pub fn load_container_delta<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        container_id: &str,
        require_hydrated: bool,
    ) -> Result<ContainerProjectionDelta, EditingError> {
        query_container_document_summaries(
            storage,
            container_id,
            require_hydrated,
            self.document_revision,
        )
    }

    /// Applies a loaded or reconciled container summary delta into the cache.
    /// Rejects stale deltas captured at an older `document_revision` (returning `false`).
    pub fn apply_reconciled(&mut self, delta: ContainerProjectionDelta) -> bool {
        if delta.captured_revision != self.document_revision {
            self.hydrated_container_ids.remove(&delta.container_id);
            return false;
        }
        let prev_doc_ids = tearleads_core::canonical::collect_btree_set(
            self.summaries_by_container_id
                .get(&delta.container_id)
                .into_iter()
                .flatten()
                .filter_map(|s| s.document_id.clone()),
        );
        let incoming_doc_ids = tearleads_core::canonical::collect_btree_set(
            delta
                .document_summaries
                .iter()
                .filter_map(|s| s.document_id.clone()),
        );
        let container_id = delta.container_id;
        let changed_list = self
            .summaries_by_container_id
            .get(&container_id)
            .is_none_or(|prev| *prev != delta.document_summaries);
        if changed_list {
            let next_gen = self
                .summary_generation_by_container_id
                .get(&container_id)
                .copied()
                .unwrap_or(0)
                .saturating_add(1);
            self.summary_generation_by_container_id
                .insert(container_id.clone(), next_gen);
        }
        self.summaries_by_container_id
            .insert(container_id.clone(), delta.document_summaries);
        self.hydrated_container_ids.insert(container_id.clone());

        let mut changed_links = false;
        for (doc_id, links) in delta.linked_container_ids_by_document_id.into_sorted_vec() {
            if self.linked_container_ids_by_document_id.get(&doc_id) != Some(&links) {
                self.linked_container_ids_by_document_id
                    .insert(doc_id, links);
                changed_links = true;
            }
        }
        for dropped_doc_id in prev_doc_ids.difference(&incoming_doc_ids) {
            let still_present_elsewhere =
                self.summaries_by_container_id.iter().any(|(cid, list)| {
                    cid != &container_id
                        && list
                            .iter()
                            .any(|s| s.document_id.as_deref() == Some(dropped_doc_id.as_str()))
                });
            if !still_present_elsewhere {
                if self
                    .linked_container_ids_by_document_id
                    .remove(dropped_doc_id)
                    .is_some()
                {
                    changed_links = true;
                }
            } else if let Some(links) = self
                .linked_container_ids_by_document_id
                .get_mut(dropped_doc_id)
            {
                let before_len = links.len();
                links.retain(|cid| cid != &container_id);
                if links.len() != before_len {
                    changed_links = true;
                }
            }
        }
        changed_list || changed_links
    }

    /// Invalidates cached summaries affected by a local document save/move and
    /// returns the container IDs that should be reloaded.
    pub fn refresh_persisted_document(
        &mut self,
        document: &ProjectionDocumentSummary,
    ) -> Vec<String> {
        self.document_revision = self.document_revision.saturating_add(1);
        let mut affected = BTreeSet::new();
        if let Some(ref active) = self.signals.active_container_id
            && document.container_id.as_deref() == Some(active.as_str())
        {
            affected.insert(active.clone());
        }
        for (cid, summaries) in &self.summaries_by_container_id {
            if document.container_id.as_deref() == Some(cid.as_str())
                || summaries.iter().any(|s| s.local_id == document.local_id)
            {
                affected.insert(cid.clone());
            }
        }
        for cid in &affected {
            self.hydrated_container_ids.remove(cid);
        }
        affected.into_iter().collect()
    }

    /// Removes a locally deleted document from all cached container summaries
    /// and link maps, bumping `document_revision`.
    pub fn remove_persisted_document(&mut self, local_id: &str) -> bool {
        self.document_revision = self.document_revision.saturating_add(1);
        let mut removed_doc_ids = BTreeSet::new();
        let mut changed = false;
        let summary_gens = &mut self.summary_generation_by_container_id;
        self.summaries_by_container_id
            .for_each_mut(|cid, summaries| {
                let before_len = summaries.len();
                summaries.retain(|s| {
                    if s.local_id != local_id {
                        return true;
                    }
                    if let Some(ref did) = s.document_id {
                        removed_doc_ids.insert(did.clone());
                    }
                    false
                });
                if summaries.len() != before_len {
                    changed = true;
                    let next_gen = summary_gens
                        .get(cid)
                        .copied()
                        .unwrap_or(0)
                        .saturating_add(1);
                    summary_gens.insert(cid.to_owned(), next_gen);
                }
            });
        for doc_id in removed_doc_ids {
            if self
                .linked_container_ids_by_document_id
                .remove(&doc_id)
                .is_some()
            {
                changed = true;
            }
        }
        changed
    }

    /// Identifies discovered remote documents (including unhydrated shells
    /// needing initial pull) across unpaused containers whose summary lists
    /// changed since the last prime pass (`discoveredDocumentPrimer.ts`).
    ///
    /// Containers whose organization is in `paused_org_ids` (or missing from
    /// the container tree) are skipped and left unmarked so resuming opens them.
    pub fn identify_discovered_documents_to_prime(
        &mut self,
        paused_org_ids: &BTreeSet<String>,
    ) -> Vec<DiscoveredDocumentTarget> {
        let containers_by_id = tearleads_core::canonical::StringMap::from_pairs(
            self.containers.iter().map(|c| (c.id.clone(), c)),
        );
        let mut targets = Vec::new();
        for (cid, summaries) in &self.summaries_by_container_id {
            if summaries.is_empty() {
                continue;
            }
            let current_gen = self
                .summary_generation_by_container_id
                .get(cid)
                .copied()
                .unwrap_or(0);
            if self.primed_generation_by_container_id.get(cid).copied() == Some(current_gen) {
                continue;
            }
            let Some(container) = containers_by_id.get(cid.as_str()) else {
                continue;
            };
            if paused_org_ids.contains(&container.organization_id) {
                continue;
            }
            self.primed_generation_by_container_id
                .insert(cid.clone(), current_gen);
            for summary in summaries {
                if let (Some(summary_cid), Some(doc_id)) =
                    (&summary.container_id, &summary.document_id)
                {
                    targets.push(DiscoveredDocumentTarget {
                        container_id: summary_cid.clone(),
                        document_id: doc_id.clone(),
                        local_id: summary.local_id.clone(),
                        needs_initial_pull: !summary.hydrated,
                    });
                }
            }
        }
        targets
    }

    fn publish_hydration(&mut self, became_hydrated: bool) -> Vec<LocalProjectionReconcileSignal> {
        let mut emitted = Vec::new();
        if became_hydrated {
            emitted.push(LocalProjectionReconcileSignal {
                reason: LocalProjectionReconcileReason::Hydrated,
                active_container_id: self.signals.active_container_id.clone(),
            });
            let (next_resume, should_resume) = transition_owed_discovery_resume(
                self.signals.owed_discovery_resume,
                OwedDiscoveryResumeEvent::Hydrated {
                    acknowledged: self
                        .signals
                        .has_pending(LocalProjectionReconcileReason::ConnectionAcknowledged),
                    pending_connect_attempt: self.signals.pending_connect_attempt.map(u64::from),
                },
            );
            self.signals.owed_discovery_resume = next_resume;
            if should_resume {
                self.signals
                    .latch(LocalProjectionReconcileReason::OwedDiscovery);
            }
        }
        if self.hydration.is_hydrated() {
            emitted.extend(self.signals.flush_pending());
        }
        emitted
    }
}
