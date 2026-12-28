//! The tables that a restored file has no say in.
//!
//! A backup is a file that anyone can have written. This device checks the
//! signatures of what the server sends once, before it saves it, and reads the saved
//! rows without another check. So a row that says "this is verified" counts only if
//! this device wrote it.

#[cfg(test)]
use tearleads_client::backup::device_tables::KEPT_BY_A_RESTORE;
use tearleads_client::backup::device_tables::{BackupTableDisposition, classify_backup_table};
pub use tearleads_client::backup::device_tables::{
    DEVICE_LOCAL_TABLE_NAMES, is_device_local_table_name,
};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{
    PersonalRootProof, SupersededContainerBinding, insert_personal_root_proof_if_absent,
    list_personal_root_proofs, list_superseded_container_bindings,
    record_superseded_container_binding, upsert_personal_root_proof,
};
use tearleads_core::keying::base64::decode_canonical_base64;

use super::EngineBackupError;
use super::database::{UserTableDef, exec_plain, sql_text};
use crate::sync::session_root::verify_personal_root_proof;

/// Drops the device-local tables that start empty after a restore.
pub(super) fn drop_unkept_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), EngineBackupError> {
    for table in DEVICE_LOCAL_TABLE_NAMES {
        if classify_backup_table(table) == BackupTableDisposition::DeviceLocalDropped {
            let _ = exec_plain(storage, &format!("DROP TABLE IF EXISTS \"{table}\""))?;
        }
    }
    Ok(())
}

/// Regular-table rows preserved monotonically across a backup restore so an
/// older or tampered file cannot erase valid personal-root proofs or revive a
/// superseded personal organization root already recorded by this device.
pub(super) struct PreservedRegularRows {
    root_proofs: Vec<ExistingPersonalRootProof>,
    superseded_bindings: Vec<SupersededContainerBinding>,
}

struct ExistingPersonalRootProof {
    proof: PersonalRootProof,
    verified_against_self_pin: bool,
}

/// Reads this device's existing `personal_root_proofs` and
/// `superseded_container_bindings` rows before a restore replaces regular tables.
pub(super) fn read_preserved_regular_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    all_current: &[UserTableDef],
) -> Result<PreservedRegularRows, EngineBackupError> {
    let has_table = |name: &str| {
        all_current
            .iter()
            .any(|t| t.name.eq_ignore_ascii_case(name))
    };
    let root_proofs = if has_table("personal_root_proofs") {
        let self_pks: Vec<(String, String, Vec<u8>)> = if has_table("trusted_user_identity_pins") {
            exec_plain(
                storage,
                r#"SELECT user_id, signing_key_fingerprint, signing_public_key
                   FROM "trusted_user_identity_pins"
                   WHERE provenance = 'self'"#,
            )?
            .rows
            .iter()
            .filter_map(|row| {
                let pk = decode_canonical_base64(&sql_text(row, "signing_public_key"))?;
                Some((
                    sql_text(row, "user_id"),
                    sql_text(row, "signing_key_fingerprint"),
                    pk,
                ))
            })
            .collect()
        } else {
            Vec::new()
        };
        list_personal_root_proofs(storage)?
            .into_iter()
            .map(|proof| {
                let verified_against_self_pin = self_pks.iter().any(|(uid, fp, pk)| {
                    uid == &proof.signer_user_id
                        && fp == &proof.signer_key_fingerprint
                        && verify_personal_root_proof(&proof, pk).is_some()
                });
                ExistingPersonalRootProof {
                    proof,
                    verified_against_self_pin,
                }
            })
            .collect()
    } else {
        Vec::new()
    };
    let superseded_bindings = if has_table("superseded_container_bindings") {
        list_superseded_container_bindings(storage)?
    } else {
        Vec::new()
    };
    Ok(PreservedRegularRows {
        root_proofs,
        superseded_bindings,
    })
}

/// Merges this device's prior `personal_root_proofs` and
/// `superseded_container_bindings` back after a restore.
/// Proofs verified against this device's own `SelfPin` always take precedence;
/// unverified prior proofs fill only missing keys. Superseded bindings union
/// monotonically so an older backup never revives a replaced root.
pub(super) fn merge_preserved_regular_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    preserved: &PreservedRegularRows,
) -> Result<(), EngineBackupError> {
    for entry in &preserved.root_proofs {
        if entry.verified_against_self_pin {
            upsert_personal_root_proof(storage, &entry.proof)?;
        } else {
            insert_personal_root_proof_if_absent(storage, &entry.proof)?;
        }
    }
    for binding in &preserved.superseded_bindings {
        record_superseded_container_binding(
            storage,
            &binding.container_id,
            &binding.organization_id,
            &binding.superseded_at,
        )?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "device_tables_tests.rs"]
mod tests;
