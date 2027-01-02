//! What was queued for a folder that only looked like a system folder does not
//! go there once its signed head is known.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{
    delete_containers_cascade, get_container, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentSyncFailure, REFUTED_FOLDER_ROLE_REFUSAL_CODE, get_document,
    get_document_projection, list_document_container_links, replace_document_container_links,
    upsert_document, upsert_document_projection,
};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    PLACEMENT_RECONCILED_HOLD_KIND, list_local_sync_notices,
};
use tearleads_client::repos::refuted_container_roles::{
    is_slot_seeking_signed_owner, list_parents_seeking_refuted_roles,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, save_container_sync_watermark,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::editing::{
    CreateChildContainerInput, DOCUMENTS_APP_KIND, EnsureSystemContainerInput, RelinkDocumentInput,
    SystemFolder, create_child_container, ensure_system_container, move_container,
    release_held_documents, relink_document,
};
use crate::sync::SyncError;
use crate::sync::crawl::containers::container_roles::confirm_signed_container;
use crate::sync::documents::document_link_set_helpers::settle_or_propagate_placement_error;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::tests::sync_container_test_helpers::UserActor;
use crate::test_support::{TestRng, seed_container, seed_document_stub};

pub(in crate::sync) const NOW: &str = "2026-12-19T00:00:00.000Z";
pub(crate) const LATER: &str = "2026-12-19T00:00:01.000Z";
pub(crate) const ROLE: &str = "sys_v1_role";

/// A device that stored a false role for `looks-real`, as an older version did.
pub(crate) fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    seed_container(&mut db, "root", "org-1", None, true);
    for id in ["notes", "looks-real"] {
        seed_container(&mut db, id, "org-1", Some("root"), true);
    }
    set_role(&mut db, Some(ROLE));
    db
}

fn set_role(db: &mut NativeSqliteConnection, slot: Option<&str>) {
    let mut folder = get_container(db, "looks-real").unwrap().unwrap();
    folder.system_slot = slot.map(str::to_owned);
    upsert_container(db, &folder).unwrap();
}

pub(crate) fn add_note(
    db: &mut NativeSqliteConnection,
    server_id: Option<&str>,
    container_id: &str,
) {
    seed_document_stub(db, DOCUMENTS_APP_KIND, "note", "doc-note");
    let mut note = get_document(db, DOCUMENTS_APP_KIND, "note")
        .unwrap()
        .unwrap();
    note.document_id = server_id.map(str::to_owned);
    let _ = upsert_document(db, &note).unwrap();
    upsert_document_projection(
        db,
        &DocumentProjectionRecord {
            local_id: "note".to_owned(),
            document_id: server_id.map(str::to_owned),
            container_id: Some(container_id.to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: "Note".to_owned(),
            updated_at: NOW.to_owned(),
        },
        "",
        None,
    )
    .unwrap();
    if let Some(id) = server_id {
        replace_document_container_links(db, id, &[container_id], NOW).unwrap();
    }
}

fn queue_move(db: &mut NativeSqliteConnection) {
    let moved = relink_document(
        db,
        &mut TestRng(7),
        &RelinkDocumentInput {
            local_id: Some("note"),
            document_id: None,
            target_container_id: Some("looks-real"),
            source_container_id: Some("notes"),
            add_container_ids: &[],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: NOW,
        },
    )
    .unwrap();
    assert_eq!(moved.primary_container_id, "looks-real");
}

pub(in crate::sync) fn read_head_of(
    db: &mut NativeSqliteConnection,
    container_id: &str,
    slot: Option<&str>,
) {
    let state = json!({
        "containerId": container_id, "organizationId": "org-1", "parentContainerId": "root",
        "metadataDocumentId": format!("meta-{container_id}"), "systemSlot": slot,
    });
    let parsed =
        crate::sync::crawl::places::roles_parse::parse_signed_container_state(&state).unwrap();
    confirm_signed_container(db, &parsed, LATER).unwrap();
}

/// Commits the signed head of `looks-real`, which gives it the role `slot`.
fn read_signed_head(db: &mut NativeSqliteConnection, slot: Option<&str>) {
    read_head_of(db, "looks-real", slot);
}

pub(in crate::sync) fn assert_refuted_intent(intent: &LocalIntentRecord) {
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Blocked);
    assert_eq!(
        intent.failure_code.as_deref(),
        Some(REFUTED_FOLDER_ROLE_REFUSAL_CODE)
    );
}

pub(in crate::sync) fn queued_move(db: &mut NativeSqliteConnection) -> LocalIntentRecord {
    get_local_intent(db, LocalIntentLane::DocumentPlacement, "doc-note")
        .unwrap()
        .unwrap()
}

pub(in crate::sync) fn shown_in(db: &mut NativeSqliteConnection) -> Option<String> {
    get_document_projection(db, "note")
        .unwrap()
        .unwrap()
        .container_id
}

fn hold_code(db: &mut NativeSqliteConnection) -> Option<String> {
    match get_document(db, DOCUMENTS_APP_KIND, "note")
        .unwrap()
        .unwrap()
        .sync_failure
    {
        DocumentSyncFailure::Failed { code, .. } => code,
        _ => None,
    }
}

#[test]
fn a_queued_delete_goes_back_when_the_folder_is_not_the_trash() {
    let mut db = open_db();
    add_note(&mut db, Some("doc-note"), "notes");
    queue_move(&mut db);
    read_signed_head(&mut db, None);
    assert_eq!(
        get_container(&mut db, "looks-real")
            .unwrap()
            .unwrap()
            .system_slot,
        None
    );
    assert_eq!(shown_in(&mut db).as_deref(), Some("notes"));
    assert_eq!(
        list_document_container_links(&mut db, "doc-note").unwrap(),
        ["notes"]
    );
    let intent = queued_move(&mut db);
    assert_refuted_intent(&intent);
    assert!(matches!(
        intent.hold,
        LocalIntentHold::Held { ref kind, .. } if kind == PLACEMENT_RECONCILED_HOLD_KIND
    ));
}

#[test]
fn a_delete_that_cannot_go_back_is_not_sent_either() {
    let mut db = open_db();
    add_note(&mut db, Some("doc-note"), "notes");
    queue_move(&mut db);
    delete_containers_cascade(&mut db, &["notes"]).unwrap();
    read_signed_head(&mut db, None);
    assert_eq!(
        queued_move(&mut db).sync_status,
        LocalIntentSyncStatus::Blocked
    );
    assert_eq!(
        shown_in(&mut db).as_deref(),
        Some("looks-real"),
        "still visible"
    );
}

#[test]
fn a_confirmed_role_leaves_queued_work_alone() {
    let mut db = open_db();
    add_note(&mut db, Some("doc-note"), "notes");
    queue_move(&mut db);
    read_signed_head(&mut db, Some(ROLE));
    assert_eq!(
        queued_move(&mut db).sync_status,
        LocalIntentSyncStatus::Pending
    );
    assert_eq!(shown_in(&mut db).as_deref(), Some("looks-real"));
}

#[test]
fn a_move_into_an_ordinary_folder_is_not_affected() {
    let mut db = open_db();
    set_role(&mut db, None);
    add_note(&mut db, Some("doc-note"), "notes");
    queue_move(&mut db);
    read_signed_head(&mut db, None);
    assert_eq!(
        queued_move(&mut db).sync_status,
        LocalIntentSyncStatus::Pending
    );
}

#[test]
fn a_new_contact_waits_for_the_real_folder_and_then_moves_there() {
    let mut db = open_db();
    add_note(&mut db, None, "looks-real");
    read_signed_head(&mut db, None);
    assert_eq!(
        hold_code(&mut db).as_deref(),
        Some(REFUTED_FOLDER_ROLE_REFUSAL_CODE)
    );
    assert_eq!(
        shown_in(&mut db).as_deref(),
        Some("looks-real"),
        "still visible"
    );

    // Another system folder is not what it waits for.
    let mut rng = TestRng(9);
    let mut ensure = |slot: &str| {
        let input = EnsureSystemContainerInput {
            local_copy_id: None,
            parent_id: "root",
            organization_id: "org-1",
            system_slot: slot,
            name: "Contacts",
            icon: None,
            defer_remote_sync: true,
            promote_local_only: false,
            await_parent_listing: false,
            runtime_seed: "seed-1",
            user_id: None,
            now_iso: LATER,
        };
        ensure_system_container(&mut db, &mut rng, &input, None).unwrap()
    };
    assert!(!ensure("sys_v1_other").documents_moved);
    let made = ensure(ROLE);
    assert!(made.documents_moved);
    assert!(!ensure(ROLE).documents_moved, "only once");
    assert_eq!(
        shown_in(&mut db).as_deref(),
        Some(made.container.id.as_str())
    );
    assert_eq!(hold_code(&mut db), None, "it can be sent");
}

/// The account's real folder can also arrive after the false one was refuted.
#[test]
fn a_new_contact_moves_to_a_folder_whose_signed_head_has_the_role() {
    let mut db = open_db();
    add_note(&mut db, None, "looks-real");
    read_signed_head(&mut db, None);
    seed_container(&mut db, "real", "org-1", Some("root"), true);
    let real = |organization_id| SystemFolder {
        container_id: "real",
        organization_id,
        system_slot: ROLE,
    };
    let mut release = |organization_id| {
        release_held_documents(&mut db, &mut TestRng(9), &real(organization_id), LATER).unwrap()
    };
    assert!(!release("org-2"), "another organization's folder");
    assert!(release("org-1"));
    assert_eq!(shown_in(&mut db).as_deref(), Some("real"));
}

#[test]
fn a_queued_folder_delete_goes_back_when_the_folder_is_not_the_trash() {
    let mut db = open_db();
    let _ = move_container(&mut db, &mut TestRng(11), "notes", "looks-real", NOW).unwrap();
    assert_eq!(
        get_container(&mut db, "notes")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("looks-real")
    );
    read_signed_head(&mut db, None);
    assert_eq!(
        get_container(&mut db, "notes")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("root")
    );
    assert!(
        get_local_intent(&mut db, LocalIntentLane::ContainerMove, "notes")
            .unwrap()
            .is_none()
    );
    let notices = list_local_sync_notices(&mut db).unwrap();
    assert!(notices.iter().any(|n| {
        n.kind == "container_move_reverted"
            && n.object_id == "notes"
            && n.refusal_code == REFUTED_FOLDER_ROLE_REFUSAL_CODE
    }));
}

#[test]
fn a_queued_folder_move_that_cannot_go_back_is_parked() {
    let mut db = open_db();
    seed_container(&mut db, "parent", "org-1", Some("root"), true);
    seed_container(&mut db, "child", "org-1", Some("parent"), true);
    let _ = move_container(&mut db, &mut TestRng(12), "child", "looks-real", NOW).unwrap();
    delete_containers_cascade(&mut db, &["parent"]).unwrap();
    read_signed_head(&mut db, None);
    let intent = get_local_intent(&mut db, LocalIntentLane::ContainerMove, "child")
        .unwrap()
        .unwrap();
    assert_refuted_intent(&intent);
}

#[test]
fn a_queued_subfolder_create_under_a_refuted_role_is_parked() {
    let mut db = open_db();
    let created = create_child_container(
        &mut db,
        &mut TestRng(13),
        &CreateChildContainerInput {
            container_id: None,
            parent_id: "looks-real",
            organization_id: Some("org-1"),
            name: "Private subfolder",
            icon: None,
            system_slot: None,
            defer_remote_sync: false,
            await_parent_listing: false,
            runtime_seed: "seed-1",
            user_id: None,
            now_iso: NOW,
        },
    )
    .unwrap();
    read_signed_head(&mut db, None);
    let intent = get_local_intent(
        &mut db,
        LocalIntentLane::ContainerCreate,
        &created.container.id,
    )
    .unwrap()
    .unwrap();
    assert_refuted_intent(&intent);
}

#[test]
fn refuting_a_stored_role_clears_parent_watermark_and_seeks_signed_owner_once_per_decoy() {
    let mut db = open_db();
    seed_container(&mut db, "real", "org-1", Some("root"), true);
    seed_container(&mut db, "decoy", "org-1", Some("root"), true);
    let _ = save_container_sync_watermark(
        &mut db,
        &ContainerSyncLane::Parent(Some("root".to_owned())),
        &ContainerSyncWatermark {
            watermark_updated_at: NOW.to_owned(),
            watermark_id: "looks-real".to_owned(),
            updated_at: NOW.to_owned(),
        },
        Some(NOW),
    )
    .unwrap();

    read_signed_head(&mut db, None);

    assert_eq!(
        list_parents_seeking_refuted_roles(&mut db).unwrap(),
        ["root"]
    );
    assert!(!is_slot_seeking_signed_owner(&mut db, "org-1", "looks-real", ROLE).unwrap());
    assert!(is_slot_seeking_signed_owner(&mut db, "org-1", "real", ROLE).unwrap());
    assert!(is_slot_seeking_signed_owner(&mut db, "org-1", "decoy", ROLE).unwrap());

    // A lying server naming a decoy is verified once and never re-checked.
    save_container_role_claim(&mut db, "decoy", Some(ROLE)).unwrap();
    read_head_of(&mut db, "decoy", None);
    assert!(!is_slot_seeking_signed_owner(&mut db, "org-1", "decoy", ROLE).unwrap());
    assert!(is_slot_seeking_signed_owner(&mut db, "org-1", "real", ROLE).unwrap());

    // Once the real folder's signed head confirms the role, seeking ends.
    read_head_of(&mut db, "real", Some(ROLE));
    assert!(!is_slot_seeking_signed_owner(&mut db, "org-1", "notes", ROLE).unwrap());
    assert_eq!(
        list_parents_seeking_refuted_roles(&mut db).unwrap(),
        Vec::<String>::new()
    );
}

#[test]
fn withdrawal_failure_rolls_back_cleared_role_so_retry_still_withdraws() {
    let mut db = open_db();
    add_note(&mut db, Some("doc-note"), "notes");
    queue_move(&mut db);
    let exec_sql_plain = |db: &mut NativeSqliteConnection, sql: &str| {
        let _ = db
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    };
    exec_sql_plain(
        &mut db,
        r#"CREATE TEMP TRIGGER fail_refuted_insert BEFORE INSERT ON "refuted_container_roles"
           BEGIN SELECT RAISE(ABORT, 'injected withdrawal failure'); END"#,
    );
    let state = json!({
        "containerId": "looks-real", "organizationId": "org-1", "parentContainerId": "root",
        "metadataDocumentId": "meta-looks-real", "systemSlot": serde_json::Value::Null,
    });
    let parsed =
        crate::sync::crawl::places::roles_parse::parse_signed_container_state(&state).unwrap();
    assert!(confirm_signed_container(&mut db, &parsed, LATER).is_err());
    let stored = get_container(&mut db, "looks-real").unwrap().unwrap();
    assert_eq!(stored.system_slot.as_deref(), Some(ROLE));
    exec_sql_plain(&mut db, "DROP TRIGGER fail_refuted_insert");
    confirm_signed_container(&mut db, &parsed, LATER).unwrap();
    assert_refuted_intent(&queued_move(&mut db));
    assert_eq!(shown_in(&mut db).as_deref(), Some("notes"));
}

#[test]
fn partial_server_link_before_refuted_target_reconciles_to_server_links() {
    let mut db = open_db();
    seed_container(&mut db, "other", "org-1", Some("root"), true);
    add_note(&mut db, Some("doc-note"), "notes");
    let _ = relink_document(
        &mut db,
        &mut TestRng(19),
        &RelinkDocumentInput {
            local_id: Some("note"),
            document_id: None,
            target_container_id: Some("looks-real"),
            source_container_id: Some("notes"),
            add_container_ids: &["other".to_owned(), "looks-real".to_owned()],
            remove_container_ids: &[],
            replace_linked_containers: false,
            now_iso: NOW,
        },
    )
    .unwrap();
    let intent = queued_move(&mut db);
    let actor = UserActor::new(&mut TestRng(21), "org-1", "u-alice", "d-alice");
    let mut exec =
        DefaultSyncLaneExecutor::new(actor.author.clone(), actor.caller_keys(), "documents", 1);
    exec.prime_verified_doc_projection(
        "doc-note".to_owned(),
        json!({ "documentManifest": { "manifestHash": "mh-after-other",
            "state": { "documentId": "doc-note", "organizationId": "org-1", "epoch": 1,
                "linkedContainerIds": ["notes", "other"] } } }),
    );
    read_signed_head(&mut db, None);
    let parked = settle_or_propagate_placement_error(
        &exec,
        &mut db,
        &intent,
        SyncError::FolderRoleRefuted,
        LATER,
    )
    .unwrap();
    assert!(!parked);
    assert_eq!(
        list_document_container_links(&mut db, "doc-note").unwrap(),
        ["notes", "other"]
    );
}
