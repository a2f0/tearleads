//! Deterministic per-command dirty [`SliceId`] attribution across all 10
//! canonical `ViewModel` slices for `tearleads-engine-wasm`.

#[cfg(test)]
use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_viewmodels::slice::SliceId;

#[cfg(test)]
use crate::documents::commands_projection::dirty_slices_for_projection_command;
#[cfg(test)]
use crate::documents::commands_sessions::dirty_slices_for_session_command;
#[cfg(test)]
use crate::org::commands_remote_org_local::dirty_slices_for_policy_journal_command;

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

#[cfg(test)]
fn push_effect_slices(result: &Value, out: &mut Vec<SliceId>) {
    let Some(effects) = result.get("effects").and_then(Value::as_array) else {
        return;
    };
    for eff in effects {
        if eff.get("type").and_then(Value::as_str) != Some("invalidateSlices") {
            continue;
        }
        let Some(keys) = eff.get("sliceKeys").and_then(Value::as_array) else {
            continue;
        };
        let mut has_canonical = false;
        for raw_key in keys.iter().filter_map(Value::as_str) {
            if let Some(slice) = SliceId::parse_key(raw_key) {
                has_canonical = true;
                out.push(slice);
            }
        }
        if !has_canonical {
            for raw_key in keys.iter().filter_map(Value::as_str) {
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

#[cfg(test)]
pub(crate) fn dirty_slices_for_save_document(params: &Value, result: &Value) -> Vec<SliceId> {
    let kind = params
        .get("documentKind")
        .or_else(|| result.get("documentKind"))
        .and_then(Value::as_str);
    let contact_touched = result
        .get("contactChanged")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || result
            .get("contactProjected")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let calendar_touched = result
        .get("calendarChanged")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || result
            .get("calendarItemCount")
            .and_then(Value::as_u64)
            .is_some_and(|n| n > 0);
    dirty_slices_for_document_write(kind, calendar_touched, contact_touched)
}

#[cfg(test)]
fn dirty_slices_for_mutation_command(method: &str, result: &Value) -> Option<Vec<SliceId>> {
    match method {
        "createChildContainer"
        | "renameContainer"
        | "setContainerIcon"
        | "moveContainer"
        | "cancelContainerMove" => Some(vec![
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::OrgManager,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ]),
        "ensureSystemContainer"
            if result.get("documentsMoved").and_then(Value::as_bool) == Some(true) =>
        {
            Some(crate::containers::proto_containers_mutations::DELETE_PURGE_SLICES.to_vec())
        }
        "ensureSystemContainer"
            if result.get("created").and_then(Value::as_bool) == Some(true)
                || result.get("promoted").and_then(Value::as_bool) == Some(true)
                || result.get("intentEnqueued").and_then(Value::as_bool) == Some(true)
                || result.get("metadataUpdated").and_then(Value::as_bool) == Some(true) =>
        {
            Some(vec![
                SliceId::Explorer,
                SliceId::Favorites,
                SliceId::OrgManager,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ])
        }
        "discardBlockedContainerCreate"
            if result.get("discarded").and_then(Value::as_bool) != Some(false) =>
        {
            Some(vec![
                SliceId::Explorer,
                SliceId::Favorites,
                SliceId::OrgManager,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ])
        }
        "deleteContainer" | "purgeContainer" | "emptyTrash" | "purgeDocument" => {
            let mut slices = vec![
                SliceId::Explorer,
                SliceId::DocumentSession,
                SliceId::DocumentHistory,
                SliceId::Calendar,
                SliceId::Favorites,
                SliceId::Contacts,
                SliceId::OrgManager,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ];
            if let Some(status) = result.get("syncStatus") {
                push_effect_slices(status, &mut slices);
            }
            Some(slices)
        }
        "relinkDocument" => Some(vec![
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::Calendar,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ]),
        _ => None,
    }
}

/// Computes the exact set of [`SliceId`] values affected by a succeeded command.
#[cfg(test)]
#[must_use]
pub(crate) fn dirty_slices_for_command(
    method: &str,
    params: &Value,
    result: &Value,
    sync_status_changed: bool,
) -> Vec<SliceId> {
    if let Some(slices) = dirty_slices_for_mutation_command(method, result) {
        return slices;
    }
    match method {
        "migrateSchema"
        | "restoreBackup"
        | "finishBackupRestore"
        | "clearRemoteSyncState"
        | "clearSession"
        | "seedLocalContinuity"
        | "seedLocalSyncRefusals" => SliceId::ALL.to_vec(),
        "bootstrapLocalRootContainer"
            if result.get("created").and_then(Value::as_bool) == Some(true) =>
        {
            vec![
                SliceId::Explorer,
                SliceId::Favorites,
                SliceId::OrgManager,
                SliceId::SystemMonitor,
            ]
        }
        "setIdentityAccountBinding" => {
            vec![SliceId::Runtime, SliceId::Explorer, SliceId::SystemMonitor]
        }
        "recordSecurityIncident" => vec![SliceId::SystemMonitor],
        "dismissLocalSyncNotice"
            if result.get("dismissed").and_then(Value::as_bool) == Some(true) =>
        {
            vec![SliceId::SyncQueues, SliceId::SystemMonitor]
        }
        "confirmHeldPlace" if result.get("confirmed").and_then(Value::as_bool) == Some(true) => {
            vec![
                SliceId::Explorer,
                SliceId::DocumentSession,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ]
        }
        "clearDownloadHistory" if result.get("cleared").and_then(Value::as_bool) == Some(true) => {
            vec![SliceId::SyncQueues]
        }
        "clearBlobThumbnails"
            if result
                .get("clearedCount")
                .and_then(Value::as_u64)
                .is_some_and(|n| n > 0) =>
        {
            vec![SliceId::Explorer, SliceId::DocumentSession]
        }
        "recordBlobThumbnail" | "deleteBlobThumbnail" => {
            vec![SliceId::Explorer, SliceId::DocumentSession]
        }
        "restoreDocumentContent" => {
            if result.get("changed").and_then(Value::as_bool) == Some(false) {
                Vec::new()
            } else {
                dirty_slices_for_save_document(params, result)
            }
        }
        "saveDocument" => dirty_slices_for_save_document(params, result),
        "upsertContainer" => vec![
            SliceId::Explorer,
            SliceId::Favorites,
            SliceId::OrgManager,
            SliceId::SystemMonitor,
        ],
        "openDocumentSession" | "applyDocumentSessionEdit" | "runIndexBackfillBatch" => {
            dirty_slices_for_session_command(method, result)
        }
        "setContainerPrimaryDocument" | "discardRecoveryFolder" => {
            dirty_slices_for_projection_command(method, result)
        }
        "abandonPolicyJournal" | "discardUnreadablePolicyJournal" => {
            dirty_slices_for_policy_journal_command(method, result)
        }
        "deleteDocument" => vec![
            SliceId::Explorer,
            SliceId::DocumentSession,
            SliceId::DocumentHistory,
            SliceId::Calendar,
            SliceId::Favorites,
            SliceId::Contacts,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        "setOrgSyncPause" => vec![
            SliceId::Runtime,
            SliceId::OrgManager,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ],
        _ => dirty_slices_for_sync_command(method, result, sync_status_changed),
    }
}

#[cfg(test)]
fn dirty_slices_for_sync_command(
    method: &str,
    result: &Value,
    sync_status_changed: bool,
) -> Vec<SliceId> {
    match method {
        "syncSetOnline" => {
            vec![
                SliceId::Runtime,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ]
        }
        "syncInit" | "syncSetSession" | "syncInstallCredentials" | "syncLogout" => {
            vec![
                SliceId::Runtime,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
                SliceId::DocumentSession,
                SliceId::DocumentHistory,
            ]
        }
        "syncRequestCrawl"
        | "syncRefreshRootLane"
        | "syncRequestDocumentSync"
        | "syncRequestAttachmentSync"
        | "syncWantGroupNames"
        | "remoteContainerMutation"
        | "remoteAuthWorkflow"
        | "remoteOrgWorkflow"
        | "remoteRootAdmin" => {
            let mut slices = vec![
                SliceId::Runtime,
                SliceId::SyncQueues,
                SliceId::SystemMonitor,
            ];
            push_effect_slices(result, &mut slices);
            slices
        }
        "syncStep"
        | "syncDeliverHttpResponse"
        | "syncDeliverHttpError"
        | "syncOnWsOpen"
        | "syncOnWsFrame"
        | "syncOnWsClose"
        | "syncOnTimer" => {
            let mut slices = Vec::new();
            push_effect_slices(result, &mut slices);
            if sync_status_changed || !slices.is_empty() {
                slices.extend([
                    SliceId::Runtime,
                    SliceId::SyncQueues,
                    SliceId::SystemMonitor,
                ]);
            }
            slices
        }
        _ => Vec::new(),
    }
}
