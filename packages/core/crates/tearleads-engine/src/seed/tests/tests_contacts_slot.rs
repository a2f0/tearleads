#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Regression tests for online Contacts system-slot enforcement (#3959):
//! online seeding must refuse invalid/empty/raw-32-byte epoch-1 keys before any
//! HTTP or roster provisioning call, write new Contacts containers strictly on
//! the v2 slot, and reuse a pre-existing v2 Contacts folder when present.

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, SqlQuery, SqlValue,
};
use tearleads_client::repos::containers::get_container;

use crate::admin::group_metadata::GroupMetadataKey;
use crate::admin::http::AdminHttpClient;
use crate::blobs::MemoryBlobStore;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client,
};
use crate::test_support::{FixedClock, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, seed_system_container_id,
};
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterProvisioningContext};
use super::runner::SeedContinuityOnlineReport;
use super::tests_metadata_guards::NoRoster;
use super::tests_online::{make_admin_client, make_roster_ctx, owner_roster_entries};
use super::tests_online_helpers::{
    OnlineSeedFixture, OnlineSeedPassOptions, run_online_seed_with_options,
};
use super::tests_online_race_harness::{RaceMockServer, handle_race_mock_http};
use super::tests_online_resume::build_mini_online_source;

struct PanicRegistrar;

impl MemberRegistrar for PanicRegistrar {
    fn register_member(&mut self, _recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        panic!("invalid epoch-1 key must fail before roster member registration")
    }
}

struct ContactsSlotFixture(OnlineSeedFixture);

impl ContactsSlotFixture {
    fn new(tag: &str, seed: u8) -> Self {
        Self(OnlineSeedFixture::new(tag, seed, [63_u8; 32]))
    }

    fn run_online<H: HttpPort, HA: HttpPort, M: MemberRegistrar>(
        &mut self,
        db: &mut impl tearleads_client::ports::StoragePort,
        http: &mut H,
        epoch1_key: &[u8],
        container_projections: BTreeMap<String, Value>,
        roster: Option<(
            &mut AdminHttpClient<'_, HA, FixedClock>,
            &mut M,
            &mut RosterProvisioningContext<'_>,
        )>,
    ) -> Result<SeedContinuityOnlineReport, SeedError> {
        let mut blobs = MemoryBlobStore::new();
        let mut sync_client = authed_mock_client(http, &self.0.env.clock);
        let (mut source, mut held) = (
            build_mini_online_source(),
            HeldProjectionCitations::default(),
        );
        let mut run = self
            .0
            .env
            .run(&mut sync_client, &mut self.0.rng, &mut source, &mut held);
        run_online_seed_with_options(
            db,
            &mut blobs,
            &mut run,
            OnlineSeedPassOptions {
                epoch1_key,
                container_projections,
                extra_signers: &[],
                roster,
            },
        )
    }

    fn run_online_against_race_mock(
        &mut self,
        db: &mut impl tearleads_client::ports::StoragePort,
    ) -> SeedContinuityOnlineReport {
        let srv = RefCell::new(RaceMockServer::new(
            self.0.env.root.writer_projection.clone(),
        ));
        let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
        let kem_sk = self.0.env.alice.kem_sk.clone();
        self.run_online(db, &mut http, &kem_sk, BTreeMap::new(), NoRoster::None)
            .unwrap()
    }
}

#[test]
fn online_seeding_refuses_invalid_epoch1_key_before_roster_or_http() {
    let mut fx = ContactsSlotFixture::new("seed-online-bad-epoch1", 51);
    let raw_32_byte_seed = [54_u8; 32];
    let meta_kek = [55_u8; 32];
    let (owner_proj, owner_enc_target) = owner_roster_entries(&fx.0.env.alice);
    let alice_clone = UserActor::new(&mut TestRng(51), "org-1", "user-alice", "dev-alice");
    let signing_key = fx.0.env.signing_key;

    for (label, epoch1_key) in [
        ("empty", &[][..]),
        ("raw_32_byte_seed", &raw_32_byte_seed[..]),
    ] {
        let (mut db, _) = fx.0.env.open_seeded_db(&format!("{label}.db"), 52);
        let mut sync_http = DynamicMockHttp::new(|req: &HttpRequest| -> HttpResponse {
            panic!(
                "invalid epoch-1 key must fail before sync HTTP, got {}",
                req.url
            )
        });
        let mut admin_http = DynamicMockHttp::new(|req: &HttpRequest| -> HttpResponse {
            panic!(
                "invalid epoch-1 key must fail before admin HTTP, got {}",
                req.url
            )
        });
        let admin_clock = FixedClock(fx.0.env.clock.0);
        let mut admin_client = make_admin_client(&mut admin_http, &admin_clock);
        let mut registrar = PanicRegistrar;
        let mut roster_ctx = make_roster_ctx(
            &mut TestRng(59),
            &alice_clone,
            &signing_key,
            &owner_proj,
            &owner_enc_target,
            GroupMetadataKey {
                organization_id: "org-1",
                container_id: "ctr-root",
                container_key_epoch_id: "epoch-root-1",
                key_material: &meta_kek,
            },
        );
        let err = fx
            .run_online(
                &mut db,
                &mut sync_http,
                epoch1_key,
                BTreeMap::new(),
                Some((&mut admin_client, &mut registrar, &mut roster_ctx)),
            )
            .expect_err("online seeding with invalid epoch-1 key must fail");

        assert!(
            matches!(&err, SeedError::InvalidSpec(msg) if msg.contains("epoch-1") && msg.contains("ML-KEM-1024")),
            "case={label} unexpected error: {err:?}"
        );
        let contacts_id = seed_system_container_id(&signing_key, "ctr-root", "contacts").unwrap();
        assert!(
            get_container(&mut db, &contacts_id).unwrap().is_none(),
            "case={label} must not persist a local Contacts container"
        );
    }
}

#[test]
fn online_seeding_writes_contacts_on_v2_slot() {
    let mut fx = ContactsSlotFixture::new("seed-online-v2", 61);
    let expected_v2 = derive_contacts_system_slot_v2(&fx.0.env.alice.kem_sk).unwrap();
    let expected_v1 = derive_contacts_system_slot_v1(&fx.0.env.signing_key).unwrap();
    assert_ne!(expected_v1, expected_v2);

    let (mut db, _) = fx.0.env.open_seeded_db("fresh.db", 62);
    let report = fx.run_online_against_race_mock(&mut db);
    let contacts_row = get_container(&mut db, &report.contacts_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        contacts_row.system_slot.as_deref(),
        Some(expected_v2.as_str())
    );
}

fn seed_synced_contacts_slot(
    db: &mut impl tearleads_client::ports::StoragePort,
    container_id: &str,
    slot: &str,
    meta_doc_id: &str,
) {
    seed_container(db, "ctr-root", "org-1", None, true);
    seed_container(db, container_id, "org-1", Some("ctr-root"), true);
    let _ = tearleads_client::ports::StoragePort::exec(
        db,
        &SqlQuery {
            sql: r#"UPDATE "containers"
                    SET system_slot = ?1, metadata_document_id = ?2, display_name = ?3, icon = ?4
                    WHERE id = ?5"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(slot.to_owned()),
                SqlValue::Text(meta_doc_id.to_owned()),
                SqlValue::Text(CONTACTS_CONTAINER_NAME.to_owned()),
                SqlValue::Text(CONTACTS_CONTAINER_ICON.to_owned()),
                SqlValue::Text(container_id.to_owned()),
            ],
        },
    )
    .unwrap();
}

#[test]
fn online_seeding_reuses_preexisting_v2_contacts_folder() {
    let mut fx = ContactsSlotFixture::new("seed-online-existing-v2", 67);
    let expected_v2 = derive_contacts_system_slot_v2(&fx.0.env.alice.kem_sk).unwrap();

    let mut db = open_chacha_db(&fx.0.env.dir, "existing.db", 63);
    let existing_id = "ctr-contacts-existing-v2";
    seed_synced_contacts_slot(&mut db, existing_id, &expected_v2, "meta-existing-contacts");
    let srv = RefCell::new(RaceMockServer::new(fx.0.env.root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        assert!(
            !(req.method == HttpMethod::Post
                && req.url.ends_with("/containers/with-metadata-document")
                && String::from_utf8_lossy(&req.body).contains(&expected_v2)),
            "must not create a second Contacts folder on v2 when one already exists"
        );
        handle_race_mock_http(req, &srv)
    });
    let mut existing_projs = BTreeMap::new();
    existing_projs.insert(
        existing_id.to_owned(),
        fx.0.env.root.writer_projection.clone(),
    );
    let kem_sk = fx.0.env.alice.kem_sk.clone();
    let report = fx
        .run_online(&mut db, &mut http, &kem_sk, existing_projs, NoRoster::None)
        .unwrap();
    assert_eq!(report.contacts_container_id, existing_id);
}

#[test]
fn online_seeding_ignores_synced_v1_and_writes_v2_contacts_folder() {
    let mut fx = ContactsSlotFixture::new("seed-online-ignore-v1", 71);
    let expected_v2 = derive_contacts_system_slot_v2(&fx.0.env.alice.kem_sk).unwrap();
    let expected_v1 = derive_contacts_system_slot_v1(&fx.0.env.signing_key).unwrap();

    let mut db = open_chacha_db(&fx.0.env.dir, "synced-v1.db", 72);
    let synced_v1_id = "ctr-contacts-v1";
    seed_synced_contacts_slot(&mut db, synced_v1_id, &expected_v1, "meta-v1-contacts");
    let report = fx.run_online_against_race_mock(&mut db);
    assert_ne!(report.contacts_container_id, synced_v1_id);
    let contacts_row = get_container(&mut db, &report.contacts_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        contacts_row.system_slot.as_deref(),
        Some(expected_v2.as_str())
    );
}
