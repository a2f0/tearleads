//! Which folders [`RepairDocumentAncestorsStep`] gives a new key, and whether it has to
//! run at all. Folders are compared with groups as this device last verified them.

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::{
    parse_signed_name_status, require_signed_name,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::ancestor_repair::is_fetch_inaccessible_error;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::mutations::stale_levels::report_older_group_keys;
use crate::sync::mutations::wire_types::is_forbidden_error;
use crate::sync::mutations::{ContainerProjectionWire, DocumentProjectionWire};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_recipient_refresh::{
    OutdatedRecipients, RecipientRefreshStep,
};
use crate::sync::steps::repair::step_repair::{
    RepairDocumentAncestorsStep, RepairPhase, TargetRepairState,
};
use crate::sync::steps::repair::step_repair_carried::rekey_error;
use crate::sync::steps::repair::step_repair_parse::VerifiedContainerProjectionRef;
use crate::sync::steps::repair::step_repair_people::{Level, NeededBy, OnFailure};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::trust::parse::trust_projection_parse::VerifiedPaths;

/// Unboxed container-projection fetch phase shared across target reads, folder
/// refetches, and stale ancestor reads.
pub(in crate::sync) struct ContainerFetchPhase {
    pub(in crate::sync) sub: Box<FetchVerifiedProjectionStep>,
    pub(in crate::sync) kind: ContainerFetchKind,
}

impl ContainerFetchPhase {
    #[inline(never)]
    fn fetch(container_id: String, kind: ContainerFetchKind) -> RepairPhase {
        RepairPhase::FetchContainer(Self {
            sub: Box::new(FetchVerifiedProjectionStep::container(container_id)),
            kind,
        })
    }

    pub(in crate::sync) fn refetch_folder(
        target: Box<TargetRepairState>,
        known: StringMap<u64>,
    ) -> RepairPhase {
        Self::fetch(
            target.container_id.clone(),
            ContainerFetchKind::RefetchFolder { target, known },
        )
    }

    pub(in crate::sync) fn stale_level(
        target: Box<TargetRepairState>,
        level: Level,
    ) -> RepairPhase {
        Self::fetch(
            level.id.clone(),
            ContainerFetchKind::StaleLevel { target, level },
        )
    }
}

/// Active container-projection fetch variant handled by
/// [`RepairDocumentAncestorsStep::step_container_fetch`].
pub(in crate::sync) enum ContainerFetchKind {
    RefetchFolder {
        target: Box<TargetRepairState>,
        known: StringMap<u64>,
    },
    Target {
        container_id: String,
        needed_by: NeededBy,
    },
    StaleLevel {
        target: Box<TargetRepairState>,
        level: Level,
    },
}

impl ContainerFetchKind {
    pub(in crate::sync) fn on_failure(&self) -> OnFailure {
        match self {
            Self::Target { needed_by, .. } => needed_by.on_failure(OnFailure::KeepKeysHere),
            Self::StaleLevel { level, .. } => level.needed_by.on_failure(OnFailure::KeepKeys),
            Self::RefetchFolder { .. } => OnFailure::Stop,
        }
    }
}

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
    doc_projection: VerifiedDocumentHeadRef<'_>,
) -> Result<bool, SyncError> {
    if has_outdated_folders(deps, doc_projection)? {
        return Ok(true);
    }
    let owed = deps.exec.document_folders_owed_to_people(doc_projection);
    let people = deps.exec.people_to_read(
        deps.storage,
        VerifiedPaths::Document(doc_projection),
        deps.env.now_ms,
    )?;
    Ok(!owed.is_empty() || !people.is_empty())
}

/// Whether nothing may be sealed for a document before its folders have new keys.
pub(in crate::sync) fn has_outdated_folders<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_projection: VerifiedDocumentHeadRef<'_>,
) -> Result<bool, SyncError> {
    let projection = DocumentProjectionWire::from_wire(doc_projection.as_projection());
    match StaleDocumentFolders::of(deps.storage, projection, deps.exec.group_policies()) {
        Ok(stale) => Ok(!stale.linked.is_empty()),
        // The repair reads the group again before it compares.
        Err(SyncError::RecipientBehind(_)) => Ok(true),
        Err(err) => Err(err),
    }
}

/// Whether the author holds a direct write/admin grant on `target_proj`
/// strictly below `stale_level_id`. When true, an access refusal on `stale_level_id`
/// cannot mean the author lost write access to the document's own folder.
///
/// Group grants are intentionally excluded because group removal does not change
/// the folder manifest, so cached group policies may be stale.
#[inline(never)]
pub(in crate::sync) fn has_write_grant_below(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
    target_proj: VerifiedContainerProjectionRef<'_>,
    stale_level_id: &str,
) -> bool {
    target_proj.has_direct_write_grant_below(stale_level_id, exec.author().signer_user_id.as_str())
}

fn is_access_refusal(err: &SyncError) -> bool {
    is_forbidden_error(err) || matches!(err, SyncError::ContainerAuthorAccess(_))
}

/// Whether `err` is an access refusal on `stale_level_id` that could mean the
/// author lost write access to the document itself.
pub(in crate::sync) fn is_possible_write_refusal(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
    target_proj: VerifiedContainerProjectionRef<'_>,
    stale_level_id: &str,
    err: &SyncError,
) -> bool {
    is_access_refusal(err) && !has_write_grant_below(exec, target_proj, stale_level_id)
}

/// Classifies a pre-collapse rekey planning or HTTP refusal error before mapping
/// it through [`rekey_error`]. `ContainerKekTargetUnreachable` stays
/// [`RepairStepError::Other`] because missing KEK unwrap material is not a
/// write-access refusal.
#[inline(never)]
pub(in crate::sync) fn classify_rekey_error(
    exec: &crate::sync::runner::executor::DefaultSyncLaneExecutor,
    target_proj: VerifiedContainerProjectionRef<'_>,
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

    pub(in crate::sync) fn require_own_name(
        &self,
        newer: VerifiedDocumentHeadRef<'_>,
    ) -> Result<(), SyncError> {
        let (Some([app_kind, local_id]), Some(document_id)) = (&self.stored_as, &self.document_id)
        else {
            return Ok(());
        };
        if app_kind != crate::editing::CONTAINER_METADATA_APP_KIND {
            return Ok(());
        }
        require_signed_name(parse_signed_name_status(
            newer.as_projection(),
            local_id,
            document_id,
        ))
    }

    /// Finds the folders to repair. Reads the document again first if one of them lacks
    /// the newer key of a group: the copy held here may be from before the change.
    pub(in crate::sync) fn find_targets<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        refetched: bool,
    ) -> Result<(), SyncError> {
        let projection = self.result.as_ref().unwrap_or(&Value::Null);
        let head = VerifiedDocumentHeadRef::from_verified(projection);
        let now_ms = deps.env.now_ms;
        if self.spent.may_ask(now_ms)
            && let Some(person) = deps
                .exec
                .people_to_read(deps.storage, VerifiedPaths::Document(head), now_ms)?
                .into_iter()
                .next()
        {
            self.ask(deps, person, RepairPhase::FindTargets { refetched });
            return Ok(());
        }
        let groups = deps.exec.group_policies();
        let found = StaleDocumentFolders::of(
            deps.storage,
            DocumentProjectionWire::from_wire(projection),
            groups,
        );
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
        let owed = deps.exec.document_folders_owed_to_people(head);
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
                self.require_own_name(VerifiedDocumentHeadRef::from_verified(&projection))?;
                for path in DocumentProjectionWire::from_wire(&projection).linked_container_paths()
                {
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

    pub(in crate::sync) fn step_container_fetch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut fetch: ContainerFetchPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, RepairStepError> {
        match fetch.sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = RepairPhase::FetchContainer(fetch);
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(projection)) => {
                self.phase = match fetch.kind {
                    ContainerFetchKind::RefetchFolder { mut target, known } => {
                        report_older_group_keys(
                            deps.storage,
                            ContainerProjectionWire::from_wire(&projection),
                            &known,
                            deps.env.api_origin,
                            deps.env.now_iso,
                        );
                        self.rollback.settle();
                        target.projection = projection;
                        target.refetched = true;
                        RepairPhase::InspectTarget(target)
                    }
                    ContainerFetchKind::Target { container_id, .. } => RepairPhase::InspectTarget(
                        Box::new(TargetRepairState::fetched(container_id, projection)),
                    ),
                    ContainerFetchKind::StaleLevel { target, level } => {
                        self.rollback.settle();
                        RepairPhase::PlanRekey {
                            target,
                            level,
                            stale_proj: projection,
                        }
                    }
                };
                Ok(None)
            }
            Err(err) if is_fetch_inaccessible_error(&err) => {
                let (container_id, write_refusal) = match fetch.kind {
                    ContainerFetchKind::RefetchFolder { target, .. } => {
                        (target.container_id, is_access_refusal(&err))
                    }
                    ContainerFetchKind::Target { container_id, .. } => {
                        (container_id, is_access_refusal(&err))
                    }
                    ContainerFetchKind::StaleLevel { target, level } => {
                        let target_ref =
                            VerifiedContainerProjectionRef::from_verified(&target.projection);
                        let refusal =
                            is_possible_write_refusal(deps.exec, target_ref, &level.id, &err);
                        (level.id, refusal)
                    }
                };
                Err(inaccessible_fetch_error(container_id, write_refusal))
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
        let org = self.result.as_ref().and_then(|p| {
            crate::sync::runner::executor::projection_org_id(
                crate::sync::ServedProjectionRef::from_wire(p),
            )
        });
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
    ContainerFetchPhase::fetch(
        container_id.clone(),
        ContainerFetchKind::Target {
            container_id,
            needed_by,
        },
    )
}
