//! Lane execution, realtime-effect dispatch, and signed container restoration
//! destination verification for [`super::coordinator::SyncEngine`].

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketFrame, WebSocketPort,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::watermarks::get_document_lane_revalidation;
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;

use crate::blobs::BlobStorePort;

use super::SyncError;
use super::auth::{
    AuthenticateOptions, AuthenticatedSession, authenticate_with_signing_key, logout_session,
};
use super::containers::{crawl_container_document_lane, crawl_container_parent_lane};
use super::coordinator::SyncEngine;
use super::coordinator_lanes::{AdmittedLane, SyncLaneKind};
use super::coordinator_types::{
    ContainerRestorationVerification, SyncEngineDeps, SyncEngineLifecycle, SyncLaneExecutor,
    classify_sync_error, extract_restoration_leaf_bundle, load_interest_nodes,
};
use super::principal_sync::{
    PrincipalPolicySyncOutcome, PrincipalPolicySyncRequest, sync_principal_policy,
};
use super::projections::{
    ContainerBundleVerificationContext, VerifiedContainerManifestSummary,
    query_container_writer_projections, verify_container_manifest_bundle,
};
use super::projections_wire::DecodedContainerProjectionItem;
use super::realtime::RealtimeEffects;

impl SyncEngine {
    /// Authenticates via ML-DSA-87 challenge-response and binds the session.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out, on auth failure, or on actor mismatch
    /// against `config().user_id`.
    pub fn authenticate<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        signing_public_key: &[u8],
        signing_secret_key: &[u8],
        options: &AuthenticateOptions<'_>,
    ) -> Result<AuthenticatedSession, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        if let Some(requested_user_id) = options.user_id
            && requested_user_id != self.config().user_id
        {
            return Err(SyncError::SessionActorChanged {
                expected_user_id: self.config().user_id.clone(),
                actual_user_id: requested_user_id.to_owned(),
            });
        }
        let expected_user_id = self.config().user_id.clone();
        let scoped_options = AuthenticateOptions {
            user_id: Some(expected_user_id.as_str()),
            ..options.clone()
        };
        let mut client = self.http_client(deps.http, deps.clock)?;
        let authed = authenticate_with_signing_key(
            &mut client,
            deps.rng,
            signing_public_key,
            signing_secret_key,
            &scoped_options,
        )?;
        self.set_session(authed.session.clone())?;
        Ok(authed)
    }

    /// Logs out, stops realtime, disposes scheduling, and transitions permanently
    /// to [`SyncEngineLifecycle::LoggedOut`].
    ///
    /// # Errors
    /// Returns [`SyncError`] if server logout fails (engine still transitions to `LoggedOut`).
    pub fn logout<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
    ) -> Result<(), SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        if self.lifecycle() == SyncEngineLifecycle::LoggedOut {
            return Ok(());
        }
        self.realtime_mut().stop(deps.ws);
        self.scheduler_mut().dispose();
        let res = if self.session().is_some() {
            self.http_client(deps.http, deps.clock)
                .and_then(|mut client| logout_session(&mut client))
        } else {
            Ok(())
        };
        self.enter_logged_out();
        res
    }

    /// Synchronizes and monotonically checkpoints a principal policy bundle.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out or on HTTP, verification, or rollback failure.
    pub fn sync_principal<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        req: &PrincipalPolicySyncRequest<'_>,
    ) -> Result<PrincipalPolicySyncOutcome, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        let mut client = self.http_client(deps.http, deps.clock)?;
        sync_principal_policy(deps.storage, &mut client, req)
    }

    /// Verifies a container's signed writer projection before clearing a
    /// multi-generation restoration fence (`ContainerTombstoneRecovery.tla`).
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out, or if the projection is missing, refused,
    /// or fails ML-DSA-87 checks.
    pub fn verify_container_restoration_destination<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        container_id: &str,
        verification: &ContainerRestorationVerification<'_>,
    ) -> Result<VerifiedContainerManifestSummary, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        let mut client = self.http_client(deps.http, deps.clock)?;
        let batch = query_container_writer_projections(
            &mut client,
            &[container_id.to_owned()],
            false,
            self.held_citations_mut(),
        )?;
        let Some(DecodedContainerProjectionItem::Projection { projection, .. }) =
            batch.results.into_iter().next()
        else {
            return Err(SyncError::Crypto(format!(
                "container {container_id} restoration destination projection unavailable"
            )));
        };
        let Some(bundle) = extract_restoration_leaf_bundle(&projection) else {
            return Err(SyncError::Crypto(format!(
                "container {container_id} writer projection missing leaf manifest bundle"
            )));
        };
        let ctx = ContainerBundleVerificationContext {
            bundle,
            signer_public_key: verification.signer_public_key,
            previous_manifest: verification.previous_manifest,
            previous_container_path: verification.previous_container_path,
            parent_container_path: verification.parent_container_path,
            destination_parent_container_path: verification.destination_parent_container_path,
            principal_policies: verification.principal_policies,
            persist_checkpoint: verification.persist_checkpoint,
            now_iso: verification.now_iso,
        };
        let summary = verify_container_manifest_bundle(deps.storage, &ctx)?;
        if summary.container_id != container_id {
            return Err(SyncError::Crypto(
                "verified restoration manifest containerId mismatch".to_owned(),
            ));
        }
        Ok(summary)
    }

    pub(super) fn execute_admitted_lane<S, H, W, B, C, K, R, E>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        admitted: &AdmittedLane,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
        E: SyncLaneExecutor<S, H, B, C, K, R> + ?Sized,
    {
        match &admitted.kind {
            SyncLaneKind::ContainerParent { parent_id } => {
                self.execute_parent_lane(deps, parent_id.as_deref(), now_iso)
            }
            SyncLaneKind::ContainerDocuments { container_id } => {
                self.execute_document_lane(deps, container_id, now_iso)
            }
            SyncLaneKind::LocalIntents => Err(SyncError::Protocol(
                "local-intents lane replay requires the step-driven intent replay runtime"
                    .to_owned(),
            )),
            SyncLaneKind::MetadataDocumentSync {
                container_id,
                document_id,
            } => {
                if self.is_container_org_blocked(deps.storage, container_id)? {
                    return Ok(false);
                }
                let mut client = self.http_client(deps.http, deps.clock)?;
                executor.sync_document(
                    deps.storage,
                    &mut client,
                    deps.crypto,
                    deps.rng,
                    self.held_citations_mut(),
                    crate::editing::CONTAINER_METADATA_APP_KIND,
                    container_id,
                    document_id,
                    now_iso,
                )?;
                Ok(true)
            }
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            } => {
                if self.is_document_keys_org_blocked(deps.storage, local_id, document_id)? {
                    return Ok(false);
                }
                let app_kind = self.config().app_kind.clone();
                let mut client = self.http_client(deps.http, deps.clock)?;
                executor.sync_document(
                    deps.storage,
                    &mut client,
                    deps.crypto,
                    deps.rng,
                    self.held_citations_mut(),
                    &app_kind,
                    local_id,
                    document_id,
                    now_iso,
                )?;
                Ok(true)
            }
            SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            } => {
                if self.is_document_keys_org_blocked(deps.storage, local_id, document_id)? {
                    return Ok(false);
                }
                let mut client = self.http_client(deps.http, deps.clock)?;
                executor.sync_attachments(
                    deps.storage,
                    &mut client,
                    deps.blob_store,
                    deps.crypto,
                    deps.rng,
                    self.held_citations_mut(),
                    local_id,
                    document_id,
                    now_iso,
                )?;
                Ok(true)
            }
        }
    }

    fn execute_parent_lane<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        parent_id: Option<&str>,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        // Fail closed on ALL lanes (including root) until pause rows have been read.
        // Once read, the root lane (`parent_id: None`) stays runnable even when an
        // organization is paused so metadata roots remain discoverable for resume
        // (matching `syncsWhileOrganizationPaused` in `organizationSyncPauses.ts`);
        // child parent lanes, document lanes, and document/attachment sync stay blocked.
        if !matches!(self.pause_read_state(), OrganizationSyncPauseRead::Read) {
            return Ok(false);
        }
        if let Some(pid) = parent_id
            && self.is_container_org_blocked(deps.storage, pid)?
        {
            return Ok(false);
        }
        let rev = Self::next_revalidation_revision(deps.rng)?;
        let root_crawl_id = parent_id
            .is_none()
            .then(|| self.realtime_mut().record_reconnect_crawl_started());
        let mut client = self.http_client(deps.http, deps.clock)?;
        let outcome = match crawl_container_parent_lane(
            deps.storage,
            &mut client,
            parent_id,
            &rev,
            now_iso,
        ) {
            Ok(out) => out,
            Err(err) => {
                if let Some(crawl_id) = root_crawl_id {
                    self.realtime_mut().record_reconnect_crawl_finished(
                        crawl_id,
                        ReconnectRefreshOutcome::Retry,
                        false,
                        client.now_ms(),
                    );
                }
                return Err(err);
            }
        };
        let finished_at_ms = client.now_ms();
        if !outcome.hydrated_container_ids.is_empty() {
            self.replay_parked_lanes();
        }
        for cid in &outcome.hydrated_container_ids {
            self.request_document_lane_crawl(cid.clone());
        }
        if let Some(crawl_id) = root_crawl_id {
            let complete = outcome.lane_failure.is_none();
            let refresh_out = if complete {
                ReconnectRefreshOutcome::Complete
            } else {
                ReconnectRefreshOutcome::Retry
            };
            self.realtime_mut().record_reconnect_crawl_finished(
                crawl_id,
                refresh_out,
                complete,
                finished_at_ms,
            );
        }
        let ready = self.is_tree_ready();
        match load_interest_nodes(deps.storage)
            .and_then(|nodes| self.realtime_mut().sync_interest(deps.ws, &nodes, ready))
        {
            Ok(()) => self.record_lane_refusal("realtime:interest", None),
            Err(err) => {
                self.realtime_mut().mark_interest_resync_needed();
                self.record_lane_refusal("realtime:interest", Some(classify_sync_error(&err)));
            }
        }
        Ok(true)
    }

    fn execute_document_lane<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        container_id: &str,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        if self.is_container_org_blocked(deps.storage, container_id)? {
            return Ok(false);
        }
        let rev =
            get_document_lane_revalidation(deps.storage, container_id)?.map(|row| row.revision);
        let app_kind = self.config().app_kind.clone();
        let mut client = self.http_client(deps.http, deps.clock)?;
        let outcome = crawl_container_document_lane(
            deps.storage,
            &mut client,
            container_id,
            &app_kind,
            rev.as_deref(),
            now_iso,
        )?;
        for doc_id in outcome.discovered_document_ids {
            if let Some(doc) = find_document_by_server_id(deps.storage, &app_kind, &doc_id)? {
                self.request_document_sync(doc.local_id, doc_id);
            }
        }
        Ok(true)
    }

    /// Handles one incoming realtime WebSocket frame and routes invalidation hints.
    ///
    /// # Errors
    /// Returns [`SyncError`] if logged out, or on SQLite or WebSocket send failure.
    pub fn on_ws_frame<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        frame: &WebSocketFrame,
    ) -> Result<RealtimeEffects, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.ensure_active()?;
        let ready = self.is_tree_ready();
        let storage = &mut *deps.storage;
        let effects = self
            .realtime_mut()
            .on_ws_frame_with_nodes(deps.ws, frame, ready, || load_interest_nodes(storage))?;
        self.apply_realtime_effects(storage, &effects)?;
        Ok(effects)
    }

    pub(super) fn apply_realtime_effects<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        effects: &RealtimeEffects,
    ) -> Result<(), SyncError> {
        if effects.crawl_root_lane {
            self.request_container_crawl(None);
        }
        if !effects.evict_writer_projection_container_ids.is_empty() {
            // Coarse full-cache eviction is safe and avoids stale transitive citations.
            let citations = self.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }
        for cid in &effects.reconcile_container_ids {
            self.request_container_crawl(Some(cid.clone()));
            self.request_document_lane_crawl(cid.clone());
        }
        let app_kind = self.config().app_kind.clone();
        for doc_id in &effects.sync_document_ids {
            if let Some(doc) = find_document_by_server_id(storage, &app_kind, doc_id)? {
                self.request_document_sync(doc.local_id, doc_id.clone());
            }
        }
        self.record_purge_hints(&effects.purge_hint_document_ids);
        Ok(())
    }

    pub(super) fn pause_gate_fast_path(&self) -> Option<bool> {
        (!matches!(self.pause_read_state(), OrganizationSyncPauseRead::Read))
            .then_some(true)
            .or_else(|| (!self.has_any_paused_organization()).then_some(false))
    }

    /// Returns `true` when sync for `container_id` is blocked by org sync pauses.
    /// # Errors
    /// Returns [`SyncError`] on SQLite read failure.
    pub fn is_container_org_blocked<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        container_id: &str,
    ) -> Result<bool, SyncError> {
        if let Some(blocked) = self.pause_gate_fast_path() {
            return Ok(blocked);
        }
        match get_container(storage, container_id)? {
            Some(c) => Ok(self.is_organization_sync_blocked(&c.organization_id)),
            None => Ok(true), // Fail closed when org unknown.
        }
    }
}
