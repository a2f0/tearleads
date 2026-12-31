//! Wrap-backstop historical KEK and DEK recovery from sealed keyrings,
//! predecessor bridges, and retained parent/container wraps.
//!
//! Aligned with `formal/tla/container-keying/KeyringReachability.tla`
//! (`WrapBackstop`, `LogGroundTruth`) and
//! `formal/tla/document-sync/DocumentKeyringReachability.tla`
//! (`WrapBackstopPreservesRetainedRecovery`, `NoBadKeyAccepted`).

use std::fmt;

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::ids::{ContainerId, DocumentId};
pub use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek::{
    DocumentDekPredecessorBridgeInput, derive_document_content_key_commitment,
    open_document_dek_keyring, open_document_dek_predecessor_bridge,
    unwrap_document_dek_from_parsed_targets,
};
use crate::sync::keys::crypto_kek::{
    ContainerKekKeyringWire, ContainerKekPredecessorBridgeInput, compute_container_kek_material_id,
    open_container_kek_keyring, open_container_kek_predecessor_bridge,
    unwrap_container_kek_parent_wrap,
};
use crate::sync::proj::projections_logs_parse::{
    ContainerKekLogEpochWire, DocumentDekLogEpochWire, SealedDocumentDekKeyringWire,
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

/// Inputs for [`recover_container_kek_epochs`]. Redacts secret key material in [`fmt::Debug`].
pub(crate) struct ContainerKekRecoveryInput<'a> {
    /// Target container identifier.
    pub(crate) container_id: ContainerId<'a>,
    /// Current verified container KEK epoch (`>= 1`).
    pub(crate) current_epoch: u32,
    /// Authoritative `containerKeyEpochId` for `current_epoch`.
    pub(crate) current_epoch_id: &'a str,
    /// Verified 32-byte current container KEK.
    pub(crate) current_kek: &'a [u8; 32],
    /// Optional parsed current sealed keyring envelope.
    pub(crate) current_keyring: Option<&'a ContainerKekKeyringWire>,
    /// Parsed wire entries from `GET /containers/{id}/kek-log`.
    pub(crate) log_epochs: &'a [ContainerKekLogEpochWire],
    /// Held parent container KEKs keyed by `containerKeyEpochId` -> `(parentContainerId, kek)`.
    pub(crate) parent_keks_by_epoch_id: &'a StringMap<(String, Zeroizing<[u8; 32]>)>,
}

impl fmt::Debug for ContainerKekRecoveryInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt_recovery_input_debug(
            f,
            "ContainerKekRecoveryInput",
            (
                "container_id",
                self.container_id.as_str(),
                self.current_epoch,
            ),
            ("current_epoch_id", self.current_epoch_id),
            (
                self.current_keyring.is_some(),
                self.log_epochs.len(),
                self.parent_keks_by_epoch_id.len(),
            ),
        )
    }
}

/// Inputs for [`recover_document_dek_epochs`]. Redacts secret key material in [`fmt::Debug`].
pub(crate) struct DocumentDekRecoveryInput<'a> {
    /// Target server document identifier.
    pub(crate) document_id: DocumentId<'a>,
    /// Current verified content-key epoch (`>= 1`).
    pub(crate) current_epoch: u32,
    /// Verified 32-byte current document DEK.
    pub(crate) current_dek: &'a [u8; 32],
    /// Authoritative `contentKeyCommitment` for `current_epoch`.
    pub(crate) current_commitment: &'a str,
    /// Optional parsed current sealed DEK keyring envelope.
    pub(crate) current_keyring: Option<&'a SealedDocumentDekKeyringWire>,
    /// Parsed wire entries from `GET /documents/{id}/dek-log`.
    pub(crate) log_epochs: &'a [DocumentDekLogEpochWire],
    /// Held container KEKs keyed by `containerKeyEpochId`.
    pub(crate) container_keks_by_epoch_id: &'a StringMap<Zeroizing<[u8; 32]>>,
}

impl fmt::Debug for DocumentDekRecoveryInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt_recovery_input_debug(
            f,
            "DocumentDekRecoveryInput",
            ("document_id", self.document_id.as_str(), self.current_epoch),
            ("current_commitment", self.current_commitment),
            (
                self.current_keyring.is_some(),
                self.log_epochs.len(),
                self.container_keks_by_epoch_id.len(),
            ),
        )
    }
}

fn fmt_recovery_input_debug(
    f: &mut fmt::Formatter<'_>,
    name: &str,
    id: (&str, &str, u32),
    tag: (&str, &str),
    counts: (bool, usize, usize),
) -> fmt::Result {
    write!(
        f,
        "{name} {{ {}: {:?}, current_epoch: {}, {}: {:?}, current_key: \"[REDACTED]\", has_keyring: {}, log_epochs: {}, parent_keys: {} }}",
        id.0, id.1, id.2, tag.0, tag.1, counts.0, counts.1, counts.2,
    )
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
pub(crate) fn recover_container_kek_epochs<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &ContainerKekRecoveryInput<'_>,
) -> Result<RecoveredContainerKeks, SyncError> {
    let cid = input.container_id.as_str();
    if compute_container_kek_material_id(cid, input.current_epoch, input.current_kek)?
        != input.current_epoch_id
    {
        return Err(SyncError::crypto(
            "current container KEK does not match containerKeyEpochId",
        ));
    }
    let mut recovered = RecoveredContainerKeks::default();
    let _ = recovered
        .by_epoch
        .insert(input.current_epoch, Zeroizing::new(*input.current_kek));

    let by_ep = index_kek_log_epochs(input)?;

    if let Some(wire) = input.current_keyring
        && let Ok(entries) =
            open_container_kek_keyring(crypto, wire, input.current_epoch, input.current_kek)
    {
        for entry in entries {
            let computed_id =
                compute_container_kek_material_id(cid, entry.key_epoch, &entry.key_material)?;
            let matches_log = by_ep
                .iter()
                .find(|&&(ep, _)| ep == entry.key_epoch)
                .is_none_or(|&(_, log_ep)| {
                    log_ep.container_key_epoch_id.as_deref() == Some(computed_id.as_str())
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
            .container_key_epoch_id
            .as_deref()
            .ok_or_else(|| SyncError::protocol("KEK log epoch missing containerKeyEpochId"))?;
        if !recovered.by_epoch.contains_key(&ep)
            && let Some(unwrapped) = try_unwrap_container_kek_backstop(
                input.container_id,
                ep,
                epoch_id,
                entry,
                input.parent_keks_by_epoch_id,
            )?
        {
            let _ = recovered.by_epoch.insert(ep, unwrapped);
        }
        if let Some(succ_kek) = recovered.by_epoch.get(&ep).cloned()
            && let Some(bridge) = &entry.bridge
            && ep > 1
            && !recovered.by_epoch.contains_key(&(ep - 1))
        {
            if let Some(&(_, pred_entry)) = by_ep.iter().find(|&&(e, _)| e == ep - 1)
                && pred_entry.container_key_epoch_id.as_deref()
                    != Some(bridge.predecessor_epoch_id.as_str())
            {
                return Err(SyncError::Crypto(format!(
                    "container KEK bridge predecessor epoch id disagrees with log epoch {}",
                    ep - 1
                )));
            }
            if let Ok(pred_kek) = open_container_kek_predecessor_bridge(
                crypto,
                &ContainerKekPredecessorBridgeInput {
                    container_id: cid,
                    predecessor_key_epoch: ep - 1,
                    predecessor_epoch_id: &bridge.predecessor_epoch_id,
                    successor_key_epoch: ep,
                    successor_epoch_id: epoch_id,
                    iv_b64: &bridge.iv_b64,
                    wrapped_key_b64: &bridge.wrapped_key_b64,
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
pub(crate) fn recover_document_dek_epochs<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &DocumentDekRecoveryInput<'_>,
) -> Result<RecoveredDocumentDeks, SyncError> {
    let doc_id = input.document_id.as_str();
    if derive_document_content_key_commitment(doc_id, input.current_epoch, input.current_dek)?
        != input.current_commitment
    {
        return Err(SyncError::crypto(
            "current document DEK does not match contentKeyCommitment",
        ));
    }
    let mut recovered = RecoveredDocumentDeks::default();
    let _ = recovered
        .by_epoch
        .insert(input.current_epoch, Zeroizing::new(*input.current_dek));

    let by_ep = index_dek_log_epochs(input)?;
    merge_document_dek_keyring(crypto, input, &by_ep, &mut recovered)?;

    for &(ep, entry) in by_ep.iter().rev() {
        let commitment = entry
            .content_key_commitment
            .as_deref()
            .ok_or_else(|| SyncError::protocol("DEK log epoch missing contentKeyCommitment"))?;
        if !recovered.by_epoch.contains_key(&ep)
            && let Some(targets) = entry.targets.as_deref()
            && let Some(unwrapped) = unwrap_document_dek_from_parsed_targets(
                input.document_id,
                ep,
                commitment,
                targets,
                input.container_keks_by_epoch_id,
            )?
        {
            let _ = recovered.by_epoch.insert(ep, unwrapped);
        }
        if let Some(succ_dek) = recovered.by_epoch.get(&ep).cloned()
            && let Some(bridge) = &entry.predecessor_bridge
            && ep > 1
            && !recovered.by_epoch.contains_key(&(ep - 1))
        {
            if let Some(&(_, pred_entry)) = by_ep.iter().find(|&&(e, _)| e == ep - 1)
                && pred_entry.content_key_commitment.as_deref()
                    != Some(bridge.predecessor_commitment.as_str())
            {
                return Err(SyncError::Crypto(format!(
                    "document DEK bridge predecessor commitment disagrees with log epoch {}",
                    ep - 1
                )));
            }
            if let Ok(pred_dek) = open_document_dek_predecessor_bridge(
                crypto,
                &DocumentDekPredecessorBridgeInput {
                    document_id: doc_id,
                    predecessor_epoch: ep - 1,
                    predecessor_commitment: &bridge.predecessor_commitment,
                    successor_epoch: ep,
                    successor_commitment: commitment,
                    iv_b64: &bridge.iv_b64,
                    wrapped_key_b64: &bridge.wrapped_key_b64,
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
    container_id: ContainerId<'_>,
    key_epoch: u32,
    expected_epoch_id: &str,
    entry: &ContainerKekLogEpochWire,
    parent_keks_by_epoch_id: &StringMap<(String, Zeroizing<[u8; 32]>)>,
) -> Result<Option<Zeroizing<[u8; 32]>>, SyncError> {
    let Some(parent_ep_id) = entry.parent_container_key_epoch_id.as_deref() else {
        return Ok(None);
    };
    let Some((parent_container_id, parent_kek)) = parent_keks_by_epoch_id.get(parent_ep_id) else {
        return Ok(None);
    };
    for wrap in &entry.parent_wraps {
        if let Ok(kek) = unwrap_container_kek_parent_wrap(
            parent_container_id,
            parent_kek,
            &wrap.kem_ciphertext_b64,
            &wrap.wrapped_key_b64,
        ) && compute_container_kek_material_id(container_id.as_str(), key_epoch, &kek)?
            == expected_epoch_id
        {
            return Ok(Some(kek));
        }
    }
    Ok(None)
}

fn index_log_epoch_positions(
    keys: &[(u32, Option<&str>)],
    current_epoch: u32,
    current_tag: &str,
    mismatch_prefix: &str,
) -> Result<Vec<(u32, usize)>, SyncError> {
    let mut by_ep: Vec<(u32, usize)> = Vec::with_capacity(keys.len());
    for (idx, &(ep, _)) in keys.iter().enumerate() {
        if let Some(slot) = by_ep.iter_mut().find(|(e, _)| *e == ep) {
            slot.1 = idx;
        } else {
            by_ep.push((ep, idx));
        }
    }
    tearleads_core::canonical::sort_stable_by_key(&mut by_ep, |&(ep, _)| ep);
    if let Some(&(_, idx)) = by_ep.iter().find(|&&(ep, _)| ep == current_epoch)
        && keys.get(idx).and_then(|&(_, tag)| tag) != Some(current_tag)
    {
        return Err(SyncError::Crypto(format!(
            "{mismatch_prefix} {current_epoch}"
        )));
    }
    Ok(by_ep)
}

fn index_kek_log_epochs<'a>(
    input: &'a ContainerKekRecoveryInput<'a>,
) -> Result<Vec<(u32, &'a ContainerKekLogEpochWire)>, SyncError> {
    let keys: Vec<_> = input
        .log_epochs
        .iter()
        .map(|e| (e.container_key_epoch, e.container_key_epoch_id.as_deref()))
        .collect();
    let positions = index_log_epoch_positions(
        &keys,
        input.current_epoch,
        input.current_epoch_id,
        "current container KEK log epoch containerKeyEpochId disagrees with log entry",
    )?;
    Ok(positions
        .into_iter()
        .filter_map(|(ep, idx)| input.log_epochs.get(idx).map(|e| (ep, e)))
        .collect())
}

fn index_dek_log_epochs<'a>(
    input: &'a DocumentDekRecoveryInput<'a>,
) -> Result<Vec<(u32, &'a DocumentDekLogEpochWire)>, SyncError> {
    let keys: Vec<_> = input
        .log_epochs
        .iter()
        .map(|e| (e.content_key_epoch, e.content_key_commitment.as_deref()))
        .collect();
    let positions = index_log_epoch_positions(
        &keys,
        input.current_epoch,
        input.current_commitment,
        "current document DEK log epoch contentKeyCommitment disagrees with log entry",
    )?;
    Ok(positions
        .into_iter()
        .filter_map(|(ep, idx)| input.log_epochs.get(idx).map(|e| (ep, e)))
        .collect())
}

fn merge_document_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &DocumentDekRecoveryInput<'_>,
    by_ep: &[(u32, &DocumentDekLogEpochWire)],
    recovered: &mut RecoveredDocumentDeks,
) -> Result<(), SyncError> {
    let Some(kr) = input.current_keyring else {
        return Ok(());
    };
    let doc_id = input.document_id.as_str();
    let Ok(entries) = open_document_dek_keyring(
        crypto,
        doc_id,
        input.current_epoch,
        input.current_commitment,
        &kr.iv_b64,
        &kr.sealed_b64,
        input.current_dek,
    ) else {
        return Ok(());
    };
    for entry in entries {
        let computed = derive_document_content_key_commitment(
            doc_id,
            entry.content_key_epoch,
            &entry.key_material,
        )?;
        let matches_log = by_ep
            .iter()
            .find(|&&(ep, _)| ep == entry.content_key_epoch)
            .is_none_or(|&(_, log_ep)| {
                log_ep.content_key_commitment.as_deref() == Some(computed.as_str())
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
