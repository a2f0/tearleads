//! Wrap-backstop historical KEK and DEK recovery from sealed keyrings,
//! predecessor bridges, and retained parent/container wraps.
//!
//! Aligned with `formal/tla/container-keying/KeyringReachability.tla`
//! (`WrapBackstop`, `LogGroundTruth`) and
//! `formal/tla/document-sync/DocumentKeyringReachability.tla`
//! (`WrapBackstopPreservesRetainedRecovery`, `NoBadKeyAccepted`).

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::BulkCryptoPort;
use zeroize::Zeroizing;

use crate::sync::SyncError;
pub use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
};
use crate::sync::keys::crypto_kek::{
    ContainerKekKeyringWire, ContainerKekPredecessorBridgeInput, compute_container_kek_material_id,
    open_container_kek_keyring, open_container_kek_predecessor_bridge,
    unwrap_container_kek_parent_wrap,
};
use crate::sync::trust::device_keys::EpochSecretMap;

/// Recovered historical container KEKs indexed by positive epoch number.
/// Redacts every secret byte in [`fmt::Debug`].
#[derive(Clone, Default)]
pub struct RecoveredContainerKeks {
    /// Epoch -> 32-byte zeroizing container KEK.
    pub by_epoch: EpochSecretMap,
}

impl fmt::Debug for RecoveredContainerKeks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredContainerKeks")
            .field("epochs", &self.by_epoch.keys().collect::<Vec<_>>())
            .field("keks", &"[REDACTED]")
            .finish()
    }
}

/// Recovered historical document DEKs indexed by positive epoch number.
/// Redacts every secret byte in [`fmt::Debug`].
#[derive(Clone, Default)]
pub struct RecoveredDocumentDeks {
    /// Epoch -> 32-byte zeroizing document DEK.
    pub by_epoch: EpochSecretMap,
}

impl fmt::Debug for RecoveredDocumentDeks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredDocumentDeks")
            .field("epochs", &self.by_epoch.keys().collect::<Vec<_>>())
            .field("deks", &"[REDACTED]")
            .finish()
    }
}

/// Recovers historical container KEKs via (1) current sealed keyring, (2) backward
/// predecessor bridges along `log_epochs`, and (3) retained parent-KEK wrap
/// backstops when a bridge is absent or severed (`KeyringReachability.tla`).
///
/// Every recovered KEK is verified against its epoch's `containerKeyEpochId`
/// before being accepted.
///
/// # Errors
/// Returns [`SyncError`] on malformed log entries or cryptographic commitment mismatch.
#[allow(clippy::too_many_arguments)]
pub fn recover_container_kek_epochs<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    container_id: &str,
    current_epoch: u32,
    current_epoch_id: &str,
    current_kek: &[u8; 32],
    current_keyring: Option<&Value>,
    log_epochs: &[Value],
    parent_keks_by_epoch_id: &tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)>,
) -> Result<RecoveredContainerKeks, SyncError> {
    if compute_container_kek_material_id(container_id, current_epoch, current_kek)?
        != current_epoch_id
    {
        return Err(SyncError::crypto(
            "current container KEK does not match containerKeyEpochId",
        ));
    }
    let mut recovered = RecoveredContainerKeks::default();
    let _ = recovered
        .by_epoch
        .insert(current_epoch, Zeroizing::new(*current_kek));

    let by_ep = index_and_check_log_epochs(
        log_epochs,
        "containerKeyEpoch",
        "containerKeyEpochId",
        current_epoch,
        current_epoch_id,
        "container KEK log epoch",
    )?;

    if let Some(kr) = current_keyring.filter(|v| !v.is_null())
        && let Some(wire) = parse_container_kek_keyring_wire(kr)
        && let Ok(entries) = open_container_kek_keyring(crypto, &wire, current_epoch, current_kek)
    {
        for entry in entries {
            let computed_id = compute_container_kek_material_id(
                container_id,
                entry.key_epoch,
                &entry.key_material,
            )?;
            let matches_log = by_ep
                .iter()
                .find(|&&(ep, _)| ep == entry.key_epoch)
                .is_none_or(|&(_, log_ep)| {
                    log_ep.get("containerKeyEpochId").and_then(Value::as_str)
                        == Some(computed_id.as_str())
                });
            if computed_id == entry.container_key_epoch_id
                && matches_log
                && !recovered.by_epoch.contains_key(&entry.key_epoch)
            {
                let _ = recovered
                    .by_epoch
                    .insert(entry.key_epoch, entry.key_material);
            }
        }
    }

    for &(ep, entry) in by_ep.iter().rev() {
        let epoch_id = entry
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("KEK log epoch missing containerKeyEpochId"))?;
        if !recovered.by_epoch.contains_key(&ep)
            && let Some(unwrapped) = try_unwrap_container_kek_backstop(
                container_id,
                ep,
                epoch_id,
                entry,
                parent_keks_by_epoch_id,
            )?
        {
            let _ = recovered.by_epoch.insert(ep, unwrapped);
        }
        if let Some(succ_kek) = recovered.by_epoch.get(&ep).cloned()
            && let Some(bridge) = entry.get("bridge").filter(|v| !v.is_null())
            && ep > 1
            && !recovered.by_epoch.contains_key(&(ep - 1))
            && let (Some(pred_id), Some(iv), Some(wrapped)) = (
                bridge
                    .get("predecessorContainerKeyEpochId")
                    .and_then(Value::as_str),
                bridge.get("iv").and_then(Value::as_str),
                bridge.get("wrappedKey").and_then(Value::as_str),
            )
        {
            assert_log_epoch_matches(
                &by_ep,
                ep - 1,
                "containerKeyEpochId",
                pred_id,
                "container KEK bridge predecessor epoch id disagrees with log epoch",
            )?;
            if let Ok(pred_kek) = open_container_kek_predecessor_bridge(
                crypto,
                &ContainerKekPredecessorBridgeInput {
                    container_id,
                    predecessor_key_epoch: ep - 1,
                    predecessor_epoch_id: pred_id,
                    successor_key_epoch: ep,
                    successor_epoch_id: epoch_id,
                    iv_b64: iv,
                    wrapped_key_b64: wrapped,
                },
                &succ_kek,
            ) {
                let _ = recovered.by_epoch.insert(ep - 1, pred_kek);
            }
        }
    }

    Ok(recovered)
}

/// Recovers historical document DEKs via (1) current sealed keyring, (2) backward
/// predecessor bridges along `log_epochs`, and (3) retained container-KEK target
/// wrap backstops when a bridge is severed (`DocumentKeyringReachability.tla`).
///
/// Every recovered DEK MUST match the epoch's `contentKeyCommitment`
/// (`ContentKeyCommitment.tla`: `NoBadKeyAccepted`).
///
/// # Errors
/// Returns [`SyncError`] on malformed log entries or commitment mismatch.
#[allow(clippy::too_many_arguments)]
pub fn recover_document_dek_epochs<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    current_epoch: u32,
    current_dek: &[u8; 32],
    current_commitment: &str,
    current_keyring: Option<&Value>,
    log_epochs: &[Value],
    container_keks_by_epoch_id: &tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
) -> Result<RecoveredDocumentDeks, SyncError> {
    if derive_document_content_key_commitment(document_id, current_epoch, current_dek)?
        != current_commitment
    {
        return Err(SyncError::crypto(
            "current document DEK does not match contentKeyCommitment",
        ));
    }
    let mut recovered = RecoveredDocumentDeks::default();
    let _ = recovered
        .by_epoch
        .insert(current_epoch, Zeroizing::new(*current_dek));

    let by_ep = index_and_check_log_epochs(
        log_epochs,
        "contentKeyEpoch",
        "contentKeyCommitment",
        current_epoch,
        current_commitment,
        "document DEK log epoch",
    )?;

    merge_document_dek_keyring(
        crypto,
        document_id,
        current_epoch,
        current_commitment,
        current_dek,
        current_keyring,
        &by_ep,
        &mut recovered,
    )?;

    for &(ep, entry) in by_ep.iter().rev() {
        let commitment = entry
            .get("contentKeyCommitment")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("DEK log epoch missing contentKeyCommitment"))?;
        if !recovered.by_epoch.contains_key(&ep)
            && let Some(unwrapped) = unwrap_document_dek_from_targets(
                document_id,
                ep,
                commitment,
                entry.get("targets").and_then(Value::as_array),
                container_keks_by_epoch_id,
            )?
        {
            let _ = recovered.by_epoch.insert(ep, unwrapped);
        }
        if let Some(succ_dek) = recovered.by_epoch.get(&ep).cloned()
            && let Some(bridge) = entry.get("predecessorBridge").filter(|v| !v.is_null())
            && ep > 1
            && !recovered.by_epoch.contains_key(&(ep - 1))
            && let (Some(pred_comm), Some(iv), Some(wrapped)) = (
                bridge.get("predecessorCommitment").and_then(Value::as_str),
                bridge.get("iv").and_then(Value::as_str),
                bridge.get("wrappedKey").and_then(Value::as_str),
            )
        {
            assert_log_epoch_matches(
                &by_ep,
                ep - 1,
                "contentKeyCommitment",
                pred_comm,
                "document DEK bridge predecessor commitment disagrees with log epoch",
            )?;
            if let Ok(pred_dek) = open_document_dek_predecessor_bridge(
                crypto,
                &DocumentDekPredecessorBridgeInput {
                    document_id,
                    predecessor_epoch: ep - 1,
                    predecessor_commitment: pred_comm,
                    successor_epoch: ep,
                    successor_commitment: commitment,
                    iv_b64: iv,
                    wrapped_key_b64: wrapped,
                },
                &succ_dek,
            ) {
                let _ = recovered.by_epoch.insert(ep - 1, pred_dek);
            }
        }
    }

    Ok(recovered)
}

fn try_unwrap_container_kek_backstop(
    container_id: &str,
    key_epoch: u32,
    expected_epoch_id: &str,
    entry: &Value,
    parent_keks_by_epoch_id: &tearleads_core::canonical::StringMap<(String, Zeroizing<[u8; 32]>)>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    let Some(parent_ep_id) = entry
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str)
    else {
        return Ok(None);
    };
    let Some((parent_container_id, parent_kek)) = parent_keks_by_epoch_id.get(parent_ep_id) else {
        return Ok(None);
    };
    let Some(wraps) = entry.get("wraps").and_then(Value::as_array) else {
        return Ok(None);
    };
    for wrap in wraps {
        if wrap.get("recipientType").and_then(Value::as_str) != Some("parent_container") {
            continue;
        }
        let (Some(kem_ct_b64), Some(wrapped_b64)) = (
            wrap.get("kemCipherText").and_then(Value::as_str),
            wrap.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        if let Ok(kek) = unwrap_container_kek_parent_wrap(
            parent_container_id,
            parent_kek,
            kem_ct_b64,
            wrapped_b64,
        ) && compute_container_kek_material_id(container_id, key_epoch, &kek)?
            == expected_epoch_id
        {
            return Ok(Some(kek));
        }
    }
    Ok(None)
}

fn parse_container_kek_keyring_wire(val: &Value) -> Option<ContainerKekKeyringWire> {
    let version = u32::try_from(val.get("version")?.as_u64()?).ok()?;
    Some(ContainerKekKeyringWire {
        version,
        sealing_suite: val.get("sealingSuite")?.as_str()?.to_owned(),
        container_id: val.get("containerId")?.as_str()?.to_owned(),
        container_key_epoch_id: val.get("containerKeyEpochId")?.as_str()?.to_owned(),
        iv: val.get("iv")?.as_str()?.to_owned(),
        sealed: val.get("sealed")?.as_str()?.to_owned(),
    })
}

fn index_and_check_log_epochs<'a>(
    log_epochs: &'a [Value],
    epoch_field: &str,
    id_field: &str,
    current_epoch: u32,
    current_id: &str,
    label: &str,
) -> Result<Vec<(u32, &'a Value)>, SyncError> {
    let mut by_ep: Vec<(u32, &'a Value)> = Vec::with_capacity(log_epochs.len());
    for entry in log_epochs {
        let ep = parse_u32_field(entry, epoch_field, label)?;
        if let Some(slot) = by_ep.iter_mut().find(|(e, _)| *e == ep) {
            slot.1 = entry;
        } else {
            by_ep.push((ep, entry));
        }
    }
    tearleads_core::canonical::sort_stable_by_key(&mut by_ep, |&(ep, _)| ep);
    assert_log_epoch_matches(
        &by_ep,
        current_epoch,
        id_field,
        current_id,
        &format!("current {label} {id_field} disagrees with log entry"),
    )?;
    Ok(by_ep)
}

fn assert_log_epoch_matches(
    by_ep: &[(u32, &Value)],
    epoch: u32,
    field: &str,
    expected: &str,
    context: &str,
) -> Result<(), SyncError> {
    if let Some(&(_, entry)) = by_ep.iter().find(|&&(ep, _)| ep == epoch)
        && entry.get(field).and_then(Value::as_str) != Some(expected)
    {
        return Err(SyncError::Crypto(format!("{context} {epoch}")));
    }
    Ok(())
}

fn parse_u32_field(obj: &Value, field: &str, label: &str) -> Result<u32, SyncError> {
    let raw = obj
        .get(field)
        .and_then(Value::as_u64)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing {field}")))?;
    u32::try_from(raw).map_err(|_| SyncError::Protocol(format!("{label} {field} exceeds u32")))
}

#[allow(clippy::too_many_arguments)]
fn merge_document_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    document_id: &str,
    current_epoch: u32,
    current_commitment: &str,
    current_dek: &[u8; 32],
    current_keyring: Option<&Value>,
    by_ep: &[(u32, &Value)],
    recovered: &mut RecoveredDocumentDeks,
) -> Result<(), SyncError> {
    let Some(kr) = current_keyring.filter(|v| !v.is_null()) else {
        return Ok(());
    };
    let (Some(iv), Some(sealed)) = (
        kr.get("iv").and_then(Value::as_str),
        kr.get("sealed").and_then(Value::as_str),
    ) else {
        return Ok(());
    };
    let Ok(entries) = open_document_dek_keyring(
        crypto,
        document_id,
        current_epoch,
        current_commitment,
        iv,
        sealed,
        current_dek,
    ) else {
        return Ok(());
    };
    for entry in entries {
        let computed = derive_document_content_key_commitment(
            document_id,
            entry.content_key_epoch,
            &entry.key_material,
        )?;
        let matches_log = by_ep
            .iter()
            .find(|&&(ep, _)| ep == entry.content_key_epoch)
            .is_none_or(|&(_, log_ep)| {
                log_ep.get("contentKeyCommitment").and_then(Value::as_str)
                    == Some(computed.as_str())
            });
        if computed == entry.content_key_commitment
            && matches_log
            && !recovered.by_epoch.contains_key(&entry.content_key_epoch)
        {
            let _ = recovered
                .by_epoch
                .insert(entry.content_key_epoch, entry.key_material);
        }
    }
    Ok(())
}
