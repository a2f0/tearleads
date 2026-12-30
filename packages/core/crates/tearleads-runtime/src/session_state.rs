//! Per-instance WASM session state holding the installed 32-byte blob
//! encryption key (installed once on open and zeroized on close/dispose) and
//! the persistent step-driven [`WasmSyncRuntime`].

#[cfg(test)]
use serde_json::Value;
use tearleads_core::canonical::StringMap;
#[cfg(test)]
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::blobs::{EncryptedBlobKey, EncryptedBlobStore, PureRustBulkCrypto};
use tearleads_engine::editing::DocumentSessionManager;
use tearleads_viewmodels::slice::{SliceId, SliceRevision};
#[cfg(test)]
use zeroize::Zeroize as _;
use zeroize::Zeroizing;

use crate::auth::proto_identity::InstalledRootIdentity;
use crate::backup::backup_stream_store::BackupStreamSessionStore;
use crate::backup::commands_backup::HostEncryptedBlobStore;
#[cfg(test)]
use crate::commands::req_str;
use crate::host_bridge::{EngineHostCallbacks, HostBlobStore, HostRng};
use crate::sync::sync_runtime::WasmSyncRuntime;
#[cfg(not(target_arch = "wasm32"))]
use crate::sync::sync_runtime::shared_org_rotation_retry::SharedKeyRotationTimingMs;

/// Blob encryption key + namespace installed once per WASM instance.
#[derive(Clone)]
pub(crate) struct InstalledBlobEncryption {
    key: Zeroizing<[u8; 32]>,
    namespace: String,
}

impl InstalledBlobEncryption {
    pub(crate) fn new(key: Zeroizing<[u8; 32]>, namespace: String) -> Self {
        Self { key, namespace }
    }

    #[cfg(test)]
    pub(crate) fn key_bytes(&self) -> &[u8; 32] {
        &self.key
    }

    #[cfg(test)]
    pub(crate) fn namespace(&self) -> &str {
        &self.namespace
    }

    pub(crate) fn open_store<'a, H: EngineHostCallbacks>(
        &self,
        host: &'a H,
    ) -> Result<HostEncryptedBlobStore<'a, H>, (&'static str, String)> {
        EncryptedBlobStore::new(
            HostBlobStore::new(host),
            PureRustBulkCrypto,
            HostRng::new(host),
            self.namespace.clone(),
            EncryptedBlobKey::RawKey(self.key.clone()),
        )
        .map_err(crate::cmd_errors::blob_err)
    }
}

impl std::fmt::Debug for InstalledBlobEncryption {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InstalledBlobEncryption")
            .field("key", &"[REDACTED]")
            .field("namespace", &self.namespace)
            .finish()
    }
}

const MAX_CACHED_BADGE_ORGS: usize = 16;
const MAX_CACHED_PRIMARY_DOCS: usize = 512;

/// Bounded per-container cache of `(metadata_fingerprint, primaryDocumentId)`
/// so repeated `listContainers` / `getContainer` /
/// `favorites` calls skip Loro reconstruction whenever a container's metadata
/// document state (`snapshot_end_version`, checkpoint revision, tail count,
/// latest tail id) has not changed.
#[derive(Debug, Default)]
pub(crate) struct ContainerPrimaryDocCache {
    by_container: StringMap<(String, Option<String>)>,
}

/// Cache lookup result for [`ContainerPrimaryDocCache`].
pub(crate) enum PrimaryDocCacheLookup<'a> {
    Hit(Option<&'a str>),
    Miss,
}

impl ContainerPrimaryDocCache {
    pub(crate) fn clear(&mut self) {
        self.by_container.clear();
    }

    pub(crate) fn get(&self, container_id: &str, fingerprint: &str) -> PrimaryDocCacheLookup<'_> {
        match self.by_container.get(container_id) {
            Some((fp, doc_id)) if fp == fingerprint => {
                PrimaryDocCacheLookup::Hit(doc_id.as_deref())
            }
            _ => PrimaryDocCacheLookup::Miss,
        }
    }

    pub(crate) fn insert(
        &mut self,
        container_id: String,
        fingerprint: String,
        primary_document_id: Option<String>,
    ) {
        if !self.by_container.contains_key(&container_id)
            && self.by_container.len() >= MAX_CACHED_PRIMARY_DOCS
        {
            self.by_container.clear();
        }
        self.by_container
            .insert(container_id, (fingerprint, primary_document_id));
    }
}

/// Revision-keyed cache for `(pendingDownloadCount, recoveryFolderCount)` and
/// `orphanedDocumentCount` so hot `explorer` and `sync-queues` snapshots skip
/// repeated `COUNT(*)` scans while their revisions remain unchanged.
#[derive(Debug, Default)]
pub(crate) struct SliceBadgeCountCache {
    revision_key: Option<(u64, u64, u64)>,
    by_org: StringMap<(usize, usize)>,
    orphaned_document_count: Option<usize>,
}

fn badge_org_cache_key(org: Option<&str>) -> String {
    match org {
        Some(id) => format!("o:{id}"),
        None => String::new(),
    }
}

impl SliceBadgeCountCache {
    pub(crate) fn clear(&mut self) {
        self.revision_key = None;
        self.by_org.clear();
        self.orphaned_document_count = None;
    }

    pub(crate) fn get(
        &self,
        rev_key: (u64, u64, u64),
        org: Option<&str>,
    ) -> Option<(usize, usize)> {
        if self.revision_key != Some(rev_key) {
            return None;
        }
        let key = badge_org_cache_key(org);
        self.by_org.get(&key).copied()
    }

    pub(crate) fn insert(
        &mut self,
        rev_key: (u64, u64, u64),
        org: Option<&str>,
        counts: (usize, usize),
    ) {
        if self.revision_key != Some(rev_key) {
            self.revision_key = Some(rev_key);
            self.by_org.clear();
            self.orphaned_document_count = None;
        } else if self.by_org.len() >= MAX_CACHED_BADGE_ORGS {
            self.by_org.clear();
        }
        self.by_org.insert(badge_org_cache_key(org), counts);
    }

    pub(crate) fn get_orphaned(&self, rev_key: (u64, u64, u64)) -> Option<usize> {
        (self.revision_key == Some(rev_key))
            .then_some(self.orphaned_document_count)
            .flatten()
    }

    pub(crate) fn set_orphaned(&mut self, rev_key: (u64, u64, u64), count: usize) {
        if self.revision_key != Some(rev_key) {
            self.revision_key = Some(rev_key);
            self.by_org.clear();
        }
        self.orphaned_document_count = Some(count);
    }
}

/// Borrowed per-turn dependencies shared by [`WasmSyncRuntime`] (installed blob
/// encryption key for attachment sync + live editing session manager for
/// remote-purge recovery and for the files of unsaved edits).
pub(crate) struct SyncHostDeps<'a> {
    pub(crate) blob_encryption: Option<&'a InstalledBlobEncryption>,
    pub(crate) editing_sessions: &'a mut DocumentSessionManager,
}

/// Mutable per-WASM-instance state owned by `wasm_abi.rs` (single-threaded
/// `RefCell` on `wasm32`) or by callers in native unit tests.
#[derive(Debug, Default)]
pub struct WasmEngineState {
    pub(crate) blob_encryption: Option<InstalledBlobEncryption>,
    pub(crate) open_root_identity: Option<InstalledRootIdentity>,
    pub(crate) sync: Option<WasmSyncRuntime>,
    pub(crate) editing_sessions: DocumentSessionManager,
    pub(crate) backup_sessions: BackupStreamSessionStore,
    pub(crate) slice_revisions: [SliceRevision; SliceId::ALL.len()],
    pub(crate) slice_badge_counts: SliceBadgeCountCache,
    pub(crate) primary_doc_cache: ContainerPrimaryDocCache,
    local_seeding_policy: Option<bool>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) lane_backoff_ms: Option<(u64, u64)>,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) shared_key_rotation_timing: Option<SharedKeyRotationTimingMs>,
}

impl WasmEngineState {
    /// Creates an empty session state with no blob key or sync runtime installed.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Forgets what the previous engine command reported once.
    pub(crate) fn begin_command(&mut self) {
        if let Some(sync) = self.sync.as_mut() {
            sync.cancelled_workflow_results.clear();
        }
    }

    /// Returns `true` only when the host explicitly opted into local seeding at
    /// initialization (`installBlobKey` with `allowLocalSeeding: true`).
    #[must_use]
    pub const fn local_seeding_enabled(&self) -> bool {
        matches!(self.local_seeding_policy, Some(true))
    }

    /// Latches the per-instance local-seeding capability once on initialization.
    /// Attempting to escalate from `false` to `true` after initialization fails.
    ///
    /// # Errors
    /// Returns `("local_seeding_disabled", message)` on escalation attempts.
    pub fn latch_local_seeding_policy(
        &mut self,
        allow: bool,
    ) -> Result<(), (&'static str, String)> {
        match self.local_seeding_policy {
            None => {
                self.local_seeding_policy = Some(allow);
                Ok(())
            }
            Some(false) if allow => Err((
                "local_seeding_disabled",
                "cannot enable local seeding after engine initialization".to_owned(),
            )),
            Some(_) => Ok(()),
        }
    }

    /// Overrides `(base_ms, max_ms)` sync lane backoff for native test harnesses.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn set_lane_backoff_ms(&mut self, base_ms: u64, max_ms: u64) {
        self.lane_backoff_ms = Some((base_ms, max_ms));
        if let Some(sync) = self.sync.as_mut() {
            sync.engine
                .scheduler_mut()
                .set_backoff_bounds(base_ms, max_ms);
        }
    }

    /// Overrides shared-organization key rotation timing for native test harnesses.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn set_shared_key_rotation_timing(&mut self, timing: SharedKeyRotationTimingMs) {
        self.shared_key_rotation_timing = Some(timing);
        if let Some(sync) = self.sync.as_mut() {
            sync.shared_org_rotation.set_timing(timing);
        }
    }

    /// Installs (or replaces) the 32-byte AES-256-GCM blob key and namespace.
    pub fn install_blob_encryption(&mut self, key: Zeroizing<[u8; 32]>, namespace: String) {
        self.blob_encryption = Some(InstalledBlobEncryption { key, namespace });
    }

    /// Installs (or replaces) the open identity's root key pairs (zeroized on drop).
    pub(crate) fn install_root_identity(&mut self, identity: InstalledRootIdentity) {
        self.open_root_identity = Some(identity);
    }

    /// Zeroizes and drops any installed open root identity.
    pub(crate) fn clear_root_identity(&mut self) {
        self.open_root_identity = None;
    }

    /// Returns the installed open root identity, if any.
    #[must_use]
    pub(crate) const fn open_root_identity(&self) -> Option<&InstalledRootIdentity> {
        self.open_root_identity.as_ref()
    }

    /// Zeroizes and drops all installed secrets and live sync session state
    /// while preserving strictly monotonic slice revision counters (callers
    /// bump all slices via `dirty_slices_for_command("clearSession", ...)`).
    pub fn clear(&mut self) {
        self.blob_encryption = None;
        self.open_root_identity = None;
        self.sync = None;
        self.editing_sessions.clear();
        self.backup_sessions.clear_metadata_only();
        self.slice_badge_counts.clear();
        self.primary_doc_cache.clear();
        // Deliberately preserve `local_seeding_policy` across `clearSession` so
        // an instance initialized with `allowLocalSeeding: false` cannot be
        // escalated to `true` via `clearSession` + `installBlobKey`.
    }

    /// Returns the monotonic revision counter for `slice`.
    #[must_use]
    pub(crate) fn slice_revision(&self, slice: SliceId) -> SliceRevision {
        self.slice_revisions
            .get(slice.index())
            .copied()
            .unwrap_or_default()
    }

    /// Advances revision counters once per unique `SliceId` in `slices`.
    pub(crate) fn bump_slices(&mut self, slices: &[SliceId]) {
        let mut seen = [false; SliceId::ALL.len()];
        for &slice in slices {
            let idx = slice.index();
            if let Some(slot) = seen.get_mut(idx)
                && !*slot
            {
                *slot = true;
                if let Some(rev) = self.slice_revisions.get_mut(idx) {
                    *rev = rev.next();
                }
                if matches!(
                    slice,
                    SliceId::Explorer | SliceId::SyncQueues | SliceId::DocumentSession
                ) {
                    self.slice_badge_counts.clear();
                }
            }
        }
    }

    /// Returns all `(SliceId, SliceRevision)` pairs in canonical order.
    #[must_use]
    pub(crate) fn all_slice_revisions(&self) -> [(SliceId, SliceRevision); SliceId::ALL.len()] {
        SliceId::ALL.map(|slice| (slice, self.slice_revision(slice)))
    }

    /// Snapshots observable sync-status fields (without transient effects) to
    /// detect whether a sync step actually changed runtime/queue state.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn sync_status_fingerprint(&self) -> Option<Value> {
        self.sync.as_ref().map(|s| s.status_json(&[]))
    }

    /// Protobuf snapshot of observable sync-status fields (without transient
    /// effects) used to detect sync delta changes on all targets.
    #[must_use]
    pub(crate) fn sync_status_proto_fingerprint(
        &self,
    ) -> Option<tearleads_proto::engine::v1::SyncStatus> {
        self.sync
            .as_ref()
            .map(|s| crate::sync::proto_sync_status::encode_sync_status_proto(s, &[], None))
    }

    /// Opens an [`EncryptedBlobStore`] wrapping [`HostBlobStore`] using the
    /// installed blob key when present, or explicit `blobKeyBase64` /
    /// `blobNamespace` params for stateless command calls.
    ///
    /// # Errors
    /// Returns `("invalid_params" | "blob_error", message)` if no valid 32-byte
    /// key and non-empty namespace are available.
    #[cfg(test)]
    pub(crate) fn resolve_blob_encryption(
        &self,
        params: &Value,
    ) -> Result<InstalledBlobEncryption, (&'static str, String)> {
        if let Some(ref installed) = self.blob_encryption {
            return Ok(installed.clone());
        }
        let (key, namespace) = decode_blob_key_params(params)?;
        Ok(InstalledBlobEncryption::new(key, namespace))
    }

    #[cfg(test)]
    pub(crate) fn open_encrypted_blob_store<'a, H: EngineHostCallbacks>(
        &self,
        host: &'a H,
        params: &Value,
    ) -> Result<HostEncryptedBlobStore<'a, H>, (&'static str, String)> {
        self.resolve_blob_encryption(params)?.open_store(host)
    }

    pub(crate) fn resolve_blob_encryption_raw(
        &self,
        override_key: Option<(&[u8], &str)>,
    ) -> Result<InstalledBlobEncryption, (&'static str, String)> {
        if let Some(ref installed) = self.blob_encryption {
            return Ok(installed.clone());
        }
        let (raw_key, namespace) = override_key.ok_or_else(|| {
            (
                "invalid_params",
                "blob encryption key is not installed and no encryption override was provided"
                    .to_owned(),
            )
        })?;
        let (key, ns) = decode_raw_blob_key(raw_key, namespace, "blobKey")?;
        Ok(InstalledBlobEncryption::new(key, ns))
    }
    pub(crate) fn require_sync_ref(&self) -> Result<&WasmSyncRuntime, (&'static str, String)> {
        self.sync.as_ref().ok_or_else(sync_not_initialized_err)
    }

    pub(crate) fn require_sync_mut(
        &mut self,
    ) -> Result<&mut WasmSyncRuntime, (&'static str, String)> {
        self.sync.as_mut().ok_or_else(sync_not_initialized_err)
    }

    pub(crate) fn split_sync_mut(
        &mut self,
    ) -> Result<(&mut WasmSyncRuntime, SyncHostDeps<'_>), (&'static str, String)> {
        let Self {
            ref blob_encryption,
            ref mut sync,
            ref mut editing_sessions,
            ..
        } = *self;
        let runtime = sync.as_mut().ok_or_else(sync_not_initialized_err)?;
        Ok((
            runtime,
            SyncHostDeps {
                blob_encryption: blob_encryption.as_ref(),
                editing_sessions,
            },
        ))
    }
}

pub(crate) fn sync_not_initialized_err() -> (&'static str, String) {
    (
        "sync_not_initialized",
        "sync runtime is not initialized; call syncInit first".to_owned(),
    )
}

pub(crate) type DecodedBlobKey = (Zeroizing<[u8; 32]>, String);

pub(crate) fn decode_raw_blob_key(
    raw_key: &[u8],
    namespace: &str,
    key_field: &str,
) -> Result<DecodedBlobKey, (&'static str, String)> {
    if namespace.is_empty() {
        return Err((
            "invalid_params",
            "missing required non-empty string field 'blobNamespace'".to_owned(),
        ));
    }
    let key_arr: [u8; 32] = raw_key.try_into().map_err(|_| {
        (
            "invalid_params",
            format!(
                "{key_field} must be exactly 32 bytes (got {})",
                raw_key.len()
            ),
        )
    })?;
    Ok((Zeroizing::new(key_arr), namespace.to_owned()))
}

#[cfg(test)]
pub(crate) fn decode_blob_key_params(
    params: &Value,
) -> Result<DecodedBlobKey, (&'static str, String)> {
    let key_b64 = req_str(params, "blobKeyBase64")?;
    let namespace = req_str(params, "blobNamespace")?;
    let mut decoded = decode_canonical_base64(key_b64).ok_or_else(|| {
        (
            "invalid_params",
            "blobKeyBase64 must be canonical base64".to_owned(),
        )
    })?;
    let res = decode_raw_blob_key(&decoded, namespace, "blobKeyBase64");
    decoded.zeroize();
    res
}
