//! One install of the app: the production engine behind the RPC dispatcher the
//! app calls, on its own encrypted SQLite file.
//!
//! [`crate::SimDevice`] steps the native sync loop with keys it already holds.
//! An [`AppDevice`] instead runs the sync runtime that the app runs, so its
//! slices and its requests are those of the app.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use tearleads_client::ports::{ClockPort, RngPort};
use tearleads_client::repos::device_enrollments::{
    UserDeviceEnrollment, get_user_device_enrollment,
};
use tearleads_engine::auth::device_enrollment::{
    EnrollUserDeviceInput, RootKeyMaterial, decode_enrollment_keys, decode_key_epoch_secrets,
    enroll_user_device,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_proto::Message;
use tearleads_proto::engine::v1 as pb;

use crate::app_device_genesis::register_genesis_device;

use crate::app_host::{AppBlobs, AppHost};
use crate::app_network::AppNetwork;
use crate::app_rpc::{AppEngine, rpc};
use crate::error::SimError;
use crate::rng::{SimClock, SimRng};
use crate::server_http::SIM_API_ORIGIN;
use crate::server_types::SimServer;

/// The app's partition of the local store, which is not the one that
/// [`crate::SimDevice`] uses.
pub(crate) const APP_KIND: &str = "documents";

/// What every device of one user shares.
#[derive(Clone)]
pub(crate) struct AppUser {
    pub(crate) user_id: String,
    pub(crate) organization_id: String,
    pub(crate) root_keys: RootKeyMaterial,
}

/// Whether an open app syncs, as in the app's `engineLiveSyncMachine.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiveSync {
    /// Nobody signed in since the app opened.
    Stopped,
    /// Signed in without a network. Sync starts when the network is back.
    Waiting,
    Running,
}

/// The app while it is open.
pub(crate) struct OpenApp {
    pub(crate) engine: AppEngine,
    sync: LiveSync,
}

/// One install of the app, with the network it is connected to.
pub struct AppDevice {
    pub(crate) name: String,
    pub(crate) user: AppUser,
    pub(crate) server: Arc<Mutex<SimServer>>,
    /// Origin of the API that [`Self::network`] reaches.
    pub(crate) api_origin: String,
    pub(crate) clock: SimClock,
    pub(crate) rng: SimRng,
    database: PathBuf,
    database_key: [u8; 32],
    blobs: AppBlobs,
    /// Per-install seed of the CRDT peer IDs of this device.
    pub(crate) peer_seed: String,
    pub(crate) session: pb::SyncSetSessionRequest,
    pub(crate) network: AppNetwork,
    /// Whether the device has a network, which it knows also while closed.
    online: bool,
    /// `None` while the app is closed.
    pub(crate) app: Option<OpenApp>,
    /// Completed remote workflow results observed from `SyncStatus`.
    pub(crate) remote_workflow_results: Vec<pb::RemoteWorkflowResult>,
    /// Optional Gate 3 transparency trust manifest JSON passed to `SyncInit` and enrollment.
    transparency_trust_manifest_json: Option<String>,
}

tearleads_core::debug_fields! { AppDevice { name, .. } }

pub(crate) fn lock_server(
    server: &Arc<Mutex<SimServer>>,
) -> Result<MutexGuard<'_, SimServer>, SimError> {
    server
        .lock()
        .map_err(|_| SimError::Internal("server lock poisoned".to_owned()))
}

impl AppDevice {
    /// Installs the app on a new device and enrolls it with the user's root
    /// identity (or seeds genesis v1 when `is_genesis` is `true`, mirroring
    /// `POST /auth/register`). Sync starts with [`Self::start_sync`].
    pub(crate) fn install(
        name: &str,
        user: &AppUser,
        server: &Arc<Mutex<SimServer>>,
        clock: &SimClock,
        rng: SimRng,
        database: PathBuf,
        is_genesis: bool,
    ) -> Result<Self, SimError> {
        let mut device = Self::blank(name, user, server, clock, rng, database)?;
        device.session.token = lock_server(server)?.open_session(&user.user_id);
        device.enroll(is_genesis)?;
        let enrollment = device.enrollment()?;
        let keys = decode_enrollment_keys(&enrollment)?;
        let fp = hex_lower(&tearleads_core::hash::sha256_bytes(
            &keys.signing_public_key,
        ));
        lock_server(server)?.bind_session_fingerprint(&device.session.token, &fp);
        Ok(device)
    }

    /// Installs and opens the app on a device that nobody signed in on yet.
    pub(crate) fn blank(
        name: &str,
        user: &AppUser,
        server: &Arc<Mutex<SimServer>>,
        clock: &SimClock,
        mut rng: SimRng,
        database: PathBuf,
    ) -> Result<Self, SimError> {
        let mut database_key = [0_u8; 32];
        RngPort::fill_bytes(&mut rng, &mut database_key)?;
        let blobs = AppBlobs::default();
        let transparency_trust_manifest_json = lock_server(server)?.transparency_manifest_json();
        let mut device = Self {
            name: name.to_owned(),
            user: user.clone(),
            server: Arc::clone(server),
            api_origin: SIM_API_ORIGIN.to_owned(),
            clock: clock.clone(),
            peer_seed: random_uuid_v4(&mut rng)?,
            session: pb::SyncSetSessionRequest {
                user_id: user.user_id.clone(),
                token: String::new(),
                issued_at_ms: clock.now_ms(),
                login_ws_ticket: None,
            },
            rng,
            database,
            database_key,
            blobs,
            network: AppNetwork::new(name, server, clock),
            online: true,
            app: None,
            remote_workflow_results: Vec::new(),
            transparency_trust_manifest_json,
        };
        device.open()?;
        Ok(device)
    }

    fn enroll(&mut self, is_genesis: bool) -> Result<(), SimError> {
        let mut client = SyncHttpClient::new(SIM_API_ORIGIN, self.network.http(), &self.clock)?;
        if let Some(ref raw_manifest) = self.transparency_trust_manifest_json {
            let manifest =
                tearleads_core::transparency::parse_transparency_trust_manifest(raw_manifest)
                    .map_err(|e| {
                        SimError::Internal(format!("invalid sim transparency manifest: {e}"))
                    })?;
            client.set_transparency_manifest(Some(manifest));
        }
        client.set_session(SessionContext {
            user_id: self.user.user_id.clone(),
            token: self.session.token.clone(),
            issued_at_ms: self.session.issued_at_ms,
            login_ws_ticket: None,
        })?;
        let app = self.app.as_mut().ok_or_else(closed)?;
        let now_iso = self.clock.now_iso();
        if is_genesis {
            let org_model = register_genesis_device(
                app.engine.host.database()?,
                &mut client,
                &mut self.rng,
                &self.user,
                &self.name,
                &now_iso,
            )?;
            lock_server(&self.server)?
                .org_read_models
                .insert(org_model.organization_id.clone(), org_model);
            Ok(())
        } else {
            enroll_user_device(
                app.engine.host.database()?,
                &mut client,
                &PureRustBulkCrypto,
                &mut self.rng,
                &EnrollUserDeviceInput {
                    user_id: &self.user.user_id,
                    root_keys: &self.user.root_keys,
                    label: Some(&self.name),
                    descriptor: None,
                    now_iso: &now_iso,
                },
            )?;
            Ok(())
        }
    }

    /// The device's enrollment as the app stored it.
    pub(crate) fn enrollment(&mut self) -> Result<UserDeviceEnrollment, SimError> {
        let app = self.app.as_mut().ok_or_else(closed)?;
        let database = app.engine.host.database()?;
        get_user_device_enrollment(database, &self.api_origin, &self.user.user_id)?
            .ok_or_else(|| SimError::Internal(format!("{} is not enrolled", self.name)))
    }

    /// Name of the device, which is also its ID in the server's request log.
    #[must_use]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Sends one request to the engine, through the dispatcher that the WASM
    /// and native builds of the app call.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] with the engine's message if it refuses.
    pub fn call<Req, Resp>(&mut self, method: &str, request: &Req) -> Result<Resp, SimError>
    where
        Req: Message,
        Resp: Message + Default,
    {
        let app = self.app.as_mut().ok_or_else(closed)?;
        app.engine.call(method, request)
    }

    /// Sends one request of the sync runtime and executes the effects it
    /// answers with.
    pub(crate) fn sync_call<Req: Message>(
        &mut self,
        method: &str,
        request: &Req,
    ) -> Result<pb::SyncStatus, SimError> {
        // Every sync command answers with the status in field 1, so one
        // message reads them all.
        let answer: pb::SyncStepResponse = self.call(method, request)?;
        let mut status = answer
            .status
            .ok_or_else(|| SimError::Internal(format!("{method}: no status")))?;
        if let Some(pb::sync_workflow_result::Result::RemoteWorkflow(rw)) = status
            .last_workflow_result
            .as_mut()
            .and_then(|wr| wr.result.take())
        {
            self.remote_workflow_results.push(rw);
        }
        for mut effect in std::mem::take(&mut status.effects) {
            if let Some(effect) = effect.effect.take() {
                self.network.execute(effect)?;
            }
        }
        Ok(status)
    }

    /// Signs in, which starts sync. Like the app, a device without a network
    /// starts it only when [`Self::go_online`] brings the network back.
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is closed or the engine refuses a step.
    pub fn start_sync(&mut self) -> Result<(), SimError> {
        let app = self.app.as_mut().ok_or_else(closed)?;
        match (app.sync, self.online) {
            (LiveSync::Running, _) => Ok(()),
            (LiveSync::Stopped | LiveSync::Waiting, false) => {
                app.sync = LiveSync::Waiting;
                Ok(())
            }
            (LiveSync::Stopped | LiveSync::Waiting, true) => {
                app.sync = LiveSync::Running;
                self.run_sync()
            }
        }
    }

    /// Overrides the transparency trust manifest JSON passed to `SyncInit`.
    pub fn set_transparency_trust_manifest_json(&mut self, manifest_json: Option<String>) {
        self.transparency_trust_manifest_json = manifest_json;
    }

    /// Starts the engine's sync runtime in the app's order: the session first,
    /// then the credentials of the enrolled device.
    fn run_sync(&mut self) -> Result<(), SimError> {
        let device_id = self.enrollment()?.device_id;
        self.sync_call(
            rpc!(Sync, SyncInit),
            &pb::SyncInitRequest {
                api_origin: self.api_origin.clone(),
                app_kind: Some(APP_KIND.to_owned()),
                user_id: self.user.user_id.clone(),
                device_id,
                transparency_trust_manifest_json: self.transparency_trust_manifest_json.clone(),
                loro_lifetime: None,
            },
        )?;
        let session = self.session.clone();
        self.sync_call(rpc!(Sync, SyncSetSession), &session)?;
        self.step()?;
        let credentials = self.credentials()?;
        self.sync_call(rpc!(Sync, SyncInstallCredentials), &credentials)?;
        self.step()
    }

    fn credentials(&mut self) -> Result<pb::SyncInstallCredentialsRequest, SimError> {
        let enrollment = self.enrollment()?;
        let mut secret_keys = HashMap::new();
        for secret in decode_key_epoch_secrets(&enrollment.key_epoch_secrets)? {
            let pair = derive_user_encryption_key_pair(&secret)?;
            let fingerprint = hex_lower(&tearleads_core::hash::sha256_bytes(&pair.public_key));
            secret_keys.insert(fingerprint, pair.secret_key.to_vec());
        }
        // These messages wipe themselves on drop, so they are filled in place.
        let mut author = pb::SyncAuthorCredentials::default();
        author
            .organization_id
            .clone_from(&self.user.organization_id);
        author.signer_user_id.clone_from(&self.user.user_id);
        author.signer_device_id = Some(enrollment.device_id);
        author.use_enrolled_device_signer = true;
        let mut caller_keys = pb::SyncCallerUnwrapKeys::default();
        caller_keys.user_secret_keys_by_fingerprint = secret_keys;
        let mut credentials = pb::SyncInstallCredentialsRequest::default();
        credentials.author = Some(author);
        credentials.caller_keys = Some(caller_keys);
        credentials.runtime_peer_seed.clone_from(&self.peer_seed);
        Ok(credentials)
    }

    fn live_sync(&self) -> Option<LiveSync> {
        self.app.as_ref().map(|app| app.sync)
    }

    /// Steps sync if it runs, as the app does after every local write.
    pub(crate) fn step(&mut self) -> Result<(), SimError> {
        if self.live_sync() != Some(LiveSync::Running) {
            return Ok(());
        }
        self.sync_step().map(|_| ())
    }

    /// Loses the connection, and tells a running sync as the browser's offline
    /// event does.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses.
    pub fn go_offline(&mut self) -> Result<(), SimError> {
        lock_server(&self.server)?
            .faults
            .partitioned_devices
            .insert(self.name.clone());
        self.network.cut();
        self.online = false;
        self.tell_online()
    }

    /// Restores the connection, and tells a running sync or starts a waiting
    /// one.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses.
    pub fn go_online(&mut self) -> Result<(), SimError> {
        lock_server(&self.server)?
            .faults
            .partitioned_devices
            .remove(&self.name);
        self.online = true;
        self.tell_online()
    }

    fn tell_online(&mut self) -> Result<(), SimError> {
        match self.live_sync() {
            None | Some(LiveSync::Stopped) => Ok(()),
            Some(LiveSync::Waiting) => self.start_sync(),
            Some(LiveSync::Running) => {
                let online = pb::SyncSetOnlineRequest {
                    online: self.online,
                };
                self.sync_call(rpc!(Sync, SyncSetOnline), &online)
                    .map(|_| ())
            }
        }
    }

    /// Loses the realtime socket while the app stays online, as a restart of
    /// the server's gateway does.
    pub fn lose_socket(&mut self) {
        self.network.lose_socket();
    }

    /// Closes the app. Like a closed page, it keeps only what the engine wrote
    /// to SQLite and blob storage: memory, timers, the socket and the answers
    /// still on their way are gone.
    pub fn close(&mut self) {
        self.network.stop();
        self.app = None;
    }

    /// Opens the app on the database it last used. Sync starts again with
    /// [`Self::start_sync`].
    ///
    /// # Errors
    /// Returns [`SimError`] if the app is open or the database does not open.
    pub fn open(&mut self) -> Result<(), SimError> {
        if self.app.is_some() {
            let message = format!("the app is already open on {}", self.name);
            return Err(SimError::Internal(message));
        }
        let engine = open_engine(
            &self.database,
            &self.database_key,
            &self.blobs,
            &self.clock,
            self.rng.fork(),
        )?;
        self.app = Some(OpenApp {
            engine,
            sync: LiveSync::Stopped,
        });
        Ok(())
    }

    /// Gives the engine the next thing that arrived, if anything did.
    pub(crate) fn deliver_next(&mut self) -> Result<bool, SimError> {
        let Some(arrival) = self.network.next_arrival() else {
            return Ok(false);
        };
        self.deliver_arrival(arrival)?;
        Ok(true)
    }

    /// Mutable access to the device's open SQLite storage.
    pub(crate) fn database(
        &mut self,
    ) -> Result<&mut tearleads_sqlite::NativeSqliteConnection, SimError> {
        let app = self.app.as_mut().ok_or_else(closed)?;
        app.engine.host.database()
    }

    pub(crate) fn next_timer_due(&self) -> Option<u64> {
        self.network.next_timer_due()
    }
}

pub(crate) fn closed() -> SimError {
    SimError::Internal("the app is closed on this device".to_owned())
}

fn open_engine(
    database: &std::path::Path,
    key: &[u8; 32],
    blobs: &AppBlobs,
    clock: &SimClock,
    rng: SimRng,
) -> Result<AppEngine, SimError> {
    let host = AppHost::open(database, key, Arc::clone(blobs), clock.clone(), rng)?;
    let mut engine = AppEngine::new(host);
    let _: pb::MigrateSchemaResponse =
        engine.call(rpc!(System, MigrateSchema), &pb::MigrateSchemaRequest {})?;
    let _: pb::InstallBlobKeyResponse = engine.call(
        rpc!(System, InstallBlobKey),
        &pb::InstallBlobKeyRequest {
            blob_key: key.to_vec(),
            blob_namespace: "tearleads-sim".to_owned(),
            allow_local_seeding: false,
        },
    )?;
    Ok(engine)
}
