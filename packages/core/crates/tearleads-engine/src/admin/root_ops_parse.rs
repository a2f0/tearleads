//! Strict JSON parsers for root ops-health reports and scheduled job/run responses.

use serde_json::Value;

use super::root_ops_types::{
    RootDocumentUpdateCountDrift, RootDocumentUpdateCountsHealth, RootJob, RootJobRunDetail,
    RootJobRunOutputLine, RootJobRunStepError, RootJobRunStepResult, RootJobRunSummary,
    RootJobRunsPage, RootJobSchedule, RootJobStep, RootJobsList, RootOpsHealthReport,
    RootOpsHealthSection, RootPurgeDue, RootPurgeIssue,
};
#[cfg(feature = "billing")]
use super::root_ops_types::{RootSeatSyncIssue, RootTrialEnding, RootTrialExpiryIssue};
use super::wire::{
    opt_str, opt_u64, req_array, req_bool, req_i64, req_non_empty_str, req_obj, req_str, req_u64,
};
use crate::sync::SyncError;

pub(super) fn parse_root_ops_health(value: &Value) -> Result<RootOpsHealthReport, SyncError> {
    let ctx = "root_ops_health";
    let root = req_obj(value, ctx)?;
    #[cfg(feature = "billing")]
    let seat_sync = parse_section(root, "seatSync", parse_seat_sync_issue)?;
    #[cfg(feature = "billing")]
    let trial_expiry = parse_section(root, "trialExpiry", parse_trial_expiry_issue)?;
    let purges = parse_section(root, "purges", parse_purge_issue)?;
    #[cfg(feature = "billing")]
    let trials_ending = parse_section(root, "trialsEnding", parse_trial_ending)?;
    let purges_due = parse_section(root, "purgesDue", parse_purge_due)?;
    let duc_val = root
        .get("documentUpdateCounts")
        .ok_or_else(|| SyncError::protocol("root_ops_health missing documentUpdateCounts"))?;
    let duc_obj = req_obj(duc_val, "root_ops_health.documentUpdateCounts")?;
    let duc_rows = req_array(duc_obj, "rows", "documentUpdateCounts")?
        .iter()
        .map(parse_doc_update_drift)
        .collect::<Result<_, _>>()?;
    Ok(RootOpsHealthReport {
        generated_at: req_str(root, "generatedAt", ctx)?,
        #[cfg(feature = "billing")]
        seat_sync,
        #[cfg(feature = "billing")]
        trial_expiry,
        purges,
        #[cfg(feature = "billing")]
        trials_ending,
        purges_due,
        document_update_counts: RootDocumentUpdateCountsHealth {
            trigger_present: req_bool(duc_obj, "triggerPresent", "documentUpdateCounts")?,
            rows: duc_rows,
            truncated: req_bool(duc_obj, "truncated", "documentUpdateCounts")?,
        },
    })
}

pub(super) fn parse_root_jobs_list(value: &Value) -> Result<RootJobsList, SyncError> {
    let ctx = "root_jobs";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "jobs", ctx)?;
    let jobs = arr.iter().map(parse_root_job).collect::<Result<_, _>>()?;
    Ok(RootJobsList {
        generated_at: req_str(root, "generatedAt", ctx)?,
        jobs,
    })
}

pub(super) fn parse_root_job_runs_page(value: &Value) -> Result<RootJobRunsPage, SyncError> {
    let ctx = "root_job_runs";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "runs", ctx)?;
    let runs = arr
        .iter()
        .map(parse_job_run_summary)
        .collect::<Result<_, _>>()?;
    Ok(RootJobRunsPage {
        runs,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_job_run_detail(value: &Value) -> Result<RootJobRunDetail, SyncError> {
    let ctx = "root_job_run_detail";
    let root = req_obj(value, ctx)?;
    let summary = parse_job_run_summary(value)?;
    let steps = req_array(root, "steps", ctx)?
        .iter()
        .map(parse_job_run_step_result)
        .collect::<Result<_, _>>()?;
    let out_val = root
        .get("output")
        .ok_or_else(|| SyncError::protocol("root_job_run_detail missing output"))?;
    let out_obj = req_obj(out_val, "root_job_run_detail.output")?;
    let lines = req_array(out_obj, "lines", "output")?
        .iter()
        .map(parse_output_line)
        .collect::<Result<_, _>>()?;
    Ok(RootJobRunDetail {
        summary,
        steps,
        output_lines: lines,
        omitted_lines: req_u64(out_obj, "omittedLines", "output")?,
    })
}

fn parse_section<T, F>(
    root: &serde_json::Map<String, Value>,
    key: &str,
    parse_row: F,
) -> Result<RootOpsHealthSection<T>, SyncError>
where
    F: Fn(&Value) -> Result<T, SyncError>,
{
    let val = root
        .get(key)
        .ok_or_else(|| SyncError::Protocol(format!("root_ops_health missing {key}")))?;
    let obj = req_obj(val, key)?;
    let rows = req_array(obj, "rows", key)?
        .iter()
        .map(parse_row)
        .collect::<Result<_, _>>()?;
    Ok(RootOpsHealthSection {
        rows,
        truncated: req_bool(obj, "truncated", key)?,
    })
}

#[cfg(feature = "billing")]
fn parse_seat_sync_issue(value: &Value) -> Result<RootSeatSyncIssue, SyncError> {
    let ctx = "seatSync.row";
    let obj = req_obj(value, ctx)?;
    let conds_arr = req_array(obj, "conditions", ctx)?;
    let mut conditions = Vec::with_capacity(conds_arr.len());
    for item in conds_arr {
        let c = item
            .as_str()
            .filter(|s| matches!(*s, "failing" | "stalled" | "leaseExpired"))
            .ok_or_else(|| SyncError::protocol("invalid seatSync condition"))?;
        conditions.push(c.to_owned());
    }
    Ok(RootSeatSyncIssue {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        conditions,
        attempt_count: req_u64(obj, "attemptCount", ctx)?,
        applied_revision: req_u64(obj, "appliedRevision", ctx)?,
        desired_revision: req_u64(obj, "desiredRevision", ctx)?,
        last_error: opt_str(obj, "lastError", ctx)?,
        last_synced_at: opt_str(obj, "lastSyncedAt", ctx)?,
        lease_expires_at: opt_str(obj, "leaseExpiresAt", ctx)?,
        next_attempt_at: opt_str(obj, "nextAttemptAt", ctx)?,
    })
}

#[cfg(feature = "billing")]
fn parse_trial_expiry_issue(value: &Value) -> Result<RootTrialExpiryIssue, SyncError> {
    let ctx = "trialExpiry.row";
    let obj = req_obj(value, ctx)?;
    Ok(RootTrialExpiryIssue {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        trial_ends_at: req_str(obj, "trialEndsAt", ctx)?,
        attempt_count: req_u64(obj, "attemptCount", ctx)?,
        last_error: opt_str(obj, "lastError", ctx)?,
        next_attempt_at: opt_str(obj, "nextAttemptAt", ctx)?,
        requires_attention: req_bool(obj, "requiresAttention", ctx)?,
    })
}

fn parse_purge_issue(value: &Value) -> Result<RootPurgeIssue, SyncError> {
    let ctx = "purges.row";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if status != "disabled" && status != "deleting" {
        return Err(SyncError::Protocol(format!(
            "invalid purge issue status '{status}'"
        )));
    }
    Ok(RootPurgeIssue {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        status,
        purge_after: opt_str(obj, "purgeAfter", ctx)?,
        purge_started_at: opt_str(obj, "purgeStartedAt", ctx)?,
    })
}

#[cfg(feature = "billing")]
fn parse_trial_ending(value: &Value) -> Result<RootTrialEnding, SyncError> {
    let ctx = "trialsEnding.row";
    let obj = req_obj(value, ctx)?;
    Ok(RootTrialEnding {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        trial_ends_at: req_str(obj, "trialEndsAt", ctx)?,
    })
}

fn parse_purge_due(value: &Value) -> Result<RootPurgeDue, SyncError> {
    let ctx = "purgesDue.row";
    let obj = req_obj(value, ctx)?;
    Ok(RootPurgeDue {
        organization_id: req_non_empty_str(obj, "organizationId", ctx)?,
        disabled_at: opt_str(obj, "disabledAt", ctx)?,
        purge_after: req_str(obj, "purgeAfter", ctx)?,
    })
}

fn parse_doc_update_drift(value: &Value) -> Result<RootDocumentUpdateCountDrift, SyncError> {
    let ctx = "documentUpdateCounts.row";
    let obj = req_obj(value, ctx)?;
    Ok(RootDocumentUpdateCountDrift {
        document_id: req_non_empty_str(obj, "documentId", ctx)?,
        stored_count: req_i64(obj, "storedCount", ctx)?,
        actual_count: req_u64(obj, "actualCount", ctx)?,
    })
}

fn parse_root_job(value: &Value) -> Result<RootJob, SyncError> {
    let ctx = "root_job";
    let obj = req_obj(value, ctx)?;
    let sched_val = obj
        .get("schedule")
        .ok_or_else(|| SyncError::protocol("root_job missing schedule"))?;
    let sched = req_obj(sched_val, "root_job.schedule")?;
    let timezone = req_str(sched, "timezone", "root_job.schedule")?;
    if timezone != "UTC" {
        return Err(SyncError::Protocol(format!(
            "invalid job schedule timezone '{timezone}'"
        )));
    }
    let health = req_str(obj, "health", ctx)?;
    if !matches!(
        health.as_str(),
        "healthy" | "running" | "failing" | "late" | "neverRun"
    ) {
        return Err(SyncError::Protocol(format!(
            "invalid job health '{health}'"
        )));
    }
    let mut steps = Vec::new();
    for s in req_array(obj, "steps", ctx)? {
        let so = req_obj(s, "root_job.step")?;
        steps.push(RootJobStep {
            name: req_non_empty_str(so, "name", "root_job.step")?,
            label: req_non_empty_str(so, "label", "root_job.step")?,
            description: req_str(so, "description", "root_job.step")?,
        });
    }
    let last_run = match obj.get("lastRun") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_job_run_summary(v)?),
    };
    Ok(RootJob {
        id: req_non_empty_str(obj, "id", ctx)?,
        name: req_non_empty_str(obj, "name", ctx)?,
        description: req_str(obj, "description", ctx)?,
        schedule: RootJobSchedule {
            cron: req_non_empty_str(sched, "cron", "root_job.schedule")?,
            description: req_str(sched, "description", "root_job.schedule")?,
            timezone,
            next_run_at: opt_str(sched, "nextRunAt", "root_job.schedule")?,
            previous_run_at: opt_str(sched, "previousRunAt", "root_job.schedule")?,
        },
        steps,
        health,
        last_run,
        last_succeeded_at: opt_str(obj, "lastSucceededAt", ctx)?,
        last_failed_at: opt_str(obj, "lastFailedAt", ctx)?,
    })
}

fn parse_job_run_summary(value: &Value) -> Result<RootJobRunSummary, SyncError> {
    let ctx = "root_job_run_summary";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if !matches!(
        status.as_str(),
        "running" | "succeeded" | "failed" | "abandoned"
    ) {
        return Err(SyncError::Protocol(format!(
            "invalid job run status '{status}'"
        )));
    }
    let failed_arr = req_array(obj, "failedSteps", ctx)?;
    let mut failed_steps = Vec::with_capacity(failed_arr.len());
    for item in failed_arr {
        let s = item
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| SyncError::protocol("failedSteps entries must be non-empty"))?;
        failed_steps.push(s.to_owned());
    }
    Ok(RootJobRunSummary {
        id: req_non_empty_str(obj, "id", ctx)?,
        job_id: req_non_empty_str(obj, "jobId", ctx)?,
        status,
        scheduled_at: req_str(obj, "scheduledAt", ctx)?,
        started_at: req_str(obj, "startedAt", ctx)?,
        finished_at: opt_str(obj, "finishedAt", ctx)?,
        duration_ms: opt_u64(obj, "durationMs", ctx)?,
        failed_steps,
        error: opt_str(obj, "error", ctx)?,
    })
}

fn parse_job_run_step_result(value: &Value) -> Result<RootJobRunStepResult, SyncError> {
    let ctx = "root_job_run_step";
    let obj = req_obj(value, ctx)?;
    let status = req_str(obj, "status", ctx)?;
    if status != "succeeded" && status != "failed" {
        return Err(SyncError::Protocol(format!(
            "invalid job step status '{status}'"
        )));
    }
    let counts_val = obj
        .get("counts")
        .ok_or_else(|| SyncError::protocol("root_job_run_step missing counts"))?;
    let counts_obj = req_obj(counts_val, "root_job_run_step.counts")?;
    let mut counts = tearleads_core::canonical::StringMap::new();
    for (k, v) in counts_obj {
        let n = v
            .as_f64()
            .filter(|x| x.is_finite())
            .ok_or_else(|| SyncError::Protocol(format!("counts.{k} must be a finite number")))?;
        let _ = counts.insert(k.clone(), n);
    }
    let error = match obj.get("error") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let eo = req_obj(v, "root_job_run_step.error")?;
            Some(RootJobRunStepError {
                name: req_str(eo, "name", "root_job_run_step.error")?,
                message: req_str(eo, "message", "root_job_run_step.error")?,
            })
        }
    };
    Ok(RootJobRunStepResult {
        name: req_non_empty_str(obj, "name", ctx)?,
        label: req_non_empty_str(obj, "label", ctx)?,
        status,
        started_at: req_str(obj, "startedAt", ctx)?,
        duration_ms: req_u64(obj, "durationMs", ctx)?,
        counts,
        failed_items: req_u64(obj, "failedItems", ctx)?,
        error,
    })
}

fn parse_output_line(value: &Value) -> Result<RootJobRunOutputLine, SyncError> {
    let ctx = "root_job_run_output_line";
    let obj = req_obj(value, ctx)?;
    let level = req_str(obj, "level", ctx)?;
    if !matches!(level.as_str(), "debug" | "error" | "info" | "log" | "warn") {
        return Err(SyncError::Protocol(format!(
            "invalid job output level '{level}'"
        )));
    }
    Ok(RootJobRunOutputLine {
        at: req_str(obj, "at", ctx)?,
        level,
        step: opt_str(obj, "step", ctx)?,
        text: req_str(obj, "text", ctx)?,
    })
}
