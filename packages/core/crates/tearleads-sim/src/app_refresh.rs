//! What a user asks of sync: Sync now, and Explorer's Refresh.

use tearleads_proto::engine::v1 as pb;

use crate::app_device::AppDevice;
use crate::app_rpc::rpc;
use crate::app_world::AppWorld;
use crate::error::SimError;

/// How long the app waits for the folders, then for the names of new ones.
const LISTING_WAIT_MS: u64 = 30_000;
const NAMES_WAIT_MS: u64 = 2_500;

impl AppDevice {
    /// Asks for a full discovery, as the app's Sync now button does.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses.
    pub fn sync_now(&mut self) -> Result<(), SimError> {
        self.crawl(None, true)
    }

    /// Asks for the documents of one folder, or for everything.
    fn crawl(&mut self, container_id: Option<String>, reset_backoff: bool) -> Result<(), SimError> {
        self.sync_call(
            rpc!(Sync, SyncRequestCrawl),
            &pb::SyncRequestCrawlRequest {
                reset_backoff,
                container_id,
                ..Default::default()
            },
        )?;
        self.step()
    }

    /// Lists the root folder and its subfolders again without waiting for a
    /// hint, which is how Explorer's Refresh begins.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses.
    pub fn refresh_tree(&mut self) -> Result<(), SimError> {
        self.sync_call(
            rpc!(Sync, SyncRefreshRootLane),
            &pb::SyncRefreshRootLaneRequest {
                confirm_root_child_listing: true,
                ..Default::default()
            },
        )
        .map(|_| ())
    }

    fn sync_status(&mut self) -> Result<pb::SyncStatus, SimError> {
        let queues = self.slice(pb::SyncQueuesSliceParams::default())?.state;
        Ok(queues.sync_status.unwrap_or_default())
    }

    /// The folders that have a server document, which holds their name. The app
    /// leaves out the one that holds the organization's own documents.
    fn synced_folders(&mut self) -> Result<Vec<pb::ContainerSummary>, SimError> {
        let mut listed: pb::ListContainersResponse = self.call(
            rpc!(Container, ListContainers),
            &pb::ListContainersRequest::default(),
        )?;
        listed.containers.retain(|folder| {
            folder.metadata_document_id.is_some()
                && folder.system_slot.as_deref() != Some("sys_v1_organization_metadata")
        });
        Ok(listed.containers)
    }

    /// Whether [`Self::refresh_tree`] still waits for a listing.
    fn is_refreshing_tree(&mut self) -> Result<bool, SimError> {
        Ok(self.sync_status()?.root_refresh_in_progress)
    }

    /// Whether a listed folder still waits for its name.
    fn is_naming_folders(&mut self) -> Result<bool, SimError> {
        let folders = self.synced_folders()?;
        Ok(folders.iter().any(|folder| folder.display_name.is_none()))
    }
}

impl AppWorld {
    /// Refreshes Explorer on `device` and lets the world settle. It sends the
    /// commands of `catchUpNow` in the app's `engineDeviceFirst.ts`, each when
    /// the app does: it lists the folders, asks for a full discovery only if
    /// that failed, waits for the names of new folders, and then asks for the
    /// documents of every folder.
    ///
    /// # Errors
    /// Returns [`SimError`] if a device fails or the world never goes quiet.
    pub fn refresh(&mut self, device: &str) -> Result<(), SimError> {
        let confirmed = |status: &pb::SyncStatus| status.root_listing_confirmed_generation;
        let before = confirmed(&self.device(device)?.sync_status()?);
        self.device(device)?.refresh_tree()?;
        self.wait_until(LISTING_WAIT_MS, |world| {
            Ok(!world.device(device)?.is_refreshing_tree()?)
        })?;
        if confirmed(&self.device(device)?.sync_status()?) <= before {
            self.device(device)?.crawl(None, false)?;
        }
        self.wait_until(NAMES_WAIT_MS, |world| {
            Ok(!world.device(device)?.is_naming_folders()?)
        })?;
        for folder in self.device(device)?.synced_folders()? {
            self.device(device)?.crawl(Some(folder.id), false)?;
        }
        self.settle()
    }
}
