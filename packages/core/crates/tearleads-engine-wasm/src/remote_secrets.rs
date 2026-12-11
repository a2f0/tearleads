//! Secret redaction and bounded one-shot caller claim stash for sensitive
//! remote workflow outputs (`secret`, `otpauthUri`, `recoveryCodes`,
//! `deviceToken`, `containerKekBase64`, `metadataDocumentDekBase64`, etc.),
//! plus deterministic delta merging for `HeldProjectionCitations`.

use std::collections::{BTreeMap, VecDeque};
use std::fmt;

use serde_json::{Map, Value, json};
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::remote_tape::{encode_remote_workflow_result, encode_remote_workflow_result_flagged};
use crate::session_state::WasmEngineState;

/// Maximum number of unclaimed sensitive workflow results held in memory.
const MAX_SENSITIVE_WORKFLOW_RESULTS: usize = 8;

/// Keys stripped from broadcast `syncStatus.lastWorkflowResult` so passive
/// `onSyncStatus` listeners and cross-tab relays never observe secrets.
const SENSITIVE_RESULT_KEYS: &[&str] = &[
    "secret",
    "otpauthUri",
    "recoveryCodes",
    "deviceToken",
    "containerKekBase64",
    "metadataDocumentDekBase64",
    "clientSecret",
    "token",
    "refreshToken",
    "accessToken",
    "sessionToken",
    "privateKey",
    "secretKey",
    "signingSecretKey",
    "rawKeyBase64",
    "encryptionKeyBase64",
];

fn is_sensitive_result_key(key: &str) -> bool {
    SENSITIVE_RESULT_KEYS.contains(&key)
}

/// Returns `(sanitized_value, redacted_any)` with all secret fields removed
/// recursively from `value`.
pub(crate) fn redact_sensitive_workflow_payload(value: &Value) -> (Value, bool) {
    match value {
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            let mut redacted = false;
            for (k, v) in map {
                if is_sensitive_result_key(k) {
                    if !v.is_null() {
                        redacted = true;
                    }
                    continue;
                }
                let (clean_v, child_redacted) = redact_sensitive_workflow_payload(v);
                redacted |= child_redacted;
                out.insert(k.clone(), clean_v);
            }
            (Value::Object(out), redacted)
        }
        Value::Array(items) => {
            let mut out = Vec::with_capacity(items.len());
            let mut redacted = false;
            for item in items {
                let (clean_item, child_redacted) = redact_sensitive_workflow_payload(item);
                redacted |= child_redacted;
                out.push(clean_item);
            }
            (Value::Array(out), redacted)
        }
        other => (other.clone(), false),
    }
}

/// One unclaimed remote workflow result whose raw JSON bytes are zeroized on
/// drop, claim, logout, or session clear.
pub(crate) struct StoredSensitiveWorkflowResult {
    pub(crate) workflow_id: u64,
    pub(crate) kind: &'static str,
    pub(crate) operation: &'static str,
    pub(crate) payload_json: Zeroizing<Vec<u8>>,
}

impl fmt::Debug for StoredSensitiveWorkflowResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredSensitiveWorkflowResult")
            .field("workflow_id", &self.workflow_id)
            .field("kind", &self.kind)
            .field("operation", &self.operation)
            .field("payload_bytes", &self.payload_json.len())
            .finish()
    }
}

/// Bounded in-memory FIFO stash of unclaimed sensitive remote workflow results.
#[derive(Debug, Default)]
pub(crate) struct SensitiveWorkflowStash {
    entries: VecDeque<StoredSensitiveWorkflowResult>,
}

impl SensitiveWorkflowStash {
    pub(crate) fn store(
        &mut self,
        workflow_id: u64,
        kind: &'static str,
        operation: &'static str,
        payload: &Value,
    ) {
        let Ok(bytes) = serde_json::to_vec(payload) else {
            return;
        };
        self.entries.retain(|e| e.workflow_id != workflow_id);
        while self.entries.len() >= MAX_SENSITIVE_WORKFLOW_RESULTS {
            let _ = self.entries.pop_front();
        }
        self.entries.push_back(StoredSensitiveWorkflowResult {
            workflow_id,
            kind,
            operation,
            payload_json: Zeroizing::new(bytes),
        });
    }

    pub(crate) fn take(&mut self, workflow_id: u64) -> Option<StoredSensitiveWorkflowResult> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.workflow_id == workflow_id)?;
        self.entries.remove(pos)
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
    }

    pub(crate) fn finalize_result(
        &mut self,
        alloc_workflow_id: impl FnOnce() -> u64,
        kind: &'static str,
        operation: &'static str,
        workflow_id: Option<u64>,
        ok: bool,
        payload: Value,
    ) -> Value {
        if !ok {
            return encode_remote_workflow_result(kind, operation, workflow_id, false, payload);
        }
        let (sanitized, redacted) = redact_sensitive_workflow_payload(&payload);
        if redacted {
            let wf_id = workflow_id.unwrap_or_else(alloc_workflow_id);
            self.store(wf_id, kind, operation, &payload);
            return encode_remote_workflow_result_flagged(
                kind,
                operation,
                Some(wf_id),
                true,
                sanitized,
                true,
            );
        }
        encode_remote_workflow_result(kind, operation, workflow_id, true, payload)
    }
}

fn apply_map_delta(
    live: &mut BTreeMap<String, Value>,
    initial: &BTreeMap<String, Value>,
    updated: BTreeMap<String, Value>,
) {
    for key in initial.keys() {
        if !updated.contains_key(key) {
            live.remove(key);
        }
    }
    for (key, val) in updated {
        if initial.get(&key) != Some(&val) {
            live.insert(key, val);
        }
    }
}

/// Merges additions and evictions produced by a completed container mutation
/// onto the live engine's [`HeldProjectionCitations`] without clobbering
/// unrelated citations inserted concurrently by background sync.
pub(crate) fn apply_held_citations_delta(
    live: &mut HeldProjectionCitations,
    initial: &HeldProjectionCitations,
    updated: HeldProjectionCitations,
) {
    apply_map_delta(&mut live.bundles, &initial.bundles, updated.bundles);
    apply_map_delta(
        &mut live.kek_levels,
        &initial.kek_levels,
        updated.kek_levels,
    );
    apply_map_delta(
        &mut live.directories,
        &initial.directories,
        updated.directories,
    );
}

/// One-shot command: `takeRemoteWorkflowResult`.
///
/// Pops and zeroizes the unredacted sensitive payload for `workflowId` directly
/// into the RPC response without broadcasting it on `syncStatus`.
pub(crate) fn cmd_take_remote_workflow_result(
    state: &mut WasmEngineState,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let workflow_id = params
        .get("workflowId")
        .and_then(Value::as_u64)
        .filter(|&id| id > 0)
        .ok_or_else(|| {
            (
                "invalid_params",
                "'workflowId' must be a positive integer".to_owned(),
            )
        })?;
    let Some(sync) = state.sync.as_mut() else {
        return Ok(json!({ "found": false, "workflowId": workflow_id }));
    };
    let Some(stored) = sync.sensitive_workflow_results.take(workflow_id) else {
        return Ok(json!({ "found": false, "workflowId": workflow_id }));
    };
    let data: Value = serde_json::from_slice(&stored.payload_json)
        .map_err(|e| ("decode_error", format!("corrupted workflow payload: {e}")))?;
    Ok(json!({
        "found": true,
        "workflowId": stored.workflow_id,
        "kind": stored.kind,
        "operation": stored.operation,
        "data": data,
    }))
}
