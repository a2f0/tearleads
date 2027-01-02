//! Direct Kani bounded model-checking proof harnesses for `.tbu` v19 backup
//! table classification (`tearleads-client::backup::device_tables`):
//! - Disjointness between the 9 security anchors (`SECURITY_ANCHOR_TABLE_NAMES`)
//!   and device-local tables (`DEVICE_LOCAL_TABLE_NAMES`)
//! - Strict subset property `KEPT_BY_A_RESTORE ⊂ DEVICE_LOCAL_TABLE_NAMES`
//! - Uniqueness (no duplicate entries) and mutually exclusive classification
//! - Case-insensitivity across arbitrary ASCII case permutations

use tearleads_client::backup::device_tables::{
    BackupTableDisposition, DEVICE_LOCAL_TABLE_NAMES, KEPT_BY_A_RESTORE,
    SECURITY_ANCHOR_TABLE_NAMES, classify_backup_table_bytes, classify_backup_table_membership,
    eq_ascii_case_insensitive, is_device_local_table_name,
};

/// Proves disjointness, strict-subset, no-duplicate, and disposition-partition
/// invariants across `SECURITY_ANCHOR_TABLE_NAMES`, `DEVICE_LOCAL_TABLE_NAMES`,
/// and `KEPT_BY_A_RESTORE` without exceeding CBMC's per-harness time budget.
///
/// Pairwise disjointness and uniqueness use symbolic indices with
/// `eq_ascii_case_insensitive` (5 comparisons instead of O(N²) nested scans),
/// `KEPT_BY_A_RESTORE ⊂ DEVICE_LOCAL_TABLE_NAMES` checks all 10 kept entries
/// with constant-folded lengths, and `classify_backup_table_membership` is
/// checked symbolically over all 8 `(bool, bool, bool)` combinations. Full
/// representative `classify_backup_table_bytes` dispositions (including
/// lowercase) are covered by
/// [`prove_backup_table_classification_case_insensitive`].
///
/// # Panics
/// Panics if any table appears in conflicting lists, duplicates exist, or
/// `classify_backup_table_membership` violates its mutually exclusive
/// partition.
pub fn prove_backup_table_classification_invariants(
    flags: u8,
    dl_idx: u8,
    dl_idx2: u8,
    sa_idx: u8,
    sa_idx2: u8,
    kept_idx: u8,
    kept_idx2: u8,
) {
    assert_eq!(SECURITY_ANCHOR_TABLE_NAMES.len(), 9);
    assert!(KEPT_BY_A_RESTORE.len() < DEVICE_LOCAL_TABLE_NAMES.len());

    // Exhaustive membership-combinator partition over all 8 (bool, bool, bool) inputs.
    let is_sa = (flags & 0x01) != 0;
    let is_dl = (flags & 0x02) != 0;
    let is_kept = (flags & 0x04) != 0;
    let disp = classify_backup_table_membership(is_sa, is_dl, is_kept);
    if is_sa {
        assert_eq!(disp, BackupTableDisposition::SecurityAnchor);
    } else if is_dl && is_kept {
        assert_eq!(disp, BackupTableDisposition::DeviceLocalKept);
    } else if is_dl {
        assert_eq!(disp, BackupTableDisposition::DeviceLocalDropped);
    } else {
        assert_eq!(disp, BackupTableDisposition::Restorable);
    }

    // Symbolic pairwise disjointness and duplicate-freedom across all 3 lists.
    let dl_a = usize::from(dl_idx) % DEVICE_LOCAL_TABLE_NAMES.len();
    let dl_b = usize::from(dl_idx2) % DEVICE_LOCAL_TABLE_NAMES.len();
    let sa_a = usize::from(sa_idx) % SECURITY_ANCHOR_TABLE_NAMES.len();
    let sa_b = usize::from(sa_idx2) % SECURITY_ANCHOR_TABLE_NAMES.len();
    let kept_a = usize::from(kept_idx) % KEPT_BY_A_RESTORE.len();
    let kept_b = usize::from(kept_idx2) % KEPT_BY_A_RESTORE.len();

    let (Some(&dl_name), Some(&sa_name), Some(&kept_name)) = (
        DEVICE_LOCAL_TABLE_NAMES.get(dl_a),
        SECURITY_ANCHOR_TABLE_NAMES.get(sa_a),
        KEPT_BY_A_RESTORE.get(kept_a),
    ) else {
        return;
    };

    assert!(!eq_ascii_case_insensitive(
        sa_name.as_bytes(),
        dl_name.as_bytes()
    ));
    assert!(!eq_ascii_case_insensitive(
        sa_name.as_bytes(),
        kept_name.as_bytes()
    ));

    if dl_a != dl_b
        && let Some(&other) = DEVICE_LOCAL_TABLE_NAMES.get(dl_b)
    {
        assert!(!eq_ascii_case_insensitive(
            dl_name.as_bytes(),
            other.as_bytes()
        ));
    }
    if sa_a != sa_b
        && let Some(&other) = SECURITY_ANCHOR_TABLE_NAMES.get(sa_b)
    {
        assert!(!eq_ascii_case_insensitive(
            sa_name.as_bytes(),
            other.as_bytes()
        ));
    }
    if kept_a != kept_b
        && let Some(&other) = KEPT_BY_A_RESTORE.get(kept_b)
    {
        assert!(!eq_ascii_case_insensitive(
            kept_name.as_bytes(),
            other.as_bytes()
        ));
    }

    // Strict subset: every kept-by-restore table is in DEVICE_LOCAL_TABLE_NAMES.
    for &kept in KEPT_BY_A_RESTORE {
        assert!(is_device_local_table_name(kept));
    }
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(44)]
fn kani_backup_table_classification_disjoint_and_partitioned() {
    prove_backup_table_classification_invariants(
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
        kani::any(),
    );
}

#[cfg(test)]
#[test]
fn kani_predicate_backup_table_classification_invariants() {
    use tearleads_client::backup::device_tables::{
        classify_backup_table, is_kept_by_restore_table_bytes, is_security_anchor_table_name,
    };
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

    for &sa in SECURITY_ANCHOR_TABLE_NAMES {
        assert_eq!(
            classify_backup_table(sa),
            BackupTableDisposition::SecurityAnchor
        );
        assert!(!is_device_local_table_name(sa));
        assert!(!is_kept_by_restore_table_bytes(sa.as_bytes()));
    }
    for &dl in DEVICE_LOCAL_TABLE_NAMES {
        assert!(!is_security_anchor_table_name(dl));
        let expected = if is_kept_by_restore_table_bytes(dl.as_bytes()) {
            BackupTableDisposition::DeviceLocalKept
        } else {
            BackupTableDisposition::DeviceLocalDropped
        };
        assert_eq!(classify_backup_table(dl), expected);
    }

    bolero::check!()
        .with_type::<(u8, u8, u8, u8, u8, u8, u8)>()
        .for_each(|(f, a, b, c, d, e, g)| {
            prove_backup_table_classification_invariants(*f, *a, *b, *c, *d, *e, *g);
        });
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
