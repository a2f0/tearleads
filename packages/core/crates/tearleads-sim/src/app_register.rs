//! A user who registers with an API as the app does, where [`AppWorld::new`]
//! writes the user into the simulated server. Nothing here knows which API
//! answers, so the same world runs against [`SimServer`] or the real one.

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError,
};
use tearleads_engine::auth::derive_registration_organization_id;
use tearleads_engine::auth::device_enrollment::{
    EnrollUserDeviceInput, decode_enrollment_keys, enroll_user_device,
};
use tearleads_engine::auth::register::{
    LEGAL_TERMS_VERSION, ProvisionedSystemContainerSpec, RegisterUserInput, RegisterUserOutcome,
    register_user,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::auth::{AuthenticateOptions, authenticate_with_signing_key};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};

use crate::app_device::{AppDevice, AppUser, closed};
use crate::app_world::{AppWorld, root_keys, seeding_identity};
use crate::error::SimError;
use crate::request_log::logged_path;
use crate::rng::{SimClock, SimRng, TempSimDir};
use crate::server_http::SIM_API_ORIGIN;
use crate::server_types::SimServer;

/// Opens the HTTP port of one device.
type OpenPort = Box<dyn Fn() -> Result<Box<dyn HttpPort>, SimError>>;

/// The API that the devices of a registered world talk to.
pub struct AppApi {
    origin: String,
    /// `None` for the simulated server.
    open_port: Option<OpenPort>,
}

tearleads_core::debug_fields! { AppApi { origin, .. } }

impl AppApi {
    /// The simulated server of the world itself.
    #[must_use]
    pub fn simulated() -> Self {
        Self {
            origin: SIM_API_ORIGIN.to_owned(),
            open_port: None,
        }
    }

    /// The API at `origin`, reached through the ports that `open_port` opens.
    /// The world's own server then answers nothing, and only keeps the log.
    pub fn at(
        origin: &str,
        open_port: impl Fn() -> Result<Box<dyn HttpPort>, SimError> + 'static,
    ) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            open_port: Some(Box::new(open_port)),
        }
    }

    fn connect(&self, device: &mut AppDevice) -> Result<(), SimError> {
        device.network.disable_socket();
        let Some(open_port) = &self.open_port else {
            return Ok(());
        };
        device.api_origin.clone_from(&self.origin);
        device.network.set_http(Box::new(LoggedPort {
            device: device.name().to_owned(),
            origin: self.origin.clone(),
            log: Arc::clone(&device.server),
            port: open_port()?,
        }));
        Ok(())
    }
}

/// A port of another API, whose requests go into the same log as simulated ones.
struct LoggedPort {
    device: String,
    origin: String,
    log: Arc<Mutex<SimServer>>,
    port: Box<dyn HttpPort>,
}

impl HttpPort for LoggedPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let poisoned = |_| PortError::Io("request log lock poisoned".to_owned());
        let offline = {
            let log = self.log.lock().map_err(poisoned)?;
            log.faults.partitioned_devices.contains(&self.device)
        };
        let answer = if offline {
            Err(PortError::Network("simulated network partition".to_owned()))
        } else {
            self.port.send(request)
        };
        let path = logged_path(&self.origin, &request.url);
        let mut log = self.log.lock().map_err(poisoned)?;
        log.requests.record(&self.device, request, &path, &answer);
        answer
    }
}

/// The session that a request names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestSession {
    /// The one that the device signed in with.
    Own,
    /// None at all.
    Missing,
    /// One that the API does not know, like that of a removed device.
    Unknown,
}

impl AppDevice {
    /// Sends a request that the app itself would not send. The request log has
    /// the answer.
    ///
    /// # Errors
    /// Returns [`SimError`] if `body` is no JSON or the request fails.
    pub fn send_request(
        &mut self,
        method: HttpMethod,
        path: &str,
        body: &Value,
        session: RequestSession,
    ) -> Result<(), SimError> {
        let header = |name: &str, value: String| HttpHeader {
            name: name.to_owned(),
            value,
        };
        let mut headers = vec![header("Content-Type", "application/json".to_owned())];
        let token = match session {
            RequestSession::Own => Some(self.initial_session_token().to_owned()),
            RequestSession::Missing => None,
            RequestSession::Unknown => Some("0".repeat(64)),
        };
        if let Some(token) = token {
            headers.push(header("Authorization", format!("Bearer {token}")));
        }
        let has_body = method != HttpMethod::Get;
        let body = if has_body {
            body.to_string()
        } else {
            String::new()
        };
        let request = HttpRequest {
            method,
            url: format!("{}{path}", self.api_origin),
            headers,
            body: body.into_bytes(),
        };
        self.network.http().send(&request)?;
        Ok(())
    }
}

impl AppWorld {
    /// Registers a user with `api` from the first device, and restores their
    /// identity on the others. The clock starts at `start_ms`, which for a real
    /// API has to be the present. No device syncs before [`Self::start_all`].
    ///
    /// Devices of such a world have no socket, so nothing arrives that they did
    /// not ask for, and both APIs give the same interleaving.
    ///
    /// # Errors
    /// Returns [`SimError`] if a database, the registration or a sign-in fails.
    pub fn register(
        seed: u64,
        device_names: &[&str],
        start_ms: u64,
        api: &AppApi,
    ) -> Result<Self, SimError> {
        let mut rng = SimRng::new(seed);
        let directory = TempSimDir::new("registered", seed)?;
        let clock = SimClock::new_root(start_ms);
        let server = Arc::new(Mutex::new(SimServer::default()));
        let root_folder = random_uuid_v4(&mut rng)?;
        let user = AppUser {
            user_id: random_uuid_v4(&mut rng)?,
            organization_id: derive_registration_organization_id(&root_folder),
            root_keys: root_keys(&mut rng)?,
        };
        let mut devices = Vec::with_capacity(device_names.len());
        for (index, name) in device_names.iter().enumerate() {
            let database = directory.path().join(format!("{name}.db"));
            let mut device = AppDevice::blank(name, &user, &server, &clock, rng.fork(), database)?;
            api.connect(&mut device)?;
            if index == 0 {
                device.register(&root_folder)?;
            } else {
                device.restore_identity()?;
            }
            devices.push(device);
        }
        let first = devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("a world needs a device".to_owned()))?;
        let (author, reader) = seeding_identity(first, &user)?;
        Ok(Self {
            server,
            clock,
            devices,
            folders: Vec::new(),
            root_folder,
            user,
            author,
            reader,
            rng,
            directory,
        })
    }
}

impl AppDevice {
    /// Creates the user with this as their first device, and signs in.
    fn register(&mut self, root_folder: &str) -> Result<(), SimError> {
        let now_iso = self.clock.now_iso();
        // The app's setup creates more folders later, each with a request.
        let trash = ProvisionedSystemContainerSpec {
            slot_namespace: "tearleads.trash".to_owned(),
            name: "Trash".to_owned(),
            icon: None,
        };
        let input = RegisterUserInput {
            root_keys: &self.user.root_keys,
            accepted_legal_terms_version: LEGAL_TERMS_VERSION,
            user_id: Some(&self.user.user_id),
            root_container_id: Some(root_folder),
            device_label: Some(&self.name),
            device_descriptor: None,
            organization_profile_name: None,
            roster_profile_nickname: None,
            system_containers: std::slice::from_ref(&trash),
            now_iso: &now_iso,
        };
        let mut client = SyncHttpClient::new(&self.api_origin, self.network.http(), &self.clock)?;
        let app = self.app.as_mut().ok_or_else(closed)?;
        let database = app.engine.host.database()?;
        let outcome = register_user(
            database,
            &mut client,
            &PureRustBulkCrypto,
            &mut self.rng,
            &input,
        )?;
        let RegisterUserOutcome::Registered(identity) = outcome else {
            return Err(SimError::Internal(format!("not registered: {outcome:?}")));
        };
        let signed_in = authenticate_with_signing_key(
            &mut client,
            &mut self.rng,
            &self.user.root_keys.signing_public_key,
            &self.user.root_keys.signing_secret_key,
            &AuthenticateOptions {
                user_id: Some(&self.user.user_id),
                challenge_hex: Some(&identity.login_challenge),
                ..AuthenticateOptions::default()
            },
        )?;
        self.keep_session(signed_in.session);
        Ok(())
    }

    /// Restores the user's identity from the root keys: signs in with them,
    /// enrolls this device, and signs in again as the device.
    fn restore_identity(&mut self) -> Result<(), SimError> {
        let now_iso = self.clock.now_iso();
        let mut client = SyncHttpClient::new(&self.api_origin, self.network.http(), &self.clock)?;
        let app = self.app.as_mut().ok_or_else(closed)?;
        let database = app.engine.host.database()?;
        let user_id = self.user.user_id.clone();
        let options = AuthenticateOptions {
            user_id: Some(&user_id),
            ..AuthenticateOptions::default()
        };
        authenticate_with_signing_key(
            &mut client,
            &mut self.rng,
            &self.user.root_keys.signing_public_key,
            &self.user.root_keys.signing_secret_key,
            &options,
        )?;
        enroll_user_device(
            database,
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
        let keys = decode_enrollment_keys(&self.enrollment()?)?;
        let mut client = SyncHttpClient::new(&self.api_origin, self.network.http(), &self.clock)?;
        let signed_in = authenticate_with_signing_key(
            &mut client,
            &mut self.rng,
            &keys.signing_public_key,
            &keys.signing_secret_key,
            &options,
        )?;
        self.keep_session(signed_in.session);
        Ok(())
    }

    fn keep_session(&mut self, session: SessionContext) {
        self.session.token = session.token;
        self.session.issued_at_ms = self.clock.now_ms();
    }
}
