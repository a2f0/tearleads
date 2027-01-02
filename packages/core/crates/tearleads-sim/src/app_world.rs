//! Devices of one user running the app against one simulated server.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::Value;
use tearleads_client::ports::RngPort;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::device_enrollment::{
    RootKeyMaterial, decode_enrollment_keys, decode_key_epoch_secrets,
};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::mutations::{ContainerMutationAuthor, UserEncryptionTarget};
use tearleads_engine::sync::{SyncError, hex_lower};
use zeroize::Zeroizing;

use crate::app_device::{AppDevice, AppUser, lock_server};
use crate::app_seed::{SeededContainer, Seeder};
use crate::app_seed_document::{SeedContent, SeededDocument};
use crate::error::SimError;
use crate::invariants::assert_clean_audit;
use crate::request_log::{RequestBudget, RequestMark};
use crate::rng::{SimClock, SimRng, TempSimDir};
use crate::server_types::{
    SimCommittedDocUpdate, SimServer, SimServerContainer, SimServerDocument,
};

/// Timers due within this much simulated time fire while a world settles, so
/// debounces and first retries run but long backoffs do not.
const SETTLE_HORIZON_MS: u64 = 2_000;
/// Deliveries after which a world that does not go quiet is reported.
const MAX_DELIVERIES: usize = 10_000;

/// Devices of one user, the server they sync with, and the folders it holds.
pub struct AppWorld {
    pub(crate) server: Arc<Mutex<SimServer>>,
    /// Only deliveries and timed waits move it.
    pub(crate) clock: SimClock,
    pub(crate) devices: Vec<AppDevice>,
    pub(crate) folders: Vec<SeededContainer>,
    pub(crate) root_folder: String,
    pub(crate) user: AppUser,
    pub(crate) author: ContainerMutationAuthor,
    pub(crate) reader: UserEncryptionTarget,
    pub(crate) rng: SimRng,
    /// Dropped last, because it deletes the devices' databases.
    pub(crate) directory: TempSimDir,
}

tearleads_core::debug_fields! { AppWorld { devices, .. } }

impl AppWorld {
    /// Creates a user with one enrolled device per name and a personal root
    /// folder. No device syncs before [`Self::start_all`].
    ///
    /// # Errors
    /// Returns [`SimError`] if a database, an enrollment or a signature fails.
    pub fn new(seed: u64, device_names: &[&str]) -> Result<Self, SimError> {
        Self::new_inner(seed, device_names, None)
    }

    pub(crate) fn new_inner(
        seed: u64,
        device_names: &[&str],
        transparency: Option<crate::transparency::SimTransparencyConfig>,
    ) -> Result<Self, SimError> {
        let mut rng = SimRng::new(seed);
        let directory = TempSimDir::new("app", seed)?;
        let clock = SimClock::new_root(1_775_000_000_000);
        let server = Arc::new(Mutex::new(SimServer::default()));
        if let Some(config) = transparency {
            let _ = lock_server(&server)?.enable_transparency_with_config(seed, config)?;
        }
        let user = AppUser {
            user_id: random_uuid_v4(&mut rng)?,
            organization_id: random_uuid_v4(&mut rng)?,
            root_keys: root_keys(&mut rng)?,
        };
        lock_server(&server)?.register_account(
            &user.user_id,
            &user.organization_id,
            &user.root_keys.signing_public_key,
            Some(&user.root_keys.signing_secret_key),
            &user.root_keys.recovery_public_key,
        )?;
        let install = |(index, name): (usize, &&str)| {
            let database = directory.path().join(format!("{name}.db"));
            AppDevice::install(
                name,
                &user,
                &server,
                &clock,
                rng.fork(),
                database,
                index == 0,
            )
        };
        let mut devices = device_names
            .iter()
            .enumerate()
            .map(install)
            .collect::<Result<Vec<_>, _>>()?;
        let first = devices
            .first_mut()
            .ok_or_else(|| SimError::Internal("a world needs a device".to_owned()))?;
        let (author, reader) = seeding_identity(first, &user)?;
        let mut world = Self {
            server,
            clock,
            devices,
            folders: Vec::new(),
            root_folder: String::new(),
            user,
            author,
            reader,
            rng,
            directory,
        };
        world.root_folder = world.publish_folder(None, "Home")?;
        Ok(world)
    }

    /// Installs the app on one more device and restores the user's identity
    /// there from the root keys, which is what a recovery key holds. Like any
    /// device it syncs only after [`AppDevice::start_sync`].
    ///
    /// # Errors
    /// Returns [`SimError`] if there is a device of that name, or if the database
    /// or the enrollment fails. Its database then stays, so a second try needs
    /// another name.
    pub fn recover_device(&mut self, name: &str) -> Result<(), SimError> {
        if self.device(name).is_ok() {
            return Err(SimError::Internal(format!("{name} exists already")));
        }
        self.devices.push(AppDevice::install(
            name,
            &self.user,
            &self.server,
            &self.clock,
            self.rng.fork(),
            self.directory.path().join(format!("{name}.db")),
            false,
        )?);
        Ok(())
    }

    /// Publishes a folder in the root folder and returns its ID.
    ///
    /// # Errors
    /// Returns [`SimError`] if signing fails.
    pub fn add_folder(&mut self, name: &str) -> Result<String, SimError> {
        self.publish_folder(Some(0), name)
    }

    /// Publishes a note in `folder_id` and returns its document ID.
    ///
    /// # Errors
    /// Returns [`SimError`] if the folder is unknown or signing fails.
    pub fn add_note(&mut self, folder_id: &str, text: &str) -> Result<String, SimError> {
        self.add_document(folder_id, "note", text)
    }

    /// Publishes a document of any kind, such as `contact` or `calendar`, and
    /// returns its ID. Devices fill in its fields and rows.
    ///
    /// # Errors
    /// Returns [`SimError`] if the folder is unknown or signing fails.
    pub fn add_document(
        &mut self,
        folder_id: &str,
        kind: &str,
        text: &str,
    ) -> Result<String, SimError> {
        let folder = self.folder(folder_id)?;
        let id = random_uuid_v4(&mut self.rng)?;
        let now_iso = self.clock.now_iso();
        let note =
            self.seeder(&now_iso)
                .document(&id, &folder, &SeedContent::Document { kind, text })?;
        self.publish_document(note, &folder, &now_iso)?;
        Ok(id)
    }

    fn folder(&self, folder_id: &str) -> Result<SeededContainer, SimError> {
        self.folders
            .iter()
            .find(|folder| folder.id == folder_id)
            .cloned()
            .ok_or_else(|| SimError::Internal(format!("no folder {folder_id}")))
    }

    fn seeder<'a>(&'a mut self, now_iso: &'a str) -> Seeder<'a> {
        Seeder {
            rng: &mut self.rng,
            author: &self.author,
            reader: &self.reader,
            now_iso,
        }
    }

    fn publish_folder(&mut self, parent: Option<usize>, name: &str) -> Result<String, SimError> {
        let parent = parent.and_then(|index| self.folders.get(index)).cloned();
        let now_iso = self.clock.now_iso();
        let mut seeder = self.seeder(&now_iso);
        let folder = seeder.container(parent.as_ref())?;
        let metadata = seeder.document(
            &folder.metadata_document_id,
            &folder,
            &SeedContent::FolderName(name),
        )?;
        {
            let mut server = self.server()?;
            server.containers.insert(
                folder.id.clone(),
                SimServerContainer {
                    id: folder.id.clone(),
                    organization_id: folder.signed.organization_id.clone(),
                    parent_id: folder.parent_id.clone(),
                    system_slot: None,
                    manifest_hash: folder.manifest_hash.clone(),
                    key_epoch_id: folder.key_epoch_id.clone(),
                    revoked: false,
                    restoration_id: None,
                    metadata_document_id: folder.metadata_document_id.clone(),
                    updated_at: now_iso.clone(),
                    discovery_order: 0,
                },
            );
            server
                .projections
                .containers
                .insert(folder.id.clone(), folder.signed.clone());
            server.grant_container_admin(&folder.id, &self.user.user_id);
        }
        self.publish_document(metadata, &folder, &now_iso)?;
        let id = folder.id.clone();
        self.folders.push(folder);
        Ok(id)
    }

    fn publish_document(
        &self,
        document: SeededDocument,
        folder: &SeededContainer,
        now_iso: &str,
    ) -> Result<(), SimError> {
        let mut server = self.server()?;
        let update_id = document
            .first_update
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let lsn = server.alloc_seq();
        server.documents.insert(
            document.id.clone(),
            SimServerDocument {
                id: document.id.clone(),
                organization_id: document.signed.organization_id.clone(),
                linked_container_ids: vec![folder.id.clone()],
                manifest_hash: document.manifest_hash,
                target_hash: document.target_hash,
                content_key_epoch: 1,
                historical_content_key_bundles: Vec::new(),
                access_epoch: 1,
                update_ids: BTreeSet::from([update_id.clone()]),
                updates: vec![SimCommittedDocUpdate {
                    lsn,
                    update_id,
                    wire_json: document.first_update,
                    writer_user_id: self.author.signer_user_id.clone(),
                    writer_device_id: self.author.signer_device_id.clone(),
                }],
                latest_version_vector: document.first_version_vector,
                purge_proof: None,
                updated_at: now_iso.to_owned(),
                discovery_order: 0,
            },
        );
        server
            .projections
            .documents
            .insert(document.id.clone(), document.signed);
        server.touch_document(&document.id, now_iso);
        Ok(())
    }

    /// Locks the server, to set a fault or to read what it holds.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if a test panicked while holding it.
    pub fn server(&self) -> Result<MutexGuard<'_, SimServer>, SimError> {
        lock_server(&self.server)
    }

    /// The device called `name`.
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if there is none.
    pub fn device(&mut self, name: &str) -> Result<&mut AppDevice, SimError> {
        self.devices
            .iter_mut()
            .find(|device| device.name() == name)
            .ok_or_else(|| SimError::Internal(format!("no device {name}")))
    }

    /// Starts sync on every device and lets the world settle.
    ///
    /// # Errors
    /// Returns [`SimError`] if a device fails or the world never goes quiet.
    pub fn start_all(&mut self) -> Result<(), SimError> {
        for device in &mut self.devices {
            device.start_sync()?;
        }
        self.settle()
    }

    /// Delivers everything on its way, device by device in turn, until nothing
    /// is left and no timer is due soon. Each delivery takes one simulated
    /// millisecond, so the same seed always gives the same interleaving.
    ///
    /// # Errors
    /// Returns [`SimError`] if a device fails, the world never goes quiet, or an
    /// app sent something that no request may hold.
    pub fn settle(&mut self) -> Result<(), SimError> {
        let deadline = self.clock.cluster_ms().saturating_add(SETTLE_HORIZON_MS);
        self.deliver_until(deadline, |_| Ok(false))?;
        assert_clean_audit(&*self.server()?)
    }

    /// Delivers until `is_done`, and for `limit_ms` at most, as code that waits
    /// with a timeout does.
    pub(crate) fn wait_until(
        &mut self,
        limit_ms: u64,
        mut is_done: impl FnMut(&mut Self) -> Result<bool, SimError>,
    ) -> Result<(), SimError> {
        let deadline = self.clock.cluster_ms().saturating_add(limit_ms);
        let is_over = self.deliver_until(deadline, |world| {
            Ok(is_done(world)? || world.clock.cluster_ms() >= deadline)
        })?;
        if !is_over {
            self.clock
                .advance(deadline.saturating_sub(self.clock.cluster_ms()));
        }
        Ok(())
    }

    /// Delivers until `is_done`, or until nothing is on its way and no timer is
    /// due by `deadline`. Reports whether it is done.
    fn deliver_until(
        &mut self,
        deadline: u64,
        mut is_done: impl FnMut(&mut Self) -> Result<bool, SimError>,
    ) -> Result<bool, SimError> {
        for _ in 0..MAX_DELIVERIES {
            if is_done(self)? {
                return Ok(true);
            }
            if self.deliver_round()? {
                continue;
            }
            let due = self.devices.iter().filter_map(AppDevice::next_timer_due);
            let Some(due) = due.min().filter(|due| *due <= deadline) else {
                return Ok(false);
            };
            self.clock
                .advance(due.saturating_sub(self.clock.cluster_ms()));
        }
        Err(SimError::Internal(format!(
            "the world was not quiet after {MAX_DELIVERIES} rounds"
        )))
    }

    /// Delivers until `device` sends a request to `route`, and stops while its
    /// answer is on its way.
    ///
    /// # Errors
    /// Returns [`SimError`] if a device fails or goes quiet without sending it.
    pub fn deliver_until_sent(&mut self, device: &str, route: &str) -> Result<(), SimError> {
        let mark = self.mark_requests()?;
        let deadline = self.clock.cluster_ms().saturating_add(SETTLE_HORIZON_MS);
        let is_sent = self.deliver_until(deadline, |world| {
            let sent = world.server()?.requests.since(mark, device);
            Ok(sent.iter().any(|request| request.route == route))
        })?;
        if is_sent {
            return Ok(());
        }
        Err(SimError::Internal(format!("{device} never sent {route}")))
    }

    /// Delivers at most one thing to each device, and reports whether there was
    /// any.
    fn deliver_round(&mut self) -> Result<bool, SimError> {
        let mut delivered = false;
        for device in &mut self.devices {
            if device.deliver_next()? {
                delivered = true;
                self.clock.advance(1);
            }
        }
        Ok(delivered)
    }

    /// Marks the request log, for [`Self::check_requests`].
    ///
    /// # Errors
    /// Returns [`SimError::Internal`] if a test panicked while holding the server.
    pub fn mark_requests(&self) -> Result<RequestMark, SimError> {
        Ok(self.server()?.requests.mark())
    }

    /// Checks what `device` sent since `mark` against `budget`.
    ///
    /// # Errors
    /// Returns [`SimError::RequestBudget`] listing every overrun.
    pub fn check_requests(
        &self,
        device: &str,
        mark: RequestMark,
        label: &str,
        budget: &RequestBudget,
    ) -> Result<(), SimError> {
        budget.check(label, &self.server()?.requests.since(mark, device))
    }
}

pub(crate) fn root_keys(rng: &mut SimRng) -> Result<RootKeyMaterial, SimError> {
    let mut signing_seed = [0_u8; 32];
    let mut recovery_seed = [0_u8; 64];
    rng.fill_bytes(&mut signing_seed)?;
    rng.fill_bytes(&mut recovery_seed)?;
    let keygen = |err: &dyn std::fmt::Display| SimError::Internal(format!("root keys: {err}"));
    let (signing_public_key, signing_secret_key) =
        ml_dsa87_keygen(&signing_seed).map_err(|err| keygen(&err))?;
    let (recovery_public_key, recovery_secret_key) =
        ml_kem1024_keygen(&recovery_seed).map_err(|err| keygen(&err))?;
    Ok(RootKeyMaterial {
        signing_public_key,
        signing_secret_key: Zeroizing::new(signing_secret_key),
        recovery_public_key,
        recovery_secret_key: Zeroizing::new(recovery_secret_key),
    })
}

/// The enrolled device that signs the world's folders, and the user
/// encryption key they are wrapped for.
pub(crate) fn seeding_identity(
    device: &mut AppDevice,
    user: &AppUser,
) -> Result<(ContainerMutationAuthor, UserEncryptionTarget), SimError> {
    let enrollment = device.enrollment()?;
    let keys = decode_enrollment_keys(&enrollment)?;
    let signer_device_id = device_signer_name(&keys.device_id, &enrollment.chain_state_hash)
        .ok_or_else(|| SimError::Internal("malformed device enrollment".to_owned()))?;
    let secrets = decode_key_epoch_secrets(&enrollment.key_epoch_secrets)?;
    let secret = secrets
        .last()
        .ok_or_else(|| SyncError::Crypto("no user key epoch".to_owned()))?;
    let public_key = derive_user_encryption_key_pair(secret)?.public_key;
    Ok((
        ContainerMutationAuthor {
            organization_id: user.organization_id.clone(),
            signer_user_id: user.user_id.clone(),
            signer_device_id,
            signer_public_key: keys.signing_public_key.clone(),
            signer_secret_key: keys.signing_secret_key.clone(),
        },
        UserEncryptionTarget {
            user_id: user.user_id.clone(),
            user_device_state_hash: enrollment.chain_state_hash,
            user_key_epoch: u32::try_from(secrets.len()).unwrap_or(1),
            key_fingerprint: hex_lower(&tearleads_core::hash::sha256_bytes(&public_key)),
            public_key,
        },
    ))
}
