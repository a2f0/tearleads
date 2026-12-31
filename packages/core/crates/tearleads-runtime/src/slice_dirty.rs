//! Deterministic per-command dirty [`SliceId`] attribution across all 10
//! canonical `ViewModel` slices for `tearleads-engine-wasm`.

use tearleads_client::execution::HostEffect;
use tearleads_viewmodels::slice::SliceId;

/// The keys for documents whose access or folders changed, beside a canonical
/// key. `documents` is not expanded there, and a contact shows its access too.
pub(crate) const DOCUMENT_ACCESS_SLICES: [&str; 2] = ["documents", "contacts"];

fn expand_legacy_key(raw_key: &str, out: &mut Vec<SliceId>) {
    match raw_key {
        "containers" => out.extend([
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::OrgManager,
            SliceId::SystemMonitor,
        ]),
        "documents" => out.extend([
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::DocumentHistory,
            SliceId::Calendar,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ]),
        "blobs" => out.extend([SliceId::DocumentSession, SliceId::SystemMonitor]),
        _ => {}
    }
}

/// Extracts dirty [`SliceId`] values from [`HostEffect::InvalidateSlices`]
/// items without allocating JSON.
pub(crate) fn push_host_effect_slices(effects: &[HostEffect], out: &mut Vec<SliceId>) {
    for eff in effects {
        let HostEffect::InvalidateSlices { slice_keys } = eff else {
            continue;
        };
        let mut has_canonical = false;
        for raw_key in slice_keys {
            if let Some(slice) = SliceId::parse_key(raw_key) {
                has_canonical = true;
                out.push(slice);
            }
        }
        if !has_canonical {
            for raw_key in slice_keys {
                expand_legacy_key(raw_key, out);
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
