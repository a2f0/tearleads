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

#[test]
fn org_observed_pins_isolate_orgs_enforce_same_org_immutability_and_yield_to_verified_links() {
    let fp_real = "a".repeat(64);
    let fp_fake = "b".repeat(64);
    let fp_enc = "c".repeat(64);

    let org_good = make_table(
        "organization_observed_identity_pins",
        ORG_PIN_COLS,
        vec![org_pin_row("org-good", "bob", "pk-real", &fp_real, &fp_enc)],
    );
    let org_evil = make_table(
        "organization_observed_identity_pins",
        ORG_PIN_COLS,
        vec![org_pin_row("org-evil", "bob", "pk-fake", &fp_fake, &fp_enc)],
    );

    // Distinct organizations may observe different keys for the same user without colliding.
    let merged = merge_organization_observed_identity_pins(Some(&org_good), Some(&org_evil), None)
        .unwrap()
        .unwrap();
    assert_eq!(merged.rows.len(), 2);

    // Within the same organization, conflicting keys are refused.
    let org_good_conflict = make_table(
        "organization_observed_identity_pins",
        ORG_PIN_COLS,
        vec![org_pin_row("org-good", "bob", "pk-fake", &fp_fake, &fp_enc)],
    );
    assert!(
        merge_organization_observed_identity_pins(Some(&org_good), Some(&org_good_conflict), None)
            .is_err()
    );

    // Within the same organization, binding one signing key to two users is refused.
    let same_org_other_user = make_table(
        "organization_observed_identity_pins",
        ORG_PIN_COLS,
        vec![org_pin_row(
            "org-good", "carol", "pk-real", &fp_real, &fp_enc,
        )],
    );
    assert!(
        merge_organization_observed_identity_pins(
            Some(&org_good),
            Some(&same_org_other_user),
            None
        )
        .is_err()
    );

    // A device holding a verified `link` pin for Bob drops stale org-observed rows for Bob
    // from older backups without refusing restore.
    let local_link = make_table(
        "trusted_user_identity_pins",
        GLOBAL_PIN_COLS,
        vec![global_pin_row("bob", "pk-real", &fp_real, &fp_enc, "link")],
    );
    let merged_global = merge_trusted_identity_pins(Some(&local_link), None)
        .unwrap()
        .unwrap();
    let after_link =
        merge_organization_observed_identity_pins(None, Some(&org_evil), Some(&merged_global))
            .unwrap()
            .unwrap();
    assert_eq!(after_link.rows.len(), 0);

    // A backup-only global pin (downgraded to `observed`) cannot silently overwrite a local
    // org-observed pin with conflicting keys.
    let file_global = make_table(
        "trusted_user_identity_pins",
        GLOBAL_PIN_COLS,
        vec![global_pin_row("bob", "pk-fake", &fp_fake, &fp_enc, "link")],
    );
    let downgraded_global = merge_trusted_identity_pins(None, Some(&file_global))
        .unwrap()
        .unwrap();
    assert!(
        merge_organization_observed_identity_pins(Some(&org_good), None, Some(&downgraded_global),)
            .is_err()
    );

    // An org-observed pin reusing a signing key globally verified (`self`/`link`) for another
    // user is dropped (matching live `clear_org_observed_pins_superseded_by`) so an old backup
    // containing a rogue org's false pin never bricks restore.
    let alice_self = make_table(
        "trusted_user_identity_pins",
        GLOBAL_PIN_COLS,
        vec![global_pin_row(
            "alice", "pk-fake", &fp_fake, &fp_enc, "self",
        )],
    );
    let dropped =
        merge_organization_observed_identity_pins(None, Some(&org_evil), Some(&alice_self))
            .unwrap()
            .unwrap();
    assert_eq!(dropped.rows.len(), 0);

    // An org-observed pin reusing a signing key bound to a different global `observed` user
    // is still refused.
    let alice_obs = make_table(
        "trusted_user_identity_pins",
        GLOBAL_PIN_COLS,
        vec![global_pin_row(
            "alice", "pk-fake", &fp_fake, &fp_enc, "observed",
        )],
    );
    assert!(
        merge_organization_observed_identity_pins(None, Some(&org_evil), Some(&alice_obs)).is_err()
    );
}

#[test]
fn verified_local_global_pin_skips_stale_backup_observed_global_pins() {
    let fp_real = "a".repeat(64);
    let fp_fake = "b".repeat(64);
    let fp_enc = "c".repeat(64);
    let global_tbl = |user: &str, pk: &str, fp: &str, prov: &str| {
        make_table(
            "trusted_user_identity_pins",
            GLOBAL_PIN_COLS,
            vec![global_pin_row(user, pk, fp, &fp_enc, prov)],
        )
    };

    let local_bob_link = global_tbl("bob", "pk-real", &fp_real, "link");
    let local_alice_self = global_tbl("alice", "pk-real", &fp_real, "self");
    let backup_fake_bob_obs = global_tbl("bob", "pk-fake", &fp_fake, "observed");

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
    let backup_eve_obs = global_tbl("eve", "pk-real", &fp_real, "observed");
    let merged_cross = merge_trusted_identity_pins(Some(&local_alice_self), Some(&backup_eve_obs))
        .unwrap()
        .unwrap();
    assert_eq!(merged_cross.rows.len(), 1);
    assert_eq!(merged_cross.rows[0].get("user_id"), Some(&str_val("alice")));

    // 3. Negative controls: backup `link` conflicts and local `observed` conflicts stay refused.
    let backup_fake_bob_link = global_tbl("bob", "pk-fake", &fp_fake, "link");
    let backup_eve_link = global_tbl("eve", "pk-real", &fp_real, "link");
    let local_bob_obs = global_tbl("bob", "pk-real", &fp_real, "observed");
    assert!(
        merge_trusted_identity_pins(Some(&local_bob_link), Some(&backup_fake_bob_link)).is_err()
    );
    assert!(merge_trusted_identity_pins(Some(&local_alice_self), Some(&backup_eve_link)).is_err());
    assert!(merge_trusted_identity_pins(Some(&local_bob_obs), Some(&backup_fake_bob_obs)).is_err());
}
