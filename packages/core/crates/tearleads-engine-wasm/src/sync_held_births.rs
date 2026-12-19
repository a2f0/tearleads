//! Releases local documents that an import held back and never sent.

use tearleads_client::backup::table::parse_iso_timestamp_ms;
use tearleads_client::execution::HostEffect;
use tearleads_client::repos::documents::list_held_births;
use tearleads_engine::crdt::empty_version_vector;
use tearleads_engine::editing::{MAX_BIRTH_HOLD_MS, release_held_birth};
use tearleads_engine::sync::SyncError;

use crate::host_bridge::{EngineHostCallbacks, HostRng, HostStoragePort};
use crate::sync_runtime::WasmSyncRuntime;

/// Names the release in the sync status while a document cannot be released.
const RELEASE_FAILURE_KEY: &str = "local_intents:held_births";

/// How many documents one pass releases. Those that cannot be read do not
/// count, so they cannot keep the others waiting.
const MAX_RELEASES_PER_PASS: usize = 256;

impl WasmSyncRuntime {
    /// Asks for a pass when a document that is held back from now on is due.
    /// Without it, an engine with nothing else to do would never look again
    /// after the importing tab has closed.
    pub(crate) fn plan_birth_release(&mut self, now_ms: u64) {
        self.engine
            .request_local_intents_replay_after(now_ms.saturating_add(MAX_BIRTH_HOLD_MS));
    }

    /// Queues the documents that have waited for their file for too long, so
    /// that this pass sends them, and asks for another pass when the next one is
    /// due.
    ///
    /// The age of the hold decides, not the start of the engine: one engine
    /// serves every tab, so it can start while another tab still imports, and
    /// keep running after the importing tab has closed.
    pub(crate) fn release_abandoned_births<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> Result<(), SyncError> {
        let app_kind = self.engine.config().app_kind.clone();
        let mut storage = HostStoragePort::new(host);
        let mut rng = HostRng::new(host);
        let held = list_held_births(&mut storage, &app_kind, &empty_version_vector())?;
        let mut next_pass_at: Option<u64> = None;
        let mut failure: Option<SyncError> = None;
        let mut released = 0;
        for birth in held {
            if released == MAX_RELEASES_PER_PASS {
                // A pass that is due now could run in this same turn.
                next_pass_at = Some(now_ms.saturating_add(1));
                break;
            }
            // A time that cannot be read, or lies in the future, says nothing
            // about the age, and waiting on it could take forever.
            let due_at = parse_iso_timestamp_ms(&birth.held_since)
                .and_then(|since| u64::try_from(since).ok())
                .filter(|since| *since <= now_ms)
                .map_or(0, |since| since.saturating_add(MAX_BIRTH_HOLD_MS));
            let retry_at = if due_at > now_ms {
                due_at
            } else {
                match release_held_birth(&mut storage, &mut rng, &app_kind, &birth.local_id) {
                    Ok(queued) => {
                        released += usize::from(queued);
                        continue;
                    }
                    // One document that cannot be read must not stop the others.
                    Err(err) => {
                        let _ = failure.get_or_insert_with(|| {
                            SyncError::Protocol(format!("document {}: {err}", birth.local_id))
                        });
                        now_ms.saturating_add(MAX_BIRTH_HOLD_MS)
                    }
                }
            };
            next_pass_at = Some(next_pass_at.map_or(retry_at, |at| at.min(retry_at)));
        }
        match failure {
            Some(err) => self.engine.record_lane_failure(RELEASE_FAILURE_KEY, &err),
            None => self.engine.clear_lane_failure(RELEASE_FAILURE_KEY),
        }
        if let Some(at) = next_pass_at {
            self.engine.request_local_intents_replay_after(at);
        }
        if released > 0 {
            // They now count as changes that wait to be sent.
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: ["explorer", "document-session", "sync-queues"]
                    .map(str::to_owned)
                    .to_vec(),
            });
        }
        Ok(())
    }
}
