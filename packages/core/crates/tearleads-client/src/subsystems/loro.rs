//! Judges of Loro windows that an ended lifetime left behind, and the isolation of
//! the updates in them.

use tearleads_core::canonical::StringSet;

/// Kind of Loro window (`read` vs `history`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoroWindowKind {
    /// Sync/metadata read window.
    Read,
    /// Viewer history rebuild window (never charged).
    History,
}

/// Verdict for an orphaned Loro window left by an ended lifetime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrphanVerdict {
    /// Single-update window attributed to one update.
    Count {
        /// Sole update ID in the window.
        update_id: String,
    },
    /// Multi-update or already-failed lifetime window; isolate suspects one by one.
    Isolate {
        /// Suspect update IDs in server order.
        suspects: Vec<String>,
    },
    /// Unattributed (hidden page, mismatched judge/document, history, or empty).
    Discard,
}

/// Orphaned Loro read/history window left behind by an ended lifetime.
pub struct OrphanWindow<'a> {
    /// Whether a death inside this window counts toward voiding.
    pub counts: bool,
    /// Document ID the window belongs to.
    pub document_id: &'a str,
    /// Judge identifier that recorded the window.
    pub judge: &'a str,
    /// Read vs. history window kind.
    pub kind: LoroWindowKind,
    /// Server-ordered update IDs covered by the window.
    pub update_ids: &'a [String],
}

tearleads_core::debug_fields! { OrphanWindow<'_> { .. } }

/// Claiming context evaluating an [`OrphanWindow`].
pub struct OrphanClaimContext<'a> {
    /// Document ID currently being claimed.
    pub document_id: &'a str,
    /// Whether the claiming lifetime ended in a failure state.
    pub ended_failed: bool,
    /// Whether the claiming lifetime ended while hidden.
    pub ended_hidden: bool,
    /// Judge identifier evaluating the claim.
    pub judge: &'a str,
}

tearleads_core::debug_fields! { OrphanClaimContext<'_> { .. } }

/// Judges an orphaned Loro window against its claim context.
#[must_use]
pub fn judge_orphan_window(
    window: &OrphanWindow<'_>,
    context: &OrphanClaimContext<'_>,
) -> OrphanVerdict {
    if context.ended_hidden
        || window.judge != context.judge
        || window.document_id != context.document_id
        || window.update_ids.is_empty()
    {
        return OrphanVerdict::Discard;
    }
    let charged = window.counts && !context.ended_failed;
    match window.kind {
        LoroWindowKind::History => OrphanVerdict::Discard,
        LoroWindowKind::Read => {
            if charged
                && window.update_ids.len() == 1
                && let Some(only) = window.update_ids.first()
            {
                OrphanVerdict::Count {
                    update_id: only.clone(),
                }
            } else {
                OrphanVerdict::Isolate {
                    suspects: window.update_ids.to_vec(),
                }
            }
        }
    }
}

/// Single-update Loro isolation state for one document scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoroIsolation {
    /// Normal page size.
    Free,
    /// Reading one update per page until all `suspects` pass or a pull completes.
    Isolating {
        /// Document ID under isolation.
        document_id: String,
        /// Deduplicated remaining suspect update IDs in encounter order.
        suspects: Vec<String>,
    },
}

/// Pure transition for [`LoroIsolation`].
#[must_use]
pub fn transition_loro_isolation(
    state: LoroIsolation,
    is_orphan_isolated: bool,
    event_document_id: &str,
    event_update_ids: &[String],
    pull_completed: bool,
) -> LoroIsolation {
    if is_orphan_isolated {
        let mut seen = StringSet::new();
        let mut suspects = Vec::new();
        if let LoroIsolation::Isolating {
            document_id,
            suspects: existing,
        } = state
            && document_id == event_document_id
        {
            for id in existing {
                if seen.insert(id.clone()) {
                    suspects.push(id);
                }
            }
        }
        for id in event_update_ids {
            if seen.insert(id.clone()) {
                suspects.push(id.clone());
            }
        }
        if suspects.is_empty() {
            LoroIsolation::Free
        } else {
            LoroIsolation::Isolating {
                document_id: event_document_id.to_owned(),
                suspects,
            }
        }
    } else {
        let LoroIsolation::Isolating {
            document_id,
            suspects,
        } = state
        else {
            return LoroIsolation::Free;
        };
        if document_id != event_document_id || pull_completed {
            return LoroIsolation::Free;
        }
        let passed: tearleads_core::canonical::StringSet =
            event_update_ids.iter().map(String::as_str).collect();
        let remaining: Vec<String> = suspects
            .into_iter()
            .filter(|id| !passed.contains(id.as_str()))
            .collect();
        if remaining.is_empty() {
            LoroIsolation::Free
        } else {
            LoroIsolation::Isolating {
                document_id,
                suspects: remaining,
            }
        }
    }
}
