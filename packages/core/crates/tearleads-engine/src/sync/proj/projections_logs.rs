//! Wrap-backstop historical KEK and DEK recovery from sealed keyrings,
//! predecessor bridges, and retained parent/container wraps.
//!
//! Aligned with `formal/tla/container-keying/KeyringReachability.tla`
//! (`WrapBackstop`, `LogGroundTruth`) and
//! `formal/tla/document-sync/DocumentKeyringReachability.tla`
//! (`WrapBackstopPreservesRetainedRecovery`, `NoBadKeyAccepted`).

use tearleads_client::ports::BulkCryptoPort;
use tearleads_core::canonical::StringMap;
use zeroize::Zeroizing;

use super::key_log_walk::{
    KeyLogRefusals, LoggedEpoch, LoggedKeys, RecoveredKey, recover_logged_keys,
};
use crate::sync::SyncError;
use crate::sync::ids::{ContainerId, DocumentId};
pub use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek::{
    derive_document_content_key_commitment, open_document_dek_keyring,
    open_document_dek_predecessor_bridge, unwrap_document_dek_from_parsed_targets,
};
use crate::sync::keys::crypto_kek::{
    ContainerKekKeyringWire, compute_container_kek_material_id, open_container_kek_keyring,
    open_container_kek_predecessor_bridge, unwrap_container_kek_parent_wrap,
};
use crate::sync::keys::epoch_keys::{KeyringEntry, SealedBridge};
use crate::sync::keys::sealing::EpochKey;
use crate::sync::proj::projections_logs_parse::{
    ContainerKekLogEpochWire, DocumentDekLogEpochWire, KeyLogBridgeWire,
    SealedDocumentDekKeyringWire,
};
use crate::sync::trust::device_keys::EpochSecretMap;

/// Recovered historical document DEKs indexed by positive epoch number.
/// Redacts every secret byte in [`std::fmt::Debug`].
#[derive(Clone, Default)]
pub struct RecoveredDocumentDeks {
    /// Epoch -> 32-byte zeroizing document DEK.
    pub by_epoch: EpochSecretMap,
}

tearleads_core::debug_fields! { |it| RecoveredDocumentDeks {
    epochs = it.by_epoch.keys().collect::<Vec<_>>(), deks: "[REDACTED]"
} }

/// Inputs for [`recover_container_kek_epochs`]. Redacts secret key material in [`std::fmt::Debug`].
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

tearleads_core::debug_fields! { |it| ContainerKekRecoveryInput<'_> {
    container_id, current_epoch, current_epoch_id, current_kek: "[REDACTED]",
    has_keyring = it.current_keyring.is_some(), log_epochs = it.log_epochs.len(),
    parent_keks = it.parent_keks_by_epoch_id.len()
} }

/// Inputs for [`recover_document_dek_epochs`]. Redacts secret key material in [`std::fmt::Debug`].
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

tearleads_core::debug_fields! { |it| DocumentDekRecoveryInput<'_> {
    document_id, current_epoch, current_commitment, current_dek: "[REDACTED]",
    has_keyring = it.current_keyring.is_some(), log_epochs = it.log_epochs.len(),
    container_keks = it.container_keks_by_epoch_id.len()
} }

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
) -> Result<EpochSecretMap, SyncError> {
    let current = EpochKey {
        epoch: input.current_epoch,
        name: input.current_epoch_id,
        key: input.current_kek,
    };
    recover_logged_keys(&ContainerKekLog { crypto, input }, &current)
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
    let current = EpochKey {
        epoch: input.current_epoch,
        name: input.current_commitment,
        key: input.current_dek,
    };
    let by_epoch = recover_logged_keys(&DocumentDekLog { crypto, input }, &current)?;
    Ok(RecoveredDocumentDeks { by_epoch })
}

struct ContainerKekLog<'a, C: ?Sized> {
    crypto: &'a C,
    input: &'a ContainerKekRecoveryInput<'a>,
}

impl<C: BulkCryptoPort + ?Sized> LoggedKeys for ContainerKekLog<'_, C> {
    fn refusals(&self) -> &'static KeyLogRefusals {
        &KeyLogRefusals {
            current_key: "current container KEK does not match containerKeyEpochId",
            current_entry: "current container KEK log epoch containerKeyEpochId disagrees with log entry",
            missing_tag: "KEK log epoch missing containerKeyEpochId",
            bridge_tag: "container KEK bridge predecessor epoch id disagrees with log epoch",
        }
    }

    fn epochs(&self) -> Vec<LoggedEpoch<'_>> {
        let epochs = self.input.log_epochs.iter();
        epochs
            .map(|entry| LoggedEpoch {
                epoch: entry.container_key_epoch,
                tag: entry.container_key_epoch_id.as_deref(),
                bridge: entry.bridge.as_ref(),
            })
            .collect()
    }

    fn tag_of(&self, epoch: u32, key: &[u8; 32]) -> Result<String, SyncError> {
        compute_container_kek_material_id(self.input.container_id.as_str(), epoch, key)
    }

    fn open_keyring(&self) -> Vec<KeyringEntry> {
        let input = self.input;
        let Some(keyring) = input.current_keyring else {
            return Vec::new();
        };
        open_container_kek_keyring(self.crypto, keyring, input.current_epoch, input.current_kek)
            .unwrap_or_default()
    }

    fn unwrap_retained(
        &self,
        position: usize,
        epoch: u32,
        tag: &str,
    ) -> Result<Option<RecoveredKey>, SyncError> {
        let Some(entry) = self.input.log_epochs.get(position) else {
            return Ok(None);
        };
        let Some((parent_id, parent_kek)) = entry
            .parent_container_key_epoch_id
            .as_deref()
            .and_then(|id| self.input.parent_keks_by_epoch_id.get(id))
        else {
            return Ok(None);
        };
        for wrap in &entry.parent_wraps {
            if let Ok(kek) = unwrap_container_kek_parent_wrap(
                parent_id,
                parent_kek,
                &wrap.kem_ciphertext_b64,
                &wrap.wrapped_key_b64,
            ) && self.tag_of(epoch, &kek)? == tag
            {
                return Ok(Some(kek));
            }
        }
        Ok(None)
    }

    fn open_bridge(
        &self,
        bridge: &KeyLogBridgeWire,
        successor: &EpochKey<'_>,
    ) -> Result<RecoveredKey, SyncError> {
        open_container_kek_predecessor_bridge(
            self.crypto,
            &SealedBridge {
                object_id: self.input.container_id.as_str(),
                predecessor: (successor.epoch - 1, &bridge.predecessor_tag),
                successor: (successor.epoch, successor.name),
                iv_b64: &bridge.iv_b64,
                wrapped_key_b64: &bridge.wrapped_key_b64,
            },
            successor.key,
        )
    }
}

struct DocumentDekLog<'a, C: ?Sized> {
    crypto: &'a C,
    input: &'a DocumentDekRecoveryInput<'a>,
}

impl<C: BulkCryptoPort + ?Sized> LoggedKeys for DocumentDekLog<'_, C> {
    fn refusals(&self) -> &'static KeyLogRefusals {
        &KeyLogRefusals {
            current_key: "current document DEK does not match contentKeyCommitment",
            current_entry: "current document DEK log epoch contentKeyCommitment disagrees with log entry",
            missing_tag: "DEK log epoch missing contentKeyCommitment",
            bridge_tag: "document DEK bridge predecessor commitment disagrees with log epoch",
        }
    }

    fn epochs(&self) -> Vec<LoggedEpoch<'_>> {
        let epochs = self.input.log_epochs.iter();
        epochs
            .map(|entry| LoggedEpoch {
                epoch: entry.content_key_epoch,
                tag: entry.content_key_commitment.as_deref(),
                bridge: entry.predecessor_bridge.as_ref(),
            })
            .collect()
    }

    fn tag_of(&self, epoch: u32, key: &[u8; 32]) -> Result<String, SyncError> {
        derive_document_content_key_commitment(self.input.document_id.as_str(), epoch, key)
    }

    fn open_keyring(&self) -> Vec<KeyringEntry> {
        let input = self.input;
        let Some(keyring) = input.current_keyring else {
            return Vec::new();
        };
        open_document_dek_keyring(
            self.crypto,
            input.document_id.as_str(),
            input.current_epoch,
            input.current_commitment,
            &keyring.iv_b64,
            &keyring.sealed_b64,
            input.current_dek,
        )
        .unwrap_or_default()
    }

    fn unwrap_retained(
        &self,
        position: usize,
        epoch: u32,
        tag: &str,
    ) -> Result<Option<RecoveredKey>, SyncError> {
        let entry = self.input.log_epochs.get(position);
        let Some(targets) = entry.and_then(|entry| entry.targets.as_deref()) else {
            return Ok(None);
        };
        unwrap_document_dek_from_parsed_targets(
            self.input.document_id,
            epoch,
            tag,
            targets,
            self.input.container_keks_by_epoch_id,
        )
    }

    fn open_bridge(
        &self,
        bridge: &KeyLogBridgeWire,
        successor: &EpochKey<'_>,
    ) -> Result<RecoveredKey, SyncError> {
        open_document_dek_predecessor_bridge(
            self.crypto,
            &SealedBridge {
                object_id: self.input.document_id.as_str(),
                predecessor: (successor.epoch - 1, &bridge.predecessor_tag),
                successor: (successor.epoch, successor.name),
                iv_b64: &bridge.iv_b64,
                wrapped_key_b64: &bridge.wrapped_key_b64,
            },
            successor.key,
        )
    }
}
