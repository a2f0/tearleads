//! Typed models for root admin ops-health reports (`GET /root/reports/ops-health`)
//! and scheduled jobs/runs inspection (`GET /root/jobs*`).

/// Bounded ops-health report section with truncation flag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOpsHealthSection<T> {
    /// Rows in this section (capped at 50 by the server).
    pub rows: Vec<T>,
    /// Whether additional rows existed beyond the cap.
    pub truncated: bool,
}

/// One Stripe seat-sync issue row in ops-health.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootSeatSyncIssue {
    /// Organization UUID.
    pub organization_id: String,
    /// Conditions (`"failing"`, `"stalled"`, `"leaseExpired"`).
    pub conditions: Vec<String>,
    /// Retry attempt count.
    pub attempt_count: u64,
    /// Last applied revision.
    pub applied_revision: u64,
    /// Desired revision.
    pub desired_revision: u64,
    /// Last error text, if any.
    pub last_error: Option<String>,
    /// Last sync timestamp, if any.
    pub last_synced_at: Option<String>,
    /// Lease expiration timestamp, if any.
    pub lease_expires_at: Option<String>,
    /// Next retry timestamp, if any.
    pub next_attempt_at: Option<String>,
}

/// One overdue trial-expiry issue row in ops-health.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootTrialExpiryIssue {
    /// Organization UUID.
    pub organization_id: String,
    /// Trial end timestamp.
    pub trial_ends_at: String,
    /// Attempt count.
    pub attempt_count: u64,
    /// Last error text, if any.
    pub last_error: Option<String>,
    /// Next attempt timestamp, if any.
    pub next_attempt_at: Option<String>,
    /// Whether repeated failures require operator attention.
    pub requires_attention: bool,
}

/// One overdue or stalled purge issue row in ops-health.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootPurgeIssue {
    /// Organization UUID.
    pub organization_id: String,
    /// `"disabled"` or `"deleting"`.
    pub status: String,
    /// Purge eligibility timestamp, if set.
    pub purge_after: Option<String>,
    /// Purge start timestamp, if started.
    pub purge_started_at: Option<String>,
}

/// One upcoming trial ending row in ops-health.
#[cfg(feature = "billing")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootTrialEnding {
    /// Organization UUID.
    pub organization_id: String,
    /// Trial end timestamp.
    pub trial_ends_at: String,
}

/// One upcoming purge-due row in ops-health.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootPurgeDue {
    /// Organization UUID.
    pub organization_id: String,
    /// Disabled timestamp, if set.
    pub disabled_at: Option<String>,
    /// Scheduled purge timestamp.
    pub purge_after: String,
}

/// One drifted document update-count row in ops-health.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootDocumentUpdateCountDrift {
    /// Document UUID.
    pub document_id: String,
    /// Stored `documents.update_count`.
    pub stored_count: i64,
    /// Actual count in `document_updates`.
    pub actual_count: u64,
}

/// Document update-count trigger and drift health section.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootDocumentUpdateCountsHealth {
    /// Whether `count_document_updates` trigger is present and enabled.
    pub trigger_present: bool,
    /// Drifted document rows.
    pub rows: Vec<RootDocumentUpdateCountDrift>,
    /// Whether more drifted rows exist.
    pub truncated: bool,
}

/// Full ops-health report (`GET /root/reports/ops-health`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootOpsHealthReport {
    /// Report generation timestamp.
    pub generated_at: String,
    /// Stripe seat-sync issues.
    #[cfg(feature = "billing")]
    pub seat_sync: RootOpsHealthSection<RootSeatSyncIssue>,
    /// Overdue trial-expiry issues.
    #[cfg(feature = "billing")]
    pub trial_expiry: RootOpsHealthSection<RootTrialExpiryIssue>,
    /// Overdue or stalled purge issues.
    pub purges: RootOpsHealthSection<RootPurgeIssue>,
    /// Upcoming trials ending within the window.
    #[cfg(feature = "billing")]
    pub trials_ending: RootOpsHealthSection<RootTrialEnding>,
    /// Upcoming purges due within the window.
    pub purges_due: RootOpsHealthSection<RootPurgeDue>,
    /// Document update-count drift & trigger health.
    pub document_update_counts: RootDocumentUpdateCountsHealth,
}

/// Filter for `GET /root/jobs/{jobId}/runs?status=...`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RootJobRunFilter {
    /// Currently running (`"running"`).
    Running,
    /// Succeeded (`"succeeded"`).
    Succeeded,
    /// Failed (`"failed"`).
    Failed,
}

impl RootJobRunFilter {
    /// Wire query string value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }
}

/// Scheduled job step catalog entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobStep {
    /// Step key name.
    pub name: String,
    /// Display label.
    pub label: String,
    /// Description.
    pub description: String,
}

/// Cron schedule metadata for a scheduled job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobSchedule {
    /// 5-field UTC cron expression.
    pub cron: String,
    /// Human-readable description.
    pub description: String,
    /// Always `"UTC"`.
    pub timezone: String,
    /// Next firing timestamp, if any.
    pub next_run_at: Option<String>,
    /// Latest firing timestamp at or before generation, if any.
    pub previous_run_at: Option<String>,
}

/// Summary of one scheduled job run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobRunSummary {
    /// Run row ID.
    pub id: String,
    /// Parent job ID.
    pub job_id: String,
    /// `"running"` | `"succeeded"` | `"failed"` | `"abandoned"`.
    pub status: String,
    /// Scheduled firing timestamp.
    pub scheduled_at: String,
    /// Execution start timestamp.
    pub started_at: String,
    /// Completion timestamp, if finished.
    pub finished_at: Option<String>,
    /// Execution duration in milliseconds, if finished.
    pub duration_ms: Option<u64>,
    /// Step names that failed or reported failed items.
    pub failed_steps: Vec<String>,
    /// Top-level error text, if failed.
    pub error: Option<String>,
}

/// One scheduled job entry in `GET /root/jobs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJob {
    /// Job ID (`^[a-z][a-z0-9-]{0,63}$`).
    pub id: String,
    /// Job display name.
    pub name: String,
    /// Description.
    pub description: String,
    /// Cron schedule metadata.
    pub schedule: RootJobSchedule,
    /// Catalog steps.
    pub steps: Vec<RootJobStep>,
    /// `"healthy"` | `"running"` | `"failing"` | `"late"` | `"neverRun"`.
    pub health: String,
    /// Most recent run summary, if any.
    pub last_run: Option<RootJobRunSummary>,
    /// Latest succeeded run timestamp, if any.
    pub last_succeeded_at: Option<String>,
    /// Latest failed/abandoned run timestamp, if any.
    pub last_failed_at: Option<String>,
}

/// Response from `GET /root/jobs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobsList {
    /// Generation timestamp.
    pub generated_at: String,
    /// Registered scheduled jobs.
    pub jobs: Vec<RootJob>,
}

/// Paged response from `GET /root/jobs/{jobId}/runs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobRunsPage {
    /// Run summaries newest first.
    pub runs: Vec<RootJobRunSummary>,
    /// Cursor for the next page, if any.
    pub next_cursor: Option<String>,
}

/// Error payload attached to one failed job run step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobRunStepError {
    /// Error name.
    pub name: String,
    /// Error message.
    pub message: String,
}

/// One step execution result inside `GET /root/jobs/{jobId}/runs/{runId}`.
#[derive(Debug, Clone, PartialEq)]
pub struct RootJobRunStepResult {
    /// Step key name.
    pub name: String,
    /// Catalog label.
    pub label: String,
    /// `"succeeded"` or `"failed"`.
    pub status: String,
    /// Start timestamp.
    pub started_at: String,
    /// Duration in milliseconds.
    pub duration_ms: u64,
    /// Numeric metric counts keyed by dotted path.
    pub counts: tearleads_core::canonical::StringMap<f64>,
    /// Count of failed items.
    pub failed_items: u64,
    /// Step error, if failed.
    pub error: Option<RootJobRunStepError>,
}

/// One captured output log line from a job run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootJobRunOutputLine {
    /// Timestamp.
    pub at: String,
    /// `"debug"` | `"error"` | `"info"` | `"log"` | `"warn"`.
    pub level: String,
    /// Step name, if emitted within a step.
    pub step: Option<String>,
    /// Log text.
    pub text: String,
}

/// Detailed job run response from `GET /root/jobs/{jobId}/runs/{runId}`.
#[derive(Debug, Clone, PartialEq)]
pub struct RootJobRunDetail {
    /// Summary fields.
    pub summary: RootJobRunSummary,
    /// Per-step execution outcomes.
    pub steps: Vec<RootJobRunStepResult>,
    /// Captured log lines.
    pub output_lines: Vec<RootJobRunOutputLine>,
    /// Count of omitted lines beyond the output cap.
    pub omitted_lines: u64,
}

/// Query filters for `GET /root/jobs/{jobId}/runs`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RootJobRunsQuery {
    /// Opaque pagination cursor.
    pub cursor: Option<String>,
    /// Page size (`1..=200`).
    pub limit: Option<u32>,
    /// Optional status filter.
    pub status: Option<RootJobRunFilter>,
}
