//! Configuration, dependency bundle, lane-executor trait, and report types for
//! [`crate::sync::transport::coordinator::SyncEngine`].

use std::sync::Arc;

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketPort,
};
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::sync::attention::{SyncRefusalCode, classify_sync_submit_refusal};
use tearleads_client::sync::pauses::{
    OrganizationSyncPauseEntry, OrganizationSyncPauseEvent, OrganizationSyncPauseMap,
    OrganizationSyncPauseRead, OrganizationSyncPauseReadEvent, transition_org_sync_pause_map,
    transition_org_sync_pause_read,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::transparency::TransparencyTrustManifest;

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::deletions::purge_standing::is_refused_deletion;
use crate::sync::ids::DocumentId;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::transport::coordinator_lanes::SyncLaneKind;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::realtime_interest::InterestContainerNode;
use crate::sync::transport::signed_reads::{SignedReadOutcome, SignedReadStep};

impl super::coordinator::SyncEngine {
    /// Attaches an optional Gate 3 [`TransparencyTrustManifest`] to this engine.
    #[must_use]
    pub fn with_transparency_manifest(
        mut self,
        manifest: Option<TransparencyTrustManifest>,
    ) -> Self {
        self.set_transparency_manifest(manifest);
        self
    }

    /// Configures the transparency trust manifest propagated to HTTP clients
    /// and sync lane executors owned by this engine.
    pub fn set_transparency_manifest(&mut self, manifest: Option<TransparencyTrustManifest>) {
        self.transparency_manifest = manifest.map(Arc::new);
    }

    /// Returns the configured transparency trust manifest, if online enforcement is enabled.
    #[must_use]
    pub fn transparency_manifest(&self) -> Option<&TransparencyTrustManifest> {
        self.transparency_manifest.as_deref()
    }

    /// Shared `Arc` handle to the configured transparency trust manifest.
    #[must_use]
    pub fn transparency_manifest_arc(&self) -> Option<Arc<TransparencyTrustManifest>> {
        self.transparency_manifest.clone()
    }
}

/// Closed lifecycle state of one [`crate::sync::transport::coordinator::SyncEngine`] instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncEngineLifecycle {
    /// Engine is active and may authenticate, process realtime frames, and execute lanes.
    Active,
    /// Engine has been logged out and disposed; construct a fresh engine for a new session.
    LoggedOut,
}

/// Immutable configuration for one [`crate::sync::transport::coordinator::SyncEngine`] instance.
#[derive(Debug, Clone)]
pub struct SyncEngineConfig {
    /// Canonical API origin (`https://api.tearleads.com` or `http://127.0.0.1:...`).
    pub api_origin: String,
    /// Local document `app_kind` scope key (e.g. `"workspace"` or `"note"`).
    pub app_kind: String,
    /// Authenticated actor user ID.
    pub user_id: String,
    /// Local device ID.
    pub device_id: String,
}

/// Borrowed host I/O ports passed into each imperative [`crate::sync::transport::coordinator::SyncEngine`] call.
pub struct SyncEngineDeps<'a, S, H, W, B, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    W: WebSocketPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Local SQLite persistence port.
    pub storage: &'a mut S,
    /// HTTP transport port.
    pub http: &'a mut H,
    /// Realtime WebSocket port.
    pub ws: &'a mut W,
    /// Local encrypted blob store port.
    pub blob_store: &'a mut B,
    /// Bulk AES-256-GCM / SHA-256 crypto port.
    pub crypto: &'a C,
    /// Deterministic wall-clock port.
    pub clock: &'a K,
    /// Cryptographic RNG port.
    pub rng: &'a mut R,
}

impl<S, H, W, B, C, K, R> std::fmt::Debug for SyncEngineDeps<'_, S, H, W, B, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    W: WebSocketPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncEngineDeps").finish_non_exhaustive()
    }
}

/// Borrowed I/O and verification handles passed into each [`SyncLaneExecutor`] call.
pub struct SyncLanePorts<'a, 'c, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Local SQLite persistence port.
    pub storage: &'a mut S,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, H, K>,
    /// Bulk AES-256-GCM / SHA-256 crypto port.
    pub crypto: &'a C,
    /// Cryptographic RNG port.
    pub rng: &'a mut R,
    /// Shared held projection citations cache.
    pub held_citations: &'a mut HeldProjectionCitations,
}

impl<S, H, C, K, R> std::fmt::Debug for SyncLanePorts<'_, '_, S, H, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncLanePorts").finish_non_exhaustive()
    }
}

/// Target scope for one [`SyncLaneExecutor::sync_document`] pass.
#[derive(Debug, Clone, Copy)]
pub struct DocumentSyncTarget<'a> {
    /// Local document `app_kind` scope key.
    pub app_kind: &'a str,
    /// Local document or container identifier.
    pub local_id: &'a str,
    /// Server document identifier.
    pub document_id: DocumentId<'a>,
    /// Current ISO-8601 wall-clock timestamp.
    pub now_iso: &'a str,
}

/// Target scope for one [`SyncLaneExecutor::sync_attachments`] pass.
#[derive(Debug, Clone, Copy)]
pub struct AttachmentSyncTarget<'a> {
    /// Local document identifier.
    pub local_id: &'a str,
    /// Server document identifier.
    pub document_id: DocumentId<'a>,
    /// Current ISO-8601 wall-clock timestamp.
    pub now_iso: &'a str,
}

/// Callback interface executed when [`crate::sync::transport::coordinator::SyncEngine::step`]
/// admits a `DocumentSync` or `AttachmentSync` lane.
pub trait SyncLaneExecutor<S, H, B, C, K, R>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    /// Executes one pull/push/tail-settlement pass for `target`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on sync failure (triggers lane-local backoff & attention code).
    fn sync_document(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: DocumentSyncTarget<'_>,
    ) -> Result<(), SyncError>;

    /// Checks contradicted deletion records for `target` across only the given
    /// unblocked organizations.
    ///
    /// # Errors
    /// Returns [`SyncError`] on sync failure.
    fn check_doubtful_deletions(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: crate::sync::transport::false_deletions::DoubtfulCheckTarget<'_>,
    ) -> Result<(), SyncError> {
        self.sync_document(
            ports,
            DocumentSyncTarget {
                app_kind: target.app_kind,
                local_id: target.local_id,
                document_id: DocumentId::new(target.document_id),
                now_iso: target.now_iso,
            },
        )
    }

    /// Reads the signed state behind a listing. An executor that reads none leaves
    /// removed folders removed and hidden notes hidden.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the local database fails.
    fn read_signed_state(
        &mut self,
        _ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        step: &mut SignedReadStep,
        _now_iso: &str,
    ) -> Result<SignedReadOutcome, SyncError> {
        Ok(step.take_outcome())
    }

    /// Evicts cached verified projections (e.g. after parent-lane access changes).
    fn invalidate_projection_caches(&mut self) {}

    /// Executes one attachment upload/hydration/detach pass for `target`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on attachment sync failure.
    fn sync_attachments(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        blob_store: &mut B,
        target: AttachmentSyncTarget<'_>,
    ) -> Result<(), SyncError>;

    /// Hints that the next `sync_attachments` pass for `document_id` should
    /// check active bindings for `bytesMissing: true` holder-side repair.
    fn mark_attachment_repair(&mut self, _document_id: &str) {}

    /// Takes whether the last failed `sync_attachments` pass for `document_id`
    /// left an unsettled retryable repair obligation.
    fn take_attachment_repair_retry(&mut self, _document_id: &str) -> bool {
        false
    }
}

/// Summary of one deterministic [`crate::sync::transport::coordinator::SyncEngine::step`] tick.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SyncStepReport {
    /// Whether `ws.connect` was initiated on this tick.
    pub realtime_connect_started: bool,
    /// Classified refusal code when realtime ticket minting or `ws.connect` was refused on
    /// this tick (`None` when the server could not be reached).
    pub realtime_connect_error: Option<SyncRefusalCode>,
    /// Lane key executed on this tick, if any.
    pub executed_lane_key: Option<String>,
    /// Whether the executed lane succeeded (`None` if no lane ran or lane skipped due to pause).
    pub lane_succeeded: Option<bool>,
    /// Primary user-facing attention refusal code across active lane failures, if any.
    pub primary_attention: Option<SyncRefusalCode>,
    /// Whether more immediately runnable work remains queued.
    pub has_more_work: bool,
}

/// Loads container tree nodes from SQLite for prioritized WS interest declaration.
///
/// # Errors
/// Returns [`SyncError`] on SQLite query failure.
pub fn load_interest_nodes<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<InterestContainerNode>, SyncError> {
    let containers = list_all_containers(storage)?;
    Ok(containers
        .into_iter()
        .map(|rec| InterestContainerNode {
            id: rec.id,
            parent_id: rec.parent_id,
            root_lane_member: rec.root_lane_member,
        })
        .collect())
}

/// Classifies a [`SyncError`] into a user-facing [`SyncRefusalCode`], or `None`
/// for a transient or local storage-full failure (transport drop, timeout, rate
/// limit, `5xx`, `202` preparation pending, `401` awaiting renewal, or exhausted
/// disk/quota): the server did not refuse the request permanently, so the lane
/// must not be mislabeled `ServerRejected`.
#[must_use]
pub fn classify_sync_error(err: &SyncError) -> Option<SyncRefusalCode> {
    if err.is_transient_failure() || err.is_storage_full() {
        return None;
    }
    Some(match err {
        #[cfg(feature = "billing")]
        SyncError::PaymentRequired(_) => SyncRefusalCode::BillingPaused,
        SyncError::TwoFactorRequired(_) => SyncRefusalCode::TwoFactorRequired,
        SyncError::HttpStatus(http) => classify_sync_submit_refusal(
            Some(i32::from(http.status)),
            http.code.as_deref(),
            &http.message,
        ),
        // The server calls the document gone, and this device keeps its copy.
        SyncError::MissingPurgeProof => SyncRefusalCode::RemoteNotFoundUncoded,
        SyncError::Keying(refusal) if is_refused_deletion(&refusal.message) => {
            SyncRefusalCode::RemoteNotFoundUncoded
        }
        SyncError::ContainerKekRepairInaccessible { .. } => {
            SyncRefusalCode::AncestorRepairInaccessible
        }
        SyncError::ContainerPathTooDeep => SyncRefusalCode::PathTooDeep,
        SyncError::ContainerCarriedRekeyLimit => SyncRefusalCode::CarriedRekeyLimitReached,
        SyncError::ContainerMoveCycle => SyncRefusalCode::ContainerCycle,
        SyncError::FolderRoleRefuted => SyncRefusalCode::FolderRoleRefuted,
        SyncError::HeldByPlace => SyncRefusalCode::FolderPlaceChanged,
        other => classify_sync_submit_refusal(None, None, &other.to_string()),
    })
}

/// Returns `true` when `err` itself is an HTTP `403`/`404` access-loss
/// response, excluding non-access refusals (2FA, ancestor-repair, suspended
/// account, deleted container) and non-HTTP refusals (missing purge proof,
/// refused-deletion keying failures, transient/network errors).
pub(in crate::sync) fn is_http_access_loss(err: &SyncError) -> bool {
    match err {
        SyncError::HttpStatus(http)
            if matches!(http.status, 403 | 404)
                && !matches!(
                    http.code.as_deref(),
                    Some("account_deleted" | "account_suspended")
                ) =>
        {
            matches!(
                classify_sync_submit_refusal(
                    Some(i32::from(http.status)),
                    http.code.as_deref(),
                    &http.message,
                ),
                SyncRefusalCode::WriteAccessDenied | SyncRefusalCode::RemoteNotFoundUncoded
            )
        }
        _ => false,
    }
}

/// Why a lane or realtime step is failing, kept until it next succeeds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct LaneFailure {
    /// Latest error text, for diagnostics.
    pub(in crate::sync) message: String,
    /// Latest refusal. A transport failure after it leaves it in place, since no
    /// newer answer arrived to replace it.
    pub(in crate::sync) refusal: Option<SyncRefusalCode>,
    /// Whether the most recent failure itself (never inherited from a prior
    /// refusal across a later transient error) was an HTTP `403`/`404`
    /// access-loss response.
    pub(in crate::sync) latest_is_http_access_loss: bool,
    /// When the run failed. `None` for a step that is no lane of its own.
    pub(in crate::sync) failed_at_ms: Option<u64>,
}

#[derive(Debug)]
pub(in crate::sync) struct OrganizationPauseGate {
    read: OrganizationSyncPauseRead,
    pauses: OrganizationSyncPauseMap,
    parked_lanes: StringMap<SyncLaneKind>,
}

impl OrganizationPauseGate {
    pub(in crate::sync) fn new() -> Self {
        Self {
            read: OrganizationSyncPauseRead::Unread,
            pauses: OrganizationSyncPauseMap::new(),
            parked_lanes: StringMap::new(),
        }
    }

    pub(in crate::sync) const fn read_state(&self) -> OrganizationSyncPauseRead {
        self.read
    }

    pub(in crate::sync) fn load(&mut self, paused: StringSet, resume_resets: StringMap<String>) {
        self.read =
            transition_org_sync_pause_read(self.read, OrganizationSyncPauseReadEvent::Start);
        self.pauses = transition_org_sync_pause_map(
            &self.pauses,
            &OrganizationSyncPauseEvent::Loaded {
                paused,
                resume_resets,
            },
        );
        self.read =
            transition_org_sync_pause_read(self.read, OrganizationSyncPauseReadEvent::Succeed);
    }

    pub(in crate::sync) fn mark_read_failed(&mut self) {
        self.read =
            transition_org_sync_pause_read(self.read, OrganizationSyncPauseReadEvent::Start);
        self.read = transition_org_sync_pause_read(self.read, OrganizationSyncPauseReadEvent::Fail);
    }

    /// Starts over for replaced rows. The parked lanes wait for them to be read.
    pub(in crate::sync) fn forget(&mut self) {
        self.read = OrganizationSyncPauseRead::Unread;
        self.pauses = OrganizationSyncPauseMap::new();
    }

    pub(in crate::sync) fn is_blocked(&self, organization_id: &str) -> bool {
        if !matches!(self.read, OrganizationSyncPauseRead::Read) {
            return true;
        }
        matches!(
            self.pauses.get(organization_id),
            Some(OrganizationSyncPauseEntry::Paused)
        )
    }

    pub(in crate::sync) fn has_any_paused(&self) -> bool {
        self.pauses
            .values()
            .any(|entry| matches!(entry, OrganizationSyncPauseEntry::Paused))
    }

    pub(in crate::sync) fn paused_organization_ids(&self) -> StringSet {
        tearleads_core::canonical::StringSet::from_iter(
            self.pauses
                .iter()
                .filter(|&(_, entry)| matches!(entry, OrganizationSyncPauseEntry::Paused))
                .map(|(org_id, _)| org_id.clone()),
        )
    }

    pub(in crate::sync) fn park(&mut self, key: String, kind: SyncLaneKind) {
        if let Some(existing) = self.parked_lanes.get(&key)
            && crate::sync::transport::false_deletions::preserves_existing_local_id(existing, &kind)
        {
            return;
        }
        self.parked_lanes.insert(key, kind);
    }

    pub(in crate::sync) fn take_parked(&mut self) -> Vec<(String, SyncLaneKind)> {
        std::mem::take(&mut self.parked_lanes).into_sorted_vec()
    }

    pub(in crate::sync) fn retain_parked<F>(&mut self, mut keep: F)
    where
        F: FnMut(&str, &SyncLaneKind) -> bool,
    {
        self.parked_lanes.retain(|key, kind| keep(key, kind));
    }

    pub(in crate::sync) fn parked_lane_kinds(&self) -> impl Iterator<Item = &SyncLaneKind> {
        self.parked_lanes.values()
    }

    pub(in crate::sync) fn clear_parked(&mut self) {
        self.parked_lanes.clear();
    }
}

impl std::fmt::Debug for super::coordinator::SyncEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncEngine")
            .field("config", &self.config)
            .field("lifecycle", &self.lifecycle)
            .field("session", &self.session)
            .field("realtime_state", self.realtime().connection_state())
            .field("pause_read", &self.pause_gate.read_state())
            .field("tree_ready", &self.tree_ready)
            .finish_non_exhaustive()
    }
}
