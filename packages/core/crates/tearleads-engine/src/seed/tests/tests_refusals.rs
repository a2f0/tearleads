#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intents::list_all_local_intents;
use tearleads_core::canonical::{
    KeyingHashDomain, StringMap, keying_domain_hash, parse_canonical_json,
};

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{create_document, decode_base64, import_updates};
use crate::sync::hex_lower;
use crate::sync::mutations::SyncLanePorts;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    TRASH_CONTAINER_ICON, TRASH_CONTAINER_NAME, derive_organization_trash_system_slot,
};
use super::refusals::{
    OUTBOUND_DOCUMENT_REFUSALS, REFUSED_DOCUMENT_MOVES, SeedReadOnlyCollaboratorInput,
    SeedSyncRefusalsLocalInput, SeedSyncRefusalsRemoteInput, default_sync_refusals_guide_text,
    seed_read_only_collaborator_refusal_share, seed_sync_refusals_local,
    seed_sync_refusals_owner_remote,
};
use super::roster::{MemberRegistrar, RegisteredSeedMember};
use super::tests_online_resume::{doc_create_ack, handle_document_sync_ack};

fn count_rows(db: &mut impl StoragePort, sql: &str) -> i64 {
    let res = db
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows.first().and_then(|r| r.columns.values().next()) {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("unexpected count query result: {other:?}"),
    }
}

fn count_refused_documents(db: &mut impl StoragePort, code: &str) -> i64 {
    count_rows(
        db,
        &format!(r#"SELECT COUNT(*) FROM "documents" WHERE "sync_failure_code" = '{code}'"#),
    )
}

#[test]
fn local_sync_refusals_seeds_all_16_and_17_fixtures_idempotently() {
    let dir = TempTestDir::new("seed-sync-refusals-local");
    let mut db = open_chacha_db(&dir, "refusals.db", 61);
    let clock = FixedClock(1_775_001_600_000);
    let key = [19_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    seed_container(
        &mut db,
        "sync-refusals-folder",
        "org-1",
        Some("root-1"),
        false,
    );

    let base_input = SeedSyncRefusalsLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        target_folder_id: "sync-refusals-folder",
        signing_private_key: &key,
        include_local_sync_notice: false,
    };

    let res = seed_sync_refusals_local(&mut db, &clock, &base_input).unwrap();
    assert_eq!(res.fixture_count, 16);
    assert!(res.notice_id.is_none());
    assert_eq!(OUTBOUND_DOCUMENT_REFUSALS.len(), 5);
    assert_eq!(REFUSED_DOCUMENT_MOVES.len(), 3);

    // Check every expected refusal/recovery surface in SQLite.
    let count_table =
        |db: &mut _, table: &str| count_rows(db, &format!(r#"SELECT COUNT(*) FROM "{table}""#));
    assert_eq!(count_table(&mut db, "dormant_container_metadata"), 1);
    assert_eq!(count_table(&mut db, "document_void_updates"), 2);
    assert_eq!(count_table(&mut db, "document_peer_preemptions"), 1);
    // The offline original writer's edit is a document held by its refusal.
    assert_eq!(
        count_refused_documents(&mut db, "peer_ownership_terminal"),
        1
    );
    // 2 blocked container creates + 3 refused doc moves + 1 detached pending container move = 6 intents.
    assert_eq!(list_all_local_intents(&mut db, 50).unwrap().len(), 6);
    assert_eq!(count_table(&mut db, "local_sync_notices"), 0);

    // Retained dormant folder must not be in `containers` table, and its queued
    // container-metadata outbox update must store `container["name"]`.
    assert!(
        get_container(&mut db, &res.detached_retained_folder_id)
            .unwrap()
            .is_none()
    );
    let retained_updates = list_queued_history_updates(
        &mut db,
        "container-metadata",
        &res.detached_retained_folder_id,
    )
    .unwrap();
    assert_eq!(retained_updates.len(), 1);
    let retained_doc = create_document(b"check-retained").unwrap();
    import_updates(
        &retained_doc,
        &[decode_base64(&retained_updates[0].update_data).unwrap()],
    )
    .unwrap();
    assert!(matches!(
        retained_doc.get_map("container").get("name"),
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s)))
            if s.as_str() == "Former Team Retained Folder"
    ));

    // Orphans must have `container_id IS NULL`.
    assert!(
        get_document_projection(&mut db, &res.document_local_ids.active_orphan)
            .unwrap()
            .unwrap()
            .container_id
            .is_none()
    );
    assert!(
        get_document_projection(&mut db, &res.document_local_ids.detached_orphan)
            .unwrap()
            .unwrap()
            .container_id
            .is_none()
    );

    // `remotely_purged` fixture carries terminal RemotelyPurged failure + preserved queued edit.
    let purged = get_document(
        &mut db,
        "documents",
        &res.document_local_ids.remotely_purged,
    )
    .unwrap()
    .unwrap();
    assert!(matches!(
        purged.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ));

    assert_local_notice_toggle_idempotent(&mut db, &clock, &base_input, &res);
}

fn assert_local_notice_toggle_idempotent(
    db: &mut impl StoragePort,
    clock: &FixedClock,
    base_input: &SeedSyncRefusalsLocalInput<'_>,
    first: &super::refusals::SeedSyncRefusalsLocalResult,
) {
    let with_notice = seed_sync_refusals_local(
        db,
        clock,
        &SeedSyncRefusalsLocalInput {
            include_local_sync_notice: true,
            ..*base_input
        },
    )
    .unwrap();
    assert_eq!(with_notice.fixture_count, 17);
    assert!(with_notice.notice_id.is_some());
    assert_eq!(with_notice.document_local_ids, first.document_local_ids);
    assert_eq!(
        with_notice.blocked_container_create_ids,
        first.blocked_container_create_ids
    );
    assert_eq!(
        count_rows(db, r#"SELECT COUNT(*) FROM "local_sync_notices""#),
        1
    );
    let stripped = seed_sync_refusals_local(db, clock, base_input).unwrap();
    assert_eq!(stripped.fixture_count, 16);
    assert!(stripped.notice_id.is_none());
    assert_eq!(
        count_rows(db, r#"SELECT COUNT(*) FROM "local_sync_notices""#),
        0
    );
    assert!(default_sync_refusals_guide_text().contains("Sync Refusals Guide"));
}

struct CollabRegistrar {
    collab: UserActor,
    seen_keys: Vec<String>,
}

impl MemberRegistrar for CollabRegistrar {
    fn register_member(&mut self, recovery_key: &str) -> Result<RegisteredSeedMember, SeedError> {
        self.seen_keys.push(recovery_key.to_owned());
        Ok(RegisteredSeedMember {
            created: true,
            user_id: self.collab.author.signer_user_id.clone(),
            organization_id: self.collab.author.organization_id.clone(),
            device_id: self.collab.author.signer_device_id.clone(),
            signing_public_key: self.collab.author.signer_public_key.clone(),
            encapsulation_public_key: self.collab.target.public_key.clone(),
            user_encryption_public_key: self.collab.target.public_key.clone(),
            user_device_state_hash: self.collab.target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(self.collab.target.user_key_epoch),
        })
    }
}

pub(super) fn seed_owner_trash_container(db: &mut impl StoragePort) {
    seed_container(db, "ctr-root", "org-owner", None, true);
    upsert_container(
        db,
        &ContainerRecord {
            id: "ctr-trash".to_owned(),
            organization_id: "org-owner".to_owned(),
            parent_id: Some("ctr-root".to_owned()),
            system_slot: Some(derive_organization_trash_system_slot("org-owner")),
            metadata_document_id: Some("meta-ctr-trash".to_owned()),
            effective_access_level: "admin".to_owned(),
            display_name: Some(TRASH_CONTAINER_NAME.to_owned()),
            icon: Some(TRASH_CONTAINER_ICON.to_owned()),
            root_lane_member: false,
            local_created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            server_created_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-04-01T00:00:00.000Z".to_owned()),
        },
    )
    .unwrap();
}

fn assert_remote_owner_refusals(
    db: &mut impl StoragePort,
    owner_res: &super::refusals::SeedSyncRefusalsOwnerRemoteResult,
) {
    assert_eq!(owner_res.trash_container_id, "ctr-trash");
    assert_eq!(
        get_container(db, &owner_res.sync_refusals_folder_id)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some(super::refusals::SYNC_REFUSALS_FOLDER_NAME)
    );
    assert_eq!(
        get_container(db, &owner_res.trashed_folder_id)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some(super::refusals::TRASHED_FOLDER_NAME)
    );
    assert_ne!(
        owner_res.sync_refusals_folder_id,
        owner_res.trashed_folder_id
    );
    assert_ne!(
        owner_res.guide_document_id,
        owner_res.trashed_note_document_id
    );
}

#[test]
fn remote_sync_refusals_owner_and_readonly_collaborator_succeed() {
    let dir = TempTestDir::new("seed-sync-refusals-remote");
    let mut db = open_chacha_db(&dir, "remote.db", 71);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(73);
    let clock = FixedClock(1_775_001_600_000);
    let owner = UserActor::new(&mut rng, "org-owner", "user-owner", "dev-owner");
    let collab = UserActor::new(&mut rng, "org-collab", "user-collab", "dev-collab");

    let root = make_root_plan(&mut rng, "org-owner", "ctr-root", &owner);
    let trash = make_root_plan(&mut rng, "org-owner", "ctr-trash", &owner);
    seed_owner_trash_container(&mut db);

    let mut ctr_states: BTreeMap<String, (Value, Value)> = BTreeMap::new();
    let mut http = DynamicMockHttp::new(move |req: &HttpRequest| {
        handle_refusal_remote_http(req, &mut ctr_states)
    });
    let mut client = authed_mock_client(&mut http, &clock);
    let owner_keys = owner.caller_keys();
    let owner_targets = StringMap::from([("user-owner".to_owned(), owner.target.clone())]);
    let empty_groups = StringMap::new();
    let owner_signers = signer_keys_for(&[&owner]);
    let owner_ctx = make_ctx(
        &owner,
        &owner_keys,
        &owner_targets,
        &empty_groups,
        &owner_signers,
    );
    let mut held = HeldProjectionCitations::default();

    let owner_res = seed_sync_refusals_owner_remote(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &mut held,
        SeedSyncRefusalsRemoteInput {
            organization_id: "org-owner",
            root_id: "ctr-root",
            root_projection: root.writer_projection,
            trash_projection: trash.writer_projection,
            signing_private_key: &[21_u8; 32],
            guide_text: None,
            mutation_ctx: owner_ctx,
            known_keks: StringMap::new(),
        },
    )
    .unwrap();
    assert_remote_owner_refusals(&mut db, &owner_res);

    verify_collaborator_share_and_db_isolation(
        &dir,
        &mut db,
        &mut client,
        &mut rng,
        &owner,
        &collab,
    );
}

fn verify_collaborator_share_and_db_isolation<H: tearleads_client::ports::HttpPort>(
    dir: &TempTestDir,
    owner_db: &mut impl StoragePort,
    client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
    rng: &mut TestRng,
    owner: &UserActor,
    collab: &UserActor,
) {
    let crypto = PureRustBulkCrypto;
    let empty_groups = StringMap::new();
    let collab_root = make_root_plan(rng, "org-collab", "ctr-collab-root", collab);
    let collab_keys = collab.caller_keys();
    let collab_targets = StringMap::from([
        ("user-collab".to_owned(), collab.target.clone()),
        ("user-owner".to_owned(), owner.target.clone()),
    ]);
    let collab_signers = signer_keys_for(&[collab]);
    let collab_ctx = make_ctx(
        collab,
        &collab_keys,
        &collab_targets,
        &empty_groups,
        &collab_signers,
    );
    let mut registrar = CollabRegistrar {
        collab: UserActor::new(rng, "org-collab", "user-collab", "dev-collab"),
        seen_keys: Vec::new(),
    };
    let mut collab_held = HeldProjectionCitations::default();
    let mut collaborator_known_keks = StringMap::new();
    let collab_input = SeedReadOnlyCollaboratorInput {
        owner_signing_private_key: &[21_u8; 32],
        owner_target: &owner.target,
        collab_root_id: "ctr-collab-root",
        collab_root_projection: &collab_root.writer_projection,
        collab_signing_private_key: &[22_u8; 32],
        collab_mutation_ctx: &collab_ctx,
    };
    // Passing the owner's DB instead of a collaborator-scoped DB must be refused.
    let mut wrong_lane = SyncLanePorts::new(owner_db, client, &crypto, rng, &mut collab_held);
    assert!(matches!(
        seed_read_only_collaborator_refusal_share(
            &mut wrong_lane,
            &mut registrar,
            &collab_input,
            &mut collaborator_known_keks,
        ),
        Err(SeedError::InvalidSpec(_))
    ));

    let mut collab_db = open_chacha_db(dir, "collab.db", 75);
    seed_container(&mut collab_db, "ctr-collab-root", "org-collab", None, true);
    let mut collab_lane =
        SyncLanePorts::new(&mut collab_db, client, &crypto, rng, &mut collab_held);
    let collab_res = seed_read_only_collaborator_refusal_share(
        &mut collab_lane,
        &mut registrar,
        &collab_input,
        &mut collaborator_known_keks,
    )
    .unwrap();
    assert_eq!(collab_res.collaborator_user_id, "user-collab");
    assert!(
        get_container(owner_db, &collab_res.read_only_shared_folder_id)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        get_container(&mut collab_db, &collab_res.read_only_shared_folder_id)
            .unwrap()
            .unwrap()
            .display_name
            .as_deref(),
        Some(super::refusals::READ_ONLY_SHARED_FOLDER_NAME)
    );
    assert_eq!(registrar.seen_keys.len(), 1);
    assert_eq!(
        registrar
            .seen_keys
            .first()
            .unwrap()
            .split_whitespace()
            .count(),
        24
    );
}

fn handle_refusal_remote_http(
    req: &HttpRequest,
    ctr_states: &mut BTreeMap<String, (Value, Value)>,
) -> HttpResponse {
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let ctr_req = &body["container"];
        let parent_id = ctr_req["body"]["parentContainerId"].as_str();
        let ctr_ack = ack_from_mutation_request(ctr_req, None, None, parent_id, None);
        let cid = ctr_ack["containerId"].as_str().unwrap().to_owned();
        let ev_hash = hex_lower(&keying_domain_hash(
            KeyingHashDomain::AccessEvent,
            &parse_canonical_json(&serde_json::to_string(&ctr_req["event"]).unwrap()).unwrap(),
        ));
        let state = json!({
            "version": 1,
            "containerId": cid,
            "organizationId": ctr_req["event"]["organizationId"],
            "epoch": 1,
            "previousManifestHash": Value::Null,
            "eventHash": ev_hash,
            "parentContainerId": ctr_req["body"]["parentContainerId"],
            "parentManifestHash": ctr_req["body"]["parentManifestHash"],
            "metadataDocumentId": ctr_req["body"]["metadataDocumentId"],
            "systemSlot": Value::Null,
            "containerKeyEpochId": ctr_req["body"]["containerKeyEpochId"],
            "containerKeyPublicKey": ctr_req["body"]["containerKeyPublicKey"],
            "directGrants": ctr_req["body"]["directGrants"],
            "referencedPrincipalHeads": ctr_req["body"]["referencedPrincipalHeads"],
            "referencedUserDeviceHeads": ctr_req["body"]["referencedUserDeviceHeads"],
        });
        ctr_states.insert(cid, (state, ctr_req["keyring"].clone()));
        return status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        );
    }
    if req.url.ends_with("/move") || req.url.ends_with("/share") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["event"]["objectId"].as_str().unwrap();
        let (prev_state, prev_kr) = ctr_states.get(cid).unwrap();
        let kr_opt = (!prev_kr.is_null()).then_some(prev_kr);
        let ack = ack_from_mutation_request(&body, Some(prev_state), kr_opt, None, None);
        return status_resp(200, &ack);
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        return handle_document_sync_ack(req);
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        return status_resp(201, &doc_create_ack(&body));
    }
    panic!("unexpected scripted URL in refusals test: {}", req.url);
}
