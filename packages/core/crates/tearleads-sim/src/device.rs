//! Simulated Tearleads client device running production [`SyncEngine`],
//! encrypted [`NativeSqliteConnection`], real `loro` documents, encrypted blob
//! storage, and crash/restart recovery.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use tearleads_client::ports::{ClockPort, WebSocketFrame};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_engine::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use tearleads_engine::crdt::document_shape::read_document_text;
use tearleads_engine::sync::auth::AuthenticateOptions;
use tearleads_engine::sync::coordinator::{
    SyncEngine, SyncEngineConfig, SyncEngineDeps, SyncStepReport,
};
use tearleads_engine::sync::document_push::random_uuid_v4;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::ids::{DocumentId, OrganizationId};
use tearleads_engine::sync::purge::{
    DocumentPurgeCommitContext, VerifiedContainerPath, fetch_document_purge_proof,
    verify_and_commit_document_purge_proof,
};
use tearleads_engine::sync::tail_settlement::{
    TailCompactionOutcome, compact_deferred_tail_cas, reconstruct_document_from_storage,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::device_crypto::{ClusterTrustPlane, DeviceIdentityKeys};
use crate::device_executor::SimLaneExecutor;
use crate::error::SimError;
use crate::rng::{SimClock, SimRng};
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_types::SimServer;
use crate::server_ws::SimWebSocketPort;

macro_rules! device_deps {
    ($dev:expr) => {
        SyncEngineDeps {
            storage: &mut $dev.db,
            http: &mut $dev.http,
            ws: &mut $dev.ws,
            blob_store: &mut $dev.blob_store,
            crypto: &$dev.crypto,
            clock: &$dev.clock,
            rng: &mut $dev.rng,
        }
    };
}

/// One simulated Tearleads client device with encrypted disk SQLite, local blob
/// store, deterministic RNG/clock, HTTP/WS ports, and production [`SyncEngine`].
pub struct SimDevice {
    /// Device ID.
    pub device_id: String,
    /// User ID.
    pub user_id: String,
    /// Local encrypted SQLite database path (persisted across crash/restart!).
    pub db_path: PathBuf,
    /// 32-byte `ChaCha20` SQLite encryption key.
    db_key: Zeroizing<[u8; 32]>,
    /// Open `SQLite3MultipleCiphers` connection.
    pub db: NativeSqliteConnection,
    /// Local encrypted blob store (preserved across crash/restart).
    pub blob_store: MemoryBlobStore,
    /// Pure-Rust bulk AEAD/SHA-256 provider.
    pub crypto: PureRustBulkCrypto,
    /// Skewed per-device deterministic clock.
    pub clock: SimClock,
    /// Deterministic per-device RNG.
    pub rng: SimRng,
    /// HTTP transport port bound to [`SimServer`].
    pub http: SimHttpPort,
    /// WebSocket transport port bound to [`SimServer`].
    pub ws: SimWebSocketPort,
    /// Production [`SyncEngine`] coordinator.
    pub engine: SyncEngine,
    /// Production [`SimLaneExecutor`].
    pub executor: SimLaneExecutor,
    /// Initial deterministic peer ID restored on cold restart.
    initial_peer_id: u64,
    /// Shared server reference for pause-audit synchronization.
    server: Arc<Mutex<SimServer>>,
}

impl std::fmt::Debug for SimDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimDevice")
            .field("device_id", &self.device_id)
            .field("user_id", &self.user_id)
            .field("engine", &self.engine)
            .finish_non_exhaustive()
    }
}

/// Configuration for constructing a [`SimDevice`].
pub struct SimDeviceConfig {
    /// Path to the persistent encrypted SQLite database file.
    pub db_path: PathBuf,
    /// 32-byte `ChaCha20` SQLite encryption key.
    pub db_key: [u8; 32],
    /// Device identity keys.
    pub identity: DeviceIdentityKeys,
    /// Shared cluster trust plane material.
    pub trust: ClusterTrustPlane,
    /// Deterministic initial Loro peer ID.
    pub peer_id: u64,
    /// Simulated per-device clock.
    pub clock: SimClock,
    /// Simulated per-device RNG.
    pub rng: SimRng,
    /// Shared simulated server handle.
    pub server: Arc<Mutex<SimServer>>,
}

impl std::fmt::Debug for SimDeviceConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SimDeviceConfig").finish_non_exhaustive()
    }
}

impl SimDevice {
    /// Opens a fresh encrypted SQLite database and initializes a [`SyncEngine`].
    ///
    /// # Errors
    /// Returns [`SimError`] on SQLite or schema setup failure.
    pub fn new(config: SimDeviceConfig) -> Result<Self, SimError> {
        let SimDeviceConfig {
            db_path,
            db_key,
            identity,
            trust,
            peer_id,
            clock,
            rng,
            server,
        } = config;
        let path_str = db_path
            .to_str()
            .ok_or_else(|| SimError::Internal("non-utf8 db path".to_owned()))?;
        let mut db = NativeSqliteConnection::open_persistent(path_str, &db_key)?;
        ensure_full_database_schema(&mut db, i64::try_from(clock.now_ms()).unwrap_or(0))?;
        let (device_id, user_id) = (identity.device_id.clone(), identity.user_id.clone());
        let http = SimHttpPort::new(device_id.clone(), Arc::clone(&server), clock.clone());
        let ws = SimWebSocketPort::new(device_id.clone(), Arc::clone(&server));
        let engine = SyncEngine::new(SyncEngineConfig {
            api_origin: SIM_API_ORIGIN.to_owned(),
            app_kind: "notes".to_owned(),
            user_id: user_id.clone(),
            device_id: device_id.clone(),
        });
        let executor = SimLaneExecutor {
            identity,
            trust,
            peer_id,
            attachment_intents: BTreeMap::new(),
            removed_slot_states: BTreeMap::new(),
            rejected_served_bindings: tearleads_core::canonical::StringSet::new(),
            document_syncs_run: 0,
            attachment_syncs_run: 0,
            rekey_retries_run: 0,
            peer_rebases_run: 0,
            last_upload_outcome: None,
            last_lane_error: None,
            observed_voided_ids: Vec::new(),
        };
        if let Ok(mut srv) = server.lock() {
            srv.audit
                .device_pauses_unreadable
                .insert(device_id.clone(), true);
        }
        Ok(Self {
            device_id,
            user_id,
            db_path,
            db_key: Zeroizing::new(db_key),
            db,
            blob_store: MemoryBlobStore::new(),
            crypto: PureRustBulkCrypto,
            clock,
            rng,
            http,
            ws,
            engine,
            executor,
            initial_peer_id: peer_id,
            server,
        })
    }

    /// Authenticates this device via real ML-DSA-87 challenge-response.
    ///
    /// # Errors
    /// Returns [`SimError`] on auth failure or actor mismatch.
    pub fn authenticate(&mut self) -> Result<(), SimError> {
        let pk = self.executor.identity.signing_public_key.clone();
        let sk = self.executor.identity.signing_secret_key.clone();
        let mut deps = device_deps!(self);
        let _authed =
            self.engine
                .authenticate(&mut deps, &pk, &sk, &AuthenticateOptions::default())?;
        Ok(())
    }

    /// Loads organization sync pauses into the coordinator and updates audit tracking.
    pub fn set_paused_orgs(&mut self, paused: BTreeSet<String>) {
        if let Ok(mut srv) = self.server.lock() {
            srv.audit
                .device_pauses_unreadable
                .insert(self.device_id.clone(), false);
            srv.audit
                .device_paused_orgs
                .insert(self.device_id.clone(), paused.clone());
        }
        self.engine.load_organization_pauses(
            paused.into_iter().collect(),
            tearleads_core::canonical::StringMap::new(),
        );
    }

    /// Marks pause storage unreadable (fail-closed) and updates audit tracking.
    pub fn mark_pauses_unreadable(&mut self) {
        if let Ok(mut srv) = self.server.lock() {
            srv.audit
                .device_pauses_unreadable
                .insert(self.device_id.clone(), true);
        }
        self.engine.mark_organization_pauses_read_failed();
    }

    /// Signals local tree hydration to the coordinator.
    ///
    /// # Errors
    /// Returns [`SimError`] on storage or WS error.
    pub fn hydrate_tree(&mut self) -> Result<(), SimError> {
        let mut deps = device_deps!(self);
        self.engine.on_local_tree_hydrated(&mut deps)?;
        Ok(())
    }

    /// Runs one deterministic coordinator tick (`SyncEngine::step`).
    ///
    /// # Errors
    /// Returns [`SimError`] on fatal coordinator error.
    pub fn step(&mut self) -> Result<SyncStepReport, SimError> {
        let now_iso = self.clock.now_iso();
        let mut deps = device_deps!(self);
        Ok(self.engine.step(&mut deps, &mut self.executor, &now_iso)?)
    }

    /// Completes any pending WebSocket handshake and notifies `SyncEngine::on_ws_open`.
    ///
    /// # Errors
    /// Returns [`SimError`] on WS or SQLite failure.
    pub fn complete_ws_open(&mut self) -> Result<bool, SimError> {
        if !self.ws.complete_handshake() {
            return Ok(false);
        }
        let mut deps = device_deps!(self);
        self.engine.on_ws_open(&mut deps)?;
        Ok(true)
    }

    /// Delivers one pending WebSocket frame (if any) to `SyncEngine::on_ws_frame`.
    ///
    /// # Errors
    /// Returns [`SimError`] on SQLite or WS send failure.
    pub fn deliver_next_ws_frame(&mut self) -> Result<bool, SimError> {
        let Some(frame) = self.ws.pop_next_server_frame() else {
            return Ok(false);
        };
        let mut deps = device_deps!(self);
        let _fx = self.engine.on_ws_frame(&mut deps, &frame)?;
        Ok(true)
    }

    /// Delivers a specific arbitrary WebSocket frame to `SyncEngine::on_ws_frame`.
    ///
    /// # Errors
    /// Returns [`SimError`] on SQLite or WS send failure.
    pub fn deliver_ws_frame(&mut self, frame: &WebSocketFrame) -> Result<(), SimError> {
        let mut deps = device_deps!(self);
        let _fx = self.engine.on_ws_frame(&mut deps, frame)?;
        Ok(())
    }

    /// Runs deferred-tail CAS compaction on `document_id`.
    ///
    /// # Errors
    /// Returns [`SimError`] on CRDT or SQLite failure.
    pub fn compact_tail(&mut self, document_id: &str) -> Result<TailCompactionOutcome, SimError> {
        let now_iso = self.clock.now_iso();
        let new_rev = random_uuid_v4(&mut self.rng)?;
        Ok(compact_deferred_tail_cas(
            &mut self.db,
            "notes",
            document_id,
            self.executor.peer_id,
            &new_rev,
            &now_iso,
        )?)
    }

    /// Fetches, verifies, and terminally commits a server `DocumentPurgeProof`.
    ///
    /// # Errors
    /// Returns [`SimError`] on HTTP, ML-DSA-87, or SQLite failure.
    pub fn fetch_and_commit_purge(
        &mut self,
        doc_id: &str,
        admin_pk: &[u8],
    ) -> Result<(), SimError> {
        let now = self.clock.now_iso();
        let mut client = SyncHttpClient::new(SIM_API_ORIGIN, &mut self.http, &self.clock)?;
        if let Some(sess) = self.engine.session().cloned() {
            client.set_session(sess)?;
        }
        let proof = fetch_document_purge_proof(&mut self.db, &mut client, doc_id, None)?;
        let trust = &self.executor.trust;
        let org_id = OrganizationId::new(&trust.organization_id);
        // A purge counts only for heads that the device has verified. It reads no
        // writer projections here, so it takes over those that it trusts anyway.
        let head = trust.doc_manifest_hashes.get(doc_id);
        for (object_kind, object_id, manifest_hash) in [
            (
                "container",
                trust.container_id.as_str(),
                Some(&trust.container_manifest_hash),
            ),
            ("document", doc_id, head),
        ] {
            let manifest_hash = manifest_hash
                .ok_or_else(|| SimError::Internal(format!("unknown {object_kind} {object_id}")))?;
            let pin = AccessManifestCheckpoint {
                object_kind: object_kind.to_owned(),
                organization_id: trust.organization_id.clone(),
                object_id: object_id.to_owned(),
                epoch: 1,
                manifest_hash: manifest_hash.clone(),
                updated_at: now.clone(),
            };
            let _ = advance_access_manifest_checkpoint(&mut self.db, &pin)?;
        }
        let auth_path = VerifiedContainerPath::verify_against_checkpoints(
            &mut self.db,
            org_id,
            &trust.authorizing_container_path_json(),
        )?;
        let commit_ctx = DocumentPurgeCommitContext {
            document_id: DocumentId::new(doc_id),
            organization_id: org_id,
            signer_public_key: admin_pk,
            authorizing_path: &auth_path,
            principal_policies: None,
            recreation_secret: None,
            app_kind: "notes",
            now_iso: &now,
        };
        let _ = verify_and_commit_document_purge_proof(&mut self.db, &proof, &commit_ctx)?;
        Ok(())
    }

    /// Simulates a crash and cold encrypted `ChaCha20` SQLite restart.
    ///
    /// # Errors
    /// Returns [`SimError`] if reopening the encrypted SQLite database fails.
    pub fn crash_and_restart(&mut self) -> Result<(), SimError> {
        self.ws.force_drop();
        let path_str = self
            .db_path
            .to_str()
            .ok_or_else(|| SimError::Internal("non-utf8 db path".to_owned()))?;
        // Drop the active persistent handle first so SQLite's single-handle process guard releases it.
        self.db = NativeSqliteConnection::open_memory()?;
        self.db = NativeSqliteConnection::open_persistent(path_str, &self.db_key)?;
        self.engine = SyncEngine::new(SyncEngineConfig {
            api_origin: SIM_API_ORIGIN.to_owned(),
            app_kind: "notes".to_owned(),
            user_id: self.user_id.clone(),
            device_id: self.device_id.clone(),
        });
        // Reset in-memory rotated peer ID and ephemeral rejection cache like a real cold start.
        self.executor.peer_id = self.initial_peer_id;
        self.executor.rejected_served_bindings.clear();
        if let Ok(mut srv) = self.server.lock() {
            srv.audit
                .device_pauses_unreadable
                .insert(self.device_id.clone(), true);
        }
        Ok(())
    }

    /// Reconstructs the current Loro text of `document_id` strictly from disk SQLite.
    ///
    /// # Errors
    /// Returns [`SimError`] on SQLite or Loro reconstruction failure.
    pub fn read_reconstructed_text(&mut self, document_id: &str) -> Result<String, SimError> {
        let r = reconstruct_document_from_storage(
            &mut self.db,
            "notes",
            document_id,
            self.executor.peer_id,
        )?;
        Ok(read_document_text(&r.doc))
    }
}
