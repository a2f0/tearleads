//! Post-rekey phase dispatch for [`super::step_repair::RepairDocumentAncestorsStep`].

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};

use super::SyncError;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response};
use super::step_projection::FetchVerifiedProjectionStep;
use super::step_repair::{RepairDocumentAncestorsStep, RepairPhase};

impl RepairDocumentAncestorsStep {
    pub(super) fn step_post_rekey_phase<P: StepPorts>(
        &mut self,
        phase: RepairPhase,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<SyncStepProgress<Value>>, SyncError> {
        match phase {
            RepairPhase::AwaitRekeyPost(ctx) => {
                let raw = require_incoming_response(incoming, "rekey_post")?;
                Ok(self
                    .handle_rekey_post(deps, ctx, raw)?
                    .map(SyncStepProgress::NeedHttp))
            }
            RepairPhase::AwaitCarriedDescendantProjections { ctx, unique_ids } => {
                let raw = require_incoming_response(incoming, "carried_descendant_projs")?;
                Ok(self
                    .handle_carried_descendants_batch(deps, ctx, unique_ids, raw, warmed_users)?
                    .map(SyncStepProgress::NeedHttp))
            }
            RepairPhase::WarmCarriedDescendantPeers {
                ctx,
                unique_ids,
                served_by_id,
                warmup,
            } => Ok(self
                .step_warm_carried_peers(
                    deps,
                    ctx,
                    unique_ids,
                    served_by_id,
                    warmup,
                    incoming,
                    warmed_users,
                )?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::AwaitCarriedRekeyPost { ctx, carried_plans } => {
                let raw = require_incoming_response(incoming, "carried_rekey_post")?;
                self.handle_carried_rekey_post(deps, *ctx, &carried_plans, raw)?;
                Ok(None)
            }
            RepairPhase::RefreshTargetAfterRekey { target, sub } => Ok(self
                .step_refresh_target(deps, target, sub, incoming, warmed_users)?
                .map(SyncStepProgress::NeedHttp)),
            RepairPhase::RefreshDocumentProjection(sub) => Ok(Some(
                self.step_refresh_doc_projection(deps, sub, incoming, warmed_users)?,
            )),
            _ => unreachable!(),
        }
    }

    fn step_refresh_doc_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RepairPhase::RefreshDocumentProjection(sub);
                Ok(SyncStepProgress::NeedHttp(req))
            }
            SyncStepProgress::Done(refreshed) => Ok(SyncStepProgress::Done(refreshed)),
        }
    }
}
