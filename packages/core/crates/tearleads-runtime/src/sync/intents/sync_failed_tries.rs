//! Local changes whose last try failed in a way that other changes could meet too, such as
//! with a `5xx`. The whole lane backs off then, so that a server in trouble gets no more
//! requests. The failure can still belong to that one change. So the next try goes to one
//! that has not failed yet, and the write queue shows what happened.
//!
//! Nothing of this is stored: after a start, every change is tried again anyway.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringMap;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncLaneKind;

use crate::queries::commands_pending_writes::PendingWritesCoreResult;
use crate::sync::intents::sync_intent_roots::ReplayWorkItem;
use crate::sync::sync_effects::IntentReplayOpState;
use crate::sync::sync_runtime::WasmSyncRuntime;

/// What the last try of a change ended with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FailedTry {
    pub(crate) message: String,
    pub(crate) failed_at_ms: u64,
}

/// The failed tries of this session. One of a change that the user took back stays, and
/// nothing asks for it any more: an id is never used twice.
#[derive(Debug, Default)]
pub(crate) struct FailedTries(StringMap<FailedTry>);

const NOTE_KEY_PREFIX: &str = "note:";

fn note_key(local_id: &str) -> String {
    format!("{NOTE_KEY_PREFIX}{local_id}")
}

/// `None` for the checks of a root folder, which everything else waits for.
fn key_of(work: &ReplayWorkItem) -> Option<String> {
    match work {
        // A change that replaces this one has another id and has not failed yet.
        ReplayWorkItem::Intent(intent) => Some(intent.id.clone()),
        ReplayWorkItem::CreateLocalDocument { local_id, .. } => Some(note_key(local_id)),
        ReplayWorkItem::VerifyOrganizationRoot { .. }
        | ReplayWorkItem::ReconcileLocalRoot { .. }
        | ReplayWorkItem::ReconcileLocalSystemContainer { .. } => None,
    }
}

impl FailedTries {
    pub(crate) fn of_intent(&self, intent_id: &str) -> Option<&FailedTry> {
        self.0.get(intent_id)
    }

    pub(crate) fn of_new_note(&self, local_id: &str) -> Option<&FailedTry> {
        self.0.get(&note_key(local_id))
    }

    /// `(local_id, failed_at_ms)` for every new note whose last try failed.
    pub(crate) fn failed_new_notes(&self) -> impl Iterator<Item = (&str, u64)> {
        self.0.iter().filter_map(|(key, entry)| {
            key.strip_prefix(NOTE_KEY_PREFIX)
                .map(|local_id| (local_id, entry.failed_at_ms))
        })
    }

    pub(crate) fn note(&mut self, work: &ReplayWorkItem, failed_at_ms: u64, err: &SyncError) {
        if let Some(key) = key_of(work) {
            let message = err.to_string();
            let _ = self.0.insert(
                key,
                FailedTry {
                    message,
                    failed_at_ms,
                },
            );
        }
    }

    /// The user asks for this note or folder now, so that it does not wait for its turn.
    pub(crate) fn forget_item<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        id: &str,
        server_id: Option<&str>,
    ) -> Result<(), RepoError> {
        let _ = self.0.remove(&note_key(id));
        for (lane, subject_id) in [
            (LocalIntentLane::ContainerCreate, Some(id)),
            (LocalIntentLane::ContainerMove, Some(id)),
            (LocalIntentLane::DocumentPlacement, Some(id)),
            (LocalIntentLane::DocumentPlacement, server_id),
        ] {
            if let Some(subject_id) = subject_id
                && let Some(intent) = get_local_intent(storage, lane, subject_id)?
            {
                let _ = self.0.remove(&intent.id);
            }
        }
        Ok(())
    }

    /// The change was answered, or its refusal is stored with it.
    pub(crate) fn forget(&mut self, work: &ReplayWorkItem) {
        if let Some(key) = key_of(work) {
            let _ = self.0.remove(&key);
        }
    }
}

impl WasmSyncRuntime {
    /// Ends a try that failed for a reason other changes could meet too.
    pub(crate) fn fail_intent_replay(
        &mut self,
        op: &IntentReplayOpState,
        now_ms: u64,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) {
        self.failed_tries.note(&op.work, now_ms, err);
        self.fail_shown_lane(&op.admitted_key, op.admitted_token, now_ms, err, effects);
    }

    /// Ends a lane's run that failed, and has the write queue read again, which names it.
    pub(crate) fn fail_shown_lane(
        &mut self,
        key: &str,
        token: u64,
        now_ms: u64,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) {
        self.fail_live_lane(key, token, now_ms, err);
        effects.push(HostEffect::InvalidateSlices {
            slice_keys: vec!["sync-queues".to_owned()],
        });
    }

    fn failed_lane(&self, kind: &SyncLaneKind) -> Option<FailedTry> {
        let (message, failed_at_ms) = self.engine.failed_run(&kind.key())?;
        Some(FailedTry {
            message: message.to_owned(),
            failed_at_ms,
        })
    }

    /// Adds what the last try of each change ended with, unless a refusal is stored that
    /// says more.
    pub(crate) fn name_failed_tries(&self, writes: &mut PendingWritesCoreResult) {
        let app_kind = &self.engine.config().app_kind;
        for row in &mut writes.queued_updates {
            if row.sync_failure_code.is_some() || row.sync_failure_message.is_some() {
                continue;
            }
            let is_folder = row.app_kind == CONTAINER_METADATA_APP_KIND;
            row.last_try = match &row.document_id {
                None if row.app_kind == *app_kind => {
                    self.failed_tries.of_new_note(&row.local_id).cloned()
                }
                Some(document_id) if row.app_kind == *app_kind => {
                    self.failed_lane(&SyncLaneKind::DocumentSync {
                        local_id: row.local_id.clone(),
                        document_id: document_id.clone(),
                    })
                }
                Some(document_id) if is_folder => {
                    self.failed_lane(&SyncLaneKind::MetadataDocumentSync {
                        container_id: row.local_id.clone(),
                        document_id: document_id.clone(),
                    })
                }
                _ => None,
            };
        }
        for row in &mut writes.pending_attachments {
            if row.sync_failure_code.is_some() {
                continue;
            }
            row.last_try = match &row.document_id {
                // The file waits for its note to be created.
                None => self.failed_tries.of_new_note(&row.local_id).cloned(),
                Some(document_id) => self.failed_lane(&SyncLaneKind::AttachmentSync {
                    local_id: row.local_id.clone(),
                    document_id: document_id.clone(),
                }),
            };
        }
        for intent in &writes.local_intents {
            if intent.failure_code.is_none()
                && let Some(failed) = self.failed_tries.of_intent(&intent.id)
            {
                let last_tries = &mut writes.intent_last_tries;
                let _ = last_tries.insert(intent.id.clone(), failed.clone());
            }
        }
    }
}

#[cfg(test)]
#[path = "tests_failed_new_notes.rs"]
mod tests;
