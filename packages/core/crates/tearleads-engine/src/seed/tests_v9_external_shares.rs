//! Online external-shares (`seed_external_share_folders_online`) and
//! cross-mode `todo_list` founding-recovery tests for schema v9.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::mutations::{SyncLanePorts, UserEncryptionTarget};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::encode_container_query_response;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::derive_stable_document_id;
use super::document_builder::{SeedDocumentBuildInput, build_seeded_loro_document};
use super::documents::{
    continuity_folders, continuity_seed_tag, resolve_seed_document_for_account,
};
use super::external_shares::{ExternalShareOnlineTarget, seed_external_share_folders_online};
use super::runner::{SeedContinuityOnlineInput, founding_seed_matches};
use super::spec::{
    SeedExternalShare, SeedExternalShareFolder, SeedFolderAccess, SeedNote, load_continuity_assets,
};
use super::tests_idempotency::{child_projection_from_create, updated_projection_from_mutation};
use super::tests_online_resume::{
    doc_create_ack, handle_attachment_upload_http, handle_document_sync_ack,
};
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_repairs::minimal_owner_and_todo_source;

#[test]
fn founding_seed_matches_todo_list_across_roster_and_non_roster_assignee_modes() {
    let mut source = build_v9_showcase_source();
    let loaded = load_continuity_assets(&mut source).unwrap();
    let folders = continuity_folders(&loaded.spec, "2026-04-01").unwrap();
    let raw_todo = &folders[0].files[0].document;
    let local_id = "todo-cross-mode";
    let doc_id = derive_stable_document_id(local_id);

    // Founded WITH `--roster`: resolves `maya-reyes` -> `user-maya`.
    let with_roster = resolve_seed_document_for_account(raw_todo, &doc_id, "2026-04-01", &|cid| {
        (cid == "maya-reyes").then(|| "user-maya".to_owned())
    })
    .unwrap();
    let tag_roster = continuity_seed_tag(&with_roster, &[]);
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &with_roster,
        attachments: &[],
        seed_tag: Some(&tag_roster),
        signing_private_key: &[9_u8; 32],
        writer_user_id: "user-maya",
        timestamp_iso: "2026-04-01T00:00:00.000Z",
        runtime_peer_seed: None,
        strict_validation: true,
    })
    .unwrap();

    // Re-checked WITHOUT `--roster`: assignee unresolved (`None`), must still match founding.
    let without_roster =
        resolve_seed_document_for_account(raw_todo, &doc_id, "2026-04-02", &|_| None).unwrap();
    let tag_no_roster = continuity_seed_tag(&without_roster, &[]);
    assert_eq!(tag_roster, tag_no_roster);
    assert!(founding_seed_matches(
        &built.doc,
        &without_roster,
        &tag_no_roster,
        &[]
    ));
}

fn handle_external_share_http(
    req: &HttpRequest,
    projs: &RefCell<BTreeMap<String, Value>>,
    granted_levels: &RefCell<Vec<String>>,
) -> HttpResponse {
    if req.method == HttpMethod::Post && req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        let p = projs.borrow();
        return encode_container_query_response(&[p.get(cid).unwrap()]);
    }
    if req.method == HttpMethod::Post && req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let parent_id = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&parent_id), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let mut p = projs.borrow_mut();
        let parent_proj = p.get(&parent_id).unwrap().clone();
        p.insert(
            cid,
            child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack),
        );
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.method == HttpMethod::Post && req.url.ends_with("/share") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
        let level = body["body"]["grant"]["accessLevel"]
            .as_str()
            .unwrap()
            .to_owned();
        granted_levels.borrow_mut().push(level);
        let mut p = projs.borrow_mut();
        let prev_proj = p.get(&cid).unwrap().clone();
        let prev_leaf = prev_proj["path"].as_array().unwrap().last().unwrap();
        let prev_kr = &prev_proj["containerKeks"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["keyring"];
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        let ack = ack_from_mutation_request(&body, Some(&prev_leaf["state"]), kr_opt, None, None);
        let next = updated_projection_from_mutation(&prev_proj, None, &body, &ack, true);
        p.insert(cid, next);
        return status_resp(200, &ack);
    }
    if req.method == HttpMethod::Post && req.url.ends_with("/rekey") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
        let mut p = projs.borrow_mut();
        let prev_proj = p.get(&cid).unwrap().clone();
        let prev_leaf = prev_proj["path"].as_array().unwrap().last().unwrap();
        let ack = ack_from_mutation_request(&body, Some(&prev_leaf["state"]), None, None, None);
        let next = updated_projection_from_mutation(&prev_proj, None, &body, &ack, false);
        p.insert(cid, next);
        return status_resp(200, &ack);
    }
    if req.method == HttpMethod::Post && req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    if req.method == HttpMethod::Post && req.url.ends_with("/sync") {
        return handle_document_sync_ack(req);
    }
    handle_attachment_upload_http(req)
}

fn sample_external_share(access: SeedFolderAccess) -> SeedExternalShare {
    SeedExternalShare {
        owner: "devon".to_owned(),
        organization_name: "Harborlight Studio".to_owned(),
        folders: vec![SeedExternalShareFolder {
            name: "Studio Handbook".to_owned(),
            icon: Some("theme:book".to_owned()),
            access,
            notes: vec![SeedNote {
                id: None,
                text: "Onboarding\nWelcome to Harborlight.".to_owned(),
                attachments: Vec::new(),
                favorite: false,
            }],
            files: Vec::new(),
            calendars: Vec::new(),
        }],
    }
}

struct ExternalShareTestEnv {
    _dir: TempTestDir,
    db: tearleads_sqlite::NativeSqliteConnection,
    blobs: MemoryBlobStore,
    rng: TestRng,
    peer: UserActor,
    owner: UserActor,
    root_proj: Value,
    caller_keys: crate::sync::mutations::CallerUnwrapKeys,
    user_targets: StringMap<UserEncryptionTarget>,
    group_policies: StringMap<crate::sync::mutations::GroupPrincipalPolicyRef>,
    signer_keys: crate::sync::WriterKeyMap,
    peer_key: [u8; 32],
}

impl ExternalShareTestEnv {
    fn new(name: &str, db_name: &str, db_seed: u8, rng_seed: u8, peer_key: [u8; 32]) -> Self {
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, db_name, db_seed);
        let mut rng = TestRng(rng_seed);
        let peer = UserActor::new(&mut rng, "org-peer", "devon", "dev-devon");
        let owner = UserActor::new(&mut rng, "org-owner", "maya", "dev-maya");
        let root = make_root_plan(&mut rng, "org-peer", "ctr-peer-root", &peer);
        seed_container(&mut db, "ctr-peer-root", "org-peer", None, true);
        let caller_keys = peer.caller_keys();
        let user_targets = StringMap::from([
            ("devon".to_owned(), peer.target.clone()),
            ("maya".to_owned(), owner.target.clone()),
        ]);
        let signer_keys = signer_keys_for(&[&peer, &owner]);
        Self {
            _dir: dir,
            db,
            blobs: MemoryBlobStore::new(),
            rng,
            peer,
            owner,
            root_proj: root.writer_projection,
            caller_keys,
            user_targets,
            group_policies: StringMap::new(),
            signer_keys,
            peer_key,
        }
    }

    fn seed_once<F: FnMut(&HttpRequest) -> HttpResponse>(
        &mut self,
        http: &mut DynamicMockHttp<F>,
        projs: &RefCell<BTreeMap<String, Value>>,
        access: SeedFolderAccess,
        recipient: &UserEncryptionTarget,
    ) -> super::external_shares::ExternalShareSeedReport {
        let clock = FixedClock(1_775_001_600_000);
        let crypto = PureRustBulkCrypto;
        let mut sync_client = authed_mock_client(http, &clock);
        let mut source = minimal_owner_and_todo_source();
        let assets = load_continuity_assets(&mut source).unwrap();
        let mut held = HeldProjectionCitations::default();
        let mutation_ctx = make_ctx(
            &self.peer,
            &self.caller_keys,
            &self.user_targets,
            &self.group_policies,
            &self.signer_keys,
        );
        let mut input = SeedContinuityOnlineInput {
            organization_id: "org-peer",
            root_id: "ctr-peer-root",
            root_projection: self.root_proj.clone(),
            signing_private_key: &self.peer_key,
            epoch1_user_encryption_secret_key: &self.peer.kem_sk,
            mutation_ctx,
            container_projections: projs.borrow().clone(),
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            reference_date: Some("2026-04-01"),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        };
        let mut lane = SyncLanePorts::new(
            &mut self.db,
            &mut sync_client,
            &crypto,
            &mut self.rng,
            &mut held,
        );
        let share = sample_external_share(access);
        let target = ExternalShareOnlineTarget {
            assets: &assets,
            share: &share,
            share_index: 0,
            recipient,
            reference_date: "2026-04-01",
        };
        seed_external_share_folders_online(
            &mut lane,
            &mut self.blobs,
            &mut source,
            &target,
            &mut input,
        )
        .unwrap()
    }
}

#[test]
fn online_external_shares_seed_rerun_and_upgrade_access_level() {
    let mut env =
        ExternalShareTestEnv::new("seed-v9-ext-shares", "ext-shares.db", 84, 85, [44; 32]);
    let projs = RefCell::new(BTreeMap::from([(
        "ctr-peer-root".to_owned(),
        env.root_proj.clone(),
    )]));
    let granted_levels = RefCell::new(Vec::new());
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        handle_external_share_http(req, &projs, &granted_levels)
    });
    let recipient = env.owner.target.clone();

    let r1 = env.seed_once(&mut http, &projs, SeedFolderAccess::Read, &recipient);
    assert_eq!(r1.folders_seeded, 1);
    assert_eq!(
        (r1.folders_created, r1.documents_seeded, r1.grants_created),
        (1, 1, 1)
    );
    let r2 = env.seed_once(&mut http, &projs, SeedFolderAccess::Read, &recipient);
    assert_eq!((r2.folders_created, r2.grants_created), (0, 0));
    let r3 = env.seed_once(&mut http, &projs, SeedFolderAccess::Write, &recipient);
    assert_eq!(r3.grants_created, 1);
    // Reseeding a lower access level (`read`) when recipient already has `write`
    // must NOT request a downgrade grant.
    let r4 = env.seed_once(&mut http, &projs, SeedFolderAccess::Read, &recipient);
    assert_eq!((r4.folders_created, r4.grants_created), (0, 0));
    assert_eq!(
        *granted_levels.borrow(),
        vec!["read".to_owned(), "write".to_owned()]
    );
}

#[test]
fn validate_rejects_todo_assignee_inside_external_shares() {
    use super::spec::parse_seed_spec_json;

    let invalid = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa-reyes", "fields": { "firstName": "Rosa", "lastName": "Reyes" } }
        ],
        "groups": [
            { "name": "Family", "members": ["rosa-reyes"] }
        ],
        "externalShares": [
            {
                "owner": "rosa-reyes",
                "organizationName": "88 Juniper Lane",
                "folders": [
                    {
                        "name": "Estate",
                        "access": "read",
                        "files": [
                            {
                                "kind": "todo_list",
                                "fields": { "listName": "Shared tasks" },
                                "attachments": [],
                                "rows": [
                                    { "text": "Unresolvable assignee", "assigneeContact": "rosa-reyes" }
                                ]
                            }
                        ]
                    }
                ]
            }
        ]
    });
    assert!(
        parse_seed_spec_json(&invalid.to_string()).is_err(),
        "externalShares todo_list rows must not accept assigneeContact"
    );
}

#[test]
fn external_share_recovers_from_409_state_stale_and_recipient_key_epoch_rotation() {
    let mut env = ExternalShareTestEnv::new(
        "seed-v9-ext-shares-recovery",
        "ext-rec.db",
        94,
        95,
        [45; 32],
    );
    let owner_ep1 = env.owner.target.clone();
    let ep2_base = UserActor::new(&mut env.rng, "org-owner", "maya-v2", "dev-maya-2");
    let owner_ep2 = UserEncryptionTarget {
        user_id: "maya".to_owned(),
        user_device_state_hash: ep2_base.target.user_device_state_hash,
        user_key_epoch: 2,
        public_key: ep2_base.target.public_key,
        key_fingerprint: ep2_base.target.key_fingerprint,
    };
    let projs = RefCell::new(BTreeMap::from([(
        "ctr-peer-root".to_owned(),
        env.root_proj.clone(),
    )]));
    let granted_levels = RefCell::new(Vec::new());
    let fail_first_share_409 = RefCell::new(true);
    let rekey_posts = RefCell::new(0_usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.method == HttpMethod::Post && req.url.ends_with("/share") {
            let mut fail = fail_first_share_409.borrow_mut();
            if *fail {
                *fail = false;
                return status_resp(
                    409,
                    &json!({
                        "code": "container_mutation_state_stale",
                        "error": "folder changed concurrently"
                    }),
                );
            }
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/rekey") {
            *rekey_posts.borrow_mut() += 1;
        }
        handle_external_share_http(req, &projs, &granted_levels)
    });

    assert_eq!(
        env.seed_once(&mut http, &projs, SeedFolderAccess::Read, &owner_ep1)
            .grants_created,
        1
    );
    assert_eq!(*rekey_posts.borrow(), 0);
    assert_eq!(
        env.seed_once(&mut http, &projs, SeedFolderAccess::Write, &owner_ep2)
            .grants_created,
        1
    );
    assert_eq!(*rekey_posts.borrow(), 1);
    assert_eq!(
        *granted_levels.borrow(),
        vec!["read".to_owned(), "write".to_owned()]
    );
}
