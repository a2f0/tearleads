//! Resumable Sans-I/O step machine exporting a strict-witnessed `.tlproof` v1
//! provenance bundle for one document (`#4643` Phase 5).

use std::collections::BTreeSet;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpMethod, HttpPort, HttpResponse, PortError, RngPort, StoragePort,
};
use tearleads_core::canonical::StringSet;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_core::provenance::{MAX_PROVENANCE_UPDATES, serialize_provenance_bundle};
use tearleads_core::transparency::{
    TransparencyTrustManifest, parse_transparency_trust_manifest,
    serialize_transparency_trust_manifest,
};

use super::export_bundle::{
    BuildExportBundleInput, build_provenance_bundle_for_export, record_signed_content_key_bundle,
};
use super::export_http::{
    ExportWork, build_device_states_req, build_next_checkpoint_req, build_next_inclusion_req,
    decrypt_export_updates, ingest_checkpoint_response, ingest_device_states_page,
    ingest_inclusion_response, init_export_work, parse_user_identity_for_export,
};
use super::export_leaves::{CollectLeavesInput, collect_required_leaves_for_export};
use super::report::verify_provenance_report_to_json;
use super::verify::verify_provenance_bundle_offline;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections::recover_document_dek_epochs;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    run_step_machine_blocking,
};
use crate::sync::transparency_gate::parse_now_unix_seconds;
use crate::sync::{FetchVerifiedProjectionStep, SyncError};

/// Parameters for [`ExportProvenanceBundleStepMachine`].
#[derive(Debug, Clone)]
pub struct ExportProvenanceBundleParams {
    /// Server document UUID to export.
    pub document_id: String,
    /// Optional override [`TransparencyTrustManifest`] JSON anchoring log and
    /// witness keys. When `None`, uses the executor's pinned trust manifest.
    pub trust_manifest_json: Option<String>,
}

/// Parameters for [`DefaultSyncLaneExecutor::export_document_provenance`].
#[derive(Debug, Clone, Copy)]
pub struct ExportDocumentProvenanceParams<'a> {
    /// Remote server document identifier.
    pub document_id: &'a str,
    /// Optional explicit pinned [`TransparencyTrustManifest`] JSON override.
    pub trust_manifest_json: Option<&'a str>,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

enum ExportPhase {
    FetchProjection(Box<FetchVerifiedProjectionStep>),
    PullUpdates(Box<ExportWork>, Option<String>),
    FetchUserIdentity(Box<ExportWork>),
    FetchDeviceStates(Box<ExportWork>),
    FetchCheckpoint(Box<ExportWork>),
    FetchInclusion(Box<ExportWork>),
    Done,
}

/// Resumable step machine that harvests every cryptographically signed
/// artifact for `document_id`, fetches strict-witnessed transparency proofs
/// directly against `witnessedCheckpoint`, assembles a canonical `.tlproof` v1
/// bundle, and self-verifies it before returning.
pub struct ExportProvenanceBundleStepMachine {
    document_id: String,
    trust_manifest_json: Option<String>,
    trust_manifest: Option<TransparencyTrustManifest>,
    warmed_users: StringSet,
    phase: ExportPhase,
}

impl fmt::Debug for ExportProvenanceBundleStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ExportProvenanceBundleStepMachine")
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl ExportProvenanceBundleStepMachine {
    /// Creates a new `.tlproof` export step machine.
    #[must_use]
    pub fn new(params: ExportProvenanceBundleParams) -> Self {
        let document_id = params.document_id;
        Self {
            phase: ExportPhase::FetchProjection(Box::new(FetchVerifiedProjectionStep::document(
                document_id.clone(),
            ))),
            document_id,
            trust_manifest_json: params.trust_manifest_json,
            trust_manifest: None,
            warmed_users: StringSet::new(),
        }
    }

    fn resolve_trust_manifest<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> Result<TransparencyTrustManifest, SyncError> {
        if let Some(ref manifest) = self.trust_manifest {
            return Ok(manifest.clone());
        }
        let manifest = if let Some(ref raw) = self.trust_manifest_json {
            parse_transparency_trust_manifest(raw).map_err(SyncError::Keying)?
        } else if let Some(ref pinned) = deps.exec.transparency_manifest {
            pinned.clone()
        } else {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::MissingDependency,
                "no transparency trust manifest configured for strict .tlproof export",
            )));
        };
        self.trust_manifest = Some(manifest.clone());
        Ok(manifest)
    }

    fn build_pull_req<P: StepPorts>(
        &self,
        deps: &StepRuntimeDeps<'_, P>,
        work: &ExportWork,
        cursor: Option<&str>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let mut body = crate::json_obj! {
            "contentKeyEpoch": work.current_epoch,
            "expectedLinkSetManifestHash": &work.expected_ls,
            "expectedTargetHash": &work.expected_th,
            "localVersionVector": Value::Null,
            "outgoingUpdates": Vec::<Value>::new(),
            "supportsPullPagination": true,
        };
        if let Some(c) = cursor
            && let Some(map) = body.as_object_mut()
        {
            map.insert("pullCursor".to_owned(), Value::String(c.to_owned()));
        }
        let path = format!("/documents/{}/sync", self.document_id);
        let req = deps
            .env
            .build_json_request(HttpMethod::Post, &path, Some(&body), true)?;
        Ok(SyncStepProgress::NeedHttp(req))
    }

    fn handle_pull_page<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut work: Box<ExportWork>,
        resp: &Value,
    ) -> Result<ExportPhase, SyncError> {
        if let Some(bundles) = resp.get("contentKeyBundles").and_then(Value::as_array) {
            for b in bundles {
                record_signed_content_key_bundle(
                    b,
                    &mut work.proj.content_key_bundles_by_epoch,
                    &mut work.proj.cited_user_ids,
                )?;
            }
            if !bundles.is_empty() {
                let current_dek = work
                    .deks
                    .get(&work.current_epoch)
                    .ok_or_else(|| SyncError::crypto("missing current document DEK"))?;
                let current_keyring = work
                    .doc_projection
                    .get("contentKeyBundle")
                    .and_then(|b| b.get("sealedKeyring"));
                let recovered = recover_document_dek_epochs(
                    deps.crypto,
                    &self.document_id,
                    work.current_epoch,
                    current_dek,
                    &work.current_commitment,
                    current_keyring,
                    bundles,
                    deps.exec.known_container_keks(),
                )?;
                for (&ep, key) in &recovered.by_epoch {
                    let _ = work.deks.entry(ep).or_insert_with(|| key.clone());
                }
            }
        }
        if let Some(updates) = resp.get("updates").and_then(Value::as_array) {
            if work.raw_updates.len().saturating_add(updates.len()) > MAX_PROVENANCE_UPDATES {
                return Err(SyncError::protocol(
                    "document exceeds maximum update count for .tlproof export",
                ));
            }
            for u in updates {
                if let Some(uid) = u
                    .get("writeHeader")
                    .and_then(|h| h.get("writerUserId"))
                    .and_then(Value::as_str)
                    && !uid.is_empty()
                {
                    work.proj.cited_user_ids.insert(uid.to_owned());
                }
                work.raw_updates.push(u.clone());
            }
        }
        let has_more = resp
            .get("pullPage")
            .and_then(|p| p.get("hasMore"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let next_cursor = resp
            .get("pullPage")
            .and_then(|p| p.get("nextCursor"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if has_more {
            let cursor = next_cursor
                .ok_or_else(|| SyncError::protocol("pullPage.hasMore true without nextCursor"))?;
            if !work.seen_cursors.insert(cursor.clone()) {
                return Err(SyncError::protocol(
                    "server repeated pull pagination cursor",
                ));
            }
            return Ok(ExportPhase::PullUpdates(work, Some(cursor)));
        }
        work.updates = decrypt_export_updates(
            deps.crypto,
            &self.document_id,
            &work.proj.organization_id,
            &work.deks,
            &work.raw_updates,
        )?;
        work.pending_users = work.proj.cited_user_ids.iter().cloned().collect();
        Ok(ExportPhase::FetchUserIdentity(work))
    }

    fn start_transparency_phase<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        mut work: Box<ExportWork>,
    ) -> Result<ExportPhase, SyncError> {
        let manifest = self.resolve_trust_manifest(deps)?;
        let leaves = collect_required_leaves_for_export(&CollectLeavesInput {
            api_origin: deps.env.api_origin,
            organization_id: &work.proj.organization_id,
            document_id: &self.document_id,
            identities: &work.identities,
            policies: &work.proj.principal_policies,
            container_manifests: &work.proj.container_manifests,
            document_manifests: &work.proj.document_manifests,
            content_key_bundles: &work.proj.content_key_bundles_by_epoch,
            updates: &work.updates,
        })?;
        let mut logs_needed = BTreeSet::new();
        let mut seen_pairs = BTreeSet::new();
        for leaf in &leaves {
            let log = manifest
                .authoritative_log_for_leaf(leaf)
                .map_err(SyncError::Keying)?;
            let leaf_hash =
                tearleads_core::encode_lower_hex(&leaf.leaf_hash().map_err(SyncError::Keying)?);
            logs_needed.insert(log.log_id.clone());
            if seen_pairs.insert((log.log_id.clone(), leaf_hash.clone())) {
                work.pending_inclusions
                    .push_back((log.log_id.clone(), leaf_hash));
            }
        }
        work.pending_checkpoint_logs = logs_needed.into_iter().collect();
        Ok(ExportPhase::FetchCheckpoint(work))
    }

    fn finish_export<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        work: Box<ExportWork>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let manifest = self.resolve_trust_manifest(deps)?;
        let manifest_json =
            serialize_transparency_trust_manifest(&manifest).map_err(SyncError::Keying)?;
        let bundle = build_provenance_bundle_for_export(BuildExportBundleInput {
            api_origin: deps.env.api_origin,
            document_id: &self.document_id,
            exported_at: deps.env.now_iso,
            trust_manifest: manifest,
            proj: work.proj,
            identities: work.identities,
            deks: &work.deks,
            updates: work.updates,
            witnessed_by_log: &work.witnessed_by_log,
            inclusions_by_log: &work.inclusions_by_log,
        });
        let bundle_json = serialize_provenance_bundle(&bundle).map_err(SyncError::Keying)?;
        let now_unix = parse_now_unix_seconds(deps.env.now_iso)?;
        let report = verify_provenance_bundle_offline(
            &bundle_json,
            Some(&manifest_json),
            Some(now_unix),
            false,
        )?;
        Ok(SyncStepProgress::Done(crate::json_obj! {
            "status": "exported",
            "bundleJson": bundle_json,
            "report": verify_provenance_report_to_json(&report),
        }))
    }

    /// Advances the export step machine until the next HTTP request or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, crypto, witnessing, or self-verification failure.
    #[inline(never)]
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        let _ = self.resolve_trust_manifest(deps)?;
        loop {
            match std::mem::replace(&mut self.phase, ExportPhase::Done) {
                ExportPhase::FetchProjection(mut sub) => {
                    match sub.step(deps, incoming.take(), &mut self.warmed_users)? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = ExportPhase::FetchProjection(sub);
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(proj_val) => {
                            let work = init_export_work(deps, &self.document_id, proj_val)?;
                            let req = self.build_pull_req(deps, &work, None)?;
                            self.phase = ExportPhase::PullUpdates(work, None);
                            return Ok(req);
                        }
                    }
                }
                ExportPhase::PullUpdates(work, cursor) => {
                    let Some(http_res) = incoming.take() else {
                        let req = self.build_pull_req(deps, &work, cursor.as_deref())?;
                        self.phase = ExportPhase::PullUpdates(work, cursor);
                        return Ok(req);
                    };
                    let resp = decode_step_json_response(http_res)?;
                    self.phase = self.handle_pull_page(deps, work, &resp)?;
                }
                ExportPhase::FetchUserIdentity(mut work) => {
                    if let Some(http_res) = incoming.take() {
                        let resp = decode_step_json_response(http_res)?;
                        let uid = work.pending_users.pop_front().ok_or_else(|| {
                            SyncError::protocol("unexpected user-identity response")
                        })?;
                        work.active_user = Some(parse_user_identity_for_export(&uid, &resp)?);
                        self.phase = ExportPhase::FetchDeviceStates(work);
                    } else if let Some(uid) = work.pending_users.front() {
                        let path = format!("/auth/user-identity/{uid}");
                        let req =
                            deps.env
                                .build_json_request(HttpMethod::Get, &path, None, true)?;
                        self.phase = ExportPhase::FetchUserIdentity(work);
                        return Ok(SyncStepProgress::NeedHttp(req));
                    } else {
                        self.phase = self.start_transparency_phase(deps, work)?;
                    }
                }
                ExportPhase::FetchDeviceStates(mut work) => {
                    if let Some(http_res) = incoming.take() {
                        let resp = decode_step_json_response(http_res)?;
                        let done_user = ingest_device_states_page(&mut work, &resp)?;
                        self.phase = if done_user {
                            ExportPhase::FetchUserIdentity(work)
                        } else {
                            ExportPhase::FetchDeviceStates(work)
                        };
                    } else {
                        let req = build_device_states_req(deps, &work)?;
                        self.phase = ExportPhase::FetchDeviceStates(work);
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                ExportPhase::FetchCheckpoint(mut work) => {
                    if let Some(http_res) = incoming.take() {
                        let resp = decode_step_json_response(http_res)?;
                        ingest_checkpoint_response(&mut work, &resp)?;
                        self.phase = ExportPhase::FetchCheckpoint(work);
                    } else if let Some(req) = build_next_checkpoint_req(deps, &mut work)? {
                        self.phase = ExportPhase::FetchCheckpoint(work);
                        return Ok(SyncStepProgress::NeedHttp(req));
                    } else {
                        self.phase = ExportPhase::FetchInclusion(work);
                    }
                }
                ExportPhase::FetchInclusion(mut work) => {
                    if let Some(http_res) = incoming.take() {
                        let resp = decode_step_json_response(http_res)?;
                        ingest_inclusion_response(&mut work, &resp)?;
                        self.phase = ExportPhase::FetchInclusion(work);
                    } else if let Some(req) = build_next_inclusion_req(deps, &mut work)? {
                        self.phase = ExportPhase::FetchInclusion(work);
                        return Ok(SyncStepProgress::NeedHttp(req));
                    } else {
                        return self.finish_export(deps, work);
                    }
                }
                ExportPhase::Done => {
                    return Err(SyncError::protocol(
                        "export provenance bundle machine stepped after completion",
                    ));
                }
            }
        }
    }
}

impl DefaultSyncLaneExecutor {
    /// Exports and self-verifies a strict-witnessed `.tlproof` v1 provenance
    /// bundle for `params.document_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, protocol, cryptographic, witnessing, or
    /// self-verification failure.
    pub fn export_document_provenance<S, H, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        params: ExportDocumentProvenanceParams<'_>,
    ) -> Result<Value, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine = ExportProvenanceBundleStepMachine::new(ExportProvenanceBundleParams {
            document_id: params.document_id.to_owned(),
            trust_manifest_json: params.trust_manifest_json.map(ToOwned::to_owned),
        });
        run_step_machine_blocking(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            params.now_iso,
            |deps, incoming| machine.step(deps, incoming),
        )
    }
}
