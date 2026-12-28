//! Explicit state machine and controller for active-organization background
//! policy warming (#3424).

const FIRST_RETRY_MS: u64 = 10_000;
const LONGEST_RETRY_MS: u64 = 60_000;

/// Closed lifecycle state of active-organization background policy warming.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum OrgPolicyWarmStatus {
    /// Nothing due to warm.
    #[default]
    Idle,
    /// Active organization may have unwarmed policy history or directories.
    Due,
    /// Background warm pass `pass` is running; `again` records a change mid-pass
    /// and `attempts` carries prior consecutive retry count across `Resting -> Warming`.
    Warming {
        pass: u64,
        again: bool,
        attempts: u32,
    },
    /// Transient failure backoff until `retry_at_ms`.
    Resting { retry_at_ms: u64, attempts: u32 },
}

/// Typed events driving [`OrgPolicyWarmStatus::next`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OrgPolicyWarmEvent {
    Changed,
    Started {
        pass: u64,
    },
    Interrupted {
        pass: u64,
    },
    Finished {
        pass: u64,
        retry_at_ms: Option<u64>,
        attempts: u32,
    },
    Cleared,
}

impl OrgPolicyWarmStatus {
    /// Pure exhaustive transition function for active-organization policy warming.
    #[must_use]
    pub(crate) const fn next(self, event: OrgPolicyWarmEvent) -> Self {
        match event {
            OrgPolicyWarmEvent::Cleared => Self::Idle,
            OrgPolicyWarmEvent::Changed => match self {
                Self::Warming { pass, attempts, .. } => Self::Warming {
                    pass,
                    again: true,
                    attempts,
                },
                Self::Idle | Self::Due | Self::Resting { .. } => Self::Due,
            },
            OrgPolicyWarmEvent::Started { pass } => Self::Warming {
                pass,
                again: false,
                attempts: self.attempts(),
            },
            OrgPolicyWarmEvent::Interrupted { pass } if self.is_warming(pass) => Self::Due,
            OrgPolicyWarmEvent::Finished {
                pass,
                retry_at_ms,
                attempts,
            } if self.is_warming(pass) => match self {
                Self::Warming { again: true, .. } => Self::Due,
                _ => match retry_at_ms {
                    Some(at_ms) => Self::Resting {
                        retry_at_ms: at_ms,
                        attempts,
                    },
                    None => Self::Idle,
                },
            },
            OrgPolicyWarmEvent::Interrupted { .. } | OrgPolicyWarmEvent::Finished { .. } => self,
        }
    }

    pub(super) const fn is_warming(self, asked: u64) -> bool {
        matches!(self, Self::Warming { pass, .. } if pass == asked)
    }

    const fn attempts(self) -> u32 {
        match self {
            Self::Resting { attempts, .. } | Self::Warming { attempts, .. } => attempts,
            Self::Idle | Self::Due => 0,
        }
    }

    pub(super) const fn due_at_ms(self) -> Option<u64> {
        match self {
            Self::Idle | Self::Warming { .. } => None,
            Self::Due => Some(0),
            Self::Resting { retry_at_ms, .. } => Some(retry_at_ms),
        }
    }
}

/// Outcome of one background policy warm pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PolicyWarmOutcome {
    /// Warm pass completed (or hit a terminal refusal) for the named org head hash.
    Settled {
        org_state_hash: Option<String>,
        want_group_names: bool,
    },
    /// Blocked solely on unpinned signers; retry automatically once `trust_epoch` moves.
    Unpinned {
        org_state_hash: String,
        trust_epoch: u64,
    },
    /// Transient failure (offline, 5xx, 2FA); retry with backoff.
    Retry,
}

/// Closed settlement state for the active organization's policy head hash.
#[derive(Debug, Clone, PartialEq, Eq)]
enum WarmSettlement {
    /// Policy history & directories are settled for `(org_id, org_state_hash)`.
    Settled {
        org_id: String,
        org_state_hash: String,
    },
    /// Blocked solely on unpinned signers at `trust_epoch`; retries automatically
    /// once `trust_epoch` advances.
    AwaitingTrust {
        org_id: String,
        org_state_hash: String,
        trust_epoch: u64,
    },
}

impl WarmSettlement {
    fn org_id(&self) -> &str {
        match self {
            Self::Settled { org_id, .. } | Self::AwaitingTrust { org_id, .. } => org_id,
        }
    }

    fn matches(&self, organization_id: &str, state_hash: &str, current_epoch: u64) -> bool {
        match self {
            Self::Settled {
                org_id,
                org_state_hash,
            } => org_id == organization_id && org_state_hash == state_hash,
            Self::AwaitingTrust {
                org_id,
                org_state_hash,
                trust_epoch,
            } => {
                org_id == organization_id
                    && org_state_hash == state_hash
                    && *trust_epoch == current_epoch
            }
        }
    }

    const fn is_stale_trust(&self, current_epoch: u64) -> bool {
        matches!(self, Self::AwaitingTrust { trust_epoch, .. } if *trust_epoch != current_epoch)
    }
}

/// Session-scoped controller for warming only the active organization's latest
/// policy history window (up to 32 versions + cited groups + custom group names).
#[derive(Debug, Default)]
pub(crate) struct ActiveOrgPolicyWarmer {
    target_org_id: Option<String>,
    pub(super) status: OrgPolicyWarmStatus,
    settled_org_state: Option<WarmSettlement>,
    passes: u64,
}

impl ActiveOrgPolicyWarmer {
    pub(crate) fn want(&mut self, organization_id: &str) {
        if self.target_org_id.as_deref() != Some(organization_id) {
            self.target_org_id = Some(organization_id.to_owned());
            self.settled_org_state = None;
            self.status = self
                .status
                .next(OrgPolicyWarmEvent::Cleared)
                .next(OrgPolicyWarmEvent::Changed);
            return;
        }
        self.status = self.status.next(OrgPolicyWarmEvent::Changed);
    }

    pub(crate) fn start_over(&mut self, organization_id: &str) {
        if self
            .settled_org_state
            .as_ref()
            .is_some_and(|s| s.org_id() == organization_id)
        {
            self.settled_org_state = None;
        }
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self
                .status
                .next(OrgPolicyWarmEvent::Cleared)
                .next(OrgPolicyWarmEvent::Changed);
        }
    }

    pub(crate) fn clear_org(&mut self, organization_id: &str) {
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.clear();
        }
    }

    pub(crate) fn clear(&mut self) {
        self.target_org_id = None;
        self.settled_org_state = None;
        self.status = self.status.next(OrgPolicyWarmEvent::Cleared);
    }

    pub(crate) fn handed_over(mut self) -> Self {
        if let OrgPolicyWarmStatus::Warming { pass, .. } = self.status {
            self.status = self.status.next(OrgPolicyWarmEvent::Interrupted { pass });
        }
        self
    }

    pub(super) fn is_settled(
        &self,
        organization_id: &str,
        org_state_hash: &str,
        trust_epoch: u64,
    ) -> bool {
        self.settled_org_state
            .as_ref()
            .is_some_and(|s| s.matches(organization_id, org_state_hash, trust_epoch))
    }

    pub(crate) fn on_trust_epoch_advanced(&mut self, trust_epoch: u64) {
        if self
            .settled_org_state
            .as_ref()
            .is_some_and(|s| s.is_stale_trust(trust_epoch))
        {
            self.settled_org_state = None;
            self.status = self.status.next(OrgPolicyWarmEvent::Changed);
        }
    }

    pub(super) fn mark_settled_idle(
        &mut self,
        organization_id: &str,
        org_state_hash: Option<String>,
    ) {
        if let Some(hash) = org_state_hash {
            self.settled_org_state = Some(WarmSettlement::Settled {
                org_id: organization_id.to_owned(),
                org_state_hash: hash,
            });
        }
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self.status.next(OrgPolicyWarmEvent::Cleared);
        }
    }

    pub(super) fn start(&mut self) -> u64 {
        self.passes += 1;
        let pass = self.passes;
        self.status = self.status.next(OrgPolicyWarmEvent::Started { pass });
        pass
    }

    pub(crate) fn is_current(&self, organization_id: &str, pass: u64) -> bool {
        self.target_org_id.as_deref() == Some(organization_id) && self.status.is_warming(pass)
    }

    pub(crate) fn interrupt(&mut self, organization_id: &str, pass: u64) {
        if self.target_org_id.as_deref() == Some(organization_id) {
            self.status = self.status.next(OrgPolicyWarmEvent::Interrupted { pass });
        }
    }

    pub(super) fn rest(&mut self, organization_id: &str, now_ms: u64) {
        if self.target_org_id.as_deref() != Some(organization_id) {
            return;
        }
        let pass = self.start();
        let _ = self.finish(organization_id, pass, &PolicyWarmOutcome::Retry, now_ms);
    }

    pub(crate) fn finish(
        &mut self,
        organization_id: &str,
        pass: u64,
        outcome: &PolicyWarmOutcome,
        now_ms: u64,
    ) -> bool {
        if self.target_org_id.as_deref() != Some(organization_id) || !self.status.is_warming(pass) {
            return false;
        }
        match outcome {
            PolicyWarmOutcome::Settled { org_state_hash, .. } => {
                if let Some(hash) = org_state_hash {
                    self.settled_org_state = Some(WarmSettlement::Settled {
                        org_id: organization_id.to_owned(),
                        org_state_hash: hash.clone(),
                    });
                }
                self.status = self.status.next(OrgPolicyWarmEvent::Finished {
                    pass,
                    retry_at_ms: None,
                    attempts: 0,
                });
            }
            PolicyWarmOutcome::Unpinned {
                org_state_hash,
                trust_epoch,
            } => {
                self.settled_org_state = Some(WarmSettlement::AwaitingTrust {
                    org_id: organization_id.to_owned(),
                    org_state_hash: org_state_hash.clone(),
                    trust_epoch: *trust_epoch,
                });
                self.status = self.status.next(OrgPolicyWarmEvent::Finished {
                    pass,
                    retry_at_ms: None,
                    attempts: 0,
                });
            }
            PolicyWarmOutcome::Retry => {
                let attempts = self.status.attempts().saturating_add(1);
                let delay = FIRST_RETRY_MS
                    .saturating_mul(1 << attempts.saturating_sub(1).min(8))
                    .min(LONGEST_RETRY_MS);
                self.status = self.status.next(OrgPolicyWarmEvent::Finished {
                    pass,
                    retry_at_ms: Some(now_ms.saturating_add(delay)),
                    attempts,
                });
            }
        }
        true
    }

    pub(super) fn next_due(
        &self,
        trust_epoch: u64,
        is_admitted: impl Fn(&str) -> bool,
    ) -> Option<(&str, u64)> {
        let org_id = self.target_org_id.as_deref()?;
        if !is_admitted(org_id) {
            return None;
        }
        if let Some(at_ms) = self.status.due_at_ms() {
            return Some((org_id, at_ms));
        }
        let unpinned_stale = matches!(self.status, OrgPolicyWarmStatus::Idle)
            && self
                .settled_org_state
                .as_ref()
                .is_some_and(|s| s.org_id() == org_id && s.is_stale_trust(trust_epoch));
        unpinned_stale.then_some((org_id, 0))
    }
}
