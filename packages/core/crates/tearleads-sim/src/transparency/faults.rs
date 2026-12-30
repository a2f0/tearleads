//! Adversarial transparency fault-injection schedule and audit telemetry
//! for [`crate::SimServer`].

use std::collections::BTreeMap;

/// Adversarial transparency behavior injected by [`crate::SimServer`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransparencyFault {
    /// Omit `transparencyProof` from the 2xx response body.
    OmitProof,
    /// Serve a genuinely signed+witnessed checkpoint at an earlier `tree_size`
    /// (`< client's durable pin`) to exercise rollback detection.
    RollbackToTreeSize(u64),
    /// Sign a conflicting checkpoint at `at_tree_size` (or current tree size)
    /// using the real ML-DSA-87 log key, with an alternate forged `logRoot`
    /// derived from `branch_tag`.
    SplitViewEquivocation {
        /// Target tree size (`None` uses the log's current tree size).
        at_tree_size: Option<u64>,
        /// Distinguishing tag hashed into the forged root (`Branch A` vs `Branch B`).
        branch_tag: String,
        /// When `true`, also cosigns the forked checkpoint with the real pinned witness key(s).
        cosign_witness: bool,
    },
    /// Corrupt one inclusion proof audit path hash (fail-closed refusal, zero incidents).
    TamperInclusionProof,
    /// Corrupt the client consistency proof hash.
    TamperConsistencyProof,
    /// Replace the bundle's `logId` with an unpinned log ID.
    WrongLogId(String),
    /// Freeze the witness cosignature timestamp at `timestamp_unix_seconds`
    /// (and optionally cap `witnessed_checkpoint` at `frozen_witnessed_tree_size`).
    FreezeWitness {
        /// Fixed Unix epoch seconds stamped on the witness cosignature.
        timestamp_unix_seconds: u64,
        /// Optional cap on the witnessed tree size (`None` witnesses the current tree size).
        frozen_witnessed_tree_size: Option<u64>,
    },
    /// Keep `witnessed_checkpoint` pinned at an older `witnessed_tree_size`
    /// while re-cosigning it with a fresh timestamp (`now_unix_seconds`), so
    /// the bounded unwitnessed suffix (`> 24h`) can be tested even on a ticking witness.
    LagWitnessAtTreeSize {
        /// Fixed older tree size that continues receiving fresh cosignatures.
        witnessed_tree_size: u64,
    },
    /// Corrupt `nodeHashes` on `/transparency/logs/{logId}/proofs/consistency`.
    TamperConsistencyBridgeResponse,
    /// Fail `/transparency/logs/{logId}/proofs/consistency` with an HTTP error status.
    FailConsistencyBridgeHttp(u16),
}

impl TransparencyFault {
    /// Returns `true` for faults targeting `/transparency/logs/.../proofs/consistency`.
    #[must_use]
    pub const fn is_bridge_fault(&self) -> bool {
        matches!(
            self,
            Self::TamperConsistencyBridgeResponse | Self::FailConsistencyBridgeHttp(_)
        )
    }
}

/// Scoped fault rule matching optional device name, path filter, and trigger count.
#[derive(Debug, Clone)]
pub struct TransparencyFaultRule {
    /// Optional device name filter (`None` matches every device).
    pub device_id: Option<String>,
    /// Optional request path substring filter (`None` matches every route).
    pub path_contains: Option<String>,
    /// Optional exact request pathname filter (before `?`).
    pub exact_path: Option<String>,
    /// Remaining trigger count (`None` = persistent until cleared).
    pub remaining: Option<u32>,
    /// Adversarial behavior to apply when matched.
    pub fault: TransparencyFault,
}

impl TransparencyFaultRule {
    /// Creates a persistent fault rule matching all devices and routes.
    #[must_use]
    pub const fn persistent(fault: TransparencyFault) -> Self {
        Self {
            device_id: None,
            path_contains: None,
            exact_path: None,
            remaining: None,
            fault,
        }
    }

    /// Creates a one-shot fault rule firing once on the next matching request.
    #[must_use]
    pub const fn once(fault: TransparencyFault) -> Self {
        Self {
            device_id: None,
            path_contains: None,
            exact_path: None,
            remaining: Some(1),
            fault,
        }
    }

    /// Restricts this rule to a specific simulated device name.
    #[must_use]
    pub fn for_device(mut self, device_id: impl Into<String>) -> Self {
        self.device_id = Some(device_id.into());
        self
    }

    /// Restricts this rule to requests whose path contains `needle`.
    #[must_use]
    pub fn for_path(mut self, needle: impl Into<String>) -> Self {
        self.path_contains = Some(needle.into());
        self
    }

    /// Restricts this rule to requests whose pathname (excluding query) equals `pathname`.
    #[must_use]
    pub fn for_exact_path(mut self, pathname: impl Into<String>) -> Self {
        self.exact_path = Some(pathname.into());
        self
    }

    /// Sets an exact finite trigger count.
    #[must_use]
    pub const fn times(mut self, count: u32) -> Self {
        self.remaining = Some(count);
        self
    }

    fn matches(&self, device_id: &str, path: &str, want_bridge: bool) -> bool {
        if self.fault.is_bridge_fault() != want_bridge {
            return false;
        }
        if self.remaining == Some(0) {
            return false;
        }
        if let Some(ref target) = self.device_id
            && target != device_id
        {
            return false;
        }
        if let Some(ref exact) = self.exact_path {
            let pathname = path.split('?').next().unwrap_or(path);
            if pathname != exact.as_str() {
                return false;
            }
        }
        if let Some(ref needle) = self.path_contains
            && !path.contains(needle.as_str())
        {
            return false;
        }
        true
    }
}

/// Finds and consumes (if finite) the first matching fault rule.
pub(crate) fn take_matching_fault(
    rules: &mut Vec<TransparencyFaultRule>,
    device_id: &str,
    path: &str,
    want_bridge: bool,
) -> Option<TransparencyFault> {
    let idx = rules
        .iter()
        .position(|r| r.matches(device_id, path, want_bridge))?;
    let entry = rules.get_mut(idx)?;
    let fault = entry.fault.clone();
    let exhausted = if let Some(rem) = entry.remaining.as_mut() {
        *rem = rem.saturating_sub(1);
        *rem == 0
    } else {
        false
    };
    if exhausted {
        let _ = rules.remove(idx);
    }
    Some(fault)
}

/// Telemetry counters recorded by the simulated transparency server.
#[derive(Debug, Clone, Default)]
pub struct SimTransparencyAudit {
    /// Total 2xx responses to which `transparencyProof` was attached.
    pub envelopes_attached: u64,
    /// Total requests that carried a valid `X-Tearleads-Known-Checkpoints` header.
    pub seen_known_checkpoints_headers: u64,
    /// Total `GET /transparency/logs/{logId}/proofs/inclusion` queries served.
    pub inclusion_queries_served: u64,
    /// Total `GET /transparency/logs/{logId}/proofs/consistency` queries served.
    pub consistency_queries_served: u64,
    /// Total adversarial transparency faults injected.
    pub faults_injected: u64,
    /// Total internal proof-generation or leaf-append failures (MUST stay `0` in tests).
    pub internal_proof_errors: u64,
    /// Highest tree size served to each simulated device.
    pub max_served_tree_size_by_device: BTreeMap<String, u64>,
}
