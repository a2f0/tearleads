#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Regression tests for online Contacts system-slot enforcement (#3959):
//! online seeding must refuse when `epoch1_user_encryption_secret_key` is
//! absent or empty, write new Contacts containers strictly on the v2 slot, and
//! reuse a pre-existing legacy v1 Contacts folder when already present.

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_core::canonical::StringMap;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, seed_system_container_id,
};
use super::runner::{
    SeedContinuityOnlineInput, SeedContinuityOnlineReport, seed_continuity_online,
};
use super::tests_metadata_guards::NoRoster;
use super::tests_online_race_harness::{RaceMockServer, handle_race_mock_http};
use super::tests_online_resume::build_mini_online_source;

#[allow(clippy::too_many_arguments)]
fn run_contacts_slot_online_seed<H: HttpPort>(
    db: &mut impl tearleads_client::ports::StoragePort,
    http: &mut H,
    rng: &mut TestRng,
    clock: &FixedClock,
    alice: &UserActor,
    root_projection: Value,
    signing_key: &[u8; 32],
    epoch1_key: Option<&[u8]>,
    container_projections: BTreeMap<String, Value>,
) -> Result<SeedContinuityOnlineReport, SeedError> {
    let mut blobs = MemoryBlobStore::new();
    let mut sync_client = authed_mock_client(http, clock);
    let mut source = build_mini_online_source();
    let mut held = HeldProjectionCitations::default();
    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("user-alice".to_owned(), alice.target.clone())]);
    let empty_groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    seed_continuity_online(
        db,
        &mut blobs,
        &mut sync_client,
        &PureRustBulkCrypto,
        rng,
        clock,
        &mut source,
        &mut held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection,
            signing_private_key: signing_key,
            epoch1_user_encryption_secret_key: epoch1_key,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections,
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
        },
        NoRoster::None,
    )
}

#[test]
fn online_seeding_refuses_missing_or_empty_epoch1_key_before_any_http_call() {
    let dir = TempTestDir::new("seed-online-no-epoch1");
    let mut rng = TestRng(51);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [53_u8; 32];

    for (label, epoch1_key) in [("none", None), ("empty", Some(&[][..]))] {
        let mut db = open_chacha_db(&dir, &format!("{label}.db"), 52);
        seed_container(&mut db, "ctr-root", "org-1", None, true);
        let mut no_http = DynamicMockHttp::new(|req: &HttpRequest| -> HttpResponse {
            panic!("missing epoch-1 key must fail before HTTP, got {}", req.url)
        });
        let err = run_contacts_slot_online_seed(
            &mut db,
            &mut no_http,
            &mut rng,
            &clock,
            &alice,
            root.writer_projection.clone(),
            &signing_key,
            epoch1_key,
            BTreeMap::new(),
        )
        .expect_err("online seeding without epoch-1 key must fail");

        assert!(
            matches!(&err, SeedError::InvalidSpec(msg) if msg.contains("epoch-1")),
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
    let dir = TempTestDir::new("seed-online-v2");
    let mut rng = TestRng(61);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [63_u8; 32];
    let epoch1_key = [64_u8; 32];
    let expected_v2 = derive_contacts_system_slot_v2(&epoch1_key).unwrap();
    let expected_v1 = derive_contacts_system_slot_v1(&signing_key).unwrap();
    assert_ne!(expected_v1, expected_v2);

    let mut db = open_chacha_db(&dir, "fresh.db", 62);
    seed_container(&mut db, "ctr-root", "org-1", None, true);
    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let report = run_contacts_slot_online_seed(
        &mut db,
        &mut http,
        &mut rng,
        &clock,
        &alice,
        root.writer_projection,
        &signing_key,
        Some(&epoch1_key),
        BTreeMap::new(),
    )
    .unwrap();
    let contacts_row = get_container(&mut db, &report.contacts_container_id)
        .unwrap()
        .unwrap();
    assert_eq!(
        contacts_row.system_slot.as_deref(),
        Some(expected_v2.as_str())
    );
}

#[test]
fn online_seeding_reuses_preexisting_legacy_v1_contacts_folder() {
    let dir = TempTestDir::new("seed-online-legacy-v1");
    let mut rng = TestRng(67);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [63_u8; 32];
    let epoch1_key = [64_u8; 32];
    let expected_v2 = derive_contacts_system_slot_v2(&epoch1_key).unwrap();
    let expected_v1 = derive_contacts_system_slot_v1(&signing_key).unwrap();

    let mut db = open_chacha_db(&dir, "legacy.db", 63);
    seed_container(&mut db, "ctr-root", "org-1", None, true);
    let legacy_id = "ctr-contacts-legacy-v1";
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: legacy_id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: Some("ctr-root".to_owned()),
            system_slot: Some(expected_v1),
            metadata_document_id: Some("meta-legacy-contacts".to_owned()),
            effective_access_level: "admin".to_owned(),
            display_name: Some(CONTACTS_CONTAINER_NAME.to_owned()),
            icon: Some(CONTACTS_CONTAINER_ICON.to_owned()),
            root_lane_member: false,
            local_created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            server_created_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
        },
    )
    .unwrap();
    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        assert!(
            !(req.method == HttpMethod::Post
                && req.url.ends_with("/containers/with-metadata-document")
                && String::from_utf8_lossy(&req.body).contains(&expected_v2)),
            "must not create a second Contacts folder on v2 when legacy v1 already exists"
        );
        handle_race_mock_http(req, &srv)
    });
    let mut existing_projs = BTreeMap::new();
    existing_projs.insert(legacy_id.to_owned(), root.writer_projection.clone());
    let report = run_contacts_slot_online_seed(
        &mut db,
        &mut http,
        &mut rng,
        &clock,
        &alice,
        root.writer_projection,
        &signing_key,
        Some(&epoch1_key),
        existing_projs,
    )
    .unwrap();
    assert_eq!(report.contacts_container_id, legacy_id);
}
