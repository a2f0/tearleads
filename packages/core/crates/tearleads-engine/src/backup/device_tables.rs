//! The tables that a restored file has no say in.
//!
//! A backup is a file that anyone can have written. This device checks the
//! signatures of what the server sends once, before it saves it, and reads the saved
//! rows without another check. So a row that says "this is verified" counts only if
//! this device wrote it.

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

/// Tables belonging strictly to this install: never exported, and those of a file
/// are ignored. A new table either goes here or into the list of
/// `device_tables_tests.rs` that a restore takes from the file.
pub const DEVICE_LOCAL_TABLE_NAMES: &[&str] = &[
    // What this device has verified, which the server can send again.
    "container_listed_places",
    "container_signed_places",
    "document_discovery_heads",
    "organization_group_names",
    "organization_leave_request_checks",
    "organization_policy_directories",
    "principal_policy_bundles",
    "principal_policy_bundle_references",
    "principal_key_envelope_archive",
    "principal_history_entries",
    "principal_history_nodes",
    "principal_history_prefixes",
    "principal_history_stages",
    "user_device_chain_checkpoints",
    "user_device_enrollments",
    "verified_access_manifest_bundles",
    // Where new documents go.
    "verified_session_roots",
    // The directory of an organization, and up to where this device has read it. The
    // server sends only what changed after that.
    "organization_read_model_state",
    "organization_read_model_requesters",
    "organization_read_model_groups",
    "organization_read_model_group_members",
    "organization_read_model_directory_users",
    "organization_read_model_container_grants",
    // A count of this device's own requests, and answers that name a request by it.
    "document_discovery_sequence",
    "pending_document_discoveries",
    // Signed requests that this device is waiting for. A file can hold one from months
    // ago, which would be sent again.
    "organization_provisioning_attempts",
    "principal_mutation_journal",
    // What this device has found, repaired or still has to do.
    "blob_thumbnails",
    "document_orphan_blob_reclaims",
    "folders_left_out",
    "local_repairs",
    "local_sync_notices",
    "organization_key_looks",
    "pending_personal_org_rotations",
    // What the last restored file says about the server. Nothing has confirmed it.
    "restored_checkpoints",
];

/// The device-local tables that keep their rows when a backup is restored. They are
/// about this device or its open work, and not about the documents that a restore
/// replaces. The others start empty:
///
/// - `local_repairs`: the restored rows are not the ones this device has corrected.
/// - `container_signed_places`, `container_listed_places`: they follow from signed
///   heads, and an older snapshot must not bring back revoked readers.
/// - `blob_thumbnails`: a restore can replace or drop attachment bytes under
///   existing storage keys, and thumbnails are a pure local cache that backfill
///   redraws.
/// - `document_orphan_blob_reclaims`: the history of a restored note can need a file
///   that nothing used before.
/// - What this device has verified: it has to fit the merged checkpoints, so it is
///   read from the server again and compared with them. `verified_session_roots` is
///   kept on restore so shared-organization `FirstVerified` root pins are never
///   weakened on a device that has synced before (file rows remain ignored because
///   the table is device-local).
/// - `restored_checkpoints`: the file that is being restored fills it.
/// - `organization_read_model_*`, `pending_document_discoveries`: the server sends all of
///   it again, because a restore also forgets how far the listings were read.
const KEPT_BY_A_RESTORE: &[&str] = &[
    "document_discovery_sequence",
    "folders_left_out",
    "local_sync_notices",
    "organization_key_looks",
    "organization_provisioning_attempts",
    "pending_personal_org_rotations",
    "principal_mutation_journal",
    "user_device_chain_checkpoints",
    "user_device_enrollments",
    "verified_session_roots",
];

/// Returns `true` when `name` (case-insensitive) is device-local.
#[must_use]
pub fn is_device_local_table_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    DEVICE_LOCAL_TABLE_NAMES.contains(&lower.as_str())
}

/// Drops the device-local tables that start empty after a restore.
pub(super) fn drop_unkept_tables<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), EngineBackupError> {
    for table in DEVICE_LOCAL_TABLE_NAMES {
        if !KEPT_BY_A_RESTORE.contains(table) {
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
