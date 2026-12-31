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
    JsonObjReader, map_json_array, opt_str, req_array, req_bool, req_obj, req_str, req_u64,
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
    let duc_rows = map_json_array(
        req_array(duc_obj, "rows", "documentUpdateCounts")?,
        parse_doc_update_drift,
    )?;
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
    let jobs = map_json_array(arr, parse_root_job)?;
    Ok(RootJobsList {
        generated_at: req_str(root, "generatedAt", ctx)?,
        jobs,
    })
}

pub(super) fn parse_root_job_runs_page(value: &Value) -> Result<RootJobRunsPage, SyncError> {
    let ctx = "root_job_runs";
    let root = req_obj(value, ctx)?;
    let arr = req_array(root, "runs", ctx)?;
    let runs = map_json_array(arr, parse_job_run_summary)?;
    Ok(RootJobRunsPage {
        runs,
        next_cursor: opt_str(root, "nextCursor", ctx)?,
    })
}

pub(super) fn parse_root_job_run_detail(value: &Value) -> Result<RootJobRunDetail, SyncError> {
    let ctx = "root_job_run_detail";
    let root = req_obj(value, ctx)?;
    let summary = parse_job_run_summary(value)?;
    let steps = map_json_array(req_array(root, "steps", ctx)?, parse_job_run_step_result)?;
    let out_val = root
        .get("output")
        .ok_or_else(|| SyncError::protocol("root_job_run_detail missing output"))?;
    let out_obj = req_obj(out_val, "root_job_run_detail.output")?;
    let lines = map_json_array(req_array(out_obj, "lines", "output")?, parse_output_line)?;
    Ok(RootJobRunDetail {
        summary,
        steps,
        output_lines: lines,
        omitted_lines: req_u64(out_obj, "omittedLines", "output")?,
    })
}

#[inline(never)]
fn parse_section_header<'a>(
    root: &'a serde_json::Map<String, Value>,
    key: &str,
) -> Result<(&'a [Value], bool), SyncError> {
    let val = root
        .get(key)
        .ok_or_else(|| SyncError::Protocol(format!("root_ops_health missing {key}")))?;
    let obj = req_obj(val, key)?;
    Ok((
        req_array(obj, "rows", key)?,
        req_bool(obj, "truncated", key)?,
    ))
}

fn parse_section<T>(
    root: &serde_json::Map<String, Value>,
    key: &str,
    parse_row: fn(&Value) -> Result<T, SyncError>,
) -> Result<RootOpsHealthSection<T>, SyncError> {
    let (raw_rows, truncated) = parse_section_header(root, key)?;
    Ok(RootOpsHealthSection {
        rows: map_json_array(raw_rows, parse_row)?,
        truncated,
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootSeatSyncIssue {
        organization_id: r.req_non_empty_str("organizationId"),
        conditions,
        attempt_count: r.req_u64("attemptCount"),
        applied_revision: r.req_u64("appliedRevision"),
        desired_revision: r.req_u64("desiredRevision"),
        last_error: r.opt_str("lastError"),
        last_synced_at: r.opt_str("lastSyncedAt"),
        lease_expires_at: r.opt_str("leaseExpiresAt"),
        next_attempt_at: r.opt_str("nextAttemptAt"),
    };
    r.finish(rec)
}

#[cfg(feature = "billing")]
fn parse_trial_expiry_issue(value: &Value) -> Result<RootTrialExpiryIssue, SyncError> {
    let ctx = "trialExpiry.row";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootTrialExpiryIssue {
        organization_id: r.req_non_empty_str("organizationId"),
        trial_ends_at: r.req_str("trialEndsAt"),
        attempt_count: r.req_u64("attemptCount"),
        last_error: r.opt_str("lastError"),
        next_attempt_at: r.opt_str("nextAttemptAt"),
        requires_attention: r.req_bool("requiresAttention"),
    };
    r.finish(rec)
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootPurgeIssue {
        organization_id: r.req_non_empty_str("organizationId"),
        status,
        purge_after: r.opt_str("purgeAfter"),
        purge_started_at: r.opt_str("purgeStartedAt"),
    };
    r.finish(rec)
}

#[cfg(feature = "billing")]
fn parse_trial_ending(value: &Value) -> Result<RootTrialEnding, SyncError> {
    let ctx = "trialsEnding.row";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootTrialEnding {
        organization_id: r.req_non_empty_str("organizationId"),
        trial_ends_at: r.req_str("trialEndsAt"),
    };
    r.finish(rec)
}

fn parse_purge_due(value: &Value) -> Result<RootPurgeDue, SyncError> {
    let ctx = "purgesDue.row";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootPurgeDue {
        organization_id: r.req_non_empty_str("organizationId"),
        disabled_at: r.opt_str("disabledAt"),
        purge_after: r.req_str("purgeAfter"),
    };
    r.finish(rec)
}

fn parse_doc_update_drift(value: &Value) -> Result<RootDocumentUpdateCountDrift, SyncError> {
    let ctx = "documentUpdateCounts.row";
    let obj = req_obj(value, ctx)?;
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootDocumentUpdateCountDrift {
        document_id: r.req_non_empty_str("documentId"),
        stored_count: r.req_i64("storedCount"),
        actual_count: r.req_u64("actualCount"),
    };
    r.finish(rec)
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
        let mut sr = JsonObjReader::new(so, "root_job.step");
        let step = RootJobStep {
            name: sr.req_non_empty_str("name"),
            label: sr.req_non_empty_str("label"),
            description: sr.req_str("description"),
        };
        steps.push(sr.finish(step)?);
    }
    let last_run = match obj.get("lastRun") {
        None | Some(Value::Null) => None,
        Some(v) => Some(parse_job_run_summary(v)?),
    };
    let mut r = JsonObjReader::new(obj, ctx);
    let id = r.req_non_empty_str("id");
    let name = r.req_non_empty_str("name");
    let description = r.req_str("description");
    r.check()?;
    let mut sr = JsonObjReader::new(sched, "root_job.schedule");
    let schedule = RootJobSchedule {
        cron: sr.req_non_empty_str("cron"),
        description: sr.req_str("description"),
        timezone,
        next_run_at: sr.opt_str("nextRunAt"),
        previous_run_at: sr.opt_str("previousRunAt"),
    };
    let schedule = sr.finish(schedule)?;
    let rec = RootJob {
        id,
        name,
        description,
        schedule,
        steps,
        health,
        last_run,
        last_succeeded_at: r.opt_str("lastSucceededAt"),
        last_failed_at: r.opt_str("lastFailedAt"),
    };
    r.finish(rec)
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootJobRunSummary {
        id: r.req_non_empty_str("id"),
        job_id: r.req_non_empty_str("jobId"),
        status,
        scheduled_at: r.req_str("scheduledAt"),
        started_at: r.req_str("startedAt"),
        finished_at: r.opt_str("finishedAt"),
        duration_ms: r.opt_u64("durationMs"),
        failed_steps,
        error: r.opt_str("error"),
    };
    r.finish(rec)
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
            let mut er = JsonObjReader::new(eo, "root_job_run_step.error");
            let err_rec = RootJobRunStepError {
                name: er.req_str("name"),
                message: er.req_str("message"),
            };
            Some(er.finish(err_rec)?)
        }
    };
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootJobRunStepResult {
        name: r.req_non_empty_str("name"),
        label: r.req_non_empty_str("label"),
        status,
        started_at: r.req_str("startedAt"),
        duration_ms: r.req_u64("durationMs"),
        counts,
        failed_items: r.req_u64("failedItems"),
        error,
    };
    r.finish(rec)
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
    let mut r = JsonObjReader::new(obj, ctx);
    let rec = RootJobRunOutputLine {
        at: r.req_str("at"),
        level,
        step: r.opt_str("step"),
        text: r.req_str("text"),
    };
    r.finish(rec)
}
