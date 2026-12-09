//! Wrap-backstop historical KEK and DEK recovery from sealed keyrings,
//! predecessor bridges, and retained parent/container wraps.
//!
//! Aligned with `formal/tla/container-keying/KeyringReachability.tla`
//! (`WrapBackstop`, `LogGroundTruth`) and
//! `formal/tla/document-sync/DocumentKeyringReachability.tla`
//! (`WrapBackstopPreservesRetainedRecovery`, `NoBadKeyAccepted`).

use std::collections::BTreeMap;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::CanonicalJson;
use tearleads_core::envelope::content_key::unwrap_content_key;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use zeroize::Zeroizing;

use super::crypto::{canonical_domain_bytes, canonical_obj, canonical_u64};
use super::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
};
use super::crypto_kek::{
    ContainerKekKeyringWire, ContainerKekPredecessorBridgeInput, compute_container_kek_material_id,
    derive_container_kek_wrapping_key_pair, open_container_kek_keyring,
    open_container_kek_predecessor_bridge, unwrap_container_kek_parent_wrap,
};
use super::{SyncError, hex_lower};

const CONTENT_KEY_KEM_WRAP_AAD_DOMAIN: &str = "tearleads.content-key-kem-wrap.aad";
const DOCUMENT_CONTENT_KEY_WRAP_SUITE: &str =
    "tearleads.document.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek";

/// Recovered historical container KEKs indexed by positive epoch number.
/// Redacts every secret byte in [`fmt::Debug`].
#[derive(Clone, Default)]
pub struct RecoveredContainerKeks {
    /// Epoch -> 32-byte zeroizing container KEK.
    pub by_epoch: BTreeMap<u32, Zeroizing<[u8; 32]>>,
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
    pub by_epoch: BTreeMap<u32, Zeroizing<[u8; 32]>>,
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
    parent_keks_by_epoch_id: &BTreeMap<String, (String, Zeroizing<[u8; 32]>)>,
) -> Result<RecoveredContainerKeks, SyncError> {
    if compute_container_kek_material_id(container_id, current_epoch, current_kek)?
        != current_epoch_id
    {
        return Err(SyncError::Crypto(
            "current container KEK does not match containerKeyEpochId".to_owned(),
        ));
    }
    let mut recovered = RecoveredContainerKeks::default();
    let _ = recovered
        .by_epoch
        .insert(current_epoch, Zeroizing::new(*current_kek));

    let mut by_ep = BTreeMap::new();
    for entry in log_epochs {
        let ep = parse_u32_field(entry, "containerKeyEpoch", "container KEK log epoch")?;
        let _ = by_ep.insert(ep, entry);
    }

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
            let matches_log = by_ep.get(&entry.key_epoch).is_none_or(|log_ep| {
                log_ep.get("containerKeyEpochId").and_then(Value::as_str)
                    == Some(computed_id.as_str())
            });
            if computed_id == entry.container_key_epoch_id && matches_log {
                let _ = recovered
                    .by_epoch
                    .entry(entry.key_epoch)
                    .or_insert(entry.key_material);
            }
        }
    }

    for (&ep, entry) in by_ep.iter().rev() {
        let epoch_id = entry
            .get("containerKeyEpochId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("KEK log epoch missing containerKeyEpochId".to_owned())
            })?;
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
            if let Some(pred_entry) = by_ep.get(&(ep - 1))
                && pred_entry
                    .get("containerKeyEpochId")
                    .and_then(Value::as_str)
                    != Some(pred_id)
            {
                return Err(SyncError::Crypto(format!(
                    "container KEK bridge predecessor epoch id disagrees with log epoch {}",
                    ep - 1
                )));
            }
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
    container_keks_by_epoch_id: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<RecoveredDocumentDeks, SyncError> {
    if derive_document_content_key_commitment(document_id, current_epoch, current_dek)?
        != current_commitment
    {
        return Err(SyncError::Crypto(
            "current document DEK does not match contentKeyCommitment".to_owned(),
        ));
    }
    let mut recovered = RecoveredDocumentDeks::default();
    let _ = recovered
        .by_epoch
        .insert(current_epoch, Zeroizing::new(*current_dek));

    let mut by_ep = BTreeMap::new();
    for entry in log_epochs {
        let ep = parse_u32_field(entry, "contentKeyEpoch", "document DEK log epoch")?;
        let _ = by_ep.insert(ep, entry);
    }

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

    for (&ep, entry) in by_ep.iter().rev() {
        let commitment = entry
            .get("contentKeyCommitment")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                SyncError::Protocol("DEK log epoch missing contentKeyCommitment".to_owned())
            })?;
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
            if let Some(pred_entry) = by_ep.get(&(ep - 1))
                && pred_entry
                    .get("contentKeyCommitment")
                    .and_then(Value::as_str)
                    != Some(pred_comm)
            {
                return Err(SyncError::Crypto(format!(
                    "document DEK bridge predecessor commitment disagrees with log epoch {}",
                    ep - 1
                )));
            }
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

/// Unwraps a document DEK from a bundle or log epoch's `targets` using any held
/// container KEK matching `containerKeyEpochId`, verifying `contentKeyCommitment`.
///
/// # Errors
/// Returns [`SyncError`] on invalid target encoding or commitment mismatch.
pub fn unwrap_document_dek_from_targets(
    document_id: &str,
    content_key_epoch: u32,
    expected_commitment: &str,
    targets: Option<&Vec<Value>>,
    container_keks_by_epoch_id: &BTreeMap<String, Zeroizing<[u8; 32]>>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    let Some(targets) = targets else {
        return Ok(None);
    };
    for target in targets {
        let (Some(container_id), Some(epoch_id), Some(wrapped_b64)) = (
            target.get("containerId").and_then(Value::as_str),
            target.get("containerKeyEpochId").and_then(Value::as_str),
            target.get("wrappedKey").and_then(Value::as_str),
        ) else {
            continue;
        };
        let Some(container_kek) = container_keks_by_epoch_id.get(epoch_id) else {
            continue;
        };
        let Some(kem_ct_b64) = target
            .get("wrappingMetadata")
            .and_then(|m| m.get("kemCipherText"))
            .and_then(Value::as_str)
        else {
            continue;
        };
        let pair = derive_container_kek_wrapping_key_pair(container_id, container_kek)?;
        let pk_fp = hex_lower(&sha256_bytes(&pair.public_key));
        let aad = canonical_domain_bytes(
            CONTENT_KEY_KEM_WRAP_AAD_DOMAIN,
            canonical_obj(vec![
                ("containerId", CanonicalJson::from(container_id)),
                ("containerKeyEpochId", CanonicalJson::from(epoch_id)),
                (
                    "containerKeyPublicKeyFingerprint",
                    CanonicalJson::from(pk_fp.as_str()),
                ),
                (
                    "contentKeyEpoch",
                    canonical_u64(u64::from(content_key_epoch))?,
                ),
                ("objectId", CanonicalJson::from(document_id)),
                (
                    "suite",
                    CanonicalJson::from(DOCUMENT_CONTENT_KEY_WRAP_SUITE),
                ),
                ("version", canonical_u64(1)?),
            ])?,
        )?;
        let (Some(kem_ct), Some(wrapped_key)) = (
            decode_canonical_base64(kem_ct_b64),
            decode_canonical_base64(wrapped_b64),
        ) else {
            continue;
        };
        if let Ok(Some(opened)) = unwrap_content_key(&pair.secret_key, &kem_ct, &wrapped_key, &aad)
            && opened.len() == 32
        {
            let mut dek = Zeroizing::new([0_u8; 32]);
            dek.copy_from_slice(&opened);
            if derive_document_content_key_commitment(document_id, content_key_epoch, &dek)?
                == expected_commitment
            {
                return Ok(Some(dek));
            }
            // Ignore decoy wraps that fail commitment verification and continue
            // checking remaining targets so one forged wrap cannot block recovery.
        }
    }
    Ok(None)
}

fn try_unwrap_container_kek_backstop(
    container_id: &str,
    key_epoch: u32,
    expected_epoch_id: &str,
    entry: &Value,
    parent_keks_by_epoch_id: &BTreeMap<String, (String, Zeroizing<[u8; 32]>)>,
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
    by_ep: &BTreeMap<u32, &Value>,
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
        let matches_log = by_ep.get(&entry.content_key_epoch).is_none_or(|log_ep| {
            log_ep.get("contentKeyCommitment").and_then(Value::as_str) == Some(computed.as_str())
        });
        if computed == entry.content_key_commitment && matches_log {
            let _ = recovered
                .by_epoch
                .entry(entry.content_key_epoch)
                .or_insert(entry.key_material);
        }
    }
    Ok(())
}
