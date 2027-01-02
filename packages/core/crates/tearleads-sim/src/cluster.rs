//! Multi-device deterministic simulation cluster driving seeded schedules,
//! clock skew, network partitions, crashes, conflicts, and adversarial attacks.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};

use tearleads_client::ports::{ClockPort, RngPort};

use crate::app_device::lock_server;
use crate::device::{SimDevice, SimDeviceConfig};
use crate::device_crypto::{ClusterTrustPlane, DeviceIdentityKeys};
use crate::error::SimError;
use crate::invariants::{InvariantExpectations, assert_all_invariants, assert_cluster_converged};
use crate::rng::{SimClock, SimRng, TempSimDir};
use crate::server_types::{SimServer, SimServerContainer, SimServerDocument};

/// Default organization ID for simulated clusters.
pub const SIM_ORG_ID: &str = "org-sim-1";
/// Default root container ID for simulated clusters.
pub const SIM_CONTAINER_ID: &str = "ctr-sim-root";
/// Default initial document ID for simulated clusters.
pub const SIM_DOC_ID: &str = "doc-sim-1";

/// Deterministic action executed against a [`SimCluster`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SimAction {
    /// Device `dev_idx` appends `token` to `doc_id`.
    EditDocument {
        /// Target device index.
        dev_idx: usize,
        /// Target document ID.
        doc_id: String,
        /// Unique text token to append.
        token: String,
    },
    /// Runs one coordinator `step()` tick on `dev_idx`.
    StepDevice {
        /// Target device index.
        dev_idx: usize,
    },
    /// Completes pending WS handshake and drains one WS server frame on `dev_idx`.
    DeliverWs {
        /// Target device index.
        dev_idx: usize,
    },
    /// Toggles network partition state for `dev_idx`.
    SetPartition {
        /// Target device index.
        dev_idx: usize,
        /// `true` = partitioned, `false` = healed.
        partitioned: bool,
    },
    /// Simulates a sudden crash and cold `ChaCha20` SQLite restart on `dev_idx`.
    CrashAndRestart {
        /// Target device index.
        dev_idx: usize,
    },
    /// Advances the global cluster clock by `delta_ms`.
    AdvanceClock {
        /// Milliseconds to advance.
        delta_ms: u64,
    },
    /// Compacts deferred history tail on `dev_idx` for `doc_id`.
    CompactTail {
        /// Target device index.
        dev_idx: usize,
        /// Target document ID.
        doc_id: String,
    },
    /// Sets organization pause state on `dev_idx` (`true` = pause `SIM_ORG_ID`).
    SetOrgPaused {
        /// Target device index.
        dev_idx: usize,
        /// `true` = paused, `false` = unpaused.
        paused: bool,
    },
    /// Schedules document sync pull/push on `dev_idx` for `doc_id`.
    RequestDocSync {
        /// Target device index.
        dev_idx: usize,
        /// Target document ID.
        doc_id: String,
    },
}

/// Complete seeded multi-device Tearleads simulation cluster.
pub struct SimCluster {
    /// Temporary directory owning encrypted SQLite files (cleaned on drop).
    _temp_dir: TempSimDir,
    /// Shared simulated Tearleads API server.
    pub server: Arc<Mutex<SimServer>>,
    /// Simulated devices (`0..device_count`).
    pub devices: Vec<SimDevice>,
    /// Shared cryptographic trust plane.
    pub trust: ClusterTrustPlane,
    /// Master deterministic cluster clock (individual devices carry signed skew).
    pub base_clock: SimClock,
    /// Cluster-level deterministic RNG.
    pub rng: SimRng,
    /// Ground-truth expectations for continuous invariant checking.
    pub expectations: InvariantExpectations,
}

tearleads_core::debug_fields! { |it| SimCluster {
    device_count = it.devices.len(), expectations, ..
} }

impl SimCluster {
    /// Constructs a seeded multi-device cluster with skewed clocks (`-7s`, `0`, `+13s`),
    /// real ML-DSA-87 device identities, real ML-KEM-1024 container KEK, real `ChaCha20`
    /// on-disk SQLite databases, and one initial document (`SIM_DOC_ID`).
    ///
    /// # Errors
    /// Returns [`SimError`] on keygen, SQLite, or auth setup failure.
    pub fn new(seed: u64, device_count: usize) -> Result<Self, SimError> {
        let mut rng = SimRng::new(seed);
        let temp_dir = TempSimDir::new("cluster", seed)?;
        let base_clock = SimClock::new_root(1_775_000_000_000);
        let server = Arc::new(Mutex::new(SimServer::default()));

        let mut identities = Vec::with_capacity(device_count);
        let mut user_ids = Vec::with_capacity(device_count);
        for i in 0..device_count {
            let uid = format!("user-sim-{}", i + 1);
            let did = format!("dev-sim-{}", i + 1);
            let id_keys = DeviceIdentityKeys::generate(&mut rng, uid.clone(), did)?;
            user_ids.push(uid);
            identities.push(id_keys);
        }
        let admin = identities
            .first()
            .ok_or_else(|| SimError::Internal("device_count must be >= 1".to_owned()))?
            .clone();

        let mut trust =
            ClusterTrustPlane::new(&mut rng, &admin, SIM_ORG_ID, SIM_CONTAINER_ID, &user_ids)?;
        for id in &identities {
            trust
                .writer_public_keys
                .insert(id.writer_identity(), id.signing_public_key.clone());
        }
        trust.register_document(&mut rng, &admin, SIM_DOC_ID)?;
        seed_server_state(&server, &identities, &trust, &base_clock.now_iso())?;

        let skews: [i64; 4] = [-7_000, 0, 13_000, -2_500];
        let mut devices = Vec::with_capacity(device_count);
        let mut expectations = InvariantExpectations {
            document_ids: vec![SIM_DOC_ID.to_owned()],
            ..InvariantExpectations::default()
        };

        for (idx, identity) in identities.into_iter().enumerate() {
            let mut db_key = [0_u8; 32];
            rng.fill_bytes(&mut db_key)?;
            let db_path = temp_dir.path().join(format!("{}.db", identity.device_id));
            let skew = skews.get(idx % skews.len()).copied().unwrap_or(0);
            let dev_clock = base_clock.with_skew(skew);
            let dev_rng = SimRng::new(rng.next_u64());
            let peer_id = 101_u64 + (u64::try_from(idx).unwrap_or(0) * 101);
            let dev = SimDevice::new(SimDeviceConfig {
                db_path,
                db_key,
                identity,
                trust: trust.clone(),
                peer_id,
                clock: dev_clock,
                rng: dev_rng,
                server: Arc::clone(&server),
            })?;
            expectations
                .unhydrated_devices
                .insert(dev.device_id.clone());
            devices.push(dev);
        }

        Ok(Self {
            _temp_dir: temp_dir,
            server,
            devices,
            trust,
            base_clock,
            rng,
            expectations,
        })
    }

    /// The shared server.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if a panic poisoned its lock.
    pub fn server(&self) -> Result<MutexGuard<'_, SimServer>, SimError> {
        lock_server(&self.server)
    }

    /// The device at `dev_idx`.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if there is none.
    pub fn device(&mut self, dev_idx: usize) -> Result<&mut SimDevice, SimError> {
        self.devices
            .get_mut(dev_idx)
            .ok_or_else(|| SimError::Internal(format!("no device {dev_idx}")))
    }

    /// Device `dev_idx` appends `token` to [`SIM_DOC_ID`].
    ///
    /// # Errors
    /// Returns [`SimError`] on fatal failure or invariant violation.
    pub fn edit(&mut self, dev_idx: usize, token: &str) -> Result<(), SimError> {
        self.apply_action(SimAction::EditDocument {
            dev_idx,
            doc_id: SIM_DOC_ID.to_owned(),
            token: token.to_owned(),
        })
    }

    /// Authenticates every device, loads empty pause sets, hydrates local trees,
    /// and establishes initial WebSocket sessions.
    ///
    /// # Errors
    /// Returns [`SimError`] on auth, hydration, or invariant failure.
    pub fn bootstrap_all(&mut self) -> Result<(), SimError> {
        for dev in &mut self.devices {
            dev.authenticate()?;
            dev.set_paused_orgs(BTreeSet::new());
            dev.seed_local_document_link(SIM_DOC_ID)?;
            dev.hydrate_tree()?;
            self.expectations.unhydrated_devices.remove(&dev.device_id);
        }
        self.check_invariants()
    }

    /// Executes one deterministic [`SimAction`] and immediately verifies all TLA+ invariants.
    ///
    /// # Errors
    /// Returns [`SimError`] on fatal failure or invariant violation.
    pub fn apply_action(&mut self, action: SimAction) -> Result<(), SimError> {
        match action {
            SimAction::EditDocument {
                dev_idx,
                doc_id,
                token,
            } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let _ = dev.edit_document_text(&doc_id, &token)?;
                    self.expectations
                        .accepted_tokens_by_doc
                        .entry(doc_id)
                        .or_default()
                        .push(token);
                }
            }
            SimAction::StepDevice { dev_idx } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let _ = dev.step();
                }
            }
            SimAction::DeliverWs { dev_idx } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let _ = dev.complete_ws_open();
                    let _ = dev.deliver_next_ws_frame();
                }
            }
            SimAction::SetPartition {
                dev_idx,
                partitioned,
            } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let did = dev.device_id.clone();
                    if let Ok(mut srv) = self.server.lock() {
                        if partitioned {
                            srv.faults.partitioned_devices.insert(did);
                        } else {
                            srv.faults.partitioned_devices.remove(&did);
                        }
                    }
                    if partitioned {
                        dev.ws.force_drop();
                        dev.engine.on_ws_close(dev.clock.now_ms());
                    }
                }
            }
            SimAction::CrashAndRestart { dev_idx } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    dev.crash_and_restart()?;
                    self.expectations
                        .unhydrated_devices
                        .insert(dev.device_id.clone());
                    let authed = dev.authenticate().is_ok();
                    dev.set_paused_orgs(BTreeSet::new());
                    if authed {
                        // Exercise the post-restart unhydrated AwaitingTree barrier BEFORE hydrating!
                        let _ = dev.step();
                        let _ = dev.complete_ws_open();
                    }
                }
                self.check_invariants()?;
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    dev.hydrate_tree()?;
                    self.expectations.unhydrated_devices.remove(&dev.device_id);
                    for doc_id in &self.expectations.document_ids {
                        dev.engine
                            .request_document_sync(doc_id.clone(), doc_id.clone());
                    }
                }
            }
            SimAction::AdvanceClock { delta_ms } => {
                self.base_clock.advance(delta_ms);
            }
            SimAction::CompactTail { dev_idx, doc_id } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let _ = dev.compact_tail(&doc_id)?;
                }
            }
            SimAction::SetOrgPaused { dev_idx, paused } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    let mut set = BTreeSet::new();
                    if paused {
                        set.insert(SIM_ORG_ID.to_owned());
                    }
                    dev.set_paused_orgs(set);
                }
            }
            SimAction::RequestDocSync { dev_idx, doc_id } => {
                if let Some(dev) = self.devices.get_mut(dev_idx) {
                    dev.engine.request_document_sync(doc_id.clone(), doc_id);
                }
            }
        }
        self.check_invariants()
    }

    /// Heals partitions, unpauses organizations, delivers pending WS hints, and
    /// ticks every device until all queued document/attachment work settles.
    ///
    /// # Errors
    /// Returns [`SimError`] on invariant violation.
    pub fn quiesce_all(&mut self, max_rounds: usize) -> Result<(), SimError> {
        if let Ok(mut srv) = self.server.lock() {
            srv.faults.partitioned_devices.clear();
            srv.faults.transient_500_remaining.clear();
        }
        for dev in &mut self.devices {
            if dev.engine.session().is_none() {
                dev.authenticate()?;
            }
            dev.set_paused_orgs(BTreeSet::new());
            request_held_documents(dev, &self.expectations);
        }
        for _ in 0..max_rounds {
            self.base_clock.advance(2_000);
            for dev in &mut self.devices {
                let _ = dev.complete_ws_open();
                while dev.deliver_next_ws_frame().unwrap_or(false) {}
                let _ = dev.step();
            }
        }
        // Final pull pass so late-pushed updates reach all peers.
        for dev in &mut self.devices {
            request_held_documents(dev, &self.expectations);
            let _ = dev.step();
            let _ = dev.step();
        }
        self.check_invariants()
    }

    /// Asserts every TLA+ safety invariant right now.
    ///
    /// # Errors
    /// Returns [`SimError::InvariantViolation`] if any invariant fails.
    pub fn check_invariants(&mut self) -> Result<(), SimError> {
        let srv = lock_server(&self.server)?;
        assert_all_invariants(&srv, &mut self.devices, &self.expectations)
    }

    /// Asserts all invariants plus strict CRDT convergence across every non-purged device.
    ///
    /// # Errors
    /// Returns [`SimError::InvariantViolation`] on divergence or lost updates.
    pub fn assert_converged(&mut self) -> Result<(), SimError> {
        let srv = lock_server(&self.server)?;
        assert_cluster_converged(&srv, &mut self.devices, &self.expectations)
    }
}

/// Requests a sync of every document the device has not purged.
fn request_held_documents(dev: &mut SimDevice, expectations: &InvariantExpectations) {
    let purged = expectations.purged_docs_by_device.get(&dev.device_id);
    for doc_id in &expectations.document_ids {
        if purged.is_some_and(|ids| ids.contains(doc_id)) {
            continue;
        }
        dev.engine
            .request_document_sync(doc_id.clone(), doc_id.clone());
        if dev.executor.attachment_intents.contains_key(doc_id) {
            dev.engine
                .request_attachment_sync(doc_id.clone(), doc_id.clone());
        }
    }
}

fn seed_server_state(
    server: &Arc<Mutex<SimServer>>,
    identities: &[DeviceIdentityKeys],
    trust: &ClusterTrustPlane,
    now_iso: &str,
) -> Result<(), SimError> {
    let mut srv = lock_server(server)?;
    srv.next_seq = 2;
    for id in identities {
        let _ = srv.register_signing_key(&id.user_id, &id.signing_public_key);
        srv.grant_container_write(SIM_CONTAINER_ID, &id.user_id);
    }
    srv.containers.insert(
        SIM_CONTAINER_ID.to_owned(),
        SimServerContainer {
            id: SIM_CONTAINER_ID.to_owned(),
            organization_id: SIM_ORG_ID.to_owned(),
            parent_id: None,
            system_slot: None,
            manifest_hash: trust.container_manifest_hash.clone(),
            key_epoch_id: trust.container_key_epoch_id.clone(),
            revoked: false,
            restoration_id: None,
            metadata_document_id: format!("meta-{SIM_CONTAINER_ID}"),
            updated_at: now_iso.to_owned(),
            discovery_order: 1,
        },
    );
    let manifest_hash = trust
        .doc_manifest_hashes
        .get(SIM_DOC_ID)
        .cloned()
        .unwrap_or_default();
    let target_hash = trust
        .doc_target_hashes
        .get(SIM_DOC_ID)
        .cloned()
        .unwrap_or_default();
    srv.documents.insert(
        SIM_DOC_ID.to_owned(),
        SimServerDocument {
            id: SIM_DOC_ID.to_owned(),
            organization_id: SIM_ORG_ID.to_owned(),
            linked_container_ids: vec![SIM_CONTAINER_ID.to_owned()],
            manifest_hash,
            target_hash,
            content_key_epoch: 1,
            historical_content_key_bundles: Vec::new(),
            access_epoch: 1,
            updates: Vec::new(),
            update_ids: BTreeSet::new(),
            latest_version_vector: String::new(),
            purge_proof: None,
            updated_at: now_iso.to_owned(),
            discovery_order: 2,
        },
    );
    Ok(())
}
