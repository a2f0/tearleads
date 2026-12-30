//! Typed HTTP client for Tearleads transparency monitor routes
//! (`/transparency/logs/{logId}/{checkpoint,proofs/consistency,proofs/inclusion,entries}`).

use std::fmt::Write as _;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_core::transparency::{
    Digest, SignedTransparencyCheckpoint, SourceCheckpointAnchor, digest_from_hex,
    parse_signed_transparency_checkpoint,
};
use tearleads_engine::sync::http::SyncHttpClient;

use crate::error::CliError;

/// Parsed response from `GET /transparency/logs/{logId}/checkpoint`.
#[derive(Debug, Clone)]
pub(super) struct CheckpointApiResponse {
    pub(super) status: String,
    pub(super) log_key_fingerprint: String,
    pub(super) genesis_tree_size: u64,
    pub(super) genesis_log_root: String,
    pub(super) source_checkpoint: Option<SourceCheckpointAnchor>,
    pub(super) signed_tree_size: u64,
    pub(super) witnessed_tree_size: u64,
    pub(super) signed_checkpoint: Option<SignedTransparencyCheckpoint>,
    pub(super) witnessed_checkpoint: Option<SignedTransparencyCheckpoint>,
}

/// Parsed response from `GET /transparency/logs/{logId}/proofs/inclusion`.
#[derive(Debug, Clone)]
pub(super) struct InclusionApiProof {
    pub(super) leaf_hash: Digest,
    pub(super) audit_path: Vec<Digest>,
}

/// One entry returned by `GET /transparency/logs/{logId}/entries`.
#[derive(Debug, Clone)]
pub(super) struct MonitorEntry {
    pub(super) leaf_index: u64,
    pub(super) leaf_hash_hex: String,
    pub(super) leaf_hash: Digest,
    pub(super) detail: Option<VisibleMonitorEntry>,
}

/// Visible metadata and canonical payload for an authorized monitor entry.
#[derive(Debug, Clone)]
pub(super) struct VisibleMonitorEntry {
    pub(super) canonical_leaf_json: String,
    pub(super) leaf_kind: String,
    pub(super) object_key: String,
    pub(super) lineage_hash: String,
    pub(super) prev_hash: Option<String>,
    pub(super) is_terminal: bool,
}

/// Parsed page from `GET /transparency/logs/{logId}/entries`.
#[derive(Debug, Clone)]
pub(super) struct EntriesPageResponse {
    pub(super) tree_size: u64,
    pub(super) entries: Vec<MonitorEntry>,
    pub(super) has_more: bool,
    pub(super) next_start_index: Option<u64>,
    pub(super) two_factor_withheld_org_ids: Vec<String>,
}

/// Percent-encodes a `logId` path segment (RFC 3986 unreserved set).
pub(super) fn encode_log_id_segment(log_id: &str) -> String {
    let mut out = String::with_capacity(log_id.len());
    for byte in log_id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

fn fetch_log_json<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
    suffix: &str,
    authenticated: bool,
    label: &str,
) -> Result<Value, CliError> {
    let path = format!(
        "/transparency/logs/{}{suffix}",
        encode_log_id_segment(log_id)
    );
    let val = client.get_json(&path, authenticated)?;
    let resp_log_id = req_str(&val, "logId", label)?;
    if resp_log_id != log_id {
        return Err(CliError::Runtime(format!(
            "{label} logId '{resp_log_id}' does not match '{log_id}'"
        )));
    }
    Ok(val)
}

pub(super) fn fetch_checkpoint<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
) -> Result<CheckpointApiResponse, CliError> {
    let val = fetch_log_json(client, log_id, "/checkpoint", false, "checkpoint response")?;
    parse_checkpoint_response(&val)
}

pub(super) fn fetch_consistency_proof<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
    first: u64,
    second: u64,
) -> Result<Vec<Digest>, CliError> {
    let suffix = format!("/proofs/consistency?first={first}&second={second}");
    let val = fetch_log_json(client, log_id, &suffix, false, "consistency proof")?;
    let resp_first = req_u64(&val, "firstTreeSize", "consistency proof")?;
    let resp_second = req_u64(&val, "secondTreeSize", "consistency proof")?;
    if resp_first != first || resp_second != second {
        return Err(CliError::Runtime(format!(
            "consistency proof range ({resp_first}..{resp_second}) does not match requested ({first}..{second})"
        )));
    }
    req_digest_array(&val, "nodeHashes", "consistency proof")
}

pub(super) fn fetch_inclusion_proof<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
    tree_size: u64,
    leaf_index: u64,
) -> Result<InclusionApiProof, CliError> {
    let suffix = format!("/proofs/inclusion?treeSize={tree_size}&leafIndex={leaf_index}");
    let val = fetch_log_json(client, log_id, &suffix, false, "inclusion proof")?;
    let resp_size = req_u64(&val, "treeSize", "inclusion proof")?;
    let resp_index = req_u64(&val, "leafIndex", "inclusion proof")?;
    if resp_size != tree_size || resp_index != leaf_index {
        return Err(CliError::Runtime(format!(
            "inclusion proof target ({resp_index}/{resp_size}) does not match requested ({leaf_index}/{tree_size})"
        )));
    }
    let leaf_hex = req_str(&val, "leafHash", "inclusion proof")?;
    let leaf_hash = digest_from_hex(leaf_hex).ok_or_else(|| {
        CliError::Runtime("inclusion proof.leafHash is not 64-char hex".to_owned())
    })?;
    let audit_path = req_digest_array(&val, "auditPath", "inclusion proof")?;
    Ok(InclusionApiProof {
        leaf_hash,
        audit_path,
    })
}

pub(super) fn fetch_entries_page<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    client: &mut SyncHttpClient<'_, H, K>,
    log_id: &str,
    start: u64,
    limit: u64,
) -> Result<EntriesPageResponse, CliError> {
    let suffix = format!("/entries?start={start}&limit={limit}");
    let val = fetch_log_json(client, log_id, &suffix, true, "monitor entries")?;
    let resp_start = req_u64(&val, "startIndex", "monitor entries")?;
    if resp_start != start {
        return Err(CliError::Runtime(format!(
            "monitor entries startIndex {resp_start} does not match requested {start}"
        )));
    }
    let tree_size = req_u64(&val, "treeSize", "monitor entries")?;
    let has_more = req_bool(&val, "hasMore", "monitor entries")?;
    let next_start_index = match val.get("nextStartIndex") {
        None | Some(Value::Null) => None,
        Some(v) => Some(v.as_u64().ok_or_else(|| {
            CliError::Runtime("monitor entries.nextStartIndex must be u64".to_owned())
        })?),
    };
    let entries = val
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(|| CliError::Runtime("monitor entries.entries must be an array".to_owned()))?
        .iter()
        .map(parse_monitor_entry)
        .collect::<Result<Vec<_>, _>>()?;
    let withheld = parse_string_array_opt(val.get("twoFactorWithheldOrganizationIds"))?;
    Ok(EntriesPageResponse {
        tree_size,
        entries,
        has_more,
        next_start_index,
        two_factor_withheld_org_ids: withheld,
    })
}

fn parse_checkpoint_response(val: &Value) -> Result<CheckpointApiResponse, CliError> {
    let status = req_str(val, "status", "checkpoint response")?.to_owned();
    let log_key_fingerprint = req_str(val, "logKeyFingerprint", "checkpoint response")?.to_owned();
    let genesis_tree_size = req_u64(val, "genesisTreeSize", "checkpoint response")?;
    let genesis_log_root = req_str(val, "genesisLogRoot", "checkpoint response")?.to_owned();
    let signed_tree_size = req_u64(val, "signedTreeSize", "checkpoint response")?;
    let witnessed_tree_size = req_u64(val, "witnessedTreeSize", "checkpoint response")?;
    let source_checkpoint = parse_optional_source_checkpoint(val.get("sourceCheckpoint"))?;
    let signed_checkpoint =
        parse_optional_checkpoint(val.get("signedCheckpoint"), "signedCheckpoint")?;
    let witnessed_checkpoint =
        parse_optional_checkpoint(val.get("witnessedCheckpoint"), "witnessedCheckpoint")?;

    Ok(CheckpointApiResponse {
        status,
        log_key_fingerprint,
        genesis_tree_size,
        genesis_log_root,
        source_checkpoint,
        signed_tree_size,
        witnessed_tree_size,
        signed_checkpoint,
        witnessed_checkpoint,
    })
}

fn parse_optional_source_checkpoint(
    raw: Option<&Value>,
) -> Result<Option<SourceCheckpointAnchor>, CliError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(obj) => Ok(Some(SourceCheckpointAnchor {
            log_id: req_str(obj, "logId", "sourceCheckpoint")?.to_owned(),
            tree_size: req_u64(obj, "treeSize", "sourceCheckpoint")?,
            log_root: req_str(obj, "logRoot", "sourceCheckpoint")?.to_owned(),
            break_glass_dr: req_bool(obj, "breakGlassDr", "sourceCheckpoint")?,
        })),
    }
}

fn parse_optional_checkpoint(
    raw: Option<&Value>,
    label: &str,
) -> Result<Option<SignedTransparencyCheckpoint>, CliError> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(val) => {
            let text = serde_json::to_string(val).map_err(|err| {
                CliError::Runtime(format!("failed to encode {label} JSON: {err}"))
            })?;
            let parsed = parse_signed_transparency_checkpoint(&text)
                .map_err(|err| CliError::Runtime(format!("invalid {label}: {err}")))?;
            Ok(Some(parsed))
        }
    }
}

fn parse_monitor_entry(item: &Value) -> Result<MonitorEntry, CliError> {
    let leaf_index = req_u64(item, "leafIndex", "monitor entry")?;
    let leaf_hash_hex = req_str(item, "leafHash", "monitor entry")?.to_owned();
    let leaf_hash = digest_from_hex(&leaf_hash_hex).ok_or_else(|| {
        CliError::Runtime(format!(
            "monitor entry[{leaf_index}].leafHash is invalid hex"
        ))
    })?;
    let visible = req_bool(item, "visible", "monitor entry")?;
    let detail = if visible {
        Some(VisibleMonitorEntry {
            canonical_leaf_json: req_str(item, "canonicalLeafJson", "monitor entry")?.to_owned(),
            leaf_kind: req_str(item, "leafKind", "monitor entry")?.to_owned(),
            object_key: req_str(item, "objectKey", "monitor entry")?.to_owned(),
            lineage_hash: req_str(item, "lineageHash", "monitor entry")?.to_owned(),
            prev_hash: match item.get("prevHash") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    v.as_str()
                        .ok_or_else(|| {
                            CliError::Runtime(
                                "monitor entry.prevHash must be string or null".to_owned(),
                            )
                        })?
                        .to_owned(),
                ),
            },
            is_terminal: req_bool(item, "isTerminal", "monitor entry")?,
        })
    } else {
        None
    };
    Ok(MonitorEntry {
        leaf_index,
        leaf_hash_hex,
        leaf_hash,
        detail,
    })
}

fn req_field<'a>(val: &'a Value, key: &str, label: &str) -> Result<&'a Value, CliError> {
    val.get(key)
        .ok_or_else(|| CliError::Runtime(format!("{label}.{key} is missing")))
}

fn req_str<'a>(val: &'a Value, key: &str, label: &str) -> Result<&'a str, CliError> {
    req_field(val, key, label)?
        .as_str()
        .ok_or_else(|| CliError::Runtime(format!("{label}.{key} must be a string")))
}

fn req_u64(val: &Value, key: &str, label: &str) -> Result<u64, CliError> {
    req_field(val, key, label)?
        .as_u64()
        .ok_or_else(|| CliError::Runtime(format!("{label}.{key} must be a non-negative integer")))
}

fn req_bool(val: &Value, key: &str, label: &str) -> Result<bool, CliError> {
    req_field(val, key, label)?
        .as_bool()
        .ok_or_else(|| CliError::Runtime(format!("{label}.{key} must be a boolean")))
}

fn req_digest_array(val: &Value, key: &str, label: &str) -> Result<Vec<Digest>, CliError> {
    let items = val
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| CliError::Runtime(format!("{label}.{key} must be an array")))?;
    let mut out = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let hex = item.as_str().ok_or_else(|| {
            CliError::Runtime(format!("{label}.{key}[{idx}] must be a hex string"))
        })?;
        let digest = digest_from_hex(hex).ok_or_else(|| {
            CliError::Runtime(format!("{label}.{key}[{idx}] is not a 64-char hex digest"))
        })?;
        out.push(digest);
    }
    Ok(out)
}

fn parse_string_array_opt(raw: Option<&Value>) -> Result<Vec<String>, CliError> {
    let Some(val) = raw else {
        return Ok(Vec::new());
    };
    let arr = val.as_array().ok_or_else(|| {
        CliError::Runtime("twoFactorWithheldOrganizationIds must be an array".to_owned())
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            CliError::Runtime("twoFactorWithheldOrganizationIds entry must be a string".to_owned())
        })?;
        out.push(s.to_owned());
    }
    Ok(out)
}
