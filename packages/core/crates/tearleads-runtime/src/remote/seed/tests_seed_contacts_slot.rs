//! Tests verifying that local Continuity seeding and verification derive the
//! Contacts system container slot from the enrolled epoch-1 ML-KEM-1024 user
//! encryption secret key (resolved internally from `user_device_enrollments`
//! via `identityTrustDomain` or the active sync `api_origin`) and fall back to
//! v1 only when offline/unenrolled.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::device_enrollments::DeviceEnrollmentStatus;
use tearleads_core::pqc::ML_KEM1024_SECRET_KEY_BYTES;
use tearleads_engine::auth::device_enrollment::encode_key_epoch_secrets;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2,
};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_proto::engine::v1::{SeedLocalContinuityRequest, SeedVerifyLocalRequest};
use tearleads_proto::v1::ErrorCode;
use zeroize::Zeroizing;

use crate::host_bridge::HostStoragePort;
use crate::remote::seed::tests_seed_local::{
    install_blob_key, minimal_continuity_assets, seed_local_continuity_proto,
    seed_local_continuity_req, seed_verify_local_proto, seed_verify_local_req,
};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, USER_ID};
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::test_host::{NativeCallbackHost, assert_proto_err_tag, save_test_device_enrollment};

const TRUST_DOMAIN: &str = "https://api.example.test";

struct SeedSlotHarness {
    host: NativeCallbackHost,
    state: WasmEngineState,
    actor: LiveActor,
    assets: Value,
}

impl SeedSlotHarness {
    fn new() -> Self {
        let host = NativeCallbackHost::open_memory().unwrap();
        let mut state = WasmEngineState::new();
        crate::test_host::migrate_schema_proto(&host, &mut state);
        install_blob_key(&host, &mut state, true);
        upsert_root(&host, &mut state);
        let actor = LiveActor::new(23, ORG_ID, USER_ID, "dev-seed-slot-1");
        let assets = minimal_continuity_assets();
        Self {
            host,
            state,
            actor,
            assets,
        }
    }

    fn save_enrollment(&self, status: DeviceEnrollmentStatus, secrets: &[[u8; 32]]) {
        let mut storage = HostStoragePort::new(&self.host);
        let chain_version = i64::from(status != DeviceEnrollmentStatus::Pending);
        save_test_device_enrollment(
            &mut storage,
            TRUST_DOMAIN,
            USER_ID,
            status,
            "dev-seed-slot-1",
            encode_key_epoch_secrets(
                &secrets
                    .iter()
                    .copied()
                    .map(Zeroizing::new)
                    .collect::<Vec<_>>(),
            )
            .unwrap(),
            chain_version,
        );
    }

    fn seed_req(
        &self,
        trust_domain: Option<&str>,
        explicit_epoch1: Option<&[u8]>,
    ) -> SeedLocalContinuityRequest {
        let mut req = seed_local_continuity_req(
            ORG_ID,
            ROOT_ID,
            USER_ID,
            &self.actor.author.signer_secret_key,
            &self.assets,
        );
        req.identity_trust_domain = trust_domain.map(str::to_owned);
        req.epoch1_user_encryption_secret_key = explicit_epoch1.map(<[u8]>::to_vec);
        req
    }

    fn verify_req(&self, trust_domain: Option<&str>) -> SeedVerifyLocalRequest {
        let mut req = seed_verify_local_req(
            ROOT_ID,
            USER_ID,
            &self.actor.author.signer_secret_key,
            &self.assets,
        );
        req.identity_trust_domain = trust_domain.map(str::to_owned);
        req
    }

    fn seed_and_read_contacts_slot(&mut self, trust_domain: Option<&str>) -> Option<String> {
        let req = self.seed_req(trust_domain, None);
        let seeded = seed_local_continuity_proto(&self.host, &mut self.state, &req).unwrap();
        let mut storage = HostStoragePort::new(&self.host);
        get_container(&mut storage, &seeded.contacts_container_id)
            .unwrap()
            .unwrap()
            .system_slot
    }

    fn verify_ok(&mut self, trust_domain: Option<&str>) {
        let req = self.verify_req(trust_domain);
        let verified = seed_verify_local_proto(&self.host, &mut self.state, &req).unwrap();
        assert!(verified.verified);
    }
}

#[test]
fn local_seed_resolves_epoch1_v2_contacts_slot_from_identity_trust_domain() {
    let mut h = SeedSlotHarness::new();
    let epoch1_seed = [0x11_u8; 32];
    let epoch2_seed = [0x22_u8; 32];
    h.save_enrollment(
        DeviceEnrollmentStatus::Enrolled,
        &[epoch1_seed, epoch2_seed],
    );

    let slot = h.seed_and_read_contacts_slot(Some(TRUST_DOMAIN));
    let epoch1_sk = derive_user_encryption_key_pair(&epoch1_seed)
        .unwrap()
        .secret_key;
    let epoch2_sk = derive_user_encryption_key_pair(&epoch2_seed)
        .unwrap()
        .secret_key;

    assert_eq!(
        slot.as_deref(),
        Some(derive_contacts_system_slot_v2(&epoch1_sk).unwrap().as_str())
    );
    assert_ne!(
        slot.as_deref(),
        Some(derive_contacts_system_slot_v2(&epoch2_sk).unwrap().as_str())
    );
    assert_ne!(
        slot.as_deref(),
        Some(
            derive_contacts_system_slot_v2(&epoch1_seed)
                .unwrap()
                .as_str()
        )
    );
    assert_ne!(
        slot.as_deref(),
        Some(
            derive_contacts_system_slot_v1(&h.actor.author.signer_secret_key)
                .unwrap()
                .as_str()
        )
    );
    h.verify_ok(Some(TRUST_DOMAIN));
}

#[test]
fn local_seed_resolves_epoch1_v2_contacts_slot_from_active_sync_origin() {
    let mut h = SeedSlotHarness::new();
    let epoch1_seed = [0x33_u8; 32];
    h.save_enrollment(DeviceEnrollmentStatus::Enrolled, &[epoch1_seed]);
    let _ = crate::test_host::sync_init_origin_proto(
        &h.host,
        &mut h.state,
        TRUST_DOMAIN,
        None,
        USER_ID,
        "dev-seed-slot-1",
    );

    let slot = h.seed_and_read_contacts_slot(None);
    let epoch1_sk = derive_user_encryption_key_pair(&epoch1_seed)
        .unwrap()
        .secret_key;
    assert_eq!(
        slot.as_deref(),
        Some(derive_contacts_system_slot_v2(&epoch1_sk).unwrap().as_str())
    );
    h.verify_ok(None);
}

#[test]
fn local_seed_falls_back_to_v1_when_enrollment_removed_and_rejects_short_explicit_key() {
    let mut h = SeedSlotHarness::new();
    let epoch1_seed = [0x44_u8; 32];
    h.save_enrollment(DeviceEnrollmentStatus::Enrolled, &[epoch1_seed]);
    h.save_enrollment(DeviceEnrollmentStatus::Removed, &[]);

    let bad_req = h.seed_req(None, Some(&epoch1_seed));
    let bad = seed_local_continuity_proto(&h.host, &mut h.state, &bad_req).unwrap_err();
    assert_proto_err_tag(&bad, ErrorCode::InvalidArgument, "invalid_params");
    assert!(
        bad.message
            .contains(&ML_KEM1024_SECRET_KEY_BYTES.to_string()),
        "{}",
        bad.message
    );

    let slot = h.seed_and_read_contacts_slot(Some(TRUST_DOMAIN));
    let expected_v1 = derive_contacts_system_slot_v1(&h.actor.author.signer_secret_key).unwrap();
    assert_eq!(slot.as_deref(), Some(expected_v1.as_str()));
}

#[test]
fn local_seed_ignores_pending_enrollment_even_with_non_empty_epoch_secrets() {
    let mut h = SeedSlotHarness::new();
    let epoch1_seed = [0x55_u8; 32];
    h.save_enrollment(DeviceEnrollmentStatus::Pending, &[epoch1_seed]);

    let slot = h.seed_and_read_contacts_slot(Some(TRUST_DOMAIN));
    let epoch1_sk = derive_user_encryption_key_pair(&epoch1_seed)
        .unwrap()
        .secret_key;
    let expected_v1 = derive_contacts_system_slot_v1(&h.actor.author.signer_secret_key).unwrap();
    let pending_v2 = derive_contacts_system_slot_v2(&epoch1_sk).unwrap();
    assert_eq!(slot.as_deref(), Some(expected_v1.as_str()));
    assert_ne!(slot.as_deref(), Some(pending_v2.as_str()));
    h.verify_ok(Some(TRUST_DOMAIN));
}
