//! Which folders [`RepairDocumentAncestorsStep`] gives a new key, and whether it has to
//! run at all. Folders are compared with groups as this device last verified them.

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::{
    parse_signed_name_status, require_signed_name,
};
use crate::sync::mutations::ancestor_repair::is_fetch_inaccessible_error;
use crate::sync::mutations::stale_document_folders::{StaleDocumentFolders, linked_paths};
use crate::sync::mutations::stale_levels::report_older_group_keys;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::{
    OutdatedRecipients, RecipientRefreshStep,
};
use crate::sync::steps::repair::step_repair::{
    RepairDocumentAncestorsStep, RepairPhase, TargetRepairState,
};
use crate::sync::steps::repair::step_repair_carried::rekey_error;
use crate::sync::steps::repair::step_repair_people::{Level, NeededBy};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

/// Failure from [`RepairDocumentAncestorsStep`], separating access refusals that
/// may indicate lost write access on the document from all other errors.
pub(in crate::sync) enum RepairStepError {
    /// Access refusal on a stale container where the author has no direct write
    /// grant below it; document sync should re-check write access.
    PossibleWriteRefusal(SyncError),
    /// Any other repair error (including missing KEK material or direct write
    /// access below the inaccessible ancestor).
    Other(SyncError),
}

impl RepairStepError {
    pub(in crate::sync) const fn as_sync_error(&self) -> &SyncError {
        match self {
            Self::PossibleWriteRefusal(err) | Self::Other(err) => err,
        }
    }

    pub(in crate::sync) fn into_sync_error(self) -> SyncError {
        match self {
            Self::PossibleWriteRefusal(err) | Self::Other(err) => err,
        }
    }
}

impl From<SyncError> for RepairStepError {
    fn from(err: SyncError) -> Self {
        Self::Other(err)
    }
}

/// Whether the folders of a document need a repair before anything is sealed for them.
pub(in crate::sync) fn needs_repair<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_projection: &Value,
) -> Result<bool, SyncError> {
    if has_outdated_folders(deps, doc_projection)? {
        return Ok(true);
    }
    let owed = deps.exec.document_folders_owed_to_people(doc_projection);
    let paths = linked_paths(doc_projection);
    let people = deps
        .exec
        .people_to_read(deps.storage, paths, deps.env.now_ms)?;
    Ok(!owed.is_empty() || !people.is_empty())
}

/// Whether nothing may be sealed for a document before its folders have new keys.
pub(in crate::sync) fn has_outdated_folders<P: StepPorts>(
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

/// Whether the author holds a direct write/admin grant on `target_proj`
/// strictly below `stale_level_id`. When true, an access refusal on `stale_level_id`
/// cannot mean the author lost write access to the document's own folder.
///
/// Group grants are intentionally excluded because group removal does not change
/// the folder manifest, so cached group policies may be stale.
pub(in crate::sync) fn has_write_grant_below(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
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

/// Whether `err` is an access refusal on `stale_level_id` that could mean the
/// author lost write access to the document itself.
pub(in crate::sync) fn is_possible_write_refusal(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
    err: &SyncError,
) -> bool {
    (is_forbidden_error(err) || matches!(err, SyncError::ContainerAuthorAccess(_)))
        && !has_write_grant_below(exec, target_proj, stale_level_id)
}

/// Classifies a pre-collapse rekey planning or HTTP refusal error before mapping
/// it through [`rekey_error`]. `ContainerKekTargetUnreachable` stays
/// [`RepairStepError::Other`] because missing KEK unwrap material is not a
/// write-access refusal.
pub(in crate::sync) fn classify_rekey_error(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
    target_proj: &Value,
    stale_level_id: &str,
    err: SyncError,
) -> RepairStepError {
    let write_refusal = is_possible_write_refusal(exec, target_proj, stale_level_id, &err);
    let mapped = rekey_error(err, stale_level_id);
    if write_refusal {
        RepairStepError::PossibleWriteRefusal(mapped)
    } else {
        RepairStepError::Other(mapped)
    }
}

fn inaccessible_fetch_error(container_id: String, write_refusal: bool) -> RepairStepError {
    let err = SyncError::ContainerKekRepairInaccessible { container_id };
    if write_refusal {
        RepairStepError::PossibleWriteRefusal(err)
    } else {
        RepairStepError::Other(err)
    }
}

impl RepairDocumentAncestorsStep {
    /// For a document that can be the name of a folder. Each newer copy is then compared with
    /// the folder's signed head, before any folder is repaired for it.
    #[must_use]
    pub(in crate::sync) fn stored_as(mut self, app_kind: &str, local_id: &str) -> Self {
        self.stored_as = Some([app_kind, local_id].map(str::to_owned));
        self
    }

    pub(in crate::sync) fn require_own_name(&self, newer: &Value) -> Result<(), SyncError> {
        let (Some([app_kind, local_id]), Some(document_id)) = (&self.stored_as, &self.document_id)
        else {
            return Ok(());
        };
        if app_kind != crate::editing::CONTAINER_METADATA_APP_KIND {
            return Ok(());
        }
        require_signed_name(
            app_kind,
            parse_signed_name_status(newer, local_id, document_id),
        )
    }

    /// Finds the folders to repair. Reads the document again first if one of them lacks
    /// the newer key of a group: the copy held here may be from before the change.
    pub(in crate::sync) fn find_targets<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        refetched: bool,
    ) -> Result<(), SyncError> {
        let projection = self.result.as_ref().unwrap_or(&Value::Null);
        let paths = linked_paths(projection);
        if let Some(person) = self.person_to_ask(deps, paths)? {
            self.ask(deps, person, RepairPhase::FindTargets { refetched });
            return Ok(());
        }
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
        // One that was only read for people so far has to be gone through again.
        self.visited_targets
            .retain(|id| !stale.linked.iter().any(|it| it == id));
        let needed = stale.linked.into_iter().map(|id| (id, NeededBy::TheWrite));
        self.targets = needed.collect();
        let owed = deps.exec.document_folders_owed_to_people(projection);
        let owed = owed.into_iter();
        self.targets
            .extend(owed.map(|(id, owed)| (id.clone(), NeededBy::people_of(id, owed))));
        self.phase = RepairPhase::NextTarget;
        Ok(())
    }

    pub(in crate::sync) fn step_refetch_document<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        known: StringMap<u64>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefetchDocument { known, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(projection) => {
                self.require_own_name(&projection)?;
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
                self.did_refetch_document = true;
                self.phase = RepairPhase::FindTargets { refetched: true };
                Ok(None)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::sync) fn step_refetch_folder<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut target: Box<TargetRepairState>,
        known: StringMap<u64>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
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
                Err(inaccessible_fetch_error(target.container_id, write_refusal))
            }
            Err(err) => Err(err.into()),
        }
    }

    pub(in crate::sync) fn step_fetch_target_container<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        (container_id, needed_by): (String, NeededBy),
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchTargetContainer {
                    container_id,
                    sub,
                    needed_by,
                };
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
                Err(inaccessible_fetch_error(container_id, write_refusal))
            }
            Err(err) => Err(err.into()),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::sync) fn step_fetch_stale_level<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        target: Box<TargetRepairState>,
        level: Level,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchStaleLevelContainer { target, level, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(stale_proj)) => {
                self.rollback.settle();
                self.phase = RepairPhase::PlanRekey {
                    target,
                    level,
                    stale_proj,
                };
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let write_refusal =
                    is_possible_write_refusal(deps.exec, &target.projection, &level.id, &err);
                Err(inaccessible_fetch_error(level.id, write_refusal))
            }
            Err(err) => Err(err.into()),
        }
    }

    /// Reads the group that `err` says is out of date here, and goes on with `then`.
    pub(in crate::sync) fn read_groups_again<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: SyncError,
        then: RepairPhase,
    ) -> Result<(), SyncError> {
        let org = self
            .result
            .as_ref()
            .and_then(crate::sync::runner::executor::projection_org_id);
        let outdated = OutdatedRecipients::named_by(
            deps.storage,
            org,
            &err,
            deps.exec,
            &mut self.policy_reads,
        )?;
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

    pub(in crate::sync) fn step_refresh_groups<P: StepPorts>(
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

pub(in crate::sync) fn read_target(container_id: String, needed_by: NeededBy) -> RepairPhase {
    RepairPhase::FetchTargetContainer {
        sub: Box::new(FetchVerifiedProjectionStep::container(container_id.clone())),
        container_id,
        needed_by,
    }
}
