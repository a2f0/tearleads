//! Which folders [`RepairDocumentAncestorsStep`] gives a new key, and whether it has to
//! run at all. Folders are compared with groups as this device last verified them.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;

use super::SyncError;
use super::mutations::ancestor_repair::is_fetch_inaccessible_error;
use super::mutations::stale_document_folders::{StaleDocumentFolders, linked_paths};
use super::mutations::stale_levels::report_older_group_keys;
use super::mutations::wire_types::is_forbidden_error;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_recipient_refresh::{OutdatedRecipients, RecipientRefreshStep};
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase, TargetRepairState};

/// Whether the folders of a document need a repair before anything is sealed for them.
pub(super) fn needs_repair<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    match StaleDocumentFolders::of(deps.storage, doc_projection, deps.exec.group_policies()) {
        Ok(stale) => Ok(!stale.linked.is_empty()),
        // The repair reads the group again before it compares.
        Err(SyncError::RecipientBehind(_)) => Ok(true),
        Err(err) => Err(err),
    }
}

fn bundle_grants_direct_write(bundle: &Value, author: &str) -> bool {
    bundle
        .pointer("/state/directGrants")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|grant| {
            let field = |name| grant.get(name).and_then(Value::as_str);
            matches!(field("accessLevel"), Some("write" | "admin"))
                && field("subjectType") == Some("user")
                && field("subjectId") == Some(author)
        })
}

/// Whether the author holds a direct write/admin grant anywhere on the verified
/// path of `proj`. Group grants are excluded because cached policies may be stale.
pub(super) fn has_direct_write_grant(
    exec: &super::executor::DefaultSyncLaneExecutor,
    proj: &Value,
) -> bool {
    let author = exec.author().signer_user_id.as_str();
    proj.get("path")
        .and_then(Value::as_array)
        .is_some_and(|path| path.iter().any(|b| bundle_grants_direct_write(b, author)))
}

/// Whether the author holds a direct write/admin grant on `target_proj`
/// strictly below `stale_level_id`. When true, an access refusal on `stale_level_id`
/// cannot mean the author lost write access to the document's own folder.
///
/// Group grants are intentionally excluded because group removal does not change
/// the folder manifest, so cached group policies may be stale.
pub(super) fn has_write_grant_below(
    exec: &super::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
) -> bool {
    let Some(path) = target_proj.get("path").and_then(Value::as_array) else {
        return false;
    };
    let Some(pos) = path.iter().position(|bundle| {
        bundle.pointer("/state/containerId").and_then(Value::as_str) == Some(stale_level_id)
    }) else {
        return false;
    };
    let author = exec.author().signer_user_id.as_str();
    path.get(pos + 1..)
        .is_some_and(|below| below.iter().any(|b| bundle_grants_direct_write(b, author)))
}

/// Whether `err` from fetching an ancestor `stale_level_id` could mean the author
/// lost write access to the document itself.
pub(super) fn is_possible_ancestor_fetch_refusal(
    exec: &super::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    err: &SyncError,
) -> bool {
    (is_forbidden_error(err) || matches!(err, SyncError::ContainerAuthorAccess(_)))
        && !has_direct_write_grant(exec, target_proj)
}

/// Whether `err` is an access refusal on `stale_level_id` that could mean the
/// author lost write access to the document itself.
pub(super) fn is_possible_write_refusal(
    exec: &super::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
    err: &SyncError,
) -> bool {
    (is_forbidden_error(err) || matches!(err, SyncError::ContainerAuthorAccess(_)))
        && !has_write_grant_below(exec, target_proj, stale_level_id)
}

impl RepairDocumentAncestorsStep {
    pub(super) fn note_inaccessible_rekey_error(
        &mut self,
        exec: &super::executor::DefaultSyncLaneExecutor,
        target_proj: &Value,
        stale_proj: &Value,
        stale_level_id: &str,
        err: &SyncError,
    ) {
        if matches!(err, SyncError::ContainerKekRepairInaccessible { .. })
            && !has_direct_write_grant(exec, stale_proj)
            && !has_write_grant_below(exec, target_proj, stale_level_id)
        {
            self.may_be_write_refusal = true;
        }
    }

    fn fail_inaccessible_fetch(&mut self, container_id: String, write_refusal: bool) -> SyncError {
        if write_refusal {
            self.may_be_write_refusal = true;
        }
        SyncError::ContainerKekRepairInaccessible { container_id }
    }

    /// Finds the folders to repair. Reads the document again first if one of them lacks
    /// the newer key of a group: the copy held here may be from before the change.
    pub(super) fn find_targets<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        refetched: bool,
    ) -> Result<(), SyncError> {
        let projection = self.result.as_ref().unwrap_or(&Value::Null);
        let groups = deps.exec.group_policies();
        let found = StaleDocumentFolders::of(deps.storage, projection, groups);
        let stale = match found {
            Ok(stale) => stale,
            Err(err) => {
                return self.read_groups_again(deps, err, RepairPhase::FindTargets { refetched });
            }
        };
        if !refetched && !stale.newer_group_keys.is_empty() {
            let document_id = self.document_id.clone().ok_or_else(|| {
                SyncError::protocol("missing document ID for document ancestor repair")
            })?;
            self.phase = RepairPhase::RefetchDocument {
                known: stale.newer_group_keys,
                sub: Box::new(FetchVerifiedProjectionStep::document(document_id)),
            };
            return Ok(());
        }
        self.was_stale = !stale.linked.is_empty();
        self.targets = stale.linked.into();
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
                for path in linked_paths(&projection) {
                    report_older_group_keys(
                        deps.storage,
                        path,
                        &known,
                        deps.env.api_origin,
                        deps.env.now_iso,
                    );
                }
                self.result = Some(projection);
                self.phase = RepairPhase::FindTargets { refetched: true };
                Ok(None)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step_refetch_folder<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
        known: StringMap<u64>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::RefetchFolder { target, known, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(projection)) => {
                report_older_group_keys(
                    deps.storage,
                    &projection,
                    &known,
                    deps.env.api_origin,
                    deps.env.now_iso,
                );
                self.rollback.settle();
                target.projection = projection;
                target.refetched = true;
                self.phase = RepairPhase::InspectTarget(target);
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_forbidden_error(&err) || matches!(err, SyncError::ContainerAuthorAccess(_));
                Err(self.fail_inaccessible_fetch(target.container_id, write_refusal))
            }
            Err(err) => Err(err),
        }
    }

    pub(super) fn step_fetch_target_container<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        container_id: String,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchTargetContainer { container_id, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(proj)) => {
                self.phase = RepairPhase::InspectTarget(Box::new(TargetRepairState::fetched(
                    container_id,
                    proj,
                )));
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_forbidden_error(&err) || matches!(err, SyncError::ContainerAuthorAccess(_));
                Err(self.fail_inaccessible_fetch(container_id, write_refusal))
            }
            Err(err) => Err(err),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step_fetch_stale_level<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        stale_level_id: String,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchStaleLevelContainer {
                    target,
                    stale_level_id,
                    sub,
                };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(stale_proj)) => {
                self.rollback.settle();
                self.plan_and_start_rekey(deps, target, stale_level_id, stale_proj)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_possible_ancestor_fetch_refusal(deps.exec, &target.projection, &err);
                Err(self.fail_inaccessible_fetch(stale_level_id, write_refusal))
            }
            Err(err) => Err(err),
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
            // The comparison that follows asks for the group again if it has to. That is
            // limited by `policy_reads`, so it does not count as the one repetition.
            Err(err) if self.rollback.excuses(&err) => self.rollback.settle(),
            Err(err) => return Err(err),
        }
        self.phase = *then;
        Ok(None)
    }
}
