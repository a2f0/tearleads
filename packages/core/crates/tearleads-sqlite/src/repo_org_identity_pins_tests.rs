#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, UserDeviceChainCheckpoint,
    advance_user_device_chain_checkpoint, get_effective_user_identity_pin,
    get_org_observed_identity_pin, get_trusted_user_identity_pin, list_verified_user_identities,
    upsert_org_observed_identity_pin, upsert_trusted_user_identity_pin,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

const DOMAIN: &str = "https://api.tearleads.test";

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn pin(
    user_id: &str,
    sig: &str,
    enc: &str,
    provenance: IdentityPinProvenance,
) -> TrustedUserIdentityPin {
    TrustedUserIdentityPin {
        identity_trust_domain: DOMAIN.to_owned(),
        user_id: user_id.to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: format!("pk-{sig}"),
        signing_key_fingerprint: format!("fp-{sig}"),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: format!("pk-{enc}"),
        encapsulation_key_fingerprint: format!("fp-{enc}"),
        first_seen_at: "2026-07-01T00:00:00Z".to_owned(),
        provenance,
    }
}

#[test]
fn org_observed_pins_isolate_organizations_and_yield_to_verified_links() {
    let mut conn = open_db();
    let alice_self = pin(
        "alice",
        "alice-s",
        "alice-e",
        IdentityPinProvenance::SelfPin,
    );
    upsert_trusted_user_identity_pin(&mut conn, &alice_self).unwrap();

    // Org Evil pins Fake Bob; Org Good pins Real Bob.
    let fake_bob = pin("bob", "fake-s", "fake-e", IdentityPinProvenance::Observed);
    let real_bob = pin("bob", "real-s", "real-e", IdentityPinProvenance::Observed);
    upsert_org_observed_identity_pin(&mut conn, "org-evil", &fake_bob).unwrap();
    upsert_org_observed_identity_pin(&mut conn, "org-good", &real_bob).unwrap();

    assert_eq!(
        get_effective_user_identity_pin(&mut conn, DOMAIN, Some("org-evil"), "bob").unwrap(),
        Some(fake_bob.clone())
    );
    assert_eq!(
        get_effective_user_identity_pin(&mut conn, DOMAIN, Some("org-good"), "bob").unwrap(),
        Some(real_bob.clone())
    );
    assert_eq!(
        get_effective_user_identity_pin(&mut conn, DOMAIN, None, "bob").unwrap(),
        None
    );

    // Same-org equivocation is still refused.
    let third_bob = pin("bob", "third-s", "third-e", IdentityPinProvenance::Observed);
    assert!(matches!(
        upsert_org_observed_identity_pin(&mut conn, "org-evil", &third_bob),
        Err(RepoError::EquivocationDetected { .. })
    ));

    // Reusing Alice's globally pinned signing key for another user inside an org is refused.
    let steal_alice = pin(
        "carol",
        "alice-s",
        "carol-e",
        IdentityPinProvenance::Observed,
    );
    assert!(matches!(
        upsert_org_observed_identity_pin(&mut conn, "org-evil", &steal_alice),
        Err(RepoError::EquivocationDetected { .. })
    ));

    // Distinct per-org device-chain checkpoints coexist and list_verified_user_identities
    // tags each with its owning organization_id.
    for (sig, enc, hash) in [
        ("fp-fake-s", "fp-fake-e", "hash-fake"),
        ("fp-real-s", "fp-real-e", "hash-real"),
    ] {
        advance_user_device_chain_checkpoint(
            &mut conn,
            &UserDeviceChainCheckpoint {
                identity_trust_domain: DOMAIN.to_owned(),
                user_id: "bob".to_owned(),
                root_signing_key_fingerprint: sig.to_owned(),
                root_recovery_key_fingerprint: enc.to_owned(),
                version: 1,
                state_hash: hash.to_owned(),
                updated_at: "2026-07-01T00:00:00Z".to_owned(),
            },
        )
        .unwrap();
    }
    let listed = list_verified_user_identities(&mut conn).unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().any(|id| {
        id.organization_id.as_deref() == Some("org-evil") && id.device_state_hash == "hash-fake"
    }));
    assert!(listed.iter().any(|id| {
        id.organization_id.as_deref() == Some("org-good") && id.device_state_hash == "hash-real"
    }));

    // Checking Real Bob's identity link supersedes and purges all org-observed rows for Bob.
    let linked_bob = TrustedUserIdentityPin {
        provenance: IdentityPinProvenance::Link,
        ..real_bob.clone()
    };
    upsert_trusted_user_identity_pin(&mut conn, &linked_bob).unwrap();
    assert_eq!(
        get_org_observed_identity_pin(&mut conn, DOMAIN, "org-evil", "bob").unwrap(),
        None
    );
    assert_eq!(
        get_org_observed_identity_pin(&mut conn, DOMAIN, "org-good", "bob").unwrap(),
        None
    );
    assert_eq!(
        get_effective_user_identity_pin(&mut conn, DOMAIN, Some("org-evil"), "bob").unwrap(),
        Some(linked_bob.clone())
    );
    // Org Evil can no longer pin Fake Bob once the global Link exists.
    assert!(matches!(
        upsert_org_observed_identity_pin(&mut conn, "org-evil", &fake_bob),
        Err(RepoError::EquivocationDetected { .. })
    ));
    // Re-observing Real Bob in Org Good returns the global Link cleanly.
    assert_eq!(
        upsert_org_observed_identity_pin(&mut conn, "org-good", &real_bob).unwrap(),
        linked_bob
    );
    let listed_after_link = list_verified_user_identities(&mut conn).unwrap();
    assert_eq!(listed_after_link.len(), 1);
    assert_eq!(listed_after_link[0].organization_id, None);
    assert_eq!(listed_after_link[0].device_state_hash, "hash-real");
}

#[test]
fn verified_link_replaces_conflicting_global_observed_pin_but_enforces_verified_immutability() {
    let mut conn = open_db();
    let alice_self = pin(
        "alice",
        "alice-s",
        "alice-e",
        IdentityPinProvenance::SelfPin,
    );
    upsert_trusted_user_identity_pin(&mut conn, &alice_self).unwrap();

    // Seed a legacy or backup-restored global `Observed` pin for Fake Bob.
    let fake_bob = pin(
        "bob",
        "bob-fake-s",
        "bob-fake-e",
        IdentityPinProvenance::Observed,
    );
    let real_bob_obs = pin(
        "bob",
        "bob-real-s",
        "bob-real-e",
        IdentityPinProvenance::Observed,
    );
    upsert_trusted_user_identity_pin(&mut conn, &fake_bob).unwrap();

    // Another unverified `Observed` pin with different keys is still refused.
    assert!(matches!(
        upsert_trusted_user_identity_pin(&mut conn, &real_bob_obs),
        Err(RepoError::EquivocationDetected { .. })
    ));

    // A checked `Link` stealing Alice's signing key is still refused.
    let steals_alice = TrustedUserIdentityPin {
        user_id: "bob".to_owned(),
        provenance: IdentityPinProvenance::Link,
        ..alice_self
    };
    assert!(matches!(
        upsert_trusted_user_identity_pin(&mut conn, &steals_alice),
        Err(RepoError::EquivocationDetected { .. })
    ));

    // A checked `Link` with Real Bob's keys cleanly replaces the global `Observed` pin.
    let real_bob_link = TrustedUserIdentityPin {
        provenance: IdentityPinProvenance::Link,
        ..real_bob_obs
    };
    assert_eq!(
        upsert_trusted_user_identity_pin(&mut conn, &real_bob_link).unwrap(),
        real_bob_link
    );
    assert_eq!(
        get_trusted_user_identity_pin(&mut conn, DOMAIN, "bob").unwrap(),
        Some(real_bob_link)
    );

    // Once `Link` is stored, another conflicting `Link` is refused.
    let third_link = pin(
        "bob",
        "bob-third-s",
        "bob-third-e",
        IdentityPinProvenance::Link,
    );
    assert!(matches!(
        upsert_trusted_user_identity_pin(&mut conn, &third_link),
        Err(RepoError::EquivocationDetected { .. })
    ));
}
