//! What a restore refuses in the tables that hold security anchors, and how it merges two
//! sightings of one incident.

use super::BackupError;
use super::anchors::{merge_access_manifest_checkpoints, merge_principal_policy_checkpoints};
use super::anchors_pins::{merge_principal_grant_retirements, merge_trusted_identity_pins};
use super::anchors_terminal::{
    derive_security_incident_id, merge_document_purge_checkpoints, merge_security_incidents,
};
use super::table::{BackupRow, BackupSqlValue, BackupTable};
use super::tests_anchors::{make_row, make_table, num_val, str_val};

const TIME: &str = "2026-07-15T12:00:00.000Z";
const HASH: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn table(name: &str, fields: Vec<(&str, BackupSqlValue)>) -> BackupTable {
    make_table(name, vec![make_row(fields)])
}

fn purges() -> BackupTable {
    table(
        "document_purge_checkpoints",
        vec![
            ("document_id", str_val("doc-1")),
            ("organization_id", str_val("org-1")),
            ("document_manifest_hash", str_val(HASH)),
            ("purge_event_hash", str_val(HASH)),
            ("updated_at", str_val(TIME)),
        ],
    )
}

/// What `merge` says about `table` after `change`, as the table of a file.
fn refusal<T>(
    mut table: BackupTable,
    change: impl FnOnce(&mut BackupTable),
    merge: impl FnOnce(Option<&BackupTable>, Option<&BackupTable>) -> Result<T, BackupError>,
) -> String {
    change(&mut table);
    merge(None, Some(&table))
        .err()
        .map_or_else(|| "accepted".to_owned(), |err| err.to_string())
}

#[test]
fn a_table_has_its_name_each_column_once_and_one_row_for_each_object() {
    let refusal =
        |change: fn(&mut BackupTable)| refusal(purges(), change, merge_document_purge_checkpoints);
    assert_eq!(refusal(|_| {}), "accepted");
    for (change, reason) in [
        (
            (|table| table.name.push('s')) as fn(&mut BackupTable),
            "table name is invalid",
        ),
        (
            |table| table.columns.push("updated_at".to_owned()),
            "columns are invalid",
        ),
        (
            |table| table.columns.push("UPDATED_AT".to_owned()),
            "columns are invalid",
        ),
        (
            |table| table.columns.truncate(4),
            "is missing the updated_at column",
        ),
        (
            |table| table.rows.push(table.rows[0].clone()),
            "contains a duplicate scope",
        ),
    ] {
        let expected = format!("Document purge checkpoint backup {reason}");
        assert_eq!(refusal(change), expected);
    }
}

#[test]
fn a_malformed_value_refuses_the_restore() {
    let purge = |column: &str, value: BackupSqlValue| {
        refusal(
            purges(),
            |table| table.rows[0].set(column, value),
            merge_document_purge_checkpoints,
        )
    };
    for (column, value) in [
        ("document_id", str_val(" ")),
        ("organization_id", BackupSqlValue::Null),
        ("document_manifest_hash", str_val(&HASH[1..])),
        ("purge_event_hash", str_val(&HASH.to_uppercase())),
        ("updated_at", str_val("yesterday")),
    ] {
        assert_eq!(
            purge(column, value),
            format!("Document purge checkpoint backup has an invalid {column} value")
        );
    }

    let manifest = |epoch: BackupSqlValue| {
        let fields = vec![
            ("object_kind", str_val("document")),
            ("organization_id", str_val("org-1")),
            ("object_id", str_val("doc-1")),
            ("epoch", epoch),
            ("manifest_hash", str_val(HASH)),
            ("updated_at", str_val(TIME)),
        ];
        refusal(
            table("access_manifest_checkpoints", fields),
            |_| {},
            merge_access_manifest_checkpoints,
        )
    };
    for epoch in [1.0, 9_007_199_254_740_991.0] {
        assert_eq!(manifest(num_val(epoch)), "accepted");
    }
    for epoch in [
        num_val(0.0),
        num_val(-1.0),
        num_val(1.5),
        num_val(9_007_199_254_740_992.0),
        num_val(f64::NAN),
        num_val(f64::INFINITY),
        str_val("1"),
    ] {
        assert_eq!(
            manifest(epoch),
            "Access manifest checkpoint backup has an invalid epoch value"
        );
    }

    let retirement = vec![
        ("organization_id", str_val("org-1")),
        ("container_id", str_val("c-1")),
        ("principal_id", str_val("p-1")),
        ("policy_state_hash", str_val("not a hash")),
    ];
    assert_eq!(
        refusal(
            table("principal_grant_retirements", retirement),
            |_| {},
            merge_principal_grant_retirements,
        ),
        "Principal grant retirement backup has an invalid policy_state_hash value"
    );
}

#[test]
fn an_organizations_own_policy_belongs_to_that_organization() {
    let policy = |owner: &str| {
        let fields = vec![
            ("principal_type", str_val("organization")),
            ("principal_id", str_val("org-1")),
            ("organization_id", str_val(owner)),
            ("version", num_val(1.0)),
            ("state_hash", str_val(HASH)),
            ("updated_at", str_val(TIME)),
        ];
        refusal(
            table("principal_policy_checkpoints", fields),
            |_| {},
            merge_principal_policy_checkpoints,
        )
    };
    assert_eq!(policy("org-1"), "accepted");
    assert_eq!(
        policy("org-2"),
        "Principal policy checkpoint backup conflicts with organization identity"
    );
}

#[test]
fn a_pin_names_the_only_format_and_suites() {
    let pin = |column: &str, value: BackupSqlValue| {
        let fields = vec![
            ("identity_trust_domain", str_val("domain-1")),
            ("user_id", str_val("user-1")),
            ("format_version", num_val(1.0)),
            ("signing_suite", str_val("ML-DSA-87")),
            ("signing_public_key", str_val("signing key")),
            ("signing_key_fingerprint", str_val(HASH)),
            ("encapsulation_suite", str_val("ML-KEM-1024")),
            ("encapsulation_public_key", str_val("encapsulation key")),
            ("encapsulation_key_fingerprint", str_val(HASH)),
            ("first_seen_at", str_val(TIME)),
            ("provenance", str_val("observed")),
        ];
        refusal(
            table("trusted_user_identity_pins", fields),
            |table| table.rows[0].set(column, value),
            merge_trusted_identity_pins,
        )
    };
    assert_eq!(pin("user_id", str_val("user-2")), "accepted");
    for (column, value) in [
        ("format_version", num_val(2.0)),
        ("signing_suite", str_val("ML-DSA-65")),
        ("encapsulation_suite", str_val("ML-KEM-768")),
        ("provenance", str_val("checked")),
    ] {
        assert_eq!(
            pin(column, value),
            format!("Trusted identity pin backup has an unsupported {column} value")
        );
    }
}

fn incident(first: &str, last: &str, count: f64) -> BackupRow {
    let id = derive_security_incident_id(
        None,
        "equivocation",
        "sync",
        "document",
        Some("doc-1"),
        Some("org-1"),
        "{}",
    );
    make_row(vec![
        ("id", str_val(&id)),
        ("trust_domain", BackupSqlValue::Null),
        ("code", str_val("equivocation")),
        ("operation", str_val("sync")),
        ("object_kind", str_val("document")),
        ("object_id", str_val("doc-1")),
        ("organization_id", str_val("org-1")),
        ("evidence_hashes", str_val("{}")),
        ("detected_at", str_val(first)),
        ("last_detected_at", str_val(last)),
        ("occurrence_count", num_val(count)),
    ])
}

#[test]
fn two_sightings_of_an_incident_become_one() {
    let day = |day: u8| format!("2026-07-{day:02}T12:00:00.000Z");
    let merge = |own: BackupRow, from_file: BackupRow| {
        merge_security_incidents(
            Some(&make_table("security_incidents", vec![own])),
            Some(&make_table("security_incidents", vec![from_file])),
            1_800_000_000_000.0,
        )
    };
    let shorter = incident(&day(3), &day(4), 2.0);
    let longer = incident(&day(1), &day(9), 7.0);
    for (own, from_file) in [(&shorter, &longer), (&longer, &shorter)] {
        let merged = merge(own.clone(), from_file.clone()).unwrap().unwrap();
        assert_eq!(merged.rows, std::slice::from_ref(&longer));
    }

    let mut other = shorter.clone();
    other.set("code", str_val("rollback"));
    assert_eq!(
        merge(shorter, other).unwrap_err().to_string(),
        "Backup conflicts with security incident"
    );
}
