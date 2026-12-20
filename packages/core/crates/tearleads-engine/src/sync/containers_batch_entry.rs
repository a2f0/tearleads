//! State of one parent lane while a host reads its pages.

use std::collections::BTreeSet;

use super::containers::ContainerLanePageStep;
use super::containers_membership::ParentLaneMode;
use super::containers_types::ParentLaneCrawlOutcome;
use super::containers_wire::{ContainerParentIdItemWire, SyncWatermarkWire};

/// Pages that one crawl asks for again because a folder in them was removed while
/// they were on their way. A server can report a removal with every answer.
const MAX_OVERTAKEN_PAGES: u8 = 3;

/// Input state for one container parent lane in [`super::containers::step_container_parent_lanes_batch`].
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
    pub paused_org_ids: BTreeSet<String>,
    /// Live root IDs already observed by a paired membership sweep across earlier
    /// rounds (preserved when an ancestor tombstone lands on a later `"root"` page).
    pub preserved_root_ids: BTreeSet<String>,
    /// Compact root items observed on the most recent applied root-lane page.
    pub last_page_root_items: Vec<ContainerParentIdItemWire>,
    /// Container IDs tombstoned on the most recent applied parent-lane page.
    pub last_page_tombstoned_ids: Vec<String>,
    /// Number of recorded removals when the page on its way was asked for. A host
    /// that waits for the answer keeps it, so a folder removed meanwhile is noticed.
    pub removals_at_request: Option<i64>,
    /// Pages that were asked for again because a folder in them was removed.
    pub overtaken_pages: u8,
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
        paused_org_ids: BTreeSet<String>,
    ) -> Self {
        Self {
            parent_id,
            lane_id,
            watermark,
            revalidation_revision,
            mode: ParentLaneMode::Delta,
            paused_org_ids,
            preserved_root_ids: BTreeSet::new(),
            last_page_root_items: Vec::new(),
            last_page_tombstoned_ids: Vec::new(),
            removals_at_request: None,
            overtaken_pages: 0,
            outcome: ParentLaneCrawlOutcome::default(),
        }
    }

    /// What to compare the answer with. After its last repeat a page is taken as it
    /// is: it then asks for a read that comes after the removal, so the folder's
    /// signed state decides all the same.
    pub(super) fn take_known_removals(&mut self) -> Option<i64> {
        self.removals_at_request
            .take()
            .filter(|_| self.overtaken_pages < MAX_OVERTAKEN_PAGES)
    }

    /// Has the page asked for once more.
    pub(super) fn ask_again(&mut self) -> ContainerLanePageStep {
        self.overtaken_pages = self.overtaken_pages.saturating_add(1);
        ContainerLanePageStep {
            applied: true,
            has_more: true,
            next_watermark: self.watermark.clone(),
        }
    }
}
