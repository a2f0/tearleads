//! Resumable best-effort descendant re-citation sub-step for
//! [`crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep`].

use std::collections::VecDeque;

use tearleads_client::ports::{
    HttpMethod, HttpRequest, HttpResponse, PortError, ReciteCandidateSnapshot, StoragePort,
};
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::mutations::ContainerRecitePlan;
use crate::sync::mutations::wire_types::{
    MAX_RECITES_PER_PASS, classify_container_mutation_http_error,
};
use crate::sync::mutations::workflows_move_recite::{
    build_pinned_descendant_recite_projection, collect_pinned_descendant_recite_candidates,
    collect_unsynced_structural_ids, commit_best_effort_recite_ack, is_ignorable_recite_http_error,
    plan_best_effort_recite,
};
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::step_http::{
    ReciteSnapshotTape, StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};

struct OrgReciteBatch {
    organization_id: String,
    ancestor_ids: Vec<String>,
    candidates: VecDeque<(String, Vec<String>)>,
    unsynced_structural_ids: Option<Vec<String>>,
    attempted: usize,
}

struct InFlightRecite {
    organization_id: String,
    first_ancestor_id: String,
    plan: ContainerRecitePlan,
}

/// Resumable sub-step signing locally pinned descendants under repaired
/// containers shallowest-first (up to [`MAX_RECITES_PER_PASS`] per org),
/// isolating every non-fatal failure so the parent repair still succeeds.
pub(in crate::sync) struct ReciteDescendantsStep {
    batches: VecDeque<OrgReciteBatch>,
    in_flight: Option<InFlightRecite>,
    recited_ids: StringSet,
    total_attempted: usize,
    max_total_attempts: usize,
}

impl ReciteDescendantsStep {
    pub(in crate::sync) fn start<S: StoragePort + ?Sized>(
        storage: &mut S,
        changes: Vec<(String, String)>,
        skip_subtree: Option<&str>,
        max_total_attempts: usize,
        mut recite_tape: Option<&mut (dyn ReciteSnapshotTape + '_)>,
    ) -> Result<Option<Self>, SyncError> {
        if max_total_attempts == 0 {
            return Ok(None);
        }
        let mut by_org: StringMap<Vec<String>> = StringMap::new();
        for (org_id, cid) in changes {
            if let Some(list) = by_org.get_or_insert_default(&org_id)
                && !list.iter().any(|existing| existing == &cid)
            {
                list.push(cid);
            }
        }
        let mut batches = VecDeque::new();
        for (organization_id, ancestor_ids) in by_org.into_sorted_vec() {
            let (candidates, unsynced_structural_ids) =
                if let Some(tape) = recite_tape.as_deref_mut() {
                    let snap = if let Some(replayed) = tape.replay_recite_snapshot() {
                        replayed
                    } else {
                        let fresh = ReciteCandidateSnapshot {
                            candidates: collect_pinned_descendant_recite_candidates(
                                storage,
                                &organization_id,
                                &ancestor_ids,
                                skip_subtree,
                            )?,
                            unsynced_structural_ids: collect_unsynced_structural_ids(storage)?,
                        };
                        tape.record_recite_snapshot(fresh.clone());
                        fresh
                    };
                    (snap.candidates, Some(snap.unsynced_structural_ids))
                } else {
                    let candidates = collect_pinned_descendant_recite_candidates(
                        storage,
                        &organization_id,
                        &ancestor_ids,
                        skip_subtree,
                    )?;
                    (candidates, None)
                };
            if !candidates.is_empty() {
                batches.push_back(OrgReciteBatch {
                    organization_id,
                    ancestor_ids,
                    candidates: candidates.into(),
                    unsynced_structural_ids,
                    attempted: 0,
                });
            }
        }
        if batches.is_empty() {
            return Ok(None);
        }
        Ok(Some(Self {
            batches,
            in_flight: None,
            recited_ids: StringSet::new(),
            total_attempted: 0,
            max_total_attempts,
        }))
    }

    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<StringSet>, SyncError> {
        if let Some(in_flight) = self.in_flight.take() {
            self.handle_response(deps, in_flight, incoming.take())?;
        }
        while self.total_attempted < self.max_total_attempts
            && let Some(batch) = self.batches.front_mut()
        {
            if batch.attempted >= MAX_RECITES_PER_PASS {
                let _ = self.batches.pop_front();
                continue;
            }
            let Some((cid, path_ids)) = batch.candidates.pop_front() else {
                let _ = self.batches.pop_front();
                continue;
            };
            let org_id = batch.organization_id.clone();
            let first_ancestor_id = batch.ancestor_ids.first().cloned().unwrap_or_default();
            let unsynced = batch.unsynced_structural_ids.as_deref();
            match Self::prepare_request(deps, &org_id, &cid, &path_ids, unsynced) {
                Ok(Some((plan, req))) => {
                    batch.attempted += 1;
                    self.total_attempted += 1;
                    self.in_flight = Some(InFlightRecite {
                        organization_id: org_id,
                        first_ancestor_id,
                        plan,
                    });
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                Ok(None) => {}
                Err(err) => {
                    self.record_and_drop_batch(deps, &org_id, &first_ancestor_id, &err);
                }
            }
        }
        Ok(SyncStepProgress::Done(std::mem::take(
            &mut self.recited_ids,
        )))
    }

    fn handle_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        in_flight: InFlightRecite,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<(), SyncError> {
        let raw = require_incoming_response(incoming, "recite_descendant_post")?;
        let parsed = decode_step_json_response(raw).map_err(classify_container_mutation_http_error);
        match parsed {
            Ok(resp) => {
                match commit_best_effort_recite_ack(
                    deps.storage,
                    &in_flight.plan,
                    crate::sync::mutations::ContainerMutationAckWire::from_wire(&resp),
                    deps.env.now_iso,
                ) {
                    Ok(persisted) => {
                        if persisted {
                            deps.exec.note_trust_commit();
                        }
                        let cid = in_flight.plan.head.container_id;
                        deps.exec.remove_verified_container_projection(&cid);
                        let _ = self.recited_ids.insert(cid);
                    }
                    Err(err) => {
                        self.record_and_drop_batch(
                            deps,
                            &in_flight.organization_id,
                            &in_flight.first_ancestor_id,
                            &err,
                        );
                    }
                }
            }
            Err(err) if err.is_step_http_yield() => return Err(err),
            Err(err) if is_ignorable_recite_http_error(&err) => {}
            Err(err) => {
                self.record_and_drop_batch(
                    deps,
                    &in_flight.organization_id,
                    &in_flight.first_ancestor_id,
                    &err,
                );
            }
        }
        Ok(())
    }

    fn prepare_request<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        organization_id: &str,
        cid: &str,
        path_ids: &[String],
        unsynced_snapshot: Option<&[String]>,
    ) -> Result<Option<(ContainerRecitePlan, HttpRequest)>, SyncError> {
        let Some(synth) = build_pinned_descendant_recite_projection(
            deps.storage,
            organization_id,
            cid,
            path_ids,
            unsynced_snapshot,
        )?
        else {
            return Ok(None);
        };
        let author = deps.exec.author_for_organization(organization_id);
        let Some((endpoint, plan)) =
            deps.exec
                .with_org_mutation_context(&author, deps.env.now_iso, |ctx, _| {
                    plan_best_effort_recite(
                        deps.rng,
                        crate::sync::mutations::ContainerProjectionWire::from_wire(&synth),
                        ctx,
                    )
                })?
        else {
            return Ok(None);
        };
        let req =
            deps.env
                .build_json_request(HttpMethod::Post, &endpoint, Some(&plan.request), true)?;
        Ok(Some((plan, req)))
    }

    fn record_and_drop_batch<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        organization_id: &str,
        first_ancestor_id: &str,
        err: &SyncError,
    ) {
        let object_id = (!first_ancestor_id.is_empty()).then_some(first_ancestor_id);
        let subject = KeyingIncidentSubject {
            trust_domain: Some(deps.env.api_origin),
            operation: "container.recite",
            object_kind: "container",
            object_id,
            organization_id: Some(organization_id),
        };
        record_keying_security_incident(deps.storage, &subject, err, deps.env.now_iso);
        let _ = self.batches.pop_front();
    }
}
