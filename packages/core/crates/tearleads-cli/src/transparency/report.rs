//! Human-readable and `--json` output formatters for `tearleads transparency`.

use serde_json::{Value, json};
use tearleads_client::repos::transparency_pins::TransparencyLogPin;
use tearleads_core::transparency::{TransparencyTrustManifest, TrustedTransparencyLog};

use crate::error::CliError;
use crate::io_ctx::{CliIo, printable};

use super::audit::TransparencyAuditReport;

pub(super) fn write_manifest_report<I: CliIo>(
    manifest: &TransparencyTrustManifest,
    source: &str,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let shards: Vec<Value> = manifest
            .org_shards
            .iter()
            .map(|(org_id, log)| {
                let mut obj = trusted_log_summary_json(log);
                if let Some(map) = obj.as_object_mut() {
                    let _ = map.insert("organizationId".to_owned(), json!(org_id));
                }
                obj
            })
            .collect();
        let payload = json!({
            "status": "valid",
            "source": source,
            "version": manifest.version,
            "tier": manifest.tier.as_str(),
            "globalLog": trusted_log_summary_json(&manifest.global_log),
            "orgShards": shards,
        });
        io.write_stdout_line(&payload.to_string())?;
        return Ok(());
    }

    io.write_stdout_line(&printable(&format!(
        "Transparency trust manifest valid ({source})"
    )))?;
    io.write_stdout_line(&format!("version       {}", manifest.version))?;
    io.write_stdout_line(&format!("tier          {}", manifest.tier.as_str()))?;
    write_log_summary_lines("globalLog", &manifest.global_log, io)?;
    io.write_stdout_line(&format!("orgShards     {}", manifest.org_shards.len()))?;
    for (org_id, shard) in &manifest.org_shards {
        write_log_summary_lines(&format!("shard[{org_id}]"), shard, io)?;
    }
    Ok(())
}

fn trusted_log_summary_json(log: &TrustedTransparencyLog) -> Value {
    let witness_ids: Vec<&str> = log
        .witnesses
        .iter()
        .map(|w| w.witness_id.as_str())
        .collect();
    json!({
        "logId": log.log_id,
        "logKeyFingerprint": log.log_key_fingerprint(),
        "hasC2spEd25519Key": log.c2sp_ed25519_public_key.is_some(),
        "genesisTreeSize": log.genesis_anchor.tree_size,
        "genesisLogRoot": log.genesis_anchor.log_root,
        "hasSourceCheckpoint": log.genesis_anchor.source_checkpoint.is_some(),
        "requiredWitnesses": log.required_witnesses,
        "totalWitnesses": log.witnesses.len(),
        "maxColludingFaults": log.max_colluding_faults,
        "witnessIds": witness_ids,
    })
}

fn write_log_summary_lines<I: CliIo>(
    label: &str,
    log: &TrustedTransparencyLog,
    io: &mut I,
) -> Result<(), CliError> {
    let fp = log.log_key_fingerprint();
    let short_fp: String = fp.chars().take(12).collect();
    let witnesses: Vec<&str> = log
        .witnesses
        .iter()
        .map(|w| w.witness_id.as_str())
        .collect();
    io.write_stdout_line(&printable(&format!(
        "{label:<13} {} (fp {short_fp}..., quorum {}-of-{}, f={}, genesis size {})",
        log.log_id,
        log.required_witnesses,
        log.witnesses.len(),
        log.max_colluding_faults,
        log.genesis_anchor.tree_size
    )))?;
    io.write_stdout_line(&printable(&format!(
        "  witnesses   {}",
        witnesses.join(", ")
    )))?;
    Ok(())
}

pub(super) fn write_pins_report<I: CliIo>(
    pins: &[TransparencyLogPin],
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let rows: Vec<Value> = pins
            .iter()
            .map(|pin| {
                json!({
                    "logId": pin.log_id,
                    "seenTreeSize": pin.latest_seen_checkpoint.unsigned.tree_size,
                    "seenLogRoot": pin.latest_seen_checkpoint.unsigned.log_root,
                    "witnessedTreeSize": pin.latest_witnessed_checkpoint.as_ref().map(|c| c.unsigned.tree_size),
                    "witnessedLogRoot": pin.latest_witnessed_checkpoint.as_ref().map(|c| c.unsigned.log_root.as_str()),
                    "unwitnessedQueueLen": pin.unwitnessed_checkpoints.entries().len(),
                    "updatedAt": pin.updated_at,
                })
            })
            .collect();
        io.write_stdout_line(&json!({ "pins": rows }).to_string())?;
        return Ok(());
    }

    if pins.is_empty() {
        io.write_stdout_line("(no transparency log pins recorded)")?;
        return Ok(());
    }
    for pin in pins {
        let seen = &pin.latest_seen_checkpoint.unsigned;
        let seen_root_short: String = seen.log_root.chars().take(12).collect();
        let witnessed_desc = pin.latest_witnessed_checkpoint.as_ref().map_or_else(
            || "none".to_owned(),
            |w| format!("size {}", w.unsigned.tree_size),
        );
        io.write_stdout_line(&printable(&format!(
            "{}  seen={} ({seen_root_short}...)  witnessed={witnessed_desc}  queued={}  updated={}",
            pin.log_id,
            seen.tree_size,
            pin.unwitnessed_checkpoints.entries().len(),
            pin.updated_at
        )))?;
    }
    Ok(())
}

pub(super) fn write_audit_report<I: CliIo>(
    report: &TransparencyAuditReport,
    json_out: bool,
    io: &mut I,
) -> Result<(), CliError> {
    if json_out {
        let logs: Vec<Value> = report
            .logs
            .iter()
            .map(|entry| {
                let incomplete_shard_visibility =
                    entry.organization_id.is_some() && entry.opaque_entries_count > 0;
                let consistency_status = if entry.consistency_verified {
                    "verified"
                } else {
                    "not_applicable"
                };
                json!({
                    "logId": entry.log_id,
                    "organizationId": entry.organization_id,
                    "logStatus": entry.log_status,
                    "freshness": entry.freshness,
                    "effectiveLagSeconds": entry.effective_lag_seconds,
                    "previousTreeSize": entry.previous_tree_size,
                    "signedTreeSize": entry.signed_tree_size,
                    "witnessedTreeSize": entry.witnessed_tree_size,
                    "logRoot": entry.log_root,
                    "entriesAudited": entry.entries_audited,
                    "visibleEntriesVerified": entry.visible_entries_verified,
                    "opaqueEntriesCount": entry.opaque_entries_count,
                    "incompleteShardVisibility": incomplete_shard_visibility,
                    "consistencyVerified": entry.consistency_verified,
                    "consistencyStatus": consistency_status,
                    "merkleRootVerified": entry.merkle_root_verified,
                    "twoFactorWithheldOrganizationIds": entry.two_factor_withheld_org_ids,
                })
            })
            .collect();
        let payload = json!({
            "status": "verified",
            "tier": report.tier,
            "apiOrigin": report.api_origin,
            "logs": logs,
        });
        io.write_stdout_line(&payload.to_string())?;
        return Ok(());
    }

    io.write_stdout_line(&printable(&format!(
        "Transparency audit verified (tier {}, {})",
        report.tier, report.api_origin
    )))?;
    for entry in &report.logs {
        let short_root: String = entry.log_root.chars().take(12).collect();
        let range = if entry.entries_audited == 0 {
            "0".to_owned()
        } else {
            format!("0..{}", entry.entries_audited)
        };
        let consistency_status = if entry.consistency_verified {
            "verified"
        } else {
            "not_applicable"
        };
        io.write_stdout_line(&printable(&format!(
            "  {}  status={}  freshness={} ({}s)  signed={}  witnessed={}  root={short_root}...  entries={range} (visible={}, opaque={})  root_verified={}  consistency={consistency_status}",
            entry.log_id,
            entry.log_status,
            entry.freshness,
            entry.effective_lag_seconds,
            entry.signed_tree_size,
            entry.witnessed_tree_size,
            entry.visible_entries_verified,
            entry.opaque_entries_count,
            entry.merkle_root_verified
        )))?;
        if !entry.two_factor_withheld_org_ids.is_empty() {
            io.write_stdout_line(&printable(&format!(
                "    WARNING: 2FA-withheld organizations (leaves opaque): {}",
                entry.two_factor_withheld_org_ids.join(", ")
            )))?;
        }
        if entry.organization_id.is_some() && entry.opaque_entries_count > 0 {
            io.write_stdout_line(&printable(&format!(
                "    WARNING: org shard '{}' returned {} opaque leaf(ves); lineage coverage is incomplete",
                entry.log_id, entry.opaque_entries_count
            )))?;
        }
    }
    Ok(())
}
