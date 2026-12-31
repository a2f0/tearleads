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

    let by_ep = index_log_epoch_positions(
        &input
            .log_epochs
            .iter()
            .map(|e| (e.container_key_epoch, e.container_key_epoch_id.as_deref()))
            .collect::<Vec<_>>(),
        input.current_epoch,
        input.current_epoch_id,
        "current container KEK log epoch containerKeyEpochId disagrees with log entry",
    )?;

    if let Some(wire) = input.current_keyring
        && let Ok(entries) =
            open_container_kek_keyring(crypto, wire, input.current_epoch, input.current_kek)
    {
        for entry in entries {
            let computed =
                compute_container_kek_material_id(cid, entry.key_epoch, &entry.key_material)?;
            insert_verified_keyring_key(
                &mut recovered.by_epoch,
                &by_ep,
                entry.key_epoch,
                &computed,
                &entry.container_key_epoch_id,
                entry.key_material,
            );
        }
    }

    for &(ep, epoch_id_opt, idx) in by_ep.iter().rev() {
        let Some(entry) = input.log_epochs.get(idx) else {
            continue;
        };
        let epoch_id = epoch_id_opt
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
            assert_predecessor_tag_matches(
                &by_ep,
                ep - 1,
                &bridge.predecessor_epoch_id,
                "container KEK bridge predecessor epoch id disagrees with log epoch",
            )?;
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

    let by_ep = index_log_epoch_positions(
        &input
            .log_epochs
            .iter()
            .map(|e| (e.content_key_epoch, e.content_key_commitment.as_deref()))
            .collect::<Vec<_>>(),
        input.current_epoch,
        input.current_commitment,
        "current document DEK log epoch contentKeyCommitment disagrees with log entry",
    )?;
    merge_document_dek_keyring(crypto, input, &by_ep, &mut recovered)?;

    for &(ep, commitment_opt, idx) in by_ep.iter().rev() {
        let Some(entry) = input.log_epochs.get(idx) else {
            continue;
        };
        let commitment = commitment_opt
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
            assert_predecessor_tag_matches(
                &by_ep,
                ep - 1,
                &bridge.predecessor_commitment,
                "document DEK bridge predecessor commitment disagrees with log epoch",
            )?;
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

type IndexedLogEpoch<'a> = (u32, Option<&'a str>, usize);

fn index_log_epoch_positions<'a>(
    keys: &[(u32, Option<&'a str>)],
    current_epoch: u32,
    current_tag: &str,
    mismatch_prefix: &str,
) -> Result<Vec<IndexedLogEpoch<'a>>, SyncError> {
    let mut by_ep: Vec<IndexedLogEpoch<'a>> = Vec::with_capacity(keys.len());
    for (idx, &(ep, tag)) in keys.iter().enumerate() {
        if let Some(slot) = by_ep.iter_mut().find(|(e, _, _)| *e == ep) {
            slot.1 = tag;
            slot.2 = idx;
        } else {
            by_ep.push((ep, tag, idx));
        }
    }
    tearleads_core::canonical::sort_stable_by_key(&mut by_ep, |&(ep, _, _)| ep);
    assert_predecessor_tag_matches(&by_ep, current_epoch, current_tag, mismatch_prefix)?;
    Ok(by_ep)
}

fn assert_predecessor_tag_matches(
    by_ep: &[IndexedLogEpoch<'_>],
    epoch: u32,
    expected: &str,
    prefix: &str,
) -> Result<(), SyncError> {
    if let Some(&(_, actual, _)) = by_ep.iter().find(|&&(ep, _, _)| ep == epoch)
        && actual != Some(expected)
    {
        return Err(SyncError::Crypto(format!("{prefix} {epoch}")));
    }
    Ok(())
}

fn insert_verified_keyring_key(
    by_epoch: &mut EpochSecretMap,
    by_ep: &[IndexedLogEpoch<'_>],
    epoch: u32,
    computed: &str,
    claimed: &str,
    key_material: Zeroizing<[u8; 32]>,
) {
    let matches_log = by_ep
        .iter()
        .find(|&&(ep, _, _)| ep == epoch)
        .is_none_or(|&(_, tag, _)| tag == Some(computed));
    if computed == claimed && matches_log && !by_epoch.contains_key(&epoch) {
        let _ = by_epoch.insert(epoch, key_material);
    }
}

fn merge_document_dek_keyring<C: BulkCryptoPort + ?Sized>(
    crypto: &C,
    input: &DocumentDekRecoveryInput<'_>,
    by_ep: &[IndexedLogEpoch<'_>],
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
        insert_verified_keyring_key(
            &mut recovered.by_epoch,
            by_ep,
            entry.content_key_epoch,
            &computed,
            &entry.content_key_commitment,
            entry.key_material,
        );
    }
    Ok(())
}
