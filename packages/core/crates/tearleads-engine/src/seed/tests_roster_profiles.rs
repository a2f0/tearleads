#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, StoragePort};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_contact_projection, get_document, get_document_projection,
    upsert_document,
};
use tearleads_client::repos::org_read_model::{OrgDirectoryUserRow, OrgDirectoryUserStatus};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::admin::group_metadata::GroupMetadataKey;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
    status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::derive_stable_document_id;
use super::roster::{MemberRegistrar, RegisteredSeedMember, RosterSeedReport};
use super::roster_admins::collect_roster_members;
use super::roster_profiles::seed_roster_profiles_online;
use super::runner::SeedContinuityOnlineInput;
use super::runner_online::{OnlineDocExec, OnlineSeedCtx};
use super::spec::{MemoryAssetSource, load_continuity_assets};
use super::tests_metadata_recovery::FakeRegistrar;
use super::tests_online::{make_admin_client, make_roster_ctx, owner_roster_entries};
use super::tests_online_resume::{doc_create_ack, pack_online_source};

const NOW_ISO: &str = "2026-04-01T00:00:00.000Z";
const ROSA_LOCAL: &str = "org-profile:org-1:user-member-1";
const SAM_LOCAL: &str = "org-profile:org-1:user-member-2";

pub(super) fn build_multi_member_multi_grant_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } },
            { "id": "sam", "fields": { "firstName": "Sam", "lastName": "Chen" } }
        ],
        "notes": [{ "text": "Welcome Note" }],
        "files": [{
            "kind": "pdf",
            "fields": { "title": "Receipt" },
            "attachments": [{ "file": "receipt.pdf", "mimeType": "application/pdf" }]
        }],
        "groups": [
            { "name": "Family", "members": ["rosa", "sam"] },
            { "name": "Medical", "members": ["rosa"] }
        ],
        "folders": [{
            "name": "SharedDocs",
            "grants": [
                { "group": "Family", "access": "write" },
                { "group": "Medical", "access": "read" }
            ],
            "notes": [{ "text": "Shared folder note" }]
        }]
    })
    .to_string();
    pack_online_source(seed_json)
}

/// Answers `PUT /organizations/{org}/roster/{user}`; `None` for other requests.
pub(super) fn roster_entry_response(req: &HttpRequest) -> Option<HttpResponse> {
    let (_, user_id) = req.url.split_once("/organizations/org-1/roster/")?;
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    Some(status_resp(
        200,
        &json!({
            "userId": user_id,
            "status": "active",
            "isPersonalOrganizationOwner": false,
            "isSelf": false,
            "twoFactorRequired": false,
            "signingKeyFingerprint": "signing",
            "encapsulationKeyFingerprint": "encapsulation",
            "profileDocumentId": body["profileDocumentId"],
            "createdAt": NOW_ISO,
            "joinedAt": NOW_ISO,
            "updatedAt": NOW_ISO,
        }),
    ))
}

fn directory_user(user_id: &str, profile_document_id: Option<&str>) -> OrgDirectoryUserRow {
    OrgDirectoryUserRow {
        organization_id: "org-1".to_owned(),
        user_id: user_id.to_owned(),
        sort_order: 0,
        signing_key_fingerprint: "signing".to_owned(),
        encapsulation_key_fingerprint: "encapsulation".to_owned(),
        is_personal_organization_owner: false,
        created_at: NOW_ISO.to_owned(),
        status: OrgDirectoryUserStatus::Active,
        profile_document_id: profile_document_id.map(str::to_owned),
        joined_at: NOW_ISO.to_owned(),
        updated_at: NOW_ISO.to_owned(),
        disabled_at: None,
        disabled_by_user_id: None,
        leave_request: None,
        two_factor_required: false,
        user_key_epoch: None,
    }
}

struct ProfilesFixture {
    rng: TestRng,
    clock: FixedClock,
    alice: UserActor,
    roster_projection: Value,
    members: StringMap<RegisteredSeedMember>,
}

/// What one pass sent: `(document ID, container ID)` creates and
/// `(user ID, profile document ID)` bindings.
#[derive(Debug, Default, PartialEq, Eq)]
struct PassWrites {
    created: Vec<(String, String)>,
    bound: Vec<(String, String)>,
}

impl ProfilesFixture {
    fn new(seed: u8) -> Self {
        let mut rng = TestRng(seed);
        let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
        let roster = make_root_plan(&mut rng, "org-1", "ctr-roster", &alice);
        let mut registrar = FakeRegistrar {
            rng: TestRng(seed.wrapping_add(1)),
            calls: Vec::new(),
        };
        let members = ["rosa", "sam"]
            .map(|id| (id.to_owned(), registrar.register_member(id).unwrap()))
            .into();
        Self {
            rng,
            clock: FixedClock(1_775_001_600_000),
            alice,
            roster_projection: roster.writer_projection,
            members,
        }
    }

    fn run(
        &mut self,
        db: &mut impl StoragePort,
        directory_users: Vec<OrgDirectoryUserRow>,
    ) -> (usize, PassWrites) {
        let writes = RefCell::new(PassWrites::default());
        let mut sync_http = DynamicMockHttp::new(|req: &HttpRequest| {
            assert!(
                req.url.ends_with("/documents"),
                "unexpected sync request {}",
                req.url
            );
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            writes.borrow_mut().created.push((
                body["event"]["objectId"].as_str().unwrap().to_owned(),
                body["body"]["containerId"].as_str().unwrap().to_owned(),
            ));
            status_resp(201, &doc_create_ack(&body))
        });
        let mut admin_http = DynamicMockHttp::new(|req: &HttpRequest| {
            let resp = roster_entry_response(req).expect("only roster entries are written");
            let entry: Value = serde_json::from_slice(&resp.body).unwrap();
            writes.borrow_mut().bound.push((
                entry["userId"].as_str().unwrap().to_owned(),
                entry["profileDocumentId"].as_str().unwrap().to_owned(),
            ));
            resp
        });
        let clock = FixedClock(self.clock.0);
        let mut sync_client = authed_mock_client(&mut sync_http, &clock);
        let mut admin_client = make_admin_client(&mut admin_http, &clock);
        let caller_keys = self.alice.caller_keys();
        let user_targets = StringMap::from([("alice".to_owned(), self.alice.target.clone())]);
        let group_policies = StringMap::new();
        let signers = signer_keys_for(&[&self.alice]);
        let (owner_proj, owner_target) = owner_roster_entries(&self.alice);
        let (owner_key, meta_kek) = ([5_u8; 32], [9_u8; 32]);
        let mut ctx = make_roster_ctx(
            &mut self.rng,
            &self.alice,
            &owner_key,
            &owner_proj,
            &owner_target,
            GroupMetadataKey {
                organization_id: "org-1",
                container_id: "ctr-root",
                container_key_epoch_id: "epoch-root-1",
                key_material: &meta_kek,
            },
        );
        ctx.directory_users = directory_users;
        let mut source = build_multi_member_multi_grant_source();
        let assets = load_continuity_assets(&mut source).unwrap();
        let mut input = make_profile_online_input(
            &self.alice.kem_sk,
            &self.roster_projection,
            &owner_key,
            make_ctx(
                &self.alice,
                &caller_keys,
                &user_targets,
                &group_policies,
                &signers,
            ),
        );
        let mut report = RosterSeedReport {
            registered_members: self.members.clone(),
            ..RosterSeedReport::default()
        };
        let (mut blobs, mut held) = (MemoryBlobStore::new(), HeldProjectionCitations::default());
        let lane = SyncLanePorts::new(
            db,
            &mut sync_client,
            &PureRustBulkCrypto,
            &mut self.rng,
            &mut held,
        );
        let mut online_ctx = OnlineSeedCtx {
            exec: OnlineDocExec {
                lane,
                blob_store: &mut blobs,
                input: &mut input,
                timestamp_iso: NOW_ISO,
                warmed_signers: None,
            },
            asset_source: &mut source,
            assets: &assets,
        };
        let members = collect_roster_members(&assets.spec).unwrap();
        seed_roster_profiles_online(
            &mut online_ctx,
            &mut admin_client,
            &members,
            &ctx,
            &mut report,
            &mut |_| {},
        )
        .unwrap();
        (report.roster_profiles_bound, writes.take())
    }
}

fn make_profile_online_input<'a>(
    alice_kem_sk: &'a [u8],
    roster_projection: &Value,
    owner_key: &'a [u8; 32],
    mutation_ctx: crate::sync::mutations::ContainerMutationContext<'a>,
) -> SeedContinuityOnlineInput<'a> {
    SeedContinuityOnlineInput {
        organization_id: "org-1",
        root_id: "ctr-root",
        root_projection: Value::Null,
        signing_private_key: owner_key,
        epoch1_user_encryption_secret_key: alice_kem_sk,
        mutation_ctx,
        container_projections: BTreeMap::from([(
            "ctr-roster".to_owned(),
            roster_projection.clone(),
        )]),
        known_keks: StringMap::new(),
        existing_grants: Vec::new(),
        reference_date: None,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
    }
}

#[test]
fn each_member_is_named_once_in_the_roster_profiles_container() {
    let dir = TempTestDir::new("seed-roster-profiles");
    let mut db = open_chacha_db(&dir, "owner.db", 71);
    seed_container(&mut db, "ctr-roster", "org-1", None, true);
    let mut fx = ProfilesFixture::new(72);

    let (bound, writes) = fx.run(&mut db, Vec::new());

    // Rosa is in both groups, and still gets one profile.
    assert_eq!(bound, 2);
    let profile_ids = [ROSA_LOCAL, SAM_LOCAL].map(derive_stable_document_id);
    assert_eq!(
        writes.created,
        profile_ids
            .clone()
            .map(|id| (id, "ctr-roster".to_owned()))
            .to_vec()
    );
    let [rosa_id, sam_id] = profile_ids;
    assert_eq!(
        writes.bound,
        [
            ("user-member-1".to_owned(), rosa_id),
            ("user-member-2".to_owned(), sam_id)
        ]
    );
    for (local_id, contact_id, name) in [
        (ROSA_LOCAL, "rosa", "Rosa Diaz"),
        (SAM_LOCAL, "sam", "Sam Chen"),
    ] {
        let summary = get_document_projection(&mut db, local_id).unwrap().unwrap();
        assert_eq!(summary.title, name);
        assert_eq!(summary.document_kind, "contact");
        let contact = get_contact_projection(&mut db, local_id).unwrap().unwrap();
        let member = fx.members.get(contact_id).unwrap();
        assert_eq!(contact.user_id.as_deref(), Some(member.user_id.as_str()));
        assert_eq!(
            contact.encapsulation_public_key,
            Some(encode_canonical_base64(&member.encapsulation_public_key))
        );
        assert!(!contact.is_self);
    }
}

#[test]
fn a_rerun_keeps_bound_profiles_and_finishes_an_interrupted_binding() {
    let dir = TempTestDir::new("seed-roster-profiles-rerun");
    let mut db = open_chacha_db(&dir, "owner.db", 73);
    seed_container(&mut db, "ctr-roster", "org-1", None, true);
    let mut fx = ProfilesFixture::new(74);
    let _ = fx.run(&mut db, Vec::new());

    let (bound, writes) = fx.run(
        &mut db,
        vec![
            directory_user("user-member-1", Some("profile-chosen-elsewhere")),
            directory_user("user-member-2", None),
        ],
    );

    assert_eq!(bound, 1);
    assert_eq!(
        writes,
        PassWrites {
            created: Vec::new(),
            bound: vec![(
                "user-member-2".to_owned(),
                derive_stable_document_id(SAM_LOCAL)
            )],
        }
    );
}

/// Sync files a profile another device created under its document ID.
#[test]
fn a_discovered_profile_is_bound_without_a_second_copy() {
    let dir = TempTestDir::new("seed-roster-profiles-discovered");
    let mut db = open_chacha_db(&dir, "owner.db", 77);
    seed_container(&mut db, "ctr-roster", "org-1", None, true);
    let mut fx = ProfilesFixture::new(78);
    let _ = fx.run(&mut db, Vec::new());
    let rosa_id = derive_stable_document_id(ROSA_LOCAL);
    let mut discovered = get_document(&mut db, "documents", ROSA_LOCAL)
        .unwrap()
        .unwrap();
    discovered.local_id.clone_from(&rosa_id);
    let mut other_db = open_chacha_db(&dir, "other.db", 79);
    seed_container(&mut other_db, "ctr-roster", "org-1", None, true);
    upsert_document(&mut other_db, &discovered).unwrap();

    let (bound, writes) = fx.run(&mut other_db, Vec::new());

    assert_eq!(bound, 2);
    let sam_id = derive_stable_document_id(SAM_LOCAL);
    assert_eq!(
        writes,
        PassWrites {
            created: vec![(sam_id.clone(), "ctr-roster".to_owned())],
            bound: vec![
                ("user-member-1".to_owned(), rosa_id),
                ("user-member-2".to_owned(), sam_id)
            ],
        }
    );
    assert!(
        get_document(&mut other_db, "documents", ROSA_LOCAL)
            .unwrap()
            .is_none()
    );
}

#[test]
fn a_permanently_deleted_profile_is_not_bound_again() {
    let dir = TempTestDir::new("seed-roster-profiles-purged");
    let mut db = open_chacha_db(&dir, "owner.db", 75);
    seed_container(&mut db, "ctr-roster", "org-1", None, true);
    let mut fx = ProfilesFixture::new(76);
    let _ = fx.run(&mut db, Vec::new());
    let mut purged = get_document(&mut db, "documents", ROSA_LOCAL)
        .unwrap()
        .unwrap();
    purged.sync_failure = DocumentSyncFailure::RemotelyPurged {
        message: "purged".to_owned(),
        attempted_at: NOW_ISO.to_owned(),
    };
    upsert_document(&mut db, &purged).unwrap();

    let (bound, writes) = fx.run(&mut db, Vec::new());

    assert_eq!(bound, 1);
    assert_eq!(
        writes.bound,
        [(
            "user-member-2".to_owned(),
            derive_stable_document_id(SAM_LOCAL)
        )]
    );
}
