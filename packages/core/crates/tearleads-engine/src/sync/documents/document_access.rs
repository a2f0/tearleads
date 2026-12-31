//! Verified remote document access, keying, and active attachment details for
//! Document Get Info. The page receives only what this device has verified
//! against signed manifests, checkpoints, group policies, and attachment
//! signatures, and any keying refusal is recorded in `security_incidents`.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_core::canonical::StringSet;

use crate::sync::attachments::{BlobAttachmentSummaryWire, parse_document_attachments_list};
use crate::sync::documents::document_access_parse::{
    parse_document_access_display, parse_projection_summary_inputs,
    projection_has_document_manifest,
};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::runner::executor::projection_org_id;
use crate::sync::runner::executor_authz::build_attachment_document_authorization;
use crate::sync::runner::executor_peer_collect::collect_missing_attachment_signer_users;
use crate::sync::runner::executor_peer_warmup::{
    PeerChainWarmupStep, warm_pinned_root_signers_from_storage,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::vouched_users::VouchedUsers;
use crate::sync::{SyncError, validate_path_segment};

#[path = "document_access_view.rs"]
mod view;

use view::{
    ProjectionSummaryOutcome, VerifiedProjectionSummary, is_document_unavailable_code,
    is_keying_incident, map_attachment_verification_incident, show_document_access,
    verify_projection_summary_fields,
};

#[repr(transparent)]
struct VerifiedDocAccessProjection(Value);

impl VerifiedDocAccessProjection {
    const fn as_value(&self) -> &Value {
        &self.0
    }
}

struct WarmAttachmentSignersState {
    doc_projection: VerifiedDocAccessProjection,
    summary: VerifiedProjectionSummary,
    org_id: String,
    bindings: Vec<BlobAttachmentSummaryWire>,
    warmup: PeerChainWarmupStep,
}

enum DocumentAccessPhase {
    FetchProjection {
        fetch: FetchVerifiedProjectionStep,
    },
    FetchAttachments {
        doc_projection: VerifiedDocAccessProjection,
        summary: VerifiedProjectionSummary,
    },
    WarmAttachmentSigners(WarmAttachmentSignersState),
    Done,
}

/// Reads and verifies one document's writer projection and active attachment
/// bindings step by step for Get Info.
pub struct ReadDocumentAccessStepMachine {
    document_id: String,
    phase: DocumentAccessPhase,
    warmed_users: StringSet,
    /// Ensures an attachment citing a newer link-set manifest triggers at most
    /// one fresh projection refetch before failing closed as a security incident.
    refetched_for_attachments: bool,
    /// Ensures a torn KEK-target vs folder-head read triggers at most one fresh
    /// projection refetch before refusing without a false security incident.
    refetched_for_torn_targets: bool,
}

impl fmt::Debug for ReadDocumentAccessStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadDocumentAccessStepMachine")
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl ReadDocumentAccessStepMachine {
    /// Prepares a verified read of `document_id`.
    #[must_use]
    pub fn new(document_id: String) -> Self {
        Self {
            phase: DocumentAccessPhase::FetchProjection {
                fetch: FetchVerifiedProjectionStep::document(document_id.clone()),
            },
            document_id,
            warmed_users: StringSet::new(),
            refetched_for_attachments: false,
            refetched_for_torn_targets: false,
        }
    }

    /// The remote document ID being read.
    #[must_use]
    pub fn document_id(&self) -> &str {
        &self.document_id
    }

    /// Advances the read one HTTP step, returning `status: "read"` with the
    /// verified summary or `status: "unavailable"` when the server reports
    /// `403`/`404` for the document.
    ///
    /// # Errors
    /// Returns [`SyncError`] on transport, session, protocol, or cryptographic
    /// verification failure. Keying and attachment-verification refusals are
    /// recorded in `security_incidents`.
    #[inline(never)]
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let phase = std::mem::replace(&mut self.phase, DocumentAccessPhase::Done);
        match phase {
            DocumentAccessPhase::FetchProjection { fetch } => {
                self.step_fetch_projection(deps, fetch, incoming)
            }
            DocumentAccessPhase::FetchAttachments {
                doc_projection,
                summary,
            } => self.step_fetch_attachments(deps, doc_projection, summary, incoming),
            DocumentAccessPhase::WarmAttachmentSigners(state) => {
                self.step_warm_signers(deps, state, incoming)
            }
            DocumentAccessPhase::Done => Err(SyncError::protocol(
                "ReadDocumentAccessStepMachine stepped after completion",
            )),
        }
    }

    fn step_fetch_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut fetch: FetchVerifiedProjectionStep,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let is_answered = matches!(&incoming, Some(Ok(answer)) if answer.status == 200);
        match fetch.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = DocumentAccessPhase::FetchProjection { fetch };
                Ok(SyncStepProgress::NeedHttp(req))
            }
            Ok(SyncStepProgress::Done(doc_projection)) => {
                let doc_projection = VerifiedDocAccessProjection(doc_projection);
                let summary_res = parse_projection_summary_inputs(doc_projection.as_value())
                    .and_then(|inputs| verify_projection_summary_fields(&inputs));
                let summary = match summary_res {
                    Ok(ProjectionSummaryOutcome::Verified(summary)) => summary,
                    Ok(ProjectionSummaryOutcome::TornRead(msg)) => {
                        if !self.refetched_for_torn_targets {
                            self.refetched_for_torn_targets = true;
                            let next =
                                FetchVerifiedProjectionStep::document(self.document_id.clone());
                            return self.step_fetch_projection(deps, next, None);
                        }
                        return Err(SyncError::Crypto(msg));
                    }
                    Err(err) => {
                        let subject = KeyingIncidentSubject {
                            trust_domain: Some(deps.env.api_origin),
                            operation: "document.sync",
                            object_kind: "document",
                            object_id: Some(&self.document_id),
                            organization_id: projection_org_id(
                                crate::sync::ServedProjectionRef::from_wire(
                                    doc_projection.as_value(),
                                ),
                            ),
                        };
                        record_keying_security_incident(
                            deps.storage,
                            &subject,
                            &err,
                            deps.env.now_iso,
                        );
                        return Err(err);
                    }
                };
                validate_path_segment(&self.document_id, "documentId")?;
                let req = deps.env.build_json_request(
                    HttpMethod::Get,
                    &format!("/documents/{}/attachments", self.document_id),
                    None,
                    true,
                )?;
                self.phase = DocumentAccessPhase::FetchAttachments {
                    doc_projection,
                    summary,
                };
                Ok(SyncStepProgress::NeedHttp(req))
            }
            // The query itself was answered, so 403/404 reflects document access.
            Err(SyncError::HttpStatus(http)) if matches!(http.status, 403 | 404) && is_answered => {
                Ok(SyncStepProgress::Done(
                    crate::json_obj! { "status": "unavailable" },
                ))
            }
            Err(err) => Err(err),
        }
    }

    fn step_fetch_attachments<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: VerifiedDocAccessProjection,
        summary: VerifiedProjectionSummary,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let raw = require_incoming_response(incoming, "document info attachments")?;
        let body = match decode_step_json_response(raw) {
            Ok(body) => body,
            // A 404 or plain access-denial 403 after the projection succeeded
            // means the document was removed or unshared between requests;
            // structured session/2FA/billing errors still propagate via decode.
            Err(SyncError::HttpStatus(http))
                if http.status == 404
                    || (http.status == 403
                        && is_document_unavailable_code(http.code.as_deref())) =>
            {
                return Ok(SyncStepProgress::Done(
                    crate::json_obj! { "status": "unavailable" },
                ));
            }
            Err(err) => return Err(err),
        };
        let org_id = projection_org_id(crate::sync::ServedProjectionRef::from_wire(
            doc_projection.as_value(),
        ))
        .ok_or_else(|| SyncError::protocol("verified document projection missing org id"))?
        .to_owned();
        let bindings = match parse_document_attachments_list(&body) {
            Ok(bindings) => bindings,
            Err(err) => {
                self.record_attachment_incident(deps, &org_id, &err);
                return Err(err);
            }
        };
        if bindings.is_empty() {
            let display = parse_document_access_display(doc_projection.as_value());
            return Ok(SyncStepProgress::Done(show_document_access(
                &display,
                &summary,
                &[],
            )));
        }
        if !self.refetched_for_attachments
            && bindings.iter().any(|b| {
                !projection_has_document_manifest(
                    doc_projection.as_value(),
                    &b.document_manifest_hash,
                )
            })
        {
            self.refetched_for_attachments = true;
            let fetch = FetchVerifiedProjectionStep::document(self.document_id.clone());
            return self.step_fetch_projection(deps, fetch, None);
        }
        self.begin_signer_warmup_or_verify(deps, doc_projection, summary, org_id, bindings)
    }

    fn begin_signer_warmup_or_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: VerifiedDocAccessProjection,
        summary: VerifiedProjectionSummary,
        org_id: String,
        bindings: Vec<BlobAttachmentSummaryWire>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let missing = collect_missing_for_bindings(&bindings, deps, &org_id)?;
        if missing.is_empty() {
            return self.verify_bindings_and_finish(
                deps,
                &doc_projection,
                &summary,
                &org_id,
                &bindings,
                HeldPeople::default(),
            );
        }
        let warmup =
            PeerChainWarmupStep::of_all_in(Some(org_id.as_str()), missing, &self.warmed_users)
                .holding();
        self.step_warm_signers(
            deps,
            WarmAttachmentSignersState {
                doc_projection,
                summary,
                org_id,
                bindings,
                warmup,
            },
            None,
        )
    }

    fn step_warm_signers<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: WarmAttachmentSignersState,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        match state.warmup.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = DocumentAccessPhase::WarmAttachmentSigners(state);
                Ok(SyncStepProgress::NeedHttp(req))
            }
            Ok(SyncStepProgress::Done(())) => {
                let held = state.warmup.take_held();
                self.verify_bindings_and_finish(
                    deps,
                    &state.doc_projection,
                    &state.summary,
                    &state.org_id,
                    &state.bindings,
                    held,
                )
            }
            Err(err) => {
                if is_keying_incident(&err) {
                    self.record_attachment_incident(deps, &state.org_id, &err);
                }
                Err(err)
            }
        }
    }

    fn verify_bindings_and_finish<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        doc_projection: &VerifiedDocAccessProjection,
        summary: &VerifiedProjectionSummary,
        org_id: &str,
        bindings: &[BlobAttachmentSummaryWire],
        mut held: HeldPeople,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let outcome = verify_active_bindings(
            deps,
            &self.document_id,
            doc_projection,
            org_id,
            bindings,
            &held,
        )
        .and_then(|vouched| {
            if let Some(vouched) = vouched {
                held.store_vouched(deps, &vouched)?;
            }
            let local_id = tearleads_client::repos::documents::find_document_by_server_id(
                deps.storage,
                deps.exec.default_app_kind(),
                &self.document_id,
            )?
            .map(|doc| doc.local_id);
            let mut records = Vec::with_capacity(bindings.len());
            for binding in bindings {
                if let Some(rec) =
                    crate::sync::provenance::blob_records::extract_blob_bind_record_from_wire(
                        binding,
                        &self.document_id,
                        local_id.as_deref(),
                        None,
                    )
                {
                    records.push(rec);
                }
            }
            tearleads_client::repos::blob_attribution::record_blob_verified_attribution(
                deps.storage,
                &records,
            )?;
            Ok(())
        });
        match outcome {
            Ok(()) => {
                let display = parse_document_access_display(doc_projection.as_value());
                Ok(SyncStepProgress::Done(show_document_access(
                    &display, summary, bindings,
                )))
            }
            Err(err) => {
                self.record_attachment_incident(deps, org_id, &err);
                Err(err)
            }
        }
    }

    fn record_attachment_incident<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        org_id: &str,
        err: &SyncError,
    ) {
        let mapped = map_attachment_verification_incident(err);
        let subject = KeyingIncidentSubject {
            trust_domain: Some(deps.env.api_origin),
            operation: "document.info.attachments",
            object_kind: "document",
            object_id: Some(&self.document_id),
            organization_id: Some(org_id),
        };
        record_keying_security_incident(
            deps.storage,
            &subject,
            mapped.as_ref().unwrap_or(err),
            deps.env.now_iso,
        );
    }
}

fn collect_missing_for_bindings<P: StepPorts>(
    bindings: &[BlobAttachmentSummaryWire],
    deps: &mut StepRuntimeDeps<'_, P>,
    org_id: &str,
) -> Result<Vec<String>, SyncError> {
    let org = Some(org_id);
    let collect = |known: &crate::sync::WriterKeyMap| -> Vec<String> {
        bindings
            .iter()
            .flat_map(|b| collect_missing_attachment_signer_users(b, known))
            .collect::<StringSet>()
            .into_vec()
    };
    let pinned = collect(&deps.exec.signers_for_org(org));
    if !pinned.is_empty() {
        warm_pinned_root_signers_from_storage(deps, org, &pinned)?;
    }
    Ok(collect(&deps.exec.signers_for_org(org)))
}

fn verify_active_bindings<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &VerifiedDocAccessProjection,
    org_id: &str,
    bindings: &[BlobAttachmentSummaryWire],
    held: &HeldPeople,
) -> Result<Option<VouchedUsers>, SyncError> {
    let doc_head = VerifiedDocumentHeadRef::from_verified(doc_projection.as_value());
    let vouched = if held.is_empty() {
        None
    } else {
        Some(VouchedUsers::compared_for_document(
            doc_head,
            org_id,
            held,
            deps.exec.group_policies(),
        )?)
    };
    let signers = held.effective_signers_for_org(deps.exec, Some(org_id));
    for binding in bindings {
        let authorization = build_attachment_document_authorization(
            doc_head,
            &binding.document_manifest_hash,
            deps.exec.group_policies(),
        )?;
        let _ = binding.verify_binding_and_write_header(
            document_id,
            &binding.slot_id,
            org_id,
            &authorization,
            &signers,
        )?;
    }
    Ok(vouched)
}

#[cfg(test)]
#[path = "document_access_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "document_access_summary_tests.rs"]
mod summary_tests;
