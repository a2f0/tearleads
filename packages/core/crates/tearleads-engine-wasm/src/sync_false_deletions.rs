//! Session-scoped orchestration for checking contradicted deletion records.

use std::collections::BTreeSet;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::false_deletions::list_contradicted_deletions;
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::coordinator::SyncLaneKind;
use tearleads_engine::sync::false_deletions::{
    DeletionCheckOutcome, doubtful_deletion_organizations,
};

use crate::sync_effects::DocumentSyncOpState;
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) enum DoubtfulAdmission {
    NotDoubtful,
    AllPaused,
    Check(Vec<String>),
}

impl WasmSyncRuntime {
    /// Asks for one document per organization that has not already ended unsettled
    /// in this session: its check settles all the other documents of that organization.
    pub(crate) fn enqueue_doubtful_deletions<S: StoragePort + ?Sized>(&mut self, storage: &mut S) {
        self.enqueue_doubtful_deletions_except(storage, &BTreeSet::new());
    }

    fn enqueue_doubtful_deletions_except<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        skip_orgs: &BTreeSet<String>,
    ) {
        let mut by_org: StringMap<Vec<String>> = StringMap::new();
        for it in list_contradicted_deletions(storage).unwrap_or_default() {
            if !self
                .unsettled_deletion_orgs
                .contains(&it.known_organization_id)
                && !skip_orgs.contains(&it.known_organization_id)
                && let Some(docs) = by_org.get_or_insert_default(&it.known_organization_id)
            {
                docs.push(it.document_id);
            }
        }
        let mut used_docs = BTreeSet::new();
        for docs in by_org.values() {
            let chosen = docs
                .iter()
                .find(|id| !used_docs.contains(*id))
                .or_else(|| docs.first());
            if let Some(doc_id) = chosen {
                let _ = used_docs.insert(doc_id.clone());
                self.engine.request_doubtful_deletion_check(doc_id.clone());
            }
        }
    }

    pub(crate) fn resolve_doubtful_deletion_orgs<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        document_id: &str,
        is_attachment: bool,
    ) -> Result<DoubtfulAdmission, (&'static str, String)> {
        if is_attachment {
            return Ok(DoubtfulAdmission::NotDoubtful);
        }
        let candidate: Vec<String> = doubtful_deletion_organizations(storage, document_id)
            .map_err(crate::cmd_errors::sync_err)?
            .into_iter()
            .filter(|org| !self.unsettled_deletion_orgs.contains(org))
            .collect();
        if candidate.is_empty() {
            return Ok(DoubtfulAdmission::NotDoubtful);
        }
        let unblocked: Vec<String> = candidate
            .into_iter()
            .filter(|org| !self.engine.is_organization_sync_blocked(org))
            .collect();
        if unblocked.is_empty() {
            Ok(DoubtfulAdmission::AllPaused)
        } else {
            Ok(DoubtfulAdmission::Check(unblocked))
        }
    }

    pub(crate) fn finish_deletion_check<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        doc_op: &mut DocumentSyncOpState,
        outcome: DeletionCheckOutcome,
    ) {
        self.unsettled_deletion_orgs
            .extend(doc_op.machine.take_unsettled_deletion_orgs());
        match outcome {
            DeletionCheckOutcome::Reversed => {
                // A false record was taken back, and folders wait for a listing.
                self.enqueue_durable_discovery_syncs(storage);
                if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND
                    && !doc_op.local_id.is_empty()
                {
                    self.engine.request_metadata_document_sync(
                        doc_op.local_id.clone(),
                        doc_op.document_id.clone(),
                    );
                }
            }
            DeletionCheckOutcome::Kept | DeletionCheckOutcome::Unsettled => {
                let paused_orgs: BTreeSet<String> =
                    doubtful_deletion_organizations(storage, &doc_op.document_id)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|org| {
                            !self.unsettled_deletion_orgs.contains(org)
                                && self.engine.is_organization_sync_blocked(org)
                        })
                        .collect();
                if !paused_orgs.is_empty() {
                    let kind = if doc_op.machine.app_kind() == CONTAINER_METADATA_APP_KIND {
                        SyncLaneKind::MetadataDocumentSync {
                            container_id: doc_op.local_id.clone(),
                            document_id: doc_op.document_id.clone(),
                        }
                    } else {
                        SyncLaneKind::DocumentSync {
                            local_id: doc_op.local_id.clone(),
                            document_id: doc_op.document_id.clone(),
                        }
                    };
                    self.engine.park_lane(doc_op.admitted_key.clone(), kind);
                }
                if matches!(outcome, DeletionCheckOutcome::Kept) {
                    self.enqueue_doubtful_deletions_except(storage, &paused_orgs);
                }
            }
        }
    }
}
