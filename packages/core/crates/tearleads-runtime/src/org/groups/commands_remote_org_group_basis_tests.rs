//! Unit tests for [`super::ChangeBasis`] organization/group checkpoint checks.

#![allow(clippy::unwrap_used)]

use tearleads_client::ports::{PortError, RngPort, SqlQuery, SqlValue};
use tearleads_client::repos::checkpoints::{
    advance_principal_policy_checkpoint, pin_principal_policy_owner,
};
use tearleads_client::schema::ensure_all_client_tables;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::auth::register_policies::{
    RegistrationAuthorContext, build_founding_principal_policies,
    persist_founding_principal_policies,
};
use tearleads_engine::sync::hex_lower;
use tearleads_sqlite::NativeSqliteConnection;

use super::*;

struct FixedRng(u8);
impl RngPort for FixedRng {
    fn fill_bytes(&mut self, buf: &mut [u8]) -> Result<(), PortError> {
        for b in buf {
            self.0 = self.0.wrapping_add(17);
            *b = self.0;
        }
        Ok(())
    }
}

#[test]
fn each_run_reads_somebody() {
    for (read, sent, expected) in [
        (0, REQUESTS_FOR_READS + 10, true),
        (1, REQUESTS_FOR_READS - 1, true),
        (1, REQUESTS_FOR_READS, false),
    ] {
        assert_eq!(may_read_another(read, sent), expected, "{read} {sent}");
    }
}

#[test]
fn reset_if_organization_moved_handles_unchanged_moved_and_conflict_limit() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
    let org_id = "11111111-1111-4111-8111-111111111111";
    let hash_v1 = "a".repeat(64);
    let hash_v2 = "b".repeat(64);
    let _ = pin_principal_policy_owner(&mut db, "organization", org_id, org_id).unwrap();
    let _ = advance_principal_policy_checkpoint(
        &mut db,
        "organization",
        org_id,
        org_id,
        1,
        &hash_v1,
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();

    // 1. Unchanged: checkpoint still matches basis.state_hash.
    let mut basis = ChangeBasis::Read {
        conflicts: 0,
        state_hash: hash_v1.clone(),
    };
    assert_eq!(
        basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Unchanged
    );
    assert_eq!(basis.state_hash().unwrap(), hash_v1);

    // 2. Moved: checkpoint advances to hash_v2 -> resets basis to Unread with conflicts + 1.
    let _ = advance_principal_policy_checkpoint(
        &mut db,
        "organization",
        org_id,
        org_id,
        2,
        &hash_v2,
        "2026-04-01T00:01:00.000Z",
    )
    .unwrap();
    assert_eq!(
        basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Reset
    );
    assert!(matches!(
        basis,
        ChangeBasis::Unread {
            conflicts: 1,
            refused_on: None
        }
    ));

    // 3. Conflict limit: moved while at MAX_CONFLICTS -> Exhausted without mutating basis.
    let mut maxed = ChangeBasis::Read {
        conflicts: MAX_CONFLICTS,
        state_hash: hash_v1.clone(),
    };
    assert_eq!(
        maxed.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Exhausted
    );
    assert_eq!(maxed.state_hash().unwrap(), hash_v1);
}

#[test]
fn reset_if_organization_moved_checks_group_pin_vs_held_directory() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut db, 1_765_000_000_000).unwrap();
    let mut rng = FixedRng(9);
    let mut sign_seed = [0_u8; 32];
    let mut rec_seed = [0_u8; 64];
    rng.fill_bytes(&mut sign_seed).unwrap();
    rng.fill_bytes(&mut rec_seed).unwrap();
    let (signing_public, signing_secret) = ml_dsa87_keygen(&sign_seed).unwrap();
    let (recovery_public, _) = ml_kem1024_keygen(&rec_seed).unwrap();
    let sign_fp = hex_lower(&sha256_bytes(&signing_public));
    let signer_device_id = format!("signing-key:{sign_fp}");
    let org_id = "11111111-1111-4111-8111-111111111111";
    let user_id = "22222222-2222-4222-8222-222222222222";
    let dev_hash = "d".repeat(64);
    let epoch1 = [5_u8; 32];
    let now = "2026-04-01T00:00:00.000Z";

    let ctx = RegistrationAuthorContext {
        api_origin: "https://api.tearleads.test",
        user_id,
        organization_id: org_id,
        root_signing_public_key: &signing_public,
        root_recovery_public_key: &recovery_public,
        signer_signing_public_key: &signing_public,
        signer_signing_secret_key: &signing_secret,
        signer_key_fingerprint: &sign_fp,
        signer_device_id: &signer_device_id,
        user_device_state_hash: &dev_hash,
        user_key_epoch: 1,
        user_epoch_secret: &epoch1,
        signed_at: now,
    };
    let (admin, member, org) = build_founding_principal_policies(
        &mut rng,
        &ctx,
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
    )
    .unwrap();
    persist_founding_principal_policies(&mut db, org_id, &[&admin, &member, &org], now).unwrap();

    // 1. Matching group pins (v1 == v1, same hash) -> Unchanged.
    let mut basis = ChangeBasis::Read {
        conflicts: 0,
        state_hash: org.head.state_hash.clone(),
    };
    assert_eq!(
        basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Unchanged
    );

    // 2. Group pin behind held directory (simulated v0 < v1) -> Unchanged.
    let _ = db
        .exec(&SqlQuery {
            sql: "UPDATE principal_policy_checkpoints SET version = 0, state_hash = ?1
                  WHERE principal_type = 'group' AND principal_id = ?2"
                .to_owned(),
            bindings: vec![
                SqlValue::Text("e".repeat(64)),
                SqlValue::Text(admin.head.principal_id.clone()),
            ],
        })
        .unwrap();
    assert_eq!(
        basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Unchanged
    );

    // 3. Group pin at same version (v1) with different hash -> Reset.
    let _ = db
        .exec(&SqlQuery {
            sql: "UPDATE principal_policy_checkpoints SET version = 1, state_hash = ?1
                  WHERE principal_type = 'group' AND principal_id = ?2"
                .to_owned(),
            bindings: vec![
                SqlValue::Text("c".repeat(64)),
                SqlValue::Text(admin.head.principal_id.clone()),
            ],
        })
        .unwrap();
    assert_eq!(
        basis.reset_if_organization_moved(&mut db, org_id).unwrap(),
        OrgBasisCheck::Reset
    );

    // 4. Group pin ahead of held directory (v2 > v1) -> Reset.
    let _ = advance_principal_policy_checkpoint(
        &mut db,
        "group",
        &admin.head.principal_id,
        org_id,
        2,
        &"f".repeat(64),
        now,
    )
    .unwrap();
    let mut basis_ahead = ChangeBasis::Read {
        conflicts: 0,
        state_hash: org.head.state_hash,
    };
    assert_eq!(
        basis_ahead
            .reset_if_organization_moved(&mut db, org_id)
            .unwrap(),
        OrgBasisCheck::Reset
    );
}
