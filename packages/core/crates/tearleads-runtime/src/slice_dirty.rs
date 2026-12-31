//! Deterministic per-command dirty [`SliceId`] attribution across all 10
//! canonical `ViewModel` slices for `tearleads-engine-wasm`.

use tearleads_client::execution::HostEffect;
use tearleads_viewmodels::slice::SliceId;

/// Canonical slice keys affected by container tree/access changes.
pub(crate) const CONTAINER_SLICES: [&str; 4] =
    ["explorer", "favorites", "org-manager", "system-monitor"];

/// Canonical slice keys affected by document content/projection changes.
pub(crate) const DOCUMENT_SLICES: [&str; 8] = [
    "explorer",
    "document-session",
    "document-history",
    "calendar",
    "favorites",
    "contacts",
    "sync-queues",
    "system-monitor",
];

/// Additional canonical slice keys affected by document content/projection changes
/// beyond [`CONTAINER_SLICES`].
pub(crate) const DOCUMENT_EXTRA_SLICES: [&str; 5] = [
    "document-session",
    "document-history",
    "calendar",
    "contacts",
    "sync-queues",
];

/// Extracts dirty canonical [`SliceId`] values from [`HostEffect::InvalidateSlices`]
/// items without allocating JSON.
pub(crate) fn push_host_effect_slices(effects: &[HostEffect], out: &mut Vec<SliceId>) {
    for eff in effects {
        let HostEffect::InvalidateSlices { slice_keys } = eff else {
            continue;
        };
        for raw_key in slice_keys {
            if let Some(slice) = SliceId::parse_key(raw_key) {
                out.push(slice);
            }
        }
    }
}

pub(crate) fn dirty_slices_for_document_write(
    document_kind: Option<&str>,
    calendar_touched: bool,
    contact_touched: bool,
) -> Vec<SliceId> {
    let mut slices = vec![
        SliceId::Explorer,
        SliceId::DocumentSession,
        SliceId::DocumentHistory,
        SliceId::Favorites,
        SliceId::SyncQueues,
        SliceId::SystemMonitor,
    ];
    if contact_touched || document_kind == Some("contact") {
        slices.push(SliceId::Contacts);
    }
    if calendar_touched || document_kind == Some("calendar") || document_kind == Some("event") {
        slices.push(SliceId::Calendar);
    }
    slices
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_slice_sets_parse_and_partition_without_drift() {
        for key in CONTAINER_SLICES
            .into_iter()
            .chain(DOCUMENT_SLICES)
            .chain(DOCUMENT_EXTRA_SLICES)
        {
            assert!(
                SliceId::parse_key(key).is_some(),
                "non-canonical slice key: {key}"
            );
        }
        let mut expected_doc: Vec<&str> = CONTAINER_SLICES
            .into_iter()
            .filter(|&k| k != "org-manager")
            .chain(DOCUMENT_EXTRA_SLICES)
            .collect();
        expected_doc.sort_unstable();
        let mut actual_doc = DOCUMENT_SLICES.to_vec();
        actual_doc.sort_unstable();
        assert_eq!(actual_doc, expected_doc);
    }
}
