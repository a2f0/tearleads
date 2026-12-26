//! The tables that a restored file has no say in.
//!
//! A backup is a file that anyone can have written. This device checks the
//! signatures of what the server sends once, before it saves it, and reads the saved
//! rows without another check. So a row that says "this is verified" counts only if
//! this device wrote it.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{PersonalRootProof, upsert_personal_root_proof};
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

/// A `personal_root_proofs` row held by this device before a restore.
pub(super) struct ExistingPersonalRootProof {
    proof: PersonalRootProof,
    verified_against_self_pin: bool,
}

/// Reads this device's existing `personal_root_proofs` rows before a restore
/// replaces regular tables, noting whether each verifies against a local
/// `SelfPin` in `trusted_user_identity_pins`.
pub(super) fn read_existing_personal_root_proofs<S: StoragePort + ?Sized>(
    storage: &mut S,
    all_current: &[UserTableDef],
) -> Result<Vec<ExistingPersonalRootProof>, EngineBackupError> {
    if !all_current
        .iter()
        .any(|t| t.name.eq_ignore_ascii_case("personal_root_proofs"))
    {
        return Ok(Vec::new());
    }
    let has_pins = all_current
        .iter()
        .any(|t| t.name.eq_ignore_ascii_case("trusted_user_identity_pins"));
    let self_pks: Vec<(String, String, Vec<u8>)> = if has_pins {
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
    let rows = exec_plain(
        storage,
        r#"SELECT organization_id, container_id, signer_user_id, signer_key_fingerprint,
                  event_json, body_json, updated_at
           FROM "personal_root_proofs""#,
    )?;
    Ok(rows
        .rows
        .iter()
        .map(|row| {
            let proof = PersonalRootProof {
                organization_id: sql_text(row, "organization_id"),
                container_id: sql_text(row, "container_id"),
                signer_user_id: sql_text(row, "signer_user_id"),
                signer_key_fingerprint: sql_text(row, "signer_key_fingerprint"),
                event_json: sql_text(row, "event_json"),
                body_json: sql_text(row, "body_json"),
                updated_at: sql_text(row, "updated_at"),
            };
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
        .collect())
}

/// Merges this device's prior `personal_root_proofs` back after a restore so
/// restoring an older proof-less backup never erases a valid proof already held.
/// Proofs verified against this device's own `SelfPin` always take precedence;
/// unverified prior rows fill only missing keys.
pub(super) fn merge_existing_personal_root_proofs<S: StoragePort + ?Sized>(
    storage: &mut S,
    existing: &[ExistingPersonalRootProof],
) -> Result<(), EngineBackupError> {
    for entry in existing {
        if entry.verified_against_self_pin {
            upsert_personal_root_proof(storage, &entry.proof)?;
            continue;
        }
        let p = &entry.proof;
        let _ = storage.exec(&SqlQuery {
            sql: r#"INSERT OR IGNORE INTO "personal_root_proofs"
                     (organization_id, container_id, signer_user_id, signer_key_fingerprint,
                      event_json, body_json, updated_at)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(p.organization_id.clone()),
                SqlValue::Text(p.container_id.clone()),
                SqlValue::Text(p.signer_user_id.clone()),
                SqlValue::Text(p.signer_key_fingerprint.clone()),
                SqlValue::Text(p.event_json.clone()),
                SqlValue::Text(p.body_json.clone()),
                SqlValue::Text(p.updated_at.clone()),
            ],
        })?;
    }
    Ok(())
}

#[cfg(test)]
#[path = "device_tables_tests.rs"]
mod tests;
