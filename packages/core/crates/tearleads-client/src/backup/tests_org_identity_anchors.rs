use super::anchors_pins::{merge_organization_observed_identity_pins, merge_trusted_identity_pins};
use super::table::BackupRow;
use super::tests_anchors::{make_row, make_table, num_val, str_val};

const ORG_PIN_COLS: &[&str] = &[
    "identity_trust_domain",
    "organization_id",
    "user_id",
    "format_version",
    "signing_suite",
    "signing_public_key",
    "signing_key_fingerprint",
    "encapsulation_suite",
    "encapsulation_public_key",
    "encapsulation_key_fingerprint",
    "first_seen_at",
];

const GLOBAL_PIN_COLS: &[&str] = &[
    "identity_trust_domain",
    "user_id",
    "format_version",
    "signing_suite",
    "signing_public_key",
    "signing_key_fingerprint",
    "encapsulation_suite",
    "encapsulation_public_key",
    "encapsulation_key_fingerprint",
    "first_seen_at",
    "provenance",
];

fn pin_row(
    org: Option<&str>,
    prov: Option<&str>,
    user: &str,
    sig_pk: &str,
    sig_fp: &str,
    enc_fp: &str,
) -> BackupRow {
    let mut fields = vec![
        ("identity_trust_domain", str_val("https://api.example")),
        ("user_id", str_val(user)),
        ("format_version", num_val(1.0)),
        ("signing_suite", str_val("ML-DSA-87")),
        ("signing_public_key", str_val(sig_pk)),
        ("signing_key_fingerprint", str_val(sig_fp)),
        ("encapsulation_suite", str_val("ML-KEM-1024")),
        ("encapsulation_public_key", str_val("pk-enc")),
        ("encapsulation_key_fingerprint", str_val(enc_fp)),
        ("first_seen_at", str_val("2026-07-15T12:00:00.000Z")),
    ];
    if let Some(org_id) = org {
        fields.push(("organization_id", str_val(org_id)));
    }
    if let Some(p) = prov {
        fields.push(("provenance", str_val(p)));
    }
    make_row(fields)
}

fn org_pin_row(org: &str, user: &str, sig_pk: &str, sig_fp: &str, enc_fp: &str) -> BackupRow {
    pin_row(Some(org), None, user, sig_pk, sig_fp, enc_fp)
}

fn global_pin_row(user: &str, sig_pk: &str, sig_fp: &str, enc_fp: &str, prov: &str) -> BackupRow {
    pin_row(None, Some(prov), user, sig_pk, sig_fp, enc_fp)
}

fn org_tbl(org: &str, user: &str, pk: &str, fp: &str, enc_fp: &str) -> super::table::BackupTable {
    make_table(
        "organization_observed_identity_pins",
        ORG_PIN_COLS,
        vec![org_pin_row(org, user, pk, fp, enc_fp)],
    )
}

fn global_tbl(
    user: &str,
    pk: &str,
    fp: &str,
    enc_fp: &str,
    prov: &str,
) -> super::table::BackupTable {
    make_table(
        "trusted_user_identity_pins",
        GLOBAL_PIN_COLS,
        vec![global_pin_row(user, pk, fp, enc_fp, prov)],
    )
}

#[test]
fn org_observed_pins_isolate_orgs_enforce_same_org_immutability_and_yield_to_verified_links() {
    let (fp_real, fp_fake, fp_enc) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
    let org_good = org_tbl("org-good", "bob", "pk-real", &fp_real, &fp_enc);
    let org_evil = org_tbl("org-evil", "bob", "pk-fake", &fp_fake, &fp_enc);

    // Distinct organizations may observe different keys for the same user without colliding.
    let merged =
        merge_organization_observed_identity_pins(Some(&org_good), Some(&org_evil), None, None)
            .unwrap()
            .unwrap();
    assert_eq!(merged.rows.len(), 2);

    // Within the same organization, conflicting keys and cross-user key reuse are refused.
    let org_good_conflict = org_tbl("org-good", "bob", "pk-fake", &fp_fake, &fp_enc);
    assert!(
        merge_organization_observed_identity_pins(
            Some(&org_good),
            Some(&org_good_conflict),
            None,
            None,
        )
        .is_err()
    );
    let same_org_other_user = org_tbl("org-good", "carol", "pk-real", &fp_real, &fp_enc);
    assert!(
        merge_organization_observed_identity_pins(
            Some(&org_good),
            Some(&same_org_other_user),
            None,
            None,
        )
        .is_err()
    );

    // A verified local `link` pin drops stale org-observed rows from older backups.
    let local_link = global_tbl("bob", "pk-real", &fp_real, &fp_enc, "link");
    let merged_global = merge_trusted_identity_pins(Some(&local_link), None)
        .unwrap()
        .unwrap();
    let after_link = merge_organization_observed_identity_pins(
        None,
        Some(&org_evil),
        Some(&merged_global),
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(after_link.rows.len(), 0);

    // A backup-only global pin (downgraded to `observed`) refuses conflicting local org pins.
    let file_global = global_tbl("bob", "pk-fake", &fp_fake, &fp_enc, "link");
    let downgraded = merge_trusted_identity_pins(None, Some(&file_global))
        .unwrap()
        .unwrap();
    assert!(
        merge_organization_observed_identity_pins(
            Some(&org_good),
            None,
            Some(&downgraded),
            Some(&file_global),
        )
        .is_err()
    );

    // Cross-user signing key reuse yields to verified `self`, refuses global `observed`.
    let alice_self = global_tbl("alice", "pk-fake", &fp_fake, &fp_enc, "self");
    let dropped =
        merge_organization_observed_identity_pins(None, Some(&org_evil), Some(&alice_self), None)
            .unwrap()
            .unwrap();
    assert_eq!(dropped.rows.len(), 0);

    let alice_obs = global_tbl("alice", "pk-fake", &fp_fake, &fp_enc, "observed");
    assert!(
        merge_organization_observed_identity_pins(None, Some(&org_evil), Some(&alice_obs), None)
            .is_err()
    );
}

#[test]
fn preexisting_local_global_and_org_conflict_does_not_brick_unrelated_restore() {
    let (fp_real, fp_fake, fp_other, fp_enc) = (
        "a".repeat(64),
        "b".repeat(64),
        "d".repeat(64),
        "c".repeat(64),
    );
    let local_org = org_tbl("org-good", "bob", "pk-real", &fp_real, &fp_enc);
    let local_global_obs = global_tbl("bob", "pk-fake", &fp_fake, &fp_enc, "observed");

    // 1. Unrelated backup succeeds despite pre-existing local org vs local global `observed`.
    let unrelated = global_tbl("carol", "pk-other", &fp_other, &fp_enc, "observed");
    let merged_global = merge_trusted_identity_pins(Some(&local_global_obs), Some(&unrelated))
        .unwrap()
        .unwrap();
    let merged_org = merge_organization_observed_identity_pins(
        Some(&local_org),
        None,
        Some(&merged_global),
        Some(&unrelated),
    )
    .unwrap()
    .unwrap();
    assert_eq!(merged_org.rows.len(), 1);

    // 2. Backup introducing a conflicting org row against local global `observed` is refused.
    let backup_org = org_tbl("org-other", "bob", "pk-real", &fp_real, &fp_enc);
    assert!(
        merge_organization_observed_identity_pins(
            Some(&local_org),
            Some(&backup_org),
            Some(&local_global_obs),
            None,
        )
        .is_err()
    );

    // 3. Backup introducing a global row aliasing a local org-observed key is refused.
    let backup_alias = global_tbl("alice", "pk-real", &fp_real, &fp_enc, "link");
    let merged_alias = merge_trusted_identity_pins(None, Some(&backup_alias))
        .unwrap()
        .unwrap();
    assert!(
        merge_organization_observed_identity_pins(
            Some(&local_org),
            None,
            Some(&merged_alias),
            Some(&backup_alias),
        )
        .is_err()
    );

    // 4. Stale backup global `observed` discarded by local `link` never poisons Carol's org pin.
    let local_bob_link = global_tbl("bob", "pk-real", &fp_real, &fp_enc, "link");
    let local_carol_org = org_tbl("org-good", "carol", "pk-fake", &fp_fake, &fp_enc);
    let stale_backup_bob = global_tbl("bob", "pk-fake", &fp_fake, &fp_enc, "observed");
    let merged_after_link =
        merge_trusted_identity_pins(Some(&local_bob_link), Some(&stale_backup_bob))
            .unwrap()
            .unwrap();
    let kept_carol = merge_organization_observed_identity_pins(
        Some(&local_carol_org),
        None,
        Some(&merged_after_link),
        Some(&stale_backup_bob),
    )
    .unwrap()
    .unwrap();
    assert_eq!(kept_carol.rows.len(), 1);
}

#[test]
fn verified_local_global_pin_skips_stale_backup_observed_global_pins() {
    let (fp_real, fp_fake, fp_enc) = ("a".repeat(64), "b".repeat(64), "c".repeat(64));
    let local_bob_link = global_tbl("bob", "pk-real", &fp_real, &fp_enc, "link");
    let local_alice_self = global_tbl("alice", "pk-real", &fp_real, &fp_enc, "self");
    let backup_fake_bob_obs = global_tbl("bob", "pk-fake", &fp_fake, &fp_enc, "observed");

    // 1. Same user: older backup holds false global `observed` pin, local holds `link`.
    let merged_same =
        merge_trusted_identity_pins(Some(&local_bob_link), Some(&backup_fake_bob_obs))
            .unwrap()
            .unwrap();
    assert_eq!(merged_same.rows.len(), 1);
    assert_eq!(
        merged_same.rows[0].get("signing_key_fingerprint"),
        Some(&str_val(&fp_real))
    );
    assert_eq!(
        merged_same.rows[0].get("provenance"),
        Some(&str_val("link"))
    );

    // 2. Cross-user key uniqueness: older backup's `observed` alias for Alice's verified key.
    let backup_eve_obs = global_tbl("eve", "pk-real", &fp_real, &fp_enc, "observed");
    let merged_cross = merge_trusted_identity_pins(Some(&local_alice_self), Some(&backup_eve_obs))
        .unwrap()
        .unwrap();
    assert_eq!(merged_cross.rows.len(), 1);
    assert_eq!(merged_cross.rows[0].get("user_id"), Some(&str_val("alice")));

    // 3. Negative controls: backup `link` conflicts and local `observed` conflicts stay refused.
    let backup_fake_bob_link = global_tbl("bob", "pk-fake", &fp_fake, &fp_enc, "link");
    let backup_eve_link = global_tbl("eve", "pk-real", &fp_real, &fp_enc, "link");
    let local_bob_obs = global_tbl("bob", "pk-real", &fp_real, &fp_enc, "observed");
    assert!(
        merge_trusted_identity_pins(Some(&local_bob_link), Some(&backup_fake_bob_link)).is_err()
    );
    assert!(merge_trusted_identity_pins(Some(&local_alice_self), Some(&backup_eve_link)).is_err());
    assert!(merge_trusted_identity_pins(Some(&local_bob_obs), Some(&backup_fake_bob_obs)).is_err());
}
