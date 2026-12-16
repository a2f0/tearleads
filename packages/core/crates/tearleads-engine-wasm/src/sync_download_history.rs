//! Bounded in-memory completed download history for [`crate::sync_runtime::WasmSyncRuntime`]
//! matching `packages/client-sdk/src/data/sync/downloadHistory.ts`,
//! `downloadCompletion.ts`, and `metadataDownloadCompletion.ts`.

use std::collections::VecDeque;
use std::sync::OnceLock;

#[cfg(not(target_arch = "wasm32"))]
use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{DocumentRecord, get_document, get_document_projection};
use tearleads_engine::crdt::empty_version_vector;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::step_attach::HydratedAttachmentDownload;

#[cfg(not(target_arch = "wasm32"))]
use crate::session_state::WasmEngineState;

/// Maximum completed download entries retained in memory (newest first).
pub(crate) const MAX_COMPLETED_DOWNLOADS: usize = 2_000;

/// One pull that left the download queue with its content fully stored locally.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CompletedDownloadItem {
    Document {
        local_id: String,
        document_id: String,
        title: Option<String>,
        container_id: Option<String>,
    },
    Container {
        local_id: String,
        document_id: String,
        title: Option<String>,
    },
    Attachment {
        local_id: String,
        document_id: String,
        slot_id: String,
        file_name: String,
        title: String,
        container_id: Option<String>,
        storage_key: String,
        blob_id: Option<String>,
    },
}

impl CompletedDownloadItem {
    fn key(&self) -> String {
        match self {
            Self::Document { local_id, .. } => format!("document:{local_id}"),
            Self::Container { local_id, .. } => format!("container:{local_id}"),
            Self::Attachment {
                local_id, slot_id, ..
            } => format!("attachment:{local_id}:{slot_id}"),
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn to_json(&self) -> Value {
        match self {
            Self::Document {
                local_id,
                document_id,
                title,
                container_id,
            } => json!({
                "objectKind": "document",
                "localId": local_id,
                "documentId": document_id,
                "title": title,
                "containerId": container_id,
            }),
            Self::Container {
                local_id,
                document_id,
                title,
            } => json!({
                "objectKind": "container",
                "localId": local_id,
                "documentId": document_id,
                "title": title,
            }),
            Self::Attachment {
                local_id,
                document_id,
                slot_id,
                file_name,
                title,
                container_id,
                storage_key,
                blob_id,
            } => json!({
                "objectKind": "attachment",
                "localId": local_id,
                "documentId": document_id,
                "slotId": slot_id,
                "fileName": file_name,
                "title": title,
                "containerId": container_id,
                "storageKey": storage_key,
                "blobId": blob_id,
            }),
        }
    }
}

/// Session-scoped bounded history of completed downloads (oldest at front,
/// newest at back; serialized newest-first).
#[derive(Debug, Default)]
pub(crate) struct CompletedDownloadHistory {
    entries: VecDeque<(String, CompletedDownloadItem)>,
}

impl CompletedDownloadHistory {
    pub(crate) fn record(&mut self, item: CompletedDownloadItem) {
        let key = item.key();
        self.entries.retain(|(k, _)| k != &key);
        self.entries.push_back((key, item));
        while self.entries.len() > MAX_COMPLETED_DOWNLOADS {
            let _ = self.entries.pop_front();
        }
    }

    pub(crate) fn clear(&mut self) -> bool {
        if self.entries.is_empty() {
            return false;
        }
        self.entries.clear();
        true
    }

    pub(crate) fn items_newest_first(&self) -> impl Iterator<Item = &CompletedDownloadItem> {
        self.entries.iter().rev().map(|(_, item)| item)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn encode_newest_first(&self) -> Vec<Value> {
        self.items_newest_first()
            .map(CompletedDownloadItem::to_json)
            .collect()
    }
}

fn cached_empty_version_vector() -> &'static str {
    static EMPTY_VV: OnceLock<String> = OnceLock::new();
    EMPTY_VV.get_or_init(empty_version_vector).as_str()
}

/// Returns `true` iff `record` is currently in the pending download queue
/// (`listPendingDownloads` parity: synced shell never pulled, or non-null
/// `pull_continuation`).
pub(crate) fn is_content_queued_for_download(record: &DocumentRecord) -> bool {
    if record.document_id.is_none() {
        return false;
    }
    if record.pull_continuation.is_some() || record.snapshot_end_version.is_empty() {
        return true;
    }
    record.app_kind == CONTAINER_METADATA_APP_KIND
        && record.snapshot_end_version == cached_empty_version_vector()
}

/// Records a completed document or container-metadata download when a sync
/// pass transitioned the stored record out of the pending download queue (or
/// drained a multi-page pull).
pub(crate) fn record_completed_content_download<S: StoragePort + ?Sized>(
    history: &mut CompletedDownloadHistory,
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    was_queued: bool,
    pulled_multiple_pages: bool,
) {
    if !(was_queued || pulled_multiple_pages) {
        return;
    }
    let Ok(Some(stored)) = get_document(storage, app_kind, local_id) else {
        return;
    };
    let Some(document_id) = stored.document_id.clone() else {
        return;
    };
    if is_content_queued_for_download(&stored) {
        return;
    }
    if app_kind == CONTAINER_METADATA_APP_KIND {
        let Ok(Some(container)) = get_container(storage, local_id) else {
            return;
        };
        history.record(CompletedDownloadItem::Container {
            local_id: container.id,
            document_id,
            title: container.display_name,
        });
    } else {
        let Ok(Some(proj)) = get_document_projection(storage, local_id) else {
            return;
        };
        history.record(CompletedDownloadItem::Document {
            local_id: local_id.to_owned(),
            document_id,
            title: Some(proj.title),
            container_id: proj.container_id,
        });
    }
}

/// Records first-time attachment downloads persisted during an `AttachmentSync` pass.
pub(crate) fn record_completed_attachment_downloads<S: StoragePort + ?Sized>(
    history: &mut CompletedDownloadHistory,
    storage: &mut S,
    local_id: &str,
    document_id: &str,
    downloads: Vec<HydratedAttachmentDownload>,
) {
    if downloads.is_empty() {
        return;
    }
    let proj = get_document_projection(storage, local_id).ok().flatten();
    let title = proj.as_ref().map_or_else(String::new, |p| p.title.clone());
    let container_id = proj.and_then(|p| p.container_id);
    for dl in downloads {
        history.record(CompletedDownloadItem::Attachment {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
            slot_id: dl.slot_id,
            file_name: dl.file_name,
            title: title.clone(),
            container_id: container_id.clone(),
            storage_key: dl.storage_key,
            blob_id: Some(dl.blob_id),
        });
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_list_download_history(state: &WasmEngineState) -> Value {
    let items = state
        .sync
        .as_ref()
        .map_or_else(Vec::new, |sync| sync.download_history.encode_newest_first());
    json!({ "items": items })
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn cmd_clear_download_history(state: &mut WasmEngineState) -> Value {
    let cleared = state
        .sync
        .as_mut()
        .is_some_and(|sync| sync.download_history.clear());
    json!({ "cleared": cleared })
}
