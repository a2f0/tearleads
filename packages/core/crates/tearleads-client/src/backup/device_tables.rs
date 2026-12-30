//! Pure, zero-allocation `.tbu` v19 backup table classification shared by
//! `tearleads-client` security-anchor merges, `tearleads-engine` backup export
//! and restore, and Kani CBMC proof harnesses.

/// The 9 monotonic security-anchor tables merged on restore (device wins on
/// conflicts; never dropped or overwritten by an older backup).
pub const SECURITY_ANCHOR_TABLE_NAMES: &[&str] = &[
    "access_manifest_checkpoints",
    "document_purge_checkpoints",
    "organization_founders",
    "organization_observed_identity_pins",
    "principal_grant_retirements",
    "principal_policy_checkpoints",
    "security_incidents",
    "transparency_log_pins",
    "trusted_user_identity_pins",
];

/// Tables belonging strictly to this install: never exported, and those of a
/// backup file are ignored. A new table either goes here, into
/// [`SECURITY_ANCHOR_TABLE_NAMES`], or into the restorable lists tested by
/// `tearleads-engine`'s `device_tables_tests.rs`.
pub const DEVICE_LOCAL_TABLE_NAMES: &[&str] = &[
    // What this device has verified, which the server can send again.
    "container_listed_places",
    "container_signed_places",
    "document_discovery_heads",
    "organization_group_names",
    "organization_leave_request_checks",
    "organization_policy_directories",
    "own_device_labels",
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
pub const KEPT_BY_A_RESTORE: &[&str] = &[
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

/// Closed restore/export disposition for any user table name in the local
/// SQLite database.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackupTableDisposition {
    /// One of the 9 monotonic security-anchor tables: exported and merged on
    /// restore with local device precedence.
    SecurityAnchor,
    /// Strictly device-local: never exported, file rows ignored, local rows
    /// kept across a restore.
    DeviceLocalKept,
    /// Strictly device-local: never exported, file rows ignored, local table
    /// dropped and recreated empty on restore.
    DeviceLocalDropped,
    /// Regular user/document table: exported and restored from the backup file
    /// (with monotonic regular-row preservation where applicable).
    Restorable,
}

/// Length-first ASCII case-insensitive byte comparison using plain slice
/// peeling so it works in `const` contexts and avoids iterator/zip MIR
/// overhead in CBMC Kani proofs.
#[must_use]
pub const fn eq_ascii_case_insensitive(mut a: &[u8], mut b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    while let ([left, a_rest @ ..], [right, b_rest @ ..]) = (a, b) {
        if !left.eq_ignore_ascii_case(right) {
            return false;
        }
        a = a_rest;
        b = b_rest;
    }
    true
}

const fn contains_table_name_bytes(mut list: &[&str], name: &[u8]) -> bool {
    while let [table, rest @ ..] = list {
        if eq_ascii_case_insensitive(table.as_bytes(), name) {
            return true;
        }
        list = rest;
    }
    false
}

/// Pure boolean combinator mapping table-list membership flags to a mutually
/// exclusive [`BackupTableDisposition`].
#[must_use]
pub const fn classify_backup_table_membership(
    is_security_anchor: bool,
    is_device_local: bool,
    is_kept_by_restore: bool,
) -> BackupTableDisposition {
    if is_security_anchor {
        BackupTableDisposition::SecurityAnchor
    } else if is_device_local {
        if is_kept_by_restore {
            BackupTableDisposition::DeviceLocalKept
        } else {
            BackupTableDisposition::DeviceLocalDropped
        }
    } else {
        BackupTableDisposition::Restorable
    }
}

/// Returns `true` when `name` (ASCII case-insensitive bytes) names one of the 9
/// monotonic security-anchor tables.
#[must_use]
pub const fn is_security_anchor_table_bytes(name: &[u8]) -> bool {
    contains_table_name_bytes(SECURITY_ANCHOR_TABLE_NAMES, name)
}

/// Returns `true` when `name` (ASCII case-insensitive) names one of the 9
/// monotonic security-anchor tables.
#[must_use]
pub const fn is_security_anchor_table_name(name: &str) -> bool {
    is_security_anchor_table_bytes(name.as_bytes())
}

/// Returns `true` when `name` (ASCII case-insensitive bytes) is device-local.
#[must_use]
pub const fn is_device_local_table_bytes(name: &[u8]) -> bool {
    contains_table_name_bytes(DEVICE_LOCAL_TABLE_NAMES, name)
}

/// Returns `true` when `name` (ASCII case-insensitive) is device-local.
#[must_use]
pub const fn is_device_local_table_name(name: &str) -> bool {
    is_device_local_table_bytes(name.as_bytes())
}

/// Returns `true` when `name` (ASCII case-insensitive bytes) is a device-local
/// table whose local rows are preserved across a backup restore.
#[must_use]
pub const fn is_kept_by_restore_table_bytes(name: &[u8]) -> bool {
    contains_table_name_bytes(KEPT_BY_A_RESTORE, name)
}

/// Returns `true` when `name` (ASCII case-insensitive) is a device-local table
/// whose local rows are preserved across a backup restore.
#[must_use]
pub const fn is_kept_by_restore_table_name(name: &str) -> bool {
    is_kept_by_restore_table_bytes(name.as_bytes())
}

/// Classifies `name` (ASCII case-insensitive bytes) into its mutually exclusive
/// backup export/restore disposition without heap allocation.
#[must_use]
pub const fn classify_backup_table_bytes(name: &[u8]) -> BackupTableDisposition {
    let is_security_anchor = is_security_anchor_table_bytes(name);
    if is_security_anchor {
        return classify_backup_table_membership(true, false, false);
    }
    let is_device_local = is_device_local_table_bytes(name);
    let is_kept = is_device_local && is_kept_by_restore_table_bytes(name);
    classify_backup_table_membership(false, is_device_local, is_kept)
}

/// Classifies `name` (ASCII case-insensitive) into its mutually exclusive
/// backup export/restore disposition without heap allocation.
#[must_use]
pub const fn classify_backup_table(name: &str) -> BackupTableDisposition {
    classify_backup_table_bytes(name.as_bytes())
}
