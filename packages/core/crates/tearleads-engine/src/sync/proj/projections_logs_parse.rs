//! Wire JSON parsers for container KEK logs, document DEK logs, sealed keyrings,
//! predecessor bridges, and ML-KEM target wraps (`GET /containers/{id}/kek-log`,
//! `GET /documents/{id}/dek-log`).

use serde_json::Value;

use crate::sync::SyncError;
use crate::sync::keys::crypto_dek::MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH;
use crate::sync::keys::crypto_kek::ContainerKekKeyringWire;
use crate::sync::projections::KEY_LOG_PAGE_LIMIT;

/// Parsed parent-container KEK backstop wrap from a container KEK log epoch.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct ParentContainerKekWrapWire {
    /// Canonical base64 ML-KEM-1024 ciphertext.
    pub(crate) kem_ciphertext_b64: String,
    /// Canonical base64 wrapped container KEK.
    pub(crate) wrapped_key_b64: String,
}

/// Parsed predecessor bridge from a container KEK log epoch.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct ContainerKekBridgeWire {
    /// Claimed predecessor `containerKeyEpochId`.
    pub(crate) predecessor_epoch_id: String,
    /// Canonical base64 12-byte AES-GCM IV.
    pub(crate) iv_b64: String,
    /// Canonical base64 wrapped predecessor KEK.
    pub(crate) wrapped_key_b64: String,
}

/// Parsed wire entry from `GET /containers/{id}/kek-log`.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct ContainerKekLogEpochWire {
    /// Positive container KEK epoch number.
    pub(crate) container_key_epoch: u32,
    /// Optional `containerKeyEpochId` (validated during recovery).
    pub(crate) container_key_epoch_id: Option<String>,
    /// Optional parent container key epoch ID for backstop unwrapping.
    pub(crate) parent_container_key_epoch_id: Option<String>,
    /// Parsed `recipientType == "parent_container"` wraps on this epoch.
    pub(crate) parent_wraps: Vec<ParentContainerKekWrapWire>,
    /// Optional predecessor bridge envelope.
    pub(crate) bridge: Option<ContainerKekBridgeWire>,
}

/// Parsed sealed document DEK keyring envelope (`{ iv, sealed }`).
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct SealedDocumentDekKeyringWire {
    /// Canonical base64 12-byte AES-GCM IV.
    pub(crate) iv_b64: String,
    /// Canonical base64 AES-GCM sealed keyring payload.
    pub(crate) sealed_b64: String,
}

/// Parsed predecessor bridge from a document DEK log epoch.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct DocumentDekBridgeWire {
    /// Claimed predecessor `contentKeyCommitment`.
    pub(crate) predecessor_commitment: String,
    /// Canonical base64 12-byte AES-GCM IV.
    pub(crate) iv_b64: String,
    /// Canonical base64 wrapped predecessor DEK.
    pub(crate) wrapped_key_b64: String,
}

/// Parsed ML-KEM target wrap from a document DEK bundle or log epoch.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct DocumentDekTargetWire {
    /// Linked container ID.
    pub(crate) container_id: String,
    /// Target container KEK epoch ID.
    pub(crate) container_key_epoch_id: String,
    /// Canonical base64 wrapped document DEK.
    pub(crate) wrapped_key_b64: String,
    /// Canonical base64 ML-KEM-1024 ciphertext.
    pub(crate) kem_ciphertext_b64: String,
}

/// Parsed wire entry from `GET /documents/{id}/dek-log`.
#[cfg_attr(test, derive(Debug, PartialEq, Eq))]
pub(crate) struct DocumentDekLogEpochWire {
    /// Positive content-key epoch number.
    pub(crate) content_key_epoch: u32,
    /// Optional `contentKeyCommitment` (validated during recovery).
    pub(crate) content_key_commitment: Option<String>,
    /// Parsed ML-KEM target wraps (`None` when the epoch omitted `targets`).
    pub(crate) targets: Option<Vec<DocumentDekTargetWire>>,
    /// Optional predecessor bridge envelope.
    pub(crate) predecessor_bridge: Option<DocumentDekBridgeWire>,
}

/// Parses an optional raw container KEK keyring JSON value into [`ContainerKekKeyringWire`].
#[must_use]
pub(crate) fn parse_optional_container_kek_keyring(
    val: Option<&Value>,
) -> Option<ContainerKekKeyringWire> {
    let kr = val.filter(|v| !v.is_null())?;
    let version = u32::try_from(kr.get("version")?.as_u64()?).ok()?;
    Some(ContainerKekKeyringWire {
        version,
        sealing_suite: kr.get("sealingSuite")?.as_str()?.to_owned(),
        container_id: kr.get("containerId")?.as_str()?.to_owned(),
        container_key_epoch_id: kr.get("containerKeyEpochId")?.as_str()?.to_owned(),
        iv: kr.get("iv")?.as_str()?.to_owned(),
        sealed: kr.get("sealed")?.as_str()?.to_owned(),
    })
}

/// Parses an optional raw document DEK sealed keyring JSON value into [`SealedDocumentDekKeyringWire`].
#[must_use]
pub(crate) fn parse_optional_document_dek_keyring(
    val: Option<&Value>,
) -> Option<SealedDocumentDekKeyringWire> {
    let kr = val.filter(|v| !v.is_null())?;
    Some(SealedDocumentDekKeyringWire {
        iv_b64: kr.get("iv")?.as_str()?.to_owned(),
        sealed_b64: kr.get("sealed")?.as_str()?.to_owned(),
    })
}

/// Parses raw document DEK target wrap entries, enforcing [`MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH`]
/// before any ML-KEM decapsulation runs.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if the target list exceeds [`MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH`].
pub(crate) fn parse_document_dek_targets(
    targets: &[Value],
) -> Result<Vec<DocumentDekTargetWire>, SyncError> {
    if targets.len() > MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH {
        return Err(SyncError::Protocol(format!(
            "document DEK epoch target count ({}) exceeds {MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH}",
            targets.len()
        )));
    }
    let mut parsed = Vec::with_capacity(targets.len());
    for target in targets {
        let (Some(container_id), Some(epoch_id), Some(wrapped_b64), Some(kem_ct_b64)) = (
            target.get("containerId").and_then(Value::as_str),
            target.get("containerKeyEpochId").and_then(Value::as_str),
            target.get("wrappedKey").and_then(Value::as_str),
            target
                .get("wrappingMetadata")
                .and_then(|m| m.get("kemCipherText"))
                .and_then(Value::as_str),
        ) else {
            continue;
        };
        parsed.push(DocumentDekTargetWire {
            container_id: container_id.to_owned(),
            container_key_epoch_id: epoch_id.to_owned(),
            wrapped_key_b64: wrapped_b64.to_owned(),
            kem_ciphertext_b64: kem_ct_b64.to_owned(),
        });
    }
    Ok(parsed)
}

/// Parses raw `GET /containers/{id}/kek-log` epoch objects into typed wire entries.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any entry lacks a valid `u32` `containerKeyEpoch`.
pub(crate) fn parse_container_kek_log_epochs(
    log_epochs: &[Value],
) -> Result<Vec<ContainerKekLogEpochWire>, SyncError> {
    let mut out = Vec::with_capacity(log_epochs.len());
    for entry in log_epochs {
        let epoch = parse_u32_field(entry, "containerKeyEpoch", "container KEK log epoch")?;
        let parent_wraps = entry
            .get("wraps")
            .and_then(Value::as_array)
            .map(|wraps| {
                wraps
                    .iter()
                    .filter_map(|wrap| {
                        if wrap.get("recipientType").and_then(Value::as_str)
                            != Some("parent_container")
                        {
                            return None;
                        }
                        Some(ParentContainerKekWrapWire {
                            kem_ciphertext_b64: wrap
                                .get("kemCipherText")
                                .and_then(Value::as_str)?
                                .to_owned(),
                            wrapped_key_b64: wrap
                                .get("wrappedKey")
                                .and_then(Value::as_str)?
                                .to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let bridge = entry.get("bridge").filter(|v| !v.is_null()).and_then(|b| {
            Some(ContainerKekBridgeWire {
                predecessor_epoch_id: b
                    .get("predecessorContainerKeyEpochId")
                    .and_then(Value::as_str)?
                    .to_owned(),
                iv_b64: b.get("iv").and_then(Value::as_str)?.to_owned(),
                wrapped_key_b64: b.get("wrappedKey").and_then(Value::as_str)?.to_owned(),
            })
        });
        out.push(ContainerKekLogEpochWire {
            container_key_epoch: epoch,
            container_key_epoch_id: entry
                .get("containerKeyEpochId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            parent_container_key_epoch_id: entry
                .get("parentContainerKeyEpochId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            parent_wraps,
            bridge,
        });
    }
    Ok(out)
}

/// Parses raw `GET /documents/{id}/dek-log` epoch objects into typed wire entries.
///
/// # Errors
/// Returns [`SyncError::Protocol`] if any entry lacks a valid `u32` `contentKeyEpoch`
/// or exceeds [`MAX_DOCUMENT_DEK_TARGETS_PER_EPOCH`].
pub(crate) fn parse_document_dek_log_epochs(
    log_epochs: &[Value],
) -> Result<Vec<DocumentDekLogEpochWire>, SyncError> {
    let mut out = Vec::with_capacity(log_epochs.len());
    for entry in log_epochs {
        let epoch = parse_u32_field(entry, "contentKeyEpoch", "document DEK log epoch")?;
        let targets = match entry.get("targets").and_then(Value::as_array) {
            Some(raw_targets) => Some(parse_document_dek_targets(raw_targets)?),
            None => None,
        };
        let predecessor_bridge = entry
            .get("predecessorBridge")
            .filter(|v| !v.is_null())
            .and_then(|b| {
                Some(DocumentDekBridgeWire {
                    predecessor_commitment: b
                        .get("predecessorCommitment")
                        .and_then(Value::as_str)?
                        .to_owned(),
                    iv_b64: b.get("iv").and_then(Value::as_str)?.to_owned(),
                    wrapped_key_b64: b.get("wrappedKey").and_then(Value::as_str)?.to_owned(),
                })
            });
        out.push(DocumentDekLogEpochWire {
            content_key_epoch: epoch,
            content_key_commitment: entry
                .get("contentKeyCommitment")
                .and_then(Value::as_str)
                .map(str::to_owned),
            targets,
            predecessor_bridge,
        });
    }
    Ok(out)
}

fn parse_u32_field(obj: &Value, field: &str, label: &str) -> Result<u32, SyncError> {
    let raw = obj
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))?;
    u32::try_from(raw).map_err(|_| SyncError::Protocol(format!("{label} {field} exceeds u32")))
}

/// Specification for paginated `/kek-log` or `/dek-log` wire decoding.
pub(in crate::sync) struct KeyLogSpec<'a> {
    pub(in crate::sync) label: &'a str,
    pub(in crate::sync) base_path: String,
    pub(in crate::sync) id_field: &'a str,
    pub(in crate::sync) expected_id: &'a str,
    pub(in crate::sync) epoch_field: &'a str,
    pub(in crate::sync) keyring_field: &'a str,
    pub(in crate::sync) max_wraps: Option<usize>,
}

/// Builds the query-parameterized URL path for one key-log page request.
pub(in crate::sync) fn build_key_log_path(
    base_path: &str,
    after_key_epoch: Option<u32>,
    keyring_for_epoch: Option<u32>,
) -> String {
    let mut params = Vec::new();
    if let Some(after) = after_key_epoch {
        params.push(format!("afterKeyEpoch={after}"));
    }
    if let Some(kr) = keyring_for_epoch {
        params.push(format!("keyringForEpoch={kr}"));
    }
    if params.is_empty() {
        base_path.to_owned()
    } else {
        format!("{base_path}?{}", params.join("&"))
    }
}

/// Validates and appends one paginated `/kek-log` or `/dek-log` HTTP response page.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on object ID mismatch, non-monotonic epochs,
/// duplicate keyrings across pages, wrap-count overflow, or empty `hasMore: true`.
pub(in crate::sync) fn parse_key_log_page(
    spec: &KeyLogSpec<'_>,
    resp: &Value,
    last_epoch: &mut u32,
    keyrings_seen: &mut usize,
    all_epochs: &mut Vec<Value>,
) -> Result<bool, SyncError> {
    if resp.get(spec.id_field).and_then(Value::as_str) != Some(spec.expected_id) {
        return Err(SyncError::Protocol(format!(
            "{} response {} mismatch",
            spec.label, spec.id_field
        )));
    }
    let epochs = resp
        .get("epochs")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::Protocol(format!("{} missing epochs", spec.label)))?;
    if epochs.len() > KEY_LOG_PAGE_LIMIT {
        return Err(SyncError::Protocol(format!(
            "{} page exceeds limit",
            spec.label
        )));
    }
    for entry in epochs {
        let ep = parse_u32_field(entry, spec.epoch_field, spec.label)?;
        if ep == 0 || ep <= *last_epoch {
            return Err(SyncError::Protocol(format!(
                "{} epochs must be strictly increasing",
                spec.label
            )));
        }
        if entry.get(spec.keyring_field).is_some_and(|v| !v.is_null()) {
            *keyrings_seen += 1;
        }
        if let Some(limit) = spec.max_wraps
            && let Some(wraps) = entry.get("wraps").and_then(Value::as_array)
            && wraps.len() > limit
        {
            return Err(SyncError::Protocol(format!(
                "{} epoch exceeds max wraps ({limit})",
                spec.label
            )));
        }
        *last_epoch = ep;
        all_epochs.push(entry.clone());
    }
    if *keyrings_seen > 1 {
        return Err(SyncError::Protocol(format!(
            "{} contains more than one keyring across pages",
            spec.label
        )));
    }
    let has_more = resp
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or_else(|| SyncError::Protocol(format!("{} missing hasMore", spec.label)))?;
    if !has_more {
        return Ok(false);
    }
    if epochs.is_empty() {
        return Err(SyncError::Protocol(format!(
            "{} returned hasMore: true with empty page",
            spec.label
        )));
    }
    Ok(true)
}
