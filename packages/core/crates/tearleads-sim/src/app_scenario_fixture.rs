//! A laptop and a phone of one user, with the reads and the request names that
//! the app scenarios share.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_proto::engine::v1 as pb;

use crate::app_device::AppDevice;
use crate::app_world::AppWorld;
use crate::error::SimError;
use crate::request_log::{RequestBudget, SimRequestOutcome};

pub(crate) const LAPTOP: &str = "laptop";
pub(crate) const PHONE: &str = "phone";

pub(crate) const WS_TICKET: &str = "POST /auth/ws-ticket";
pub(crate) const MEMBERSHIPS: &str = "GET /organization-memberships";
pub(crate) const DEVICE_CHAIN: &str = "GET /auth/device-states/:userId";
pub(crate) const FOLDER_LISTING: &str = "POST /containers/parent-lanes/query";
pub(crate) const DOCUMENT_LISTING: &str = "POST /containers/documents/query";
pub(crate) const FOLDER_PROJECTION: &str = "POST /containers/writer-projections/query";
pub(crate) const DOCUMENT_PROJECTION: &str = "POST /documents/writer-projections/query";
pub(crate) const DOCUMENT_SYNC: &str = "POST /documents/:documentId/sync";
pub(crate) const FILE_LISTING: &str = "GET /documents/:documentId/attachments";

/// The file that [`Fixture::before_recovery`] attaches to its note.
pub(crate) const RECEIPT: (&str, &[u8]) = ("receipt.png", b"one carton of milk");

/// What a restart costs when nothing changed. A restarted app holds no
/// membership list, so it reads it once; a reconnecting one names its revision.
pub(crate) fn settled_restart() -> RequestBudget {
    RequestBudget::none()
        .exactly(WS_TICKET, 1)
        .exactly(MEMBERSHIPS, 1)
        .exactly(FOLDER_LISTING, 1)
}

/// What a reconnect costs when nothing changed.
pub(crate) fn settled_reconnect() -> RequestBudget {
    RequestBudget::none()
        .exactly(WS_TICKET, 1)
        .exactly(FOLDER_LISTING, 1)
}

/// What `sent` costs with the read of one note or folder, resolved by
/// `projection`.
pub(crate) fn and_reads_one(sent: RequestBudget, projection: &str) -> RequestBudget {
    sent.exactly(projection, 1).exactly(DOCUMENT_SYNC, 1)
}

/// What `connect` costs when it finds one changed note or folder, resolved by
/// `projection`.
pub(crate) fn and_finds_one(connect: RequestBudget, projection: &str) -> RequestBudget {
    and_reads_one(connect, projection).exactly(DOCUMENT_LISTING, 1)
}

/// A laptop and a phone that have synced one folder with two notes.
pub(crate) struct Fixture {
    pub(crate) world: AppWorld,
    pub(crate) folder: String,
    pub(crate) note: String,
    pub(crate) other_note: String,
}

impl Fixture {
    pub(crate) fn settled(seed: u64) -> Result<Self, SimError> {
        Self::with_devices(seed, &[LAPTOP, PHONE])
    }

    /// The same folder on a laptop alone, with [`RECEIPT`] attached to its first
    /// note. The user has not restored their identity on the phone yet.
    pub(crate) fn before_recovery(seed: u64) -> Result<Self, SimError> {
        let mut app = Self::with_devices(seed, &[LAPTOP])?;
        let note = app.note.clone();
        app.device(LAPTOP)
            .attach_file(&note, RECEIPT.0, RECEIPT.1)?;
        app.world.settle()?;
        Ok(app)
    }

    fn with_devices(seed: u64, devices: &[&str]) -> Result<Self, SimError> {
        let mut world = AppWorld::new(seed, devices)?;
        let folder = world.add_folder("Plans")?;
        let note = world.add_note(&folder, "Groceries\nmilk")?;
        let other_note = world.add_note(&folder, "Books\nDune")?;
        world.start_all()?;
        Ok(Self {
            world,
            folder,
            note,
            other_note,
        })
    }

    pub(crate) fn device(&mut self, name: &str) -> &mut AppDevice {
        self.world.device(name).unwrap()
    }

    /// Runs `action`, settles the world, and checks what each device sent.
    pub(crate) fn expect_requests(
        &mut self,
        label: &str,
        budgets: &[(&str, RequestBudget)],
        action: impl FnOnce(&mut Self) -> Result<(), SimError>,
    ) -> Result<(), SimError> {
        let mark = self.world.mark_requests()?;
        action(self)?;
        self.world.settle()?;
        for (device, budget) in budgets {
            let label = format!("{label}, {device}");
            self.world.check_requests(device, mark, &label, budget)?;
        }
        Ok(())
    }

    /// Like [`Self::expect_requests`] for the phone, when it has nothing to
    /// upload: the server accepts every request, and no sync carries an update.
    pub(crate) fn expect_phone_reads(
        &mut self,
        label: &str,
        budget: RequestBudget,
        action: impl FnOnce(&mut Self) -> Result<(), SimError>,
    ) -> Result<(), SimError> {
        let mark = self.world.mark_requests()?;
        self.expect_requests(label, &[(PHONE, budget)], action)?;
        for request in self.world.server()?.requests.since(mark, PHONE) {
            let path = &request.path;
            assert_eq!(
                request.outcome,
                SimRequestOutcome::Answered(200),
                "{label}: {path}"
            );
            if request.route == DOCUMENT_SYNC {
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                assert_eq!(body["outgoingUpdates"], json!([]), "{label}: {path}");
            }
        }
        Ok(())
    }

    /// Runs `action`, settles the world, and checks that the phone sent nothing.
    pub(crate) fn expect_silent_phone(
        &mut self,
        label: &str,
        action: impl FnOnce(&mut Self) -> Result<(), SimError>,
    ) -> Result<(), SimError> {
        self.expect_requests(label, &[(PHONE, RequestBudget::none())], action)
    }

    /// Presses Explorer's Refresh on the phone, and checks what that sent. It
    /// asks nothing of the laptop.
    pub(crate) fn expect_phone_refresh(
        &mut self,
        label: &str,
        budget: RequestBudget,
    ) -> Result<(), SimError> {
        let budgets = [(PHONE, budget), (LAPTOP, RequestBudget::none())];
        self.expect_requests(label, &budgets, |app| app.world.refresh(PHONE))
    }

    /// Closes the phone, runs `while_closed`, then opens the phone's database
    /// again, starts sync, and checks what that read.
    pub(crate) fn expect_phone_restart(
        &mut self,
        label: &str,
        budget: RequestBudget,
        while_closed: impl FnOnce(&mut Self) -> Result<(), SimError>,
    ) -> Result<(), SimError> {
        self.device(PHONE).close();
        while_closed(self)?;
        self.world.settle()?;
        self.expect_phone_reads(label, budget, |app| {
            app.device(PHONE).open()?;
            app.device(PHONE).start_sync()
        })
    }

    /// Titles of the notes the Explorer shows in the folder, sorted.
    pub(crate) fn titles(&mut self, device: &str) -> Vec<String> {
        let folder = self.folder.clone();
        let mut titles: Vec<String> = explorer(self.device(device), &folder)
            .documents
            .iter()
            .map(|document| document.title.clone())
            .collect();
        titles.sort();
        titles
    }

    pub(crate) fn folder_names(&mut self, device: &str) -> Vec<String> {
        let folder = self.folder.clone();
        let mut names: Vec<String> = explorer(self.device(device), &folder)
            .containers
            .iter()
            .map(|container| container.display_name.clone().unwrap_or_default())
            .collect();
        names.sort();
        names
    }

    /// Revision of the Explorer slice, which moves when its views must redraw.
    pub(crate) fn explorer_revision(&mut self, device: &str) -> u64 {
        let params = pb::ExplorerSliceParams::default();
        self.device(device).slice(params).unwrap().revision
    }

    pub(crate) fn text(&mut self, device: &str, local_id: &str) -> String {
        let params = pb::DocumentSessionSliceParams {
            local_id: Some(local_id.to_owned()),
        };
        let state = self.device(device).slice(params).unwrap().state;
        state.document.expect("an open document").text.clone()
    }

    /// Updates of `local_id` that wait for upload, as document history lists them.
    pub(crate) fn queued_updates(&mut self, device: &str, local_id: &str) -> usize {
        let params = pb::DocumentHistorySliceParams {
            local_id: Some(local_id.to_owned()),
            include_payloads: false,
            limit: None,
        };
        let history = self.device(device).slice(params).unwrap().state;
        history
            .updates
            .iter()
            .filter(|update| update.status == "queued_local")
            .count()
    }

    pub(crate) fn expect_healthy(&mut self, device: &str) {
        let queues = self
            .device(device)
            .slice(pb::SyncQueuesSliceParams::default())
            .unwrap()
            .state;
        let status = queues.sync_status.expect("sync runs");
        assert!(
            status.last_lane_errors.is_empty(),
            "{device}: {:?}",
            status.last_lane_errors
        );
        assert_eq!(status.realtime_state(), pb::RealtimeState::Acknowledged);
        assert!(queues.intents.is_empty() && queues.notices.is_empty());
        assert_eq!(queues.pending_download_count, 0);
    }
}

/// What a refresh costs when nothing changed.
pub(crate) fn settled_refresh() -> RequestBudget {
    RequestBudget::none()
        .exactly(FOLDER_LISTING, 1)
        .exactly(DOCUMENT_LISTING, 2)
}

/// What a refresh costs when it finds one new or changed note, and reads only
/// that one.
pub(crate) fn refresh_that_finds_one_note() -> RequestBudget {
    and_reads_one(settled_refresh(), DOCUMENT_PROJECTION)
}

fn explorer(device: &mut AppDevice, folder: &str) -> pb::ExplorerSliceState {
    let params = pb::ExplorerSliceParams {
        organization_id: None,
        container_id: Some(folder.to_owned()),
        search_query: None,
        limit: None,
    };
    device.slice(params).unwrap().state
}
