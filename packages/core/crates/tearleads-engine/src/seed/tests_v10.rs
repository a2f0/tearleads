#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::org_read_model::{OrgContainerGrantRow, OrgContainerGrantSubject};
use tearleads_core::canonical::StringMap;

use crate::admin::group_metadata::GroupMetadataKey;
use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::mutations::SyncLanePorts;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::roster::{folder_user_grant_already_held, projection_already_grants_user};
use super::roster_admins::collect_roster_members;
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::spec::{
    MemoryAssetSource, SeedFolderAccess, SeedFolderGrantSubject, parse_seed_spec_json,
};
use super::tests_metadata_recovery::FakeRegistrar;
use super::tests_online::{
    StrictOnlineServer, handle_admin_policy_http, handle_online_seed_http, make_admin_client,
    make_roster_ctx, owner_roster_entries,
};

#[test]
fn schema_v10_validates_user_grants_admins_and_delegation() {
    let valid = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "ok",
        "owner": { "id": "maya", "fields": { "firstName": "Maya", "lastName": "Reyes" } },
        "contacts": [
            { "id": "daniel", "fields": { "firstName": "Daniel", "lastName": "Okafor" } },
            { "id": "sam", "fields": { "firstName": "Sam", "lastName": "Whitfield" } },
            { "id": "marcus", "fields": { "firstName": "Marcus", "lastName": "Bell" } }
        ],
        "groups": [{ "name": "Family", "members": ["daniel"] }],
        "admins": ["daniel"],
        "folders": [
            {
                "name": "Porch Workshop",
                "grants": [
                    { "group": "Family", "access": "read", "grantedBy": "daniel" },
                    { "user": "sam", "access": "write", "grantedBy": "daniel" }
                ],
                "notes": [
                    {
                        "text": "Millwork\n- Maya",
                        "additions": [{ "author": "sam", "text": "- Sam" }]
                    }
                ],
                "folders": [
                    {
                        "name": "Cut Lists",
                        "notes": [
                            {
                                "text": "Nested\n- Maya",
                                "additions": [{ "author": "sam", "text": "- Sam inherited" }]
                            }
                        ]
                    }
                ]
            },
            {
                "name": "Gravel Routes",
                "grants": [{ "user": "marcus", "access": "read" }]
            }
        ]
    });
    let spec = parse_seed_spec_json(&valid.to_string()).unwrap();
    assert_eq!(spec.admins, vec!["daniel".to_owned()]);
    assert_eq!(
        spec.folders[0].grants[0].subject,
        SeedFolderGrantSubject::Group("Family".to_owned())
    );
    assert_eq!(
        spec.folders[0].grants[0].granted_by.as_deref(),
        Some("daniel")
    );
    assert_eq!(
        spec.folders[0].grants[1].subject,
        SeedFolderGrantSubject::User("sam".to_owned())
    );
    assert_eq!(
        spec.folders[1].grants[0].subject,
        SeedFolderGrantSubject::User("marcus".to_owned())
    );
    assert_eq!(spec.folders[1].grants[0].granted_by, None);

    let members = collect_roster_members(&spec).unwrap();
    let ids: Vec<&str> = members.iter().map(|m| m.contact_id.as_str()).collect();
    assert_eq!(ids, vec!["daniel", "sam", "marcus"]);
}

#[test]
fn schema_v10_rejects_malformed_user_grants_admins_and_delegation() {
    let invalid_cases: &[(&str, &str)] = &[
        (
            "rejected schemaVersion 9",
            r#"{"schemaVersion":9,"identitySeedPhrase":"ok"}"#,
        ),
        (
            "empty admins array",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","admins":[]}"#,
        ),
        (
            "duplicate admin",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"d","fields":{"firstName":"D","lastName":"O"}}],"admins":["d","d"]}"#,
        ),
        (
            "owner listed as admin",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","owner":{"id":"m","fields":{"firstName":"M","lastName":"R"}},"contacts":[{"id":"m","fields":{"firstName":"M","lastName":"R"}}],"admins":["m"]}"#,
        ),
        (
            "nameless admin",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"d","fields":{"firstName":"D"}}],"admins":["d"]}"#,
        ),
        (
            "grant with both group and user",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"s","fields":{"firstName":"S","lastName":"W"}}],"groups":[{"name":"F","members":["s"]}],"folders":[{"name":"X","grants":[{"group":"F","user":"s","access":"read"}]}]}"#,
        ),
        (
            "grant with neither group nor user",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","folders":[{"name":"X","grants":[{"access":"read"}]}]}"#,
        ),
        (
            "duplicate user grant on same folder",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"s","fields":{"firstName":"S","lastName":"W"}}],"folders":[{"name":"X","grants":[{"user":"s","access":"read"},{"user":"s","access":"write"}]}]}"#,
        ),
        (
            "user grant to owner",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","owner":{"id":"m","fields":{"firstName":"M","lastName":"R"}},"contacts":[{"id":"m","fields":{"firstName":"M","lastName":"R"}}],"folders":[{"name":"X","grants":[{"user":"m","access":"read"}]}]}"#,
        ),
        (
            "grantedBy not in admins",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"s","fields":{"firstName":"S","lastName":"W"}}],"folders":[{"name":"X","grants":[{"user":"s","access":"read","grantedBy":"s"}]}]}"#,
        ),
        (
            "read-only direct user cannot author addition",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"s","fields":{"firstName":"S","lastName":"W"}}],"folders":[{"name":"X","grants":[{"user":"s","access":"read"}],"notes":[{"text":"Locked","additions":[{"author":"s","text":"nope"}]}]}]}"#,
        ),
    ];
    for (label, raw) in invalid_cases {
        assert!(
            parse_seed_spec_json(raw).is_err(),
            "expected v10 invalid case '{label}' to fail validation"
        );
    }
}

#[test]
fn direct_user_grant_idempotency_and_upgrade_checks_match_access_levels() {
    let existing = vec![OrgContainerGrantRow {
        subject: OrgContainerGrantSubject::User {
            id: "u-sam".to_owned(),
            signing_key_fingerprint: None,
        },
        access_level: "read".to_owned(),
        container_id: "ctr-1".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("ctr-root".to_owned()),
        metadata_access_state_hash: "h1".to_owned(),
        metadata_access_epoch: 1,
        metadata_document_id: None,
        sort_order: 0,
        depth: 1,
        is_builtin: false,
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
    }];
    assert!(folder_user_grant_already_held(
        &existing,
        "ctr-1",
        "u-sam",
        SeedFolderAccess::Read
    ));
    assert!(!folder_user_grant_already_held(
        &existing,
        "ctr-1",
        "u-sam",
        SeedFolderAccess::Write
    ));
    let proj_write = json!({
        "path": [{ "state": { "directGrants": [{ "subjectType": "user", "subjectId": "u-sam", "accessLevel": "write" }] } }]
    });
    assert!(projection_already_grants_user(
        &proj_write,
        "u-sam",
        SeedFolderAccess::Read
    ));
    assert!(projection_already_grants_user(
        &proj_write,
        "u-sam",
        SeedFolderAccess::Write
    ));
    assert!(!projection_already_grants_user(
        &proj_write,
        "u-other",
        SeedFolderAccess::Read
    ));
}

fn build_v10_online_seed_source() -> MemoryAssetSource {
    let seed = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "daniel", "fields": { "firstName": "Daniel", "lastName": "Okafor" } },
            { "id": "marcus", "fields": { "firstName": "Marcus", "lastName": "Bell" } }
        ],
        "notes": [],
        "files": [],
        "groups": [],
        "admins": ["daniel"],
        "folders": [
            {
                "name": "Gravel Routes",
                "grants": [{ "user": "marcus", "access": "read" }],
                "notes": [{ "text": "Coastal loop\nShared directly with Marcus." }]
            },
            {
                "name": "Delegated Only",
                "grants": [{ "user": "marcus", "access": "write", "grantedBy": "daniel" }],
                "notes": []
            }
        ]
    });
    let mut source = MemoryAssetSource::new();
    source.insert("tearleads/seed.json", seed.to_string().into_bytes());
    source.insert("tearleads/expectations.json", b"{}".to_vec());
    source.build_and_insert_manifest();
    source
}

pub(super) struct OnlineSeedHarnessOutput {
    pub(super) report: super::runner::SeedContinuityOnlineReport,
    pub(super) registrar_calls: usize,
    pub(super) admin_policies: BTreeMap<String, Vec<Value>>,
    pub(super) server: StrictOnlineServer,
    pub(super) meta_kek: [u8; 32],
}

pub(super) fn run_online_roster_seed_harness(
    dir_name: &str,
    db_file: &str,
    db_seed: u8,
    rng_seed: u8,
    owner_key: [u8; 32],
    registrar_seed: u8,
    mut source: MemoryAssetSource,
) -> OnlineSeedHarnessOutput {
    let dir = TempTestDir::new(dir_name);
    let mut db = open_chacha_db(&dir, db_file, db_seed);
    let mut blobs = MemoryBlobStore::new();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(rng_seed);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "alice", "dev-a");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);

    let caller_keys = alice.caller_keys();
    let user_targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let group_policies = StringMap::new();
    let signer_keys = signer_keys_for(&[&alice]);
    let mutation_ctx = make_ctx(
        &alice,
        &caller_keys,
        &user_targets,
        &group_policies,
        &signer_keys,
    );
    let (owner_proj, owner_enc_target) = owner_roster_entries(&alice);
    let meta_kek = [9_u8; 32];
    let group_meta_key = GroupMetadataKey {
        organization_id: "org-1",
        container_id: "ctr-root",
        container_key_epoch_id: "epoch-root-1",
        key_material: &meta_kek,
    };
    let mut roster_ctx = make_roster_ctx(
        &mut rng,
        &alice,
        &owner_key,
        &owner_proj,
        &owner_enc_target,
        group_meta_key,
    );

    let roster = make_root_plan(&mut rng, "org-1", "ctr-roster", &alice);
    let initial_projs = BTreeMap::from([
        ("ctr-root".to_owned(), root.writer_projection.clone()),
        ("ctr-roster".to_owned(), roster.writer_projection),
    ]);
    let srv = RefCell::new(StrictOnlineServer {
        projections: initial_projs.clone(),
        share_count: 0,
        shared_doc_cites_latest_manifest: false,
    });
    let admin_policies: RefCell<BTreeMap<String, Vec<Value>>> = RefCell::new(BTreeMap::new());
    let mut admin_http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_admin_policy_http(req, &srv, &admin_policies)
    });
    let mut admin_client = make_admin_client(&mut admin_http, &clock);
    let mut sync_http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_online_seed_http(req, &mut srv.borrow_mut())
    });
    let mut sync_client = authed_mock_client(&mut sync_http, &clock);
    let mut registrar = FakeRegistrar {
        rng: TestRng(registrar_seed),
        calls: Vec::new(),
    };
    let mut held = HeldProjectionCitations::default();

    let mut lane = SyncLanePorts::new(&mut db, &mut sync_client, &crypto, &mut rng, &mut held);
    let report = seed_continuity_online(
        &mut lane,
        &mut blobs,
        &clock,
        &mut source,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: root.writer_projection,
            signing_private_key: &owner_key,
            epoch1_user_encryption_secret_key: &alice.kem_sk,
            mutation_ctx,
            container_projections: initial_projs,
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            reference_date: Some("2026-04-01"),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        Some((&mut admin_client, &mut registrar, &mut roster_ctx)),
    )
    .unwrap();

    OnlineSeedHarnessOutput {
        report,
        registrar_calls: registrar.calls.len(),
        admin_policies: admin_policies.into_inner(),
        server: srv.into_inner(),
        meta_kek,
    }
}

#[test]
fn online_seeding_promotes_admins_provisions_direct_user_grants_and_skips_delegated() {
    let out = run_online_roster_seed_harness(
        "seed-online-v10",
        "online-v10.db",
        51,
        73,
        [8_u8; 32],
        109,
        build_v10_online_seed_source(),
    );
    assert_v10_online_report(out.report, out.server.share_count, &out.admin_policies);
}

fn assert_v10_online_report(
    report: super::runner::SeedContinuityOnlineReport,
    share_count: usize,
    admin_policies: &BTreeMap<String, Vec<Value>>,
) {
    let roster_rep = report.roster.unwrap();
    assert_eq!(roster_rep.members, 2);
    assert_eq!(roster_rep.admins_promoted, 1);
    assert_eq!(roster_rep.roster_profiles_bound, 2);
    assert_eq!(report.grants_created, 0);
    assert_eq!(report.user_grants_created, 1);
    assert_eq!(share_count, 1);
    let admin_commits = admin_policies
        .iter()
        .find(|(url, _)| url.ends_with("/groups/grp-admins/policy-commit"))
        .map(|(_, v)| v.clone())
        .expect("expected Admins policy-commit for co-admin promotion");
    assert_eq!(admin_commits.len(), 1);
    assert_eq!(
        admin_commits[0]["organizationPolicy"]["projection"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        admin_commits[0]["organizationPolicy"]["memberEnvelopes"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn merge_group_policies_preserves_historical_heads_across_successive_versions() {
    use super::roster_rematerialize::insert_merged_policy_ref;
    use crate::sync::mutations::GroupPrincipalPolicyRef;

    let make_ref = |version: u64, state_hash: &str, members: &[&str]| GroupPrincipalPolicyRef {
        principal_id: "grp-admins".to_owned(),
        version,
        key_epoch: version,
        state_hash: state_hash.to_owned(),
        key_fingerprint: format!("fp-{version}"),
        encapsulation_public_key_b64: "AAAA".to_owned(),
        member_user_ids: members.iter().map(|s| (*s).to_owned()).collect(),
        member_identities: StringMap::from_pairs(
            members.iter().map(|m| ((*m).to_owned(), format!("id-{m}"))),
        ),
        historical_heads: Vec::new(),
    };

    let mut policies = StringMap::new();
    insert_merged_policy_ref(&mut policies, make_ref(1, "hash-v1", &["alice"]));
    insert_merged_policy_ref(&mut policies, make_ref(2, "hash-v2", &["alice", "dan"]));
    insert_merged_policy_ref(
        &mut policies,
        make_ref(3, "hash-v3", &["alice", "dan", "priya"]),
    );

    let admins = policies.get("grp-admins").expect("Admins policy ref");
    assert_eq!(admins.version, 3);
    assert_eq!(admins.state_hash, "hash-v3");
    let history_hashes: Vec<&str> = admins
        .historical_heads
        .iter()
        .map(|h| h.state_hash.as_str())
        .collect();
    assert!(history_hashes.contains(&"hash-v1"));
    assert!(history_hashes.contains(&"hash-v2"));
    assert_eq!(history_hashes.len(), 2);
}
