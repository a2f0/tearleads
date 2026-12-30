//! State of one parent lane while a host reads its pages.

use crate::sync::containers::ContainerLanePageStep;
use crate::sync::containers_wire::{ContainerParentIdItemWire, SyncWatermarkWire};
use crate::sync::crawl::containers_membership::ParentLaneMode;
use crate::sync::crawl::containers_types::ParentLaneCrawlOutcome;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_core::canonical::StringSet;

/// How often one crawl asks for a page again because a folder in it was removed
/// while the page was on its way.
const MAX_REPEATS: u8 = 3;

/// What a crawl does with a page that names a folder which was removed after the
/// page was asked for. A server can report a removal with every answer, so the
/// crawl goes on after a few repeats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum LatePages {
    /// Asks for it again, as it did this many times before.
    AskAgain(u8),
    /// Takes it without its removed folders.
    LeaveOut,
    /// It left some out, or the lane's stored position was cleared meanwhile. That
    /// position stays as it is, so the next crawl reads again what is missing.
    LeftOut,
}

impl LatePages {
    const fn after_repeat(self) -> Self {
        match self {
            Self::AskAgain(repeats) if repeats.saturating_add(1) < MAX_REPEATS => {
                Self::AskAgain(repeats.saturating_add(1))
            }
            Self::AskAgain(_) | Self::LeaveOut => Self::LeaveOut,
            Self::LeftOut => Self::LeftOut,
        }
    }
}

/// Input state for one container parent lane in [`crate::sync::containers::step_container_parent_lanes_batch`].
#[derive(Debug, Clone)]
pub struct ParentLaneBatchEntry {
    /// Parent container ID (`None` for root lane).
    pub parent_id: Option<String>,
    /// Stable wire `laneId` (`"root"`, `"root:membership"`, or `"parent:<id>"`).
    pub lane_id: String,
    /// Current persisted watermark, if any.
    pub watermark: Option<SyncWatermarkWire>,
    /// Active revalidation revision recorded for discovered children.
    pub revalidation_revision: String,
    /// Closed execution mode (`Delta`, `MembershipIds`, or `MembershipFull`).
    pub mode: ParentLaneMode,
    /// Organizations currently paused locally (excluded from access propagation).
    pub paused_org_ids: StringSet,
    /// Live root IDs already observed by a paired membership sweep across earlier
    /// rounds (preserved when an ancestor tombstone lands on a later `"root"` page).
    pub preserved_root_ids: StringSet,
    /// Compact root items observed on the most recent applied root-lane page.
    pub last_page_root_items: Vec<ContainerParentIdItemWire>,
    /// Container IDs tombstoned on the most recent applied parent-lane page.
    pub last_page_tombstoned_ids: Vec<String>,
    /// Number of recorded removals when the page on its way was asked for. A host
    /// that waits for the answer keeps it, so a folder removed meanwhile is noticed.
    pub removals_at_request: Option<i64>,
    /// What to do with a page that a removal overtook.
    pub(in crate::sync) late_pages: LatePages,
    /// Accumulated crawl outcome across pages.
    pub outcome: ParentLaneCrawlOutcome,
}

impl ParentLaneBatchEntry {
    /// Creates a standard full-page parent-lane batch entry.
    #[must_use]
    pub fn new(
        parent_id: Option<String>,
        lane_id: String,
        watermark: Option<SyncWatermarkWire>,
        revalidation_revision: String,
        paused_org_ids: StringSet,
    ) -> Self {
        Self {
            parent_id,
            lane_id,
            watermark,
            revalidation_revision,
            mode: ParentLaneMode::Delta,
            paused_org_ids,
            preserved_root_ids: StringSet::new(),
            last_page_root_items: Vec::new(),
            last_page_tombstoned_ids: Vec::new(),
            removals_at_request: None,
            late_pages: LatePages::AskAgain(0),
            outcome: ParentLaneCrawlOutcome::default(),
        }
    }

    /// Keeps the lane's stored position cleared if that was done while the page was on
    /// its way: someone wants a full listing, and this page only has what is new.
    pub(in crate::sync) fn respect_cleared_position<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        lane: &ContainerSyncLane,
    ) -> Result<(), RepoError> {
        if self.watermark.is_some()
            && !self.mode.skips_watermark_write()
            && get_container_sync_watermark(storage, lane)?.is_none()
        {
            self.late_pages = LatePages::LeftOut;
        }
        Ok(())
    }

    /// Has the page asked for once more.
    pub(in crate::sync) fn ask_again(&mut self) -> ContainerLanePageStep {
        self.late_pages = self.late_pages.after_repeat();
        ContainerLanePageStep {
            applied: true,
            has_more: true,
            next_watermark: self.watermark.clone(),
        }
    }
}

#[cfg(test)]
#[path = "containers_overtaken_tests.rs"]
mod tests;
