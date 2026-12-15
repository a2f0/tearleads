//! Container hydration-fence state machine (`ContainerTombstoneRecovery.tla`)
//! used by [`super::containers_apply`] when applying parent-lane pages.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::containers::{
    TombstoneReason, clear_container_tombstone_if_generation, get_container,
    get_container_tombstone,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, delete_container_sync_watermark,
    get_container_sync_watermark, save_container_sync_watermark,
};

use super::containers_wire::ContainerSummaryWire;

pub(super) enum ParentLaneGate {
    Fenced,
    Open(Option<(String, i64)>),
}

pub(super) fn load_parent_lane_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    expected_parent_id: Option<&str>,
) -> Result<ParentLaneGate, RepoError> {
    let Some(pid) = expected_parent_id else {
        return Ok(ParentLaneGate::Open(None));
    };
    let parent_tomb = get_container_tombstone(tx, pid)?;
    if parent_tomb.as_ref().is_some_and(|t| !t.cleared) {
        return Ok(ParentLaneGate::Fenced);
    }
    let cleared = match parent_tomb {
        Some(t) if t.cleared && get_container(tx, pid)?.is_some() => {
            Some((pid.to_owned(), t.generation))
        }
        _ => None,
    };
    Ok(ParentLaneGate::Open(cleared))
}

/// Closed local hydration-fence state assembled from `container_hydration_tombstones`,
/// `container_restoration`, and `container_quarantine_parent`.
enum ContainerFenceState {
    Live {
        last_receipt: Option<String>,
        has_marker: bool,
    },
    FencedDeleted,
    FencedRevoked {
        generation: i64,
        last_receipt: Option<String>,
        inherited_from: Option<(String, String)>,
    },
}

/// Pure transition outcome for one listed container item against its fence state.
enum ContainerFenceDecision {
    StayFenced,
    AllowLive {
        record_receipt: Option<String>,
        clear_marker: bool,
    },
    ClearViaOwnReceipt {
        generation: i64,
        receipt: String,
    },
    ClearViaParentRestoration {
        generation: i64,
    },
}

fn parse_generation_pair(raw: &str) -> Option<(i64, i64)> {
    let (child_str, parent_str) = raw.split_once(':')?;
    Some((child_str.parse().ok()?, parent_str.parse().ok()?))
}

/// Pure transition function governing container fence clearing and receipt
/// persistence (`ContainerTombstoneRecovery.tla`, matching `restorationReceipt.ts`).
///
/// When `FencedRevoked` observes a persistent already-consumed `restorationId`
/// (the API keeps returning an older `access_revoked` restoration ID while its
/// loss row exists), it falls through to the generation-bound `inherited_from`
/// parent quarantine check (`marker_child_gen == generation` and
/// `parent_gen >= marker_parent_gen`) instead of staying permanently fenced.
fn evaluate_container_fence(
    state: &ContainerFenceState,
    item_restoration_id: Option<&str>,
    cleared_parent: Option<(&str, i64)>,
) -> ContainerFenceDecision {
    match state {
        ContainerFenceState::FencedDeleted => ContainerFenceDecision::StayFenced,
        ContainerFenceState::FencedRevoked {
            generation,
            last_receipt,
            inherited_from,
        } => {
            if let Some(rid) = item_restoration_id
                && last_receipt.as_deref() != Some(rid)
            {
                return ContainerFenceDecision::ClearViaOwnReceipt {
                    generation: *generation,
                    receipt: rid.to_owned(),
                };
            }
            if let (Some((marker_pid, marker_pair)), Some((pid, parent_gen))) =
                (inherited_from.as_ref(), cleared_parent)
                && marker_pid == pid
                && let Some((marker_child_gen, marker_parent_gen)) =
                    parse_generation_pair(marker_pair)
                && marker_child_gen == *generation
                && parent_gen >= marker_parent_gen
            {
                return ContainerFenceDecision::ClearViaParentRestoration {
                    generation: *generation,
                };
            }
            ContainerFenceDecision::StayFenced
        }
        ContainerFenceState::Live {
            last_receipt,
            has_marker,
        } => {
            let record_receipt = item_restoration_id
                .filter(|&rid| last_receipt.as_deref() != Some(rid))
                .map(str::to_owned);
            ContainerFenceDecision::AllowLive {
                record_receipt,
                clear_marker: *has_marker,
            }
        }
    }
}

fn load_container_fence_state<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<ContainerFenceState, RepoError> {
    let last_receipt =
        get_container_sync_watermark(tx, &ContainerSyncLane::Restoration(container_id.to_owned()))?
            .map(|wm| wm.watermark_id);
    let marker = get_container_sync_watermark(
        tx,
        &ContainerSyncLane::QuarantineParent(container_id.to_owned()),
    )?;
    if let Some(tomb) = get_container_tombstone(tx, container_id)?
        && !tomb.cleared
    {
        return Ok(match tomb.reason {
            TombstoneReason::Deleted => ContainerFenceState::FencedDeleted,
            TombstoneReason::AccessRevoked => ContainerFenceState::FencedRevoked {
                generation: tomb.generation,
                last_receipt,
                inherited_from: marker.map(|m| (m.watermark_id, m.watermark_updated_at)),
            },
        });
    }
    Ok(ContainerFenceState::Live {
        last_receipt,
        has_marker: marker.is_some(),
    })
}

pub(super) fn apply_container_fence_transition<S: StoragePort + ?Sized>(
    tx: &mut S,
    item: &ContainerSummaryWire,
    cleared_parent: Option<(&str, i64)>,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let state = load_container_fence_state(tx, &item.id)?;
    let rest_lane = ContainerSyncLane::Restoration(item.id.clone());
    let marker_lane = ContainerSyncLane::QuarantineParent(item.id.clone());

    match evaluate_container_fence(&state, item.restoration_id.as_deref(), cleared_parent) {
        ContainerFenceDecision::StayFenced => Ok(false),
        ContainerFenceDecision::AllowLive {
            record_receipt,
            clear_marker,
        } => {
            if clear_marker {
                let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            }
            if let Some(rid) = record_receipt {
                let _ = save_container_sync_watermark(
                    tx,
                    &rest_lane,
                    &ContainerSyncWatermark {
                        watermark_updated_at: item.updated_at.clone(),
                        watermark_id: rid,
                        updated_at: now_iso.to_owned(),
                    },
                    Some(now_iso),
                )?;
            }
            Ok(true)
        }
        ContainerFenceDecision::ClearViaOwnReceipt {
            generation,
            receipt,
        } => {
            if !clear_container_tombstone_if_generation(tx, &item.id, generation)? {
                return Ok(false);
            }
            let _ = save_container_sync_watermark(
                tx,
                &rest_lane,
                &ContainerSyncWatermark {
                    watermark_updated_at: item.updated_at.clone(),
                    watermark_id: receipt,
                    updated_at: now_iso.to_owned(),
                },
                Some(now_iso),
            )?;
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            Ok(true)
        }
        ContainerFenceDecision::ClearViaParentRestoration { generation } => {
            if !clear_container_tombstone_if_generation(tx, &item.id, generation)? {
                return Ok(false);
            }
            let _ = delete_container_sync_watermark(tx, &marker_lane)?;
            Ok(true)
        }
    }
}
