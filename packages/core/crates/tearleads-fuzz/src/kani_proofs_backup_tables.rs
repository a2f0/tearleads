//! Direct Kani bounded model-checking proof harnesses for `.tbu` v19 backup
//! table classification (`tearleads-client::backup::device_tables`):
//! - Disjointness between the 8 security anchors (`SECURITY_ANCHOR_TABLE_NAMES`)
//!   and device-local tables (`DEVICE_LOCAL_TABLE_NAMES`)
//! - Strict subset property `KEPT_BY_A_RESTORE ⊂ DEVICE_LOCAL_TABLE_NAMES`
//! - Uniqueness (no duplicate entries) and mutually exclusive classification
//! - Case-insensitivity across arbitrary ASCII case permutations

use tearleads_client::backup::device_tables::{
    BackupTableDisposition, DEVICE_LOCAL_TABLE_NAMES, KEPT_BY_A_RESTORE,
    SECURITY_ANCHOR_TABLE_NAMES, classify_backup_table, is_device_local_table_name,
    is_kept_by_restore_table_name, is_security_anchor_table_name,
};

/// Proves disjointness, strict-subset, no-duplicate, and disposition-partition
/// invariants across `SECURITY_ANCHOR_TABLE_NAMES`, `DEVICE_LOCAL_TABLE_NAMES`,
/// and `KEPT_BY_A_RESTORE`.
///
/// # Panics
/// Panics if any table appears in conflicting lists, duplicates exist, or
/// `classify_backup_table` violates its mutually exclusive partition.
pub fn prove_backup_table_classification_invariants(
    dl_idx: u8,
    dl_idx2: u8,
    sa_idx: u8,
    sa_idx2: u8,
    kept_idx: u8,
    kept_idx2: u8,
) {
    assert_eq!(SECURITY_ANCHOR_TABLE_NAMES.len(), 8);
    assert!(KEPT_BY_A_RESTORE.len() < DEVICE_LOCAL_TABLE_NAMES.len());

    let dl_a = usize::from(dl_idx) % DEVICE_LOCAL_TABLE_NAMES.len();
    let dl_b = usize::from(dl_idx2) % DEVICE_LOCAL_TABLE_NAMES.len();
    let sa_a = usize::from(sa_idx) % SECURITY_ANCHOR_TABLE_NAMES.len();
    let sa_b = usize::from(sa_idx2) % SECURITY_ANCHOR_TABLE_NAMES.len();
    let kept_a = usize::from(kept_idx) % KEPT_BY_A_RESTORE.len();
    let kept_b = usize::from(kept_idx2) % KEPT_BY_A_RESTORE.len();

    let Some(&dl_name) = DEVICE_LOCAL_TABLE_NAMES.get(dl_a) else {
        return;
    };
    let Some(&sa_name) = SECURITY_ANCHOR_TABLE_NAMES.get(sa_a) else {
        return;
    };
    let Some(&kept_name) = KEPT_BY_A_RESTORE.get(kept_a) else {
        return;
    };

    // Security anchors and device-local tables are strictly disjoint.
    assert!(!is_security_anchor_table_name(dl_name));
    assert!(is_device_local_table_name(dl_name));
    assert!(is_security_anchor_table_name(sa_name));
    assert!(!is_device_local_table_name(sa_name));
    assert!(!is_kept_by_restore_table_name(sa_name));

    // Every restore-kept table is a device-local table and never a security anchor.
    assert!(is_device_local_table_name(kept_name));
    assert!(is_kept_by_restore_table_name(kept_name));
    assert!(!is_security_anchor_table_name(kept_name));

    // Mutually exclusive disposition classification.
    assert_eq!(
        classify_backup_table(sa_name),
        BackupTableDisposition::SecurityAnchor
    );
    assert_eq!(
        classify_backup_table(kept_name),
        BackupTableDisposition::DeviceLocalKept
    );
    let expected_dl = if is_kept_by_restore_table_name(dl_name) {
        BackupTableDisposition::DeviceLocalKept
    } else {
        BackupTableDisposition::DeviceLocalDropped
    };
    assert_eq!(classify_backup_table(dl_name), expected_dl);

    // Regular tables classify as Restorable.
    assert_eq!(
        classify_backup_table("documents"),
        BackupTableDisposition::Restorable
    );

    // No duplicate table names within any canonical list.
    if dl_a != dl_b
        && let Some(&other) = DEVICE_LOCAL_TABLE_NAMES.get(dl_b)
    {
        assert!(!dl_name.eq_ignore_ascii_case(other));
    }
    if sa_a != sa_b
        && let Some(&other) = SECURITY_ANCHOR_TABLE_NAMES.get(sa_b)
    {
        assert!(!sa_name.eq_ignore_ascii_case(other));
    }
    if kept_a != kept_b
        && let Some(&other) = KEPT_BY_A_RESTORE.get(kept_b)
    {
        assert!(!kept_name.eq_ignore_ascii_case(other));
    }
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(48)]
fn kani_backup_table_classification_disjoint_and_partitioned() {
    prove_backup_table_classification_invariants(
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

    for dl_a in 0..u8::try_from(DEVICE_LOCAL_TABLE_NAMES.len()).unwrap_or(0) {
        for sa_a in 0..u8::try_from(SECURITY_ANCHOR_TABLE_NAMES.len()).unwrap_or(0) {
            prove_backup_table_classification_invariants(
                dl_a,
                dl_a.wrapping_add(1),
                sa_a,
                sa_a.wrapping_add(1),
                dl_a,
                dl_a.wrapping_add(1),
            );
        }
    }

    bolero::check!()
        .with_type::<(u8, u8, u8, u8, u8, u8)>()
        .for_each(|(a, b, c, d, e, f)| {
            prove_backup_table_classification_invariants(*a, *b, *c, *d, *e, *f);
        });
}

/// Proves zero-allocation ASCII case-insensitivity of `classify_backup_table`
/// and all three predicate functions across all 2^len case permutations of
/// representative tables from every disposition.
///
/// # Panics
/// Panics if flipping ASCII case changes any table classification predicate.
pub fn prove_backup_table_classification_case_insensitive(table_sel: u8, case_mask: u32) {
    let canonical = match table_sel % 5 {
        0 => "security_incidents",
        1 => "trusted_user_identity_pins",
        2 => "local_repairs",
        3 => "folders_left_out",
        _ => "documents",
    };
    let bytes = canonical.as_bytes();
    let len = bytes.len();
    let mut buf = [0_u8; 32];
    for (i, (&byte, dst)) in bytes.iter().zip(buf.iter_mut()).enumerate() {
        let mut ch = byte;
        if ch.is_ascii_lowercase() && ((case_mask >> i) & 1) != 0 {
            ch -= 32;
        }
        *dst = ch;
    }
    let mixed = buf.get(..len).and_then(|s| core::str::from_utf8(s).ok());
    assert!(mixed.is_some());
    let Some(mixed) = mixed else {
        return;
    };
    assert_eq!(
        is_security_anchor_table_name(mixed),
        is_security_anchor_table_name(canonical)
    );
    assert_eq!(
        is_device_local_table_name(mixed),
        is_device_local_table_name(canonical)
    );
    assert_eq!(
        is_kept_by_restore_table_name(mixed),
        is_kept_by_restore_table_name(canonical)
    );
    assert_eq!(
        classify_backup_table(mixed),
        classify_backup_table(canonical)
    );
}

#[cfg(test)]
#[test]
fn kani_predicate_backup_table_classification_case_insensitive() {
    bolero::check!()
        .with_type::<(u8, u32)>()
        .for_each(|(sel, mask)| {
            prove_backup_table_classification_case_insensitive(*sel, *mask);
        });
}

#[cfg(kani)]
#[kani::proof]
#[kani::unwind(48)]
fn kani_backup_table_classification_case_insensitive() {
    prove_backup_table_classification_case_insensitive(kani::any(), kani::any());
}
