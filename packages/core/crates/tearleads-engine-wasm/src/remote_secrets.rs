//! Secret redaction and bounded one-shot caller claim stash for sensitive
//! remote workflow outputs (`secret`, `otpauthUri`, `recoveryCodes`,
//! `deviceToken`, `containerKekBase64`, `metadataDocumentDekBase64`, etc.),
//! plus deterministic delta merging for `HeldProjectionCitations`.

use std::collections::{BTreeMap, VecDeque};
use std::fmt;

use serde_json::{Map, Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use zeroize::Zeroizing;

use crate::commands_remote_auth::AuthWorkflowSpec;
use crate::commands_remote_containers::ContainerMutationOp;
#[cfg(feature = "billing")]
use crate::commands_remote_org_billing::OrgBillingOp;
use crate::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, RemoteTapeSpec, encode_remote_workflow_result,
    encode_remote_workflow_result_flagged,
};
use crate::session_state::WasmEngineState;

/// Maximum number of unclaimed sensitive workflow results held in memory.
const MAX_SENSITIVE_WORKFLOW_RESULTS: usize = 16;
const MIN_CLAIM_TOKEN_LEN: usize = 16;
const MAX_CLAIM_TOKEN_LEN: usize = 256;

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0_u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Validates and hashes a caller-supplied `claimToken` nonce (16..=256 visible ASCII chars).
pub(crate) fn validate_claim_token_str(token: &str) -> Result<[u8; 32], (&'static str, String)> {
    if !(MIN_CLAIM_TOKEN_LEN..=MAX_CLAIM_TOKEN_LEN).contains(&token.len())
        || !token.bytes().all(|b| (0x21..=0x7E).contains(&b))
    {
        return Err((
            "invalid_params",
            format!(
                "'claimToken' must be {MIN_CLAIM_TOKEN_LEN}..={MAX_CLAIM_TOKEN_LEN} visible ASCII characters"
            ),
        ));
    }
    Ok(sha256_bytes(token.as_bytes()))
}

/// Validates and hashes an optional caller-supplied `claimToken` nonce
/// (16..=256 characters) used to bind sensitive workflow outputs strictly to
/// the caller that initiated the workflow.
pub(crate) fn parse_optional_claim_token_digest(
    params: &Value,
) -> Result<Option<[u8; 32]>, (&'static str, String)> {
    let Some(raw) = params.get("claimToken").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let Some(token) = raw.as_str() else {
        return Err((
            "invalid_params",
            format!(
                "'claimToken' must be {MIN_CLAIM_TOKEN_LEN}..={MAX_CLAIM_TOKEN_LEN} visible ASCII characters"
            ),
        ));
    };
    validate_claim_token_str(token).map(Some)
}

/// Returns `true` for every remote workflow operation whose output can carry
/// sensitive key material or credentials (`containerKekBase64`,
/// `metadataDocumentDekBase64`, `secret`, `otpauthUri`, `recoveryCodes`,
/// `deviceToken`, `clientSecret`).
pub(crate) const fn spec_requires_claim_token(spec: &RemoteTapeSpec) -> bool {
    match spec {
        RemoteTapeSpec::ContainerMutation(s) => matches!(
            s.op,
            ContainerMutationOp::Create { .. }
                | ContainerMutationOp::Move { .. }
                | ContainerMutationOp::Rekey { .. }
                | ContainerMutationOp::Revoke { .. }
        ),
        RemoteTapeSpec::AuthWorkflow(s) => matches!(
            **s,
            AuthWorkflowSpec::Login { .. }
                | AuthWorkflowSpec::StartDevicePairing { .. }
                | AuthWorkflowSpec::ExportPairingSession { .. }
                | AuthWorkflowSpec::FinishDevicePairing { .. }
                | AuthWorkflowSpec::RecoverWithSeedPhrase { .. }
                | AuthWorkflowSpec::TwoFactorSetup { .. }
                | AuthWorkflowSpec::TwoFactorEnable { .. }
                | AuthWorkflowSpec::TwoFactorRegenerateRecoveryCodes { .. }
        ),
        #[cfg(feature = "billing")]
        RemoteTapeSpec::BillingWorkflow(s) => {
            matches!(s.action, OrgBillingOp::CreateStripeCheckout { .. })
        }
        #[cfg(feature = "billing")]
        RemoteTapeSpec::RootBillingAdmin(_) => false,
        RemoteTapeSpec::OrgWorkflow(_)
        | RemoteTapeSpec::RootAdmin(_)
        | RemoteTapeSpec::ContainerDeletePurge(_) => false,
    }
}

/// Validates an optional caller-supplied `claimToken` string against `spec`,
/// refusing missing tokens on secret-returning operations before any HTTP
/// request is emitted.
pub(crate) fn validate_claim_token_for_spec(
    spec: &RemoteTapeSpec,
    claim_token: Option<&str>,
) -> Result<Option<[u8; 32]>, (&'static str, String)> {
    let digest = match claim_token {
        None => None,
        Some(token) => Some(validate_claim_token_str(token)?),
    };
    if spec_requires_claim_token(spec) && digest.is_none() {
        return Err((
            "invalid_params",
            format!(
                "{} '{}' requires a 'claimToken' nonce ({MIN_CLAIM_TOKEN_LEN}..={MAX_CLAIM_TOKEN_LEN} characters)",
                spec.workflow_kind(),
                spec.operation_name()
            ),
        ));
    }
    Ok(digest)
}

/// Validates `claimToken` before any HTTP request is emitted, refusing missing
/// tokens on secret-returning operations so committed server secrets can never
/// be silently dropped.
pub(crate) fn parse_claim_token_for_spec(
    spec: &RemoteTapeSpec,
    params: &Value,
) -> Result<Option<[u8; 32]>, (&'static str, String)> {
    let digest = parse_optional_claim_token_digest(params)?;
    if spec_requires_claim_token(spec) && digest.is_none() {
        return Err((
            "invalid_params",
            format!(
                "{} '{}' requires a 'claimToken' nonce ({MIN_CLAIM_TOKEN_LEN}..={MAX_CLAIM_TOKEN_LEN} characters)",
                spec.workflow_kind(),
                spec.operation_name()
            ),
        ));
    }
    Ok(digest)
}

/// Keys stripped from broadcast `syncStatus.lastWorkflowResult` so passive
/// `onSyncStatus` listeners and cross-tab relays never observe secrets.
/// Every operation that emits one of these keys requires `claimToken` via
/// [`spec_requires_claim_token`].
const SENSITIVE_RESULT_KEYS: &[&str] = &[
    "secret",
    "otpauthUri",
    "recoveryCodes",
    "deviceToken",
    "twoFactorDeviceToken",
    "token",
    "wsTicket",
    "pairingToken",
    "pairingSessionHandoff",
    "containerKekBase64",
    "metadataDocumentDekBase64",
    "clientSecret",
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
/// drop, claim, logout, or session clear, and bound to the initiating caller's
/// `claim_token_digest`.
#[derive(Clone)]
pub(crate) struct StoredSensitiveWorkflowResult {
    pub(crate) workflow_id: u64,
    claim_token_digest: [u8; 32],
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
            .finish_non_exhaustive()
    }
}

/// Metadata passed when finalizing a completed remote workflow result.
#[derive(Clone, Copy)]
pub(crate) struct RemoteResultMeta {
    pub(crate) kind: &'static str,
    pub(crate) operation: &'static str,
    pub(crate) workflow_id: Option<u64>,
    pub(crate) claim_token_digest: Option<[u8; 32]>,
}

/// Bounded in-memory FIFO stash of unclaimed sensitive remote workflow results.
#[derive(Debug, Default)]
pub(crate) struct SensitiveWorkflowStash {
    entries: VecDeque<StoredSensitiveWorkflowResult>,
    /// Session the engine renewed on its own. Unlike `entries` it can be claimed
    /// repeatedly: every tab sharing this engine held the replaced token.
    handover: Option<StoredSensitiveWorkflowResult>,
}

impl SensitiveWorkflowStash {
    pub(crate) fn store(
        &mut self,
        workflow_id: u64,
        claim_token_digest: [u8; 32],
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
            claim_token_digest,
            kind,
            operation,
            payload_json: Zeroizing::new(bytes),
        });
    }

    pub(crate) fn take(
        &mut self,
        workflow_id: u64,
        claim_token_digest: &[u8; 32],
    ) -> Option<StoredSensitiveWorkflowResult> {
        if let Some(handover) = self.handover.as_ref().filter(|e| {
            e.workflow_id == workflow_id && ct_eq_32(&e.claim_token_digest, claim_token_digest)
        }) {
            return Some(handover.clone());
        }
        let pos = self.entries.iter().position(|e| {
            e.workflow_id == workflow_id && ct_eq_32(&e.claim_token_digest, claim_token_digest)
        })?;
        self.entries.remove(pos)
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.handover = None;
    }

    /// Keeps a finished session renewal claimable by every host.
    pub(crate) fn retain_for_handover(&mut self, workflow_id: u64) {
        if let Some(pos) = self
            .entries
            .iter()
            .position(|e| e.workflow_id == workflow_id)
        {
            self.handover = self.entries.remove(pos);
        }
    }

    pub(crate) fn clear_handover(&mut self) {
        self.handover = None;
    }

    /// Whether `token` is the one the current handover replaced.
    pub(crate) fn handover_replaced(&self, token: &str) -> bool {
        self.handover
            .as_ref()
            .is_some_and(|e| ct_eq_32(&e.claim_token_digest, &sha256_bytes(token.as_bytes())))
    }

    pub(crate) fn finalize_result(
        &mut self,
        alloc_workflow_id: impl FnOnce() -> u64,
        meta: RemoteResultMeta,
        ok: bool,
        payload: Value,
    ) -> Value {
        if !ok {
            return encode_remote_workflow_result(
                meta.kind,
                meta.operation,
                meta.workflow_id,
                false,
                payload,
            );
        }
        let (sanitized, redacted) = redact_sensitive_workflow_payload(&payload);
        if redacted {
            if let Some(digest) = meta.claim_token_digest {
                let wf_id = meta.workflow_id.unwrap_or_else(alloc_workflow_id);
                self.store(wf_id, digest, meta.kind, meta.operation, &payload);
                return encode_remote_workflow_result_flagged(
                    meta.kind,
                    meta.operation,
                    Some(wf_id),
                    true,
                    sanitized,
                    true,
                );
            }
            // Fail-closed: secrets are still stripped from broadcast status,
            // and without an initiator-supplied claimToken nothing is stashed.
            return encode_remote_workflow_result(
                meta.kind,
                meta.operation,
                meta.workflow_id,
                true,
                sanitized,
            );
        }
        encode_remote_workflow_result(meta.kind, meta.operation, meta.workflow_id, true, payload)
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

/// Encodes a terminal step-limit-exceeded remote workflow error result.
pub(crate) fn encode_step_limit_result(
    kind: &'static str,
    operation: &'static str,
    workflow_id: u64,
    completed: &[RecordedHttpStep],
) -> Value {
    let committed = completed
        .iter()
        .any(RecordedHttpStep::server_may_have_committed);
    let code = if committed {
        "step_limit_outcome_unknown"
    } else {
        "step_limit_exceeded"
    };
    let error =
        format!("remote workflow exceeded maximum of {MAX_REMOTE_WORKFLOW_STEPS} HTTP steps");
    encode_remote_workflow_result(
        kind,
        operation,
        Some(workflow_id),
        false,
        json!({ "error": error, "errorCode": code, "serverMayHaveCommitted": committed }),
    )
}

/// Core one-shot sensitive workflow claim shared by Protobuf and JSON handlers.
pub(crate) fn take_remote_workflow_result_core(
    state: &mut WasmEngineState,
    workflow_id: u64,
    claim_token: &str,
) -> Result<Option<StoredSensitiveWorkflowResult>, (&'static str, String)> {
    if workflow_id == 0 {
        return Err((
            "invalid_params",
            "'workflowId' must be a positive integer".to_owned(),
        ));
    }
    let claim_digest = validate_claim_token_str(claim_token)?;
    let Some(sync) = state.sync.as_mut() else {
        return Ok(None);
    };
    Ok(sync
        .sensitive_workflow_results
        .take(workflow_id, &claim_digest))
}

/// One-shot command: `takeRemoteWorkflowResult`.
///
/// Requires both `workflowId` and the initiator's high-entropy `claimToken`
/// nonce (verified via constant-time SHA-256 comparison). Pops and zeroizes
/// the unredacted sensitive payload directly into the RPC response without
/// broadcasting it on `syncStatus`.
#[cfg(test)]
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
    let claim_token = params
        .get("claimToken")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            (
                "invalid_params",
                format!(
                    "missing 'claimToken' string ({MIN_CLAIM_TOKEN_LEN}..={MAX_CLAIM_TOKEN_LEN} characters)"
                ),
            )
        })?;
    let Some(stored) = take_remote_workflow_result_core(state, workflow_id, claim_token)? else {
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
