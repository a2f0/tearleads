//! What a user asks of sync: Sync now, and Explorer's Refresh.

use tearleads_proto::engine::v1 as pb;

use crate::app_device::AppDevice;
use crate::app_rpc::rpc;
use crate::app_world::AppWorld;
use crate::error::SimError;

impl AppDevice {
    /// Asks for a full discovery, as the app's Sync now button does.
    ///
    /// # Errors
    /// Returns [`SimError`] if the engine refuses.
    pub fn sync_now(&mut self) -> Result<(), SimError> {
        self.crawl(None)
    }

    /// Asks for the documents of one folder, or for everything.
    fn crawl(&mut self, container_id: Option<String>) -> Result<(), SimError> {
        self.sync_call(
            rpc!(Sync, SyncRequestCrawl),
            &pb::SyncRequestCrawlRequest {
                reset_backoff: container_id.is_none(),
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

    /// Whether [`Self::refresh_tree`] still waits for a listing.
    fn is_refreshing_tree(&mut self) -> Result<bool, SimError> {
        let queues = self.slice(pb::SyncQueuesSliceParams::default())?.state;
        Ok(queues
            .sync_status
            .is_some_and(|status| status.root_refresh_in_progress))
    }

    /// Lists the documents of every folder the device has, which is how
    /// Explorer's Refresh ends.
    fn refresh_documents(&mut self) -> Result<(), SimError> {
        let listed: pb::ListContainersResponse = self.call(
            rpc!(Container, ListContainers),
            &pb::ListContainersRequest::default(),
        )?;
        for folder in listed.containers {
            if folder.metadata_document_id.is_some() {
                self.crawl(Some(folder.id))?;
            }
        }
        Ok(())
    }
}

impl AppWorld {
    /// Refreshes Explorer on `device` and lets the world settle, with the
    /// commands of `catchUpNow` in the app's `engineDeviceFirst.ts`. Like the
    /// app, it asks for documents as soon as the folders are listed.
    ///
    /// # Errors
    /// Returns [`SimError`] if a device fails or the world never goes quiet.
    pub fn refresh(&mut self, device: &str) -> Result<(), SimError> {
        self.device(device)?.refresh_tree()?;
        while self.device(device)?.is_refreshing_tree()? && self.deliver_round()? {}
        self.device(device)?.refresh_documents()?;
        self.settle()
    }
}
