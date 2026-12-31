//! Lane execution and realtime-effect dispatch for
//! [`crate::sync::transport::coordinator::SyncEngine`].

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketPort,
};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::get_document;
use tearleads_client::repos::local_sync_notices::forget_kept_folder_names;
use tearleads_client::repos::watermarks::{
    get_document_lane_revalidation, is_full_rescan_revalidation, list_owed_document_lane_containers,
};
use tearleads_client::subsystems::containers::ReconnectRefreshOutcome;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::crawl::containers::{
    crawl_container_parent_lane, crawl_root_parent_lane_with_membership_with_fenced_cache,
};
use crate::sync::crawl::containers_docs::{DocumentLaneCrawlInput, crawl_document_lane_pages};
use crate::sync::crawl::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::ids::ContainerId;
use crate::sync::ids::DocumentId;
use crate::sync::transport::coordinator::SyncEngine;
use crate::sync::transport::coordinator_lanes::{AdmittedLane, SyncLaneKind};
use crate::sync::transport::coordinator_types::{
    AttachmentSyncTarget, DocumentSyncTarget, SyncEngineDeps, SyncEngineLifecycle,
    SyncLaneExecutor, SyncLanePorts, load_interest_nodes,
};
use crate::sync::trust::auth::{
    AuthenticateOptions, AuthenticatedSession, authenticate_with_signing_key, logout_session,
};
use crate::sync::trust::principal_sync::{
    PrincipalPolicySyncOutcome, PrincipalPolicySyncRequest, sync_principal_policy,
};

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
            return Err(SyncError::session_actor_changed(
                self.config().user_id.clone(),
                requested_user_id.to_owned(),
            ));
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
        // Logging out does not fail because of this.
        let _ = forget_kept_folder_names(deps.storage);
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

    pub(in crate::sync) fn execute_admitted_lane<S, H, W, B, C, K, R, E>(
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
                match self.execute_parent_lane(deps, parent_id.as_deref(), now_iso) {
                    Ok((ran, invalidate)) => {
                        if invalidate {
                            executor.invalidate_projection_caches();
                        }
                        Ok(ran)
                    }
                    Err(err) => {
                        executor.invalidate_projection_caches();
                        Err(err)
                    }
                }
            }
            SyncLaneKind::ContainerDocuments { container_id } => {
                self.execute_document_lane(deps, container_id, now_iso)
            }
            SyncLaneKind::ContainerRestorations | SyncLaneKind::HeldPlacements => {
                self.execute_signed_read(&admitted.kind, deps, executor, now_iso)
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
                let target = DocumentSyncTarget {
                    app_kind: crate::editing::CONTAINER_METADATA_APP_KIND,
                    local_id: container_id,
                    document_id: DocumentId::new(document_id),
                    now_iso,
                };
                if !self.run_document_or_doubtful(deps, executor, target, false)? {
                    return Ok(false);
                }
                self.request_corrected_name(deps.storage, container_id, document_id)?;
                Ok(true)
            }
            SyncLaneKind::DocumentSync {
                local_id,
                document_id,
            } => {
                let app_kind = self.config().app_kind.clone();
                let should_wake_attach = get_document(deps.storage, &app_kind, local_id)?
                    .is_some_and(|r| {
                        r.sync_failure.is_write_access_denied()
                            || r.sync_failure.is_blob_bytes_missing()
                    });
                let target = DocumentSyncTarget {
                    app_kind: &app_kind,
                    local_id,
                    document_id: DocumentId::new(document_id),
                    now_iso,
                };
                let ran = self.run_document_or_doubtful(deps, executor, target, true)?;
                if ran && should_wake_attach {
                    self.wake_recovered_attachments(
                        deps.storage,
                        &app_kind,
                        local_id,
                        document_id,
                    )?;
                }
                Ok(ran)
            }
            SyncLaneKind::AttachmentSync {
                local_id,
                document_id,
            } => self.execute_attachment_lane(deps, executor, local_id, document_id, now_iso),
        }
    }

    fn execute_attachment_lane<S, H, W, B, C, K, R, E>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        local_id: &str,
        document_id: &str,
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
        if self.is_document_keys_org_blocked(deps.storage, local_id, document_id)? {
            return Ok(false);
        }
        let check_repair = self.take_attachment_repair_check(document_id);
        if check_repair {
            executor.mark_attachment_repair(document_id);
        }
        let mut client = self.http_client(deps.http, deps.clock)?;
        let ports = SyncLanePorts {
            storage: deps.storage,
            client: &mut client,
            crypto: deps.crypto,
            rng: deps.rng,
            held_citations: self.held_citations_mut(),
        };
        let target = AttachmentSyncTarget {
            local_id,
            document_id: DocumentId::new(document_id),
            now_iso,
        };
        let res = executor.sync_attachments(ports, deps.blob_store, target);
        if executor.take_attachment_repair_retry(document_id) {
            self.mark_attachment_repair_check(document_id.to_owned());
        }
        res?;
        Ok(true)
    }

    fn execute_parent_lane<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        parent_id: Option<&str>,
        now_iso: &str,
    ) -> Result<(bool, bool), SyncError>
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
            return Ok((false, false));
        }
        if let Some(pid) = parent_id
            && self.is_container_org_blocked(deps.storage, pid)?
        {
            return Ok((false, false));
        }
        let rev = Self::next_revalidation_revision(deps.rng)?;
        let paused_org_ids = self.paused_organization_ids();
        let root_crawl_id = parent_id
            .is_none()
            .then(|| self.realtime_mut().record_reconnect_crawl_started());
        let mut client = self.http_client(deps.http, deps.clock)?;
        let crawl_res = if parent_id.is_none() {
            let mut fenced_cache = std::mem::take(&mut self.attempted_fenced_root_fallbacks);
            let res = crawl_root_parent_lane_with_membership_with_fenced_cache(
                deps.storage,
                &mut client,
                &paused_org_ids,
                &mut fenced_cache,
                &rev,
                now_iso,
            );
            self.attempted_fenced_root_fallbacks = fenced_cache;
            res
        } else {
            crawl_container_parent_lane(deps.storage, &mut client, parent_id, &rev, now_iso)
        };
        let outcome = match crawl_res {
            Ok(out) => out,
            Err(err) => {
                // Earlier pages in a multi-page crawl may have already committed
                // access changes before a later page failed; evict citations
                // defensively and enqueue owed lanes.
                let citations = self.held_citations_mut();
                citations.bundles.clear();
                citations.kek_levels.clear();
                let app_kind = self.config().app_kind.clone();
                self.enqueue_durable_outbound_syncs(deps.storage, &app_kind, 256);
                if let Ok(owed) = list_owed_document_lane_containers(deps.storage) {
                    for cid in owed {
                        self.request_document_lane_crawl(cid);
                    }
                }
                self.request_container_restorations();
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
        if outcome.access_changed {
            let citations = self.held_citations_mut();
            citations.bundles.clear();
            citations.kek_levels.clear();
        }
        let invalidate_caches = outcome.access_changed || outcome.updated_document_count > 0;
        if invalidate_caches {
            let app_kind = self.config().app_kind.clone();
            self.enqueue_durable_outbound_syncs(deps.storage, &app_kind, 256);
        }
        self.request_listed_followups(&outcome);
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
        self.declare_interest(deps);
        Ok((true, invalidate_caches))
    }

    pub(in crate::sync) fn declare_interest<S, H, W, B, C, K, R>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
    ) where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let ready = self.is_tree_ready();
        match load_interest_nodes(deps.storage)
            .and_then(|nodes| self.realtime_mut().sync_interest(deps.ws, &nodes, ready))
        {
            Ok(()) => self.clear_lane_failure("realtime:interest"),
            Err(err) => self.record_interest_sync_error(&err),
        }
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
        let mut outcome = DocumentLaneCrawlOutcome::default();
        let req = DocumentLaneCrawlInput {
            container_id: ContainerId::new(container_id),
            app_kind: &app_kind,
            revalidation_revision: rev.as_deref(),
            now_iso,
        };
        let crawled =
            crawl_document_lane_pages(deps.storage, deps.rng, &mut client, &req, &mut outcome);
        // Also if a later page fails.
        if outcome.unplaced_document_ids != [] as [&str; 0] {
            self.request_held_placements(deps.storage);
        }
        self.enqueue_attachment_repair_followups(
            deps.storage,
            &app_kind,
            &outcome.repair_attachment_document_ids,
        );
        crawled?;
        self.enqueue_document_lane_followups(
            deps.storage,
            &app_kind,
            container_id,
            &outcome.discovered_document_ids,
            outcome.pages_fetched > 0
                && outcome.applied_pages == outcome.pages_fetched
                && outcome.lane_failure.is_none(),
        );
        if outcome.revalidation_settled && is_full_rescan_revalidation(rev.as_deref()) {
            self.enqueue_durable_outbound_syncs(deps.storage, &app_kind, 256);
        }
        Ok(true)
    }

    /// The rows of the pauses were replaced. Nothing syncs until they are read again.
    pub fn forget_organization_pauses(&mut self) {
        self.pause_gate.forget();
    }

    pub(in crate::sync) fn pause_gate_fast_path(&self) -> Option<bool> {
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
