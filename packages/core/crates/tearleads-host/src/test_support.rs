//! What several tests of this crate set up alike.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tearleads_client::repos::containers::ContainerRecord;

use crate::store_lock::StoreLockOptions;

/// A new folder that is removed together with everything in it.
pub(crate) struct TestDir(PathBuf);

impl TestDir {
    pub(crate) fn new(label: &str) -> Result<Self, std::io::Error> {
        let mut random = [0_u8; 8];
        let _ = getrandom::fill(&mut random);
        let path = std::env::temp_dir().join(format!(
            "tearleads-host-{label}-{}",
            tearleads_engine::sync::hex_lower(&random)
        ));
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Gives up on a store that is in use after a short wait.
pub(crate) fn short_lock_options() -> StoreLockOptions {
    StoreLockOptions {
        wait: Duration::from_millis(80),
        stale_after: Duration::from_secs(30),
        heartbeat: Duration::from_secs(5),
        hostname: Some("test-host".to_owned()),
    }
}

/// A folder of `org-1`. Without a parent it is a root folder.
pub(crate) fn container_record(
    id: &str,
    parent_id: Option<&str>,
    name: &str,
    access: &str,
) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent_id.map(str::to_owned),
        metadata_document_id: None,
        system_slot: None,
        display_name: Some(name.to_owned()),
        icon: None,
        effective_access_level: access.to_owned(),
        root_lane_member: parent_id.is_none(),
        local_created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        local_updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        server_created_at: None,
        server_updated_at: None,
    }
}
