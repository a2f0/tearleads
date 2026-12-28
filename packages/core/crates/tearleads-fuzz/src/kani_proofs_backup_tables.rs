//! Direct Kani bounded model-checking proof harnesses for `.tbu` v19 backup
//! table classification (`tearleads-client::backup::device_tables`):
//! - Disjointness between the 8 security anchors (`SECURITY_ANCHOR_TABLE_NAMES`)
//!   and device-local tables (`DEVICE_LOCAL_TABLE_NAMES`)
//! - Strict subset property `KEPT_BY_A_RESTORE ⊂ DEVICE_LOCAL_TABLE_NAMES`
//! - Uniqueness (no duplicate entries) and mutually exclusive classification
//! - Case-insensitivity across arbitrary ASCII case permutations

use tearleads_client::backup::device_tables::{
    BackupTableDisposition, DEVICE_LOCAL_TABLE_NAMES, KEPT_BY_A_RESTORE,
    SECURITY_ANCHOR_TABLE_NAMES, classify_backup_table, classify_backup_table_bytes,
    is_device_local_table_name, is_kept_by_restore_table_name, is_security_anchor_table_name,
};

fn assert_no_case_insensitive_duplicates(list: &[&str]) {
    for (i, &left) in list.iter().enumerate() {
        if let Some(rest) = list.get(i + 1..) {
            for &right in rest {
                assert!(!left.eq_ignore_ascii_case(right));
            }
        }
    }
}

/// Proves disjointness, strict-subset, no-duplicate, and disposition-partition
/// invariants across every entry of `SECURITY_ANCHOR_TABLE_NAMES`,
/// `DEVICE_LOCAL_TABLE_NAMES`, and `KEPT_BY_A_RESTORE`.
///
/// Iterating concretely over the static lists allows CBMC to constant-fold
/// string lengths and verify all pairs exhaustively in under a second.
///
/// # Panics
/// Panics if any table appears in conflicting lists, duplicates exist, or
/// `classify_backup_table` violates its mutually exclusive partition.
pub fn prove_backup_table_classification_invariants() {
    assert_eq!(SECURITY_ANCHOR_TABLE_NAMES.len(), 8);
    assert!(KEPT_BY_A_RESTORE.len() < DEVICE_LOCAL_TABLE_NAMES.len());

    assert_no_case_insensitive_duplicates(SECURITY_ANCHOR_TABLE_NAMES);
    assert_no_case_insensitive_duplicates(DEVICE_LOCAL_TABLE_NAMES);
    assert_no_case_insensitive_duplicates(KEPT_BY_A_RESTORE);

    for &sa in SECURITY_ANCHOR_TABLE_NAMES {
        assert!(is_security_anchor_table_name(sa));
        assert!(!is_device_local_table_name(sa));
        assert!(!is_kept_by_restore_table_name(sa));
        assert_eq!(
            classify_backup_table(sa),
            BackupTableDisposition::SecurityAnchor
        );
    }

    for &kept in KEPT_BY_A_RESTORE {
        assert!(is_device_local_table_name(kept));
        assert!(is_kept_by_restore_table_name(kept));
        assert!(!is_security_anchor_table_name(kept));
        assert_eq!(
            classify_backup_table(kept),
            BackupTableDisposition::DeviceLocalKept
        );
    }

    for &dl in DEVICE_LOCAL_TABLE_NAMES {
        assert!(!is_security_anchor_table_name(dl));
        assert!(is_device_local_table_name(dl));
        let expected = if is_kept_by_restore_table_name(dl) {
            BackupTableDisposition::DeviceLocalKept
        } else {
            BackupTableDisposition::DeviceLocalDropped
        };
        assert_eq!(classify_backup_table(dl), expected);
    }

    assert_eq!(
        classify_backup_table("documents"),
        BackupTableDisposition::Restorable
    );
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(48)]
fn kani_backup_table_classification_disjoint_and_partitioned() {
    prove_backup_table_classification_invariants();
}

#[cfg(test)]
#[test]
fn kani_predicate_backup_table_classification_invariants() {
    use tearleads_client::schema::{TableKind, all_tables};

    let canonical_tables: Vec<&str> = all_tables()
        .into_iter()
        .filter(|t| t.kind == TableKind::Table)
        .map(|t| t.name)
        .collect();
    for name in SECURITY_ANCHOR_TABLE_NAMES
        .iter()
        .chain(DEVICE_LOCAL_TABLE_NAMES)
        .chain(KEPT_BY_A_RESTORE)
    {
        assert!(
            canonical_tables.contains(name),
            "classified backup table {name} is missing from canonical SQLite schema"
        );
    }

    prove_backup_table_classification_invariants();
}

fn check_case_insensitive_fixed<const N: usize>(
    canonical: &[u8; N],
    expected: BackupTableDisposition,
    case_mask: u32,
) {
    let mut buf = *canonical;
    for (i, byte) in buf.iter_mut().enumerate() {
        if byte.is_ascii_lowercase() && ((case_mask >> i) & 1) != 0 {
            *byte -= 32;
        }
    }
    assert_eq!(classify_backup_table_bytes(&buf), expected);
}

/// Proves zero-allocation ASCII case-insensitivity of
/// `classify_backup_table_bytes` across all `2^N` ASCII case permutations of
/// fixed-length representative tables from every disposition.
///
/// Fixed compile-time lengths allow CBMC to constant-fold every mismatched
/// table-length comparison while keeping all `case_mask` bit flips symbolic.
///
/// # Panics
/// Panics if flipping ASCII case changes any table classification disposition.
pub fn prove_backup_table_classification_case_insensitive(case_mask: u32) {
    check_case_insensitive_fixed(
        b"security_incidents",
        BackupTableDisposition::SecurityAnchor,
        case_mask,
    );
    check_case_insensitive_fixed(
        b"folders_left_out",
        BackupTableDisposition::DeviceLocalKept,
        case_mask,
    );
    check_case_insensitive_fixed(
        b"local_repairs",
        BackupTableDisposition::DeviceLocalDropped,
        case_mask,
    );
    check_case_insensitive_fixed(b"documents", BackupTableDisposition::Restorable, case_mask);
}

#[cfg(test)]
#[test]
fn kani_predicate_backup_table_classification_case_insensitive() {
    bolero::check!()
        .with_type::<u32>()
        .for_each(|mask| prove_backup_table_classification_case_insensitive(*mask));
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(48)]
fn kani_backup_table_classification_case_insensitive() {
    prove_backup_table_classification_case_insensitive(kani::any());
}
