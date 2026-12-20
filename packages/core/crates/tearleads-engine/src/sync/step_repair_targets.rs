//! Which folders [`RepairDocumentAncestorsStep`] gives a new key, and whether it has to
//! run at all. Folders are compared with groups as this device last verified them.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::stale_levels::{
    linked_paths, report_older_group_keys, stale_document_levels,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase};

/// Whether the folders of a document need a repair before anything is sealed for them.
///
/// A repair may leave a level stale for the server to decide on, so `after_repair` only
/// counts folders that lack the newer key of a group.
pub(super) fn needs_repair<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_projection: &Value,
    after_repair: bool,
) -> Result<bool, SyncError> {
    match stale_document_levels(deps.storage, doc_projection, deps.exec.group_policies()) {
        Ok(stale) if after_repair => Ok(!stale.newer_group_keys.is_empty()),
        Ok(stale) => Ok(!stale.container_ids.is_empty()),
        // The repair reads the group again before it compares.
        Err(SyncError::RecipientBehind(_)) => Ok(true),
        Err(err) => Err(err),
    }
}

impl RepairDocumentAncestorsStep {
    /// Finds the folders to repair. Reads the document again first if one of them lacks
    /// the newer key of a group: the copy held here may be from before the change.
    pub(super) fn find_targets<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        refetched: bool,
    ) -> Result<(), SyncError> {
        let projection = self.initial_projection.as_ref().unwrap_or(&Value::Null);
        let found = stale_document_levels(deps.storage, projection, deps.exec.group_policies());
        let stale = match found {
            Ok(stale) => stale,
            Err(err) => {
                return self.read_groups_again(deps, err, RepairPhase::FindTargets { refetched });
            }
        };
        if !refetched && !stale.newer_group_keys.is_empty() {
            self.phase = RepairPhase::RefetchDocument {
                known: stale.newer_group_keys,
                sub: Box::new(FetchVerifiedProjectionStep::document(
                    self.document_id.clone(),
                )),
            };
            return Ok(());
        }
        self.was_stale = !stale.container_ids.is_empty();
        self.targets = stale.container_ids.into();
        self.phase = RepairPhase::NextTarget;
        Ok(())
    }

    pub(super) fn step_refetch_document<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        known: StringMap<u64>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefetchDocument { known, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(projection) => {
                self.rollback.settle();
                for path in linked_paths(&projection) {
                    report_older_group_keys(
                        deps.storage,
                        path,
                        &known,
                        deps.env.api_origin,
                        deps.env.now_iso,
                    );
                }
                self.initial_projection = Some(projection);
                self.phase = RepairPhase::FindTargets { refetched: true };
                Ok(None)
            }
        }
    }

    /// Reads the group that `err` says is out of date here, and goes on with `then`.
    pub(super) fn read_groups_again<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: SyncError,
        then: RepairPhase,
    ) -> Result<(), SyncError> {
        let held = deps.exec.group_policies();
        let outdated =
            OutdatedRecipients::named_by(deps.storage, &err, held, &mut self.policy_reads)?;
        if outdated.is_empty() {
            return Err(err);
        }
        self.rollback.query_sent();
        self.phase = RepairPhase::RefreshGroups {
            refresh: RecipientRefreshStep::new(outdated),
            then: Box::new(then),
        };
        Ok(())
    }

    pub(super) fn step_refresh_groups<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut refresh: RecipientRefreshStep,
        then: Box<RepairPhase>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match refresh.step(deps, incoming) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::RefreshGroups { refresh, then };
                return Ok(Some(req));
            }
            Ok(SyncStepProgress::Done(())) => {}
            // The comparison that follows asks for the group once more.
            Err(err) if self.rollback.excuses(&err) => {}
            Err(err) => return Err(err),
        }
        self.phase = *then;
        Ok(None)
    }
}
