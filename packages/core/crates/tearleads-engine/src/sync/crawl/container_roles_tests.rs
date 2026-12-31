//! A folder's role and name document come from its signed head, not a listing.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::{
    container_roles::{
        find_container_role_claim, is_container_role_claimed, list_claimed_child_roles,
        save_container_role_claim,
    },
    containers::{ContainerRecord, delete_containers_cascade, get_container, upsert_container},
    documents::{get_document, upsert_document},
    watermarks::ContainerSyncLane,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use super::{confirm_signed_container, is_listed_role_known, parse_signed_container_state};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::crawl::{
    containers_apply::{PageApplication, ParentLanePageApplyOptions, apply_parent_lane_page},
    containers_types::ParentLaneCrawlOutcome,
};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::steps::{
    doc::step_doc_pull_dek::ensure_verified_document_placeholder_projection,
    policy::{
        step_projection::{FetchVerifiedProjectionStep, ProjectionTarget},
        step_projection_codec::decode_projection_query_result,
    },
    step_machine_attach_security_tests::{sec_deps, sec_json_resp},
    step_machine_repair_fixture::{TestActor, build_stale_ancestor_doc_fixture},
};
use crate::sync::{
    container_restorations::containers_batch_entry::LatePages,
    containers_wire::ContainerSummaryWire, executor::DefaultSyncLaneExecutor,
    step_doc::DocumentSyncStepMachine, step_http::SyncStepProgress,
};
use crate::test_support::{TestRng, seed_container, seed_document_stub};

pub(super) const NOW: &str = "2026-12-19T00:00:00.000Z";
pub(super) const TRASH: &str = "sys_v1_trash";
const CONTACTS: &str = "sys_v1_contacts";

/// A database that holds only the root folder.
pub(super) fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    seed_container(&mut db, "root", "org-1", None, true);
    db
}

pub(super) fn listed(slot: Option<&str>, document_id: &str) -> ContainerSummaryWire {
    ContainerSummaryWire {
        id: "folder".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some("root".to_owned()),
        effective_access_level: "admin".to_owned(),
        metadata_document_id: document_id.to_owned(),
        system_slot: slot.map(str::to_owned),
        has_child_containers: false,
        metadata_update_count: 0,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    }
}

/// Applies a listing of the folder and returns the names it asks to read.
pub(super) fn list(
    db: &mut NativeSqliteConnection,
    slot: Option<&str>,
    document_id: &str,
) -> Vec<(String, String)> {
    list_under(db, "root", listed(slot, document_id))
}

pub(super) fn list_under(
    db: &mut NativeSqliteConnection,
    parent_id: &str,
    item: ContainerSummaryWire,
) -> Vec<(String, String)> {
    list_page(db, parent_id, item, false)
}

/// A page without a watermark lists everything again, also what has not changed.
pub(super) fn list_page(
    db: &mut NativeSqliteConnection,
    parent_id: &str,
    mut item: ContainerSummaryWire,
    skip_watermark_write: bool,
) -> Vec<(String, String)> {
    item.parent_id = Some(parent_id.to_owned());
    let (lane, none) = (
        ContainerSyncLane::Parent(item.parent_id.clone()),
        StringSet::new(),
    );
    let opts = ParentLanePageApplyOptions {
        lane_key: &lane,
        expected_parent_id: Some(parent_id),
        next_watermark: None,
        revalidation_revision: "rev-1",
        now_iso: NOW,
        skip_watermark_write,
        paused_org_ids: &none,
        extra_preserved_root_ids: &none,
        removals_at_request: None,
        late_pages: LatePages::AskAgain(0),
    };
    let mut out = ParentLaneCrawlOutcome::default();
    let res = apply_parent_lane_page(db, &opts, &[item], &[], &mut out, &mut Vec::new()).unwrap();
    assert_eq!(res, PageApplication::Applied);
    out.metadata_sync_container_ids
}

pub(super) fn signed_state(parent_id: &str, slot: Option<&str>) -> Value {
    json!({
        "containerId": "folder", "organizationId": "org-1", "parentContainerId": parent_id,
        "metadataDocumentId": "meta-signed", "systemSlot": slot,
    })
}

pub(super) fn folder(db: &mut NativeSqliteConnection) -> ContainerRecord {
    get_container(db, "folder").unwrap().unwrap()
}

pub(super) fn claim(db: &mut NativeSqliteConnection) -> Option<String> {
    find_container_role_claim(db, "folder").unwrap()
}

/// Stores the folder's name as read from `document_id`, with its verified head.
pub(super) fn read_name(db: &mut NativeSqliteConnection, document_id: &str) {
    seed_document_stub(db, CONTAINER_METADATA_APP_KIND, "folder", document_id);
    let mut name = get_document(db, CONTAINER_METADATA_APP_KIND, "folder")
        .unwrap()
        .unwrap();
    "v1".clone_into(&mut name.snapshot_end_version);
    name.access_state_hash = Some("a".repeat(64));
    let _ = upsert_document(db, &name).unwrap();
}

fn confirm_root(db: &mut NativeSqliteConnection, slot: Option<&str>) {
    let state = signed_state("root", slot);
    confirm_signed_container(db, &parse_signed_container_state(&state).unwrap(), NOW).unwrap();
}

#[test]
fn a_listed_role_is_a_claim_until_the_signed_head_confirms_it() {
    let mut db = open_db();
    let reads = list(&mut db, Some(TRASH), "meta-signed");
    assert_eq!(folder(&mut db).system_slot, None);
    assert_eq!(claim(&mut db).as_deref(), Some(TRASH));
    assert_eq!(reads, [("folder".to_owned(), "meta-signed".to_owned())]);
    let claims = list_claimed_child_roles(&mut db, Some("root")).unwrap();
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].system_slot, TRASH);

    confirm_root(&mut db, Some(TRASH));
    assert_eq!(folder(&mut db).system_slot.as_deref(), Some(TRASH));
    assert_eq!(claim(&mut db), None);
}

#[test]
fn a_signed_head_refutes_a_listed_role() {
    let mut db = open_db();
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    confirm_root(&mut db, None);
    assert_eq!(folder(&mut db).system_slot, None);
    assert_eq!(claim(&mut db), None);

    // The folder's name was read, so a repeated lie opens nothing again.
    read_name(&mut db, "meta-signed");
    let reads = list(&mut db, Some(TRASH), "meta-other");
    assert_eq!(reads, [] as [(String, String); 0]);
    assert_eq!(claim(&mut db), None);
    let held = folder(&mut db);
    assert_eq!(held.system_slot, None);
    assert_eq!(held.metadata_document_id.as_deref(), Some("meta-signed"));
}

#[test]
fn a_signed_head_replaces_a_role_that_an_older_version_took_from_a_listing() {
    let mut db = open_db();
    let _ = list(&mut db, None, "meta-listed");
    let mut held = folder(&mut db);
    held.system_slot = Some(TRASH.to_owned());
    upsert_container(&mut db, &held).unwrap();

    confirm_root(&mut db, None);
    let held = folder(&mut db);
    assert_eq!(held.system_slot, None);
    assert_eq!(held.metadata_document_id.as_deref(), Some("meta-signed"));
}

/// The signed document can have the same key epoch as the listed one.
#[test]
fn a_corrected_folder_keeps_no_key_of_the_listed_document() {
    let mut db = open_db();
    let _ = list(&mut db, None, "meta-listed");
    for (read_from, is_kept) in [("meta-signed", true), ("meta-listed", false)] {
        read_name(&mut db, read_from);
        let store = |sql: &str| SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        };
        let write = r#"UPDATE "documents" SET content_key_bundle = '{"contentKeyEpoch":1}'"#;
        let _ = db.exec(&store(write)).unwrap();
        confirm_root(&mut db, None);
        let read = r#"SELECT document_id FROM "documents" WHERE content_key_bundle IS NOT NULL"#;
        let kept = db.exec(&store(read)).unwrap().rows.len();
        assert_eq!(kept, usize::from(is_kept), "{read_from}");
    }
}

/// No refresh waits for a claim elsewhere, so nothing would end the refusal.
#[test]
fn a_role_claimed_in_another_folder_holds_no_folder_up() {
    let mut db = open_db();
    seed_container(&mut db, "shared", "org-1", Some("root"), true);
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    let is_claimed =
        |db: &mut _, parent: &str| is_container_role_claimed(db, "org-1", parent, TRASH).unwrap();
    assert!(is_claimed(&mut db, "root"));
    assert!(!is_claimed(&mut db, "shared"));

    let mut among_roots = folder(&mut db);
    among_roots.parent_id = None;
    upsert_container(&mut db, &among_roots).unwrap();
    assert!(is_claimed(&mut db, "shared"));
}

#[test]
fn a_listing_neither_takes_nor_changes_a_role_that_is_held() {
    let mut db = open_db();
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    confirm_root(&mut db, Some(TRASH));
    for slot in [None, Some(CONTACTS)] {
        let _ = list(&mut db, slot, "meta-signed");
        assert_eq!(folder(&mut db).system_slot.as_deref(), Some(TRASH));
        assert_eq!(claim(&mut db), None);
    }
}

#[test]
fn a_folder_without_its_name_document_is_no_answer_to_a_name_query() {
    let mut db = open_db();
    let mut check = |answer: Value| {
        ensure_verified_document_placeholder_projection(
            &mut db,
            CONTAINER_METADATA_APP_KIND,
            "folder",
            "meta-wrong",
            crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&answer),
            NOW,
        )
    };
    let name_of = |folder: &str, named: &str| {
        let head = json!({ "containerId": folder, "metadataDocumentId": named });
        json!({
            "documentManifest": {}, "authorizingContainerPaths": [{ "path": [{ "state": head }] }],
        })
    };
    assert!(check(name_of("folder", "meta-wrong")).unwrap());
    for wrong in [
        json!({ "path": [] }),
        name_of("another", "meta-wrong"),
        name_of("folder", "meta-signed"),
    ] {
        let refused = check(wrong).unwrap_err().to_string();
        assert!(refused.contains("another metadata document"), "{refused}");
    }
}

#[test]
fn a_later_listing_replaces_what_an_unproven_one_said() {
    let mut db = open_db();
    let _ = list(&mut db, Some(TRASH), "meta-wrong");
    let reads = list(&mut db, None, "meta-signed");
    assert_eq!(claim(&mut db), None);
    assert_eq!(reads, [("folder".to_owned(), "meta-signed".to_owned())]);
    assert_eq!(
        folder(&mut db).metadata_document_id.as_deref(),
        Some("meta-signed")
    );
}

/// A listing can predict the id of a system folder that exists only here.
#[test]
fn a_listed_folder_with_the_id_of_a_local_system_folder_is_unproven() {
    for listed_slot in [Some(TRASH), None] {
        let mut db = open_db();
        seed_container(&mut db, "folder", "org-1", Some("root"), false);
        let mut local = folder(&mut db);
        local.system_slot = Some(TRASH.to_owned());
        (local.server_created_at, local.server_updated_at) = (None, None);
        upsert_container(&mut db, &local).unwrap();
        read_name(&mut db, "meta-folder");

        let asked = list(&mut db, listed_slot, "meta-signed");

        assert_eq!(asked, [("folder".to_owned(), "meta-signed".to_owned())]);
        assert_eq!(folder(&mut db).system_slot, None);
        assert_eq!(claim(&mut db).as_deref(), Some(TRASH));
        confirm_root(&mut db, Some(TRASH));
        assert_eq!(folder(&mut db).system_slot.as_deref(), Some(TRASH));
    }
}

#[test]
fn a_listed_role_is_looked_into_once() {
    let mut db = open_db();
    let _ = list(&mut db, None, "meta-signed");
    let is_known = |db: &mut _, slot| {
        let held = get_container(db, "folder").unwrap().unwrap();
        is_listed_role_known(db, &held, slot).unwrap()
    };
    assert!(is_known(&mut db, None));
    assert!(!is_known(&mut db, Some(TRASH)));
    save_container_role_claim(&mut db, "folder", Some(TRASH)).unwrap();
    assert!(is_known(&mut db, Some(TRASH)));
    assert!(!is_known(&mut db, Some(CONTACTS)));
    save_container_role_claim(&mut db, "folder", None).unwrap();
    read_name(&mut db, "meta-signed");
    assert!(is_known(&mut db, Some(TRASH)), "its signed head was read");
}

#[test]
fn a_deleted_folder_leaves_no_claim() {
    let mut db = open_db();
    let _ = list(&mut db, Some(TRASH), "meta-signed");
    delete_containers_cascade(&mut db, &["folder"]).unwrap();
    assert_eq!(claim(&mut db), None);
}

pub(super) const ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
pub(super) const USER_ID: &str = "44444444-5555-4666-8777-888888888888";
pub(super) const DEVICE_ID: &str = "55555555-6666-4777-8888-999999999999";

/// Answers a name query for `ctr-leaf-direct` with "meta-wrong", a document
/// that the folder's signed head does not name.
pub(super) fn wrong_document_answer(rng: &mut TestRng, actor: &TestActor) -> Value {
    let (batch, _, _) = build_stale_ancestor_doc_fixture(rng, actor, ORG_ID, "meta-wrong", false);
    as_name_answer(batch)
}

/// The answer to a query for one document, as one for the name of the folder
/// `ctr-leaf-direct` that holds it.
pub(super) fn as_name_answer(mut batch: Value) -> Value {
    let mut name = batch["results"][0]["projection"].clone();
    let path = name["authorizingContainerPaths"][0].take();
    let _ = name
        .as_object_mut()
        .unwrap()
        .remove("authorizingContainerPaths");
    batch["results"] = json!([{
        "containerId": "ctr-leaf-direct", "projection": path, "metadataDocument": name,
    }]);
    batch
}

/// One request reads the names of many folders. A wrong document for one of
/// them is dropped, and the others still arrive.
#[test]
fn a_wrong_document_for_another_folder_in_the_answer_is_dropped() {
    let actor = TestActor::new(98, ORG_ID, USER_ID, DEVICE_ID);
    let mut batch = wrong_document_answer(&mut TestRng(0x98), &actor);
    let mut other = batch["results"][0].take();
    let honest = other
        .to_string()
        .replace("meta-wrong", "meta-ctr-leaf-direct");
    other["containerId"] = json!("ctr-other");
    other["projection"]["containerId"] = json!("ctr-other");
    batch["results"] = json!([serde_json::from_str::<Value>(&honest).unwrap(), other]);
    let target = ProjectionTarget::ContainerMetadata {
        container_id: "ctr-leaf-direct".to_owned(),
        document_id: "meta-ctr-leaf-direct".to_owned(),
        extra_containers: vec![("ctr-other".to_owned(), "meta-wrong".to_owned())],
    };
    let held = HeldProjectionCitations::default();
    let wire =
        crate::sync::steps::policy::parse::step_projection_parse::ProjectionQueryResponseWire::from_wire(
            &batch,
        );
    let (name, others, _) = decode_projection_query_result(&target, wire, &held).unwrap();
    assert_eq!(name["documentId"], "meta-ctr-leaf-direct");
    let ids: Vec<&str> = others.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(ids, ["ctr-leaf-direct", "ctr-other"]);
}

/// The listing named another document than the signed head. The answer to the
/// name query holds that head, so the folder is corrected at once.
#[test]
fn an_answer_for_the_wrong_document_still_corrects_the_folder() {
    let actor = TestActor::new(97, ORG_ID, USER_ID, DEVICE_ID);
    let mut rng = TestRng(0x97);
    let batch = wrong_document_answer(&mut rng, &actor);

    let mut db = open_db();
    seed_container(&mut db, "ctr-leaf-direct", ORG_ID, Some("ctr-mid"), false);
    let mut held = get_container(&mut db, "ctr-leaf-direct").unwrap().unwrap();
    held.metadata_document_id = Some("meta-wrong".to_owned());
    upsert_container(&mut db, &held).unwrap();
    save_container_role_claim(&mut db, "ctr-leaf-direct", Some(TRASH)).unwrap();

    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys.clone(), "note", 7);
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(USER_ID, DEVICE_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let (mut citations, mut warmed) = (HeldProjectionCitations::default(), StringSet::new());
    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut citations);
    let mut step = FetchVerifiedProjectionStep::container_metadata_batch(
        "ctr-leaf-direct",
        "meta-wrong",
        Vec::new(),
    );
    let asked = step.step(&mut deps, None, &mut warmed).unwrap();
    assert!(matches!(asked, SyncStepProgress::NeedHttp(_)));
    let answer = sec_json_resp(200, &batch);
    let done = step.step(&mut deps, Some(Ok(answer)), &mut warmed).unwrap();
    let SyncStepProgress::Done(projection) = done else {
        panic!("expected the verified folder");
    };
    assert!(
        projection.get("documentManifest").is_none(),
        "the document of another folder is not handed on"
    );

    let held = get_container(&mut db, "ctr-leaf-direct").unwrap().unwrap();
    assert_eq!(
        held.metadata_document_id.as_deref(),
        Some("meta-ctr-leaf-direct")
    );
    assert_eq!(held.system_slot, None);
    let left = find_container_role_claim(&mut db, "ctr-leaf-direct").unwrap();
    assert_eq!(left, None);
}

/// Starts to read the name of `container_id`, for which an earlier request
/// already read the document that `ctr-leaf-direct` is named by. Returns the
/// first request, and the claim that is left.
fn start_with_a_held_name(container_id: &str) -> (String, Option<String>) {
    let actor = TestActor::new(96, ORG_ID, USER_ID, DEVICE_ID);
    let (mut rng, name_id) = (TestRng(0x96), "meta-ctr-leaf-direct");
    let (batch, _, _) = build_stale_ancestor_doc_fixture(&mut rng, &actor, ORG_ID, name_id, false);
    let mut db = open_db();
    seed_container(&mut db, container_id, ORG_ID, Some("ctr-mid"), false);
    let mut held = get_container(&mut db, container_id).unwrap().unwrap();
    held.metadata_document_id = Some(name_id.to_owned());
    upsert_container(&mut db, &held).unwrap();
    save_container_role_claim(&mut db, container_id, Some(TRASH)).unwrap();
    let target = ProjectionTarget::Document(name_id.to_owned());
    let mut citations = HeldProjectionCitations::default();
    let wire =
        crate::sync::steps::policy::parse::step_projection_parse::ProjectionQueryResponseWire::from_wire(
            &batch,
        );
    let (name, _, _) = decode_projection_query_result(&target, wire, &citations).unwrap();
    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys.clone(), "note", 7);
    exec.insert_prefetched_doc_projection(name_id.to_owned(), name);

    let mut deps = sec_deps(&mut exec, &mut db, None, &mut rng, &mut citations);
    let mut step = DocumentSyncStepMachine::new(CONTAINER_METADATA_APP_KIND, container_id, name_id)
        .with_pull_only(true);
    let SyncStepProgress::NeedHttp(asked) = step.step(&mut deps, None).unwrap() else {
        panic!("expected a request");
    };
    let left = find_container_role_claim(&mut db, container_id).unwrap();
    (asked.url, left)
}

/// A listing can give two folders the same name document. Read for one of them,
/// it verifies, but it says nothing about the other.
#[test]
fn a_name_that_was_read_for_another_folder_is_not_taken() {
    let (asked, left) = start_with_a_held_name("ctr-other");
    assert!(
        asked.ends_with("/containers/writer-projections/query"),
        "the folder's own head is read: {asked}"
    );
    assert_eq!(left.as_deref(), Some(TRASH));
}

/// The listing arrived after the name was read, so nothing else would settle
/// what it claims.
#[test]
fn a_name_that_is_held_settles_the_listed_role() {
    let (asked, left) = start_with_a_held_name("ctr-leaf-direct");
    assert!(!asked.contains("writer-projections"), "read twice: {asked}");
    assert_eq!(left, None);
}
