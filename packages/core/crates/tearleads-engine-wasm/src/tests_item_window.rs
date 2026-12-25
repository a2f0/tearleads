//! The pages of a folder: which items there are, in which order, and what of them waits.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_proto::engine::v1::window_item::Item;
use tearleads_proto::engine::v1::{
    ItemSyncState, ItemWindowSort, ListItemWindowRequest, ListItemWindowResponse, WindowItem,
};

use super::leading_refusal;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

fn run(h: &ProtoHarness, sql: &str) -> TestRes {
    let query = SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    };
    let _ = HostStoragePort::new(&h.host).exec(&query)?;
    Ok(())
}

fn with_rows(rows: &[&str]) -> TestRes<ProtoHarness> {
    let h = ProtoHarness::open_migrated()?;
    for sql in rows {
        run(&h, sql)?;
    }
    Ok(h)
}

fn list(h: &mut ProtoHarness, request: &ListItemWindowRequest) -> TestRes<ListItemWindowResponse> {
    h.call(
        "tearleads.engine.v1.EngineQueryService/ListItemWindow",
        request,
    )
}

fn in_folder(id: &str) -> ListItemWindowRequest {
    ListItemWindowRequest {
        container_id: Some(id.to_owned()),
        limit: 10,
        ..ListItemWindowRequest::default()
    }
}

fn id_of(item: &WindowItem) -> &str {
    match &item.item {
        Some(Item::Folder(folder)) => &folder.id,
        Some(Item::Document(document)) => &document.local_id,
        None => "nothing",
    }
}

fn ids(window: &ListItemWindowResponse) -> Vec<&str> {
    window.items.iter().map(id_of).collect()
}

fn texts(values: &[&str]) -> Vec<String> {
    values.iter().map(|&it| it.to_owned()).collect()
}

/// More notes than the page once read of a whole account, and an older one that is nowhere.
const MANY_NOTES: &[&str] = &[
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100)
     INSERT INTO document_projection (local_id, container_id, title, updated_at)
     SELECT printf('note-%04d', i), 'big', printf('Note %04d', i), printf('2026-07-%04d', i)
     FROM n",
    "INSERT INTO document_projection (local_id, title, updated_at)
     VALUES ('nowhere', 'Old', '2025')",
    "INSERT INTO documents (app_kind, local_id, updated_at)
     SELECT 'documents', local_id, updated_at FROM document_projection",
];

#[test]
fn a_large_folder_is_counted_and_listed_to_its_end() -> TestRes {
    let mut h = with_rows(MANY_NOTES)?;
    let mut request = in_folder("big");
    request.sort = ItemWindowSort::Modified.into();
    request.descending = true;
    request.offset = 2097;
    let last = list(&mut h, &request)?;
    assert_eq!(ids(&last), ["note-0003", "note-0002", "note-0001"]);
    assert_eq!(last.total_count, 2100);

    request.offset = 2100;
    let after = list(&mut h, &request)?;
    assert_eq!((after.items.len(), after.total_count), (0, 2100));
    request.offset = 0;
    for (limit, length) in [(0, 0), (150, 150), (5000, 200)] {
        request.limit = limit;
        assert_eq!(list(&mut h, &request)?.items.len(), length, "{limit}");
    }
    Ok(())
}

#[test]
fn an_old_note_that_no_folder_shows_is_listed() -> TestRes {
    let mut h = with_rows(MANY_NOTES)?;
    let mut request = in_folder("");
    request.container_id = None;
    let nowhere = list(&mut h, &request)?;
    assert_eq!((ids(&nowhere), nowhere.total_count), (vec!["nowhere"], 1));
    Ok(())
}

#[test]
fn items_are_sorted_together() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO containers (id, organization_id, parent_id, display_name,
           local_created_at, local_updated_at, server_created_at, server_updated_at)
         VALUES ('f-1', 'org', 'folder', 'Zebra', '3', '9', '7', '2'),
                ('f-2', 'org', 'folder', 'apple', '4', '6', NULL, NULL)",
        "INSERT INTO document_projection
           (local_id, container_id, document_kind, title, updated_at)
         VALUES ('n-1', 'folder', 'note', 'Birne', '5'),
                ('n-2', 'folder', 'contact', 'äpfel', '3'),
                ('n-3', 'folder', 'note', 'Öl', ''),
                ('n-4', 'folder', 'note', 'birne', '5')",
        "INSERT INTO documents (app_kind, local_id, updated_at)
         SELECT 'documents', local_id, updated_at FROM document_projection",
        "INSERT INTO document_history_updates
           (id, app_kind, local_id, update_data, origin, created_at)
         VALUES ('1', 'documents', 'n-1', '', 'local', '8'),
                ('2', 'documents', 'n-1', '', 'local', '1'),
                ('3', 'documents', 'n-3', '', 'local', '2'),
                ('4', 'container-metadata', 'n-4', '', 'local', '0')",
    ])?;
    let name = ["f-2", "f-1", "n-1", "n-4", "n-2", "n-3"];
    let name_down = ["f-1", "f-2", "n-3", "n-2", "n-1", "n-4"];
    for (sort, descending, expected) in [
        (ItemWindowSort::Unspecified, false, name),
        (ItemWindowSort::Name, false, name),
        (ItemWindowSort::Name, true, name_down),
        (
            ItemWindowSort::Type,
            false,
            ["n-2", "f-2", "f-1", "n-1", "n-4", "n-3"],
        ),
        (
            ItemWindowSort::Type,
            true,
            ["n-1", "n-4", "n-3", "f-2", "f-1", "n-2"],
        ),
        (
            ItemWindowSort::Created,
            false,
            ["n-1", "n-3", "n-2", "f-2", "n-4", "f-1"],
        ),
        (
            ItemWindowSort::Created,
            true,
            ["f-1", "n-4", "f-2", "n-2", "n-3", "n-1"],
        ),
        (
            ItemWindowSort::Modified,
            false,
            ["f-1", "n-2", "n-1", "n-4", "f-2", "n-3"],
        ),
        (
            ItemWindowSort::Modified,
            true,
            ["f-2", "n-1", "n-4", "n-2", "f-1", "n-3"],
        ),
    ] {
        let mut request = in_folder("folder");
        request.sort = sort.into();
        request.descending = descending;
        let window = list(&mut h, &request)?;
        assert_eq!(ids(&window), expected, "{sort:?}, descending: {descending}");
    }
    Ok(())
}

#[test]
fn only_what_the_user_is_to_see_is_listed() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO containers (id, organization_id, parent_id, system_slot, display_name,
           local_created_at, local_updated_at)
         VALUES ('plain', 'own', 'folder', NULL, 'Plain', '1', '1'),
                ('trash', 'own', 'folder', 'trash', 'Trash', '1', '1'),
                ('contacts', 'own', 'folder', 'contacts', 'Contacts', '1', '1'),
                ('shared-contacts', 'other', 'folder', 'contacts', 'Contacts', '1', '1'),
                ('shared-trash', 'other', 'folder', 'other-trash', 'Trash', '1', '1'),
                ('unbound', '', 'folder', 'contacts', 'Contacts', '1', '1'),
                ('nameless', 'own', 'folder', NULL, NULL, '1', '1'),
                ('elsewhere', 'own', 'plain', NULL, 'Elsewhere', '1', '1')",
        "INSERT INTO document_projection (local_id, container_id, document_kind, title, updated_at)
         VALUES ('note', 'folder', 'note', 'Note', '1'),
                ('contact', 'folder', 'contact', 'Person', '1'),
                ('unread', 'folder', 'note', 'Not downloaded', '1'),
                ('note-elsewhere', 'plain', 'note', 'Elsewhere', '1')",
        "INSERT INTO documents (app_kind, local_id, document_id, updated_at)
         VALUES ('documents', 'unread', 'server-unread', '1')",
    ])?;
    let mut request = in_folder("folder");
    request.visible_system_slots = texts(&["trash"]);
    request.visible_foreign_names = texts(&["Contacts"]);
    let window = list(&mut h, &request)?;
    assert_eq!(ids(&window), ["plain", "trash", "note", "contact"]);

    request.current_organization_id = Some("own".to_owned());
    let window = list(&mut h, &request)?;
    let expected = ["shared-contacts", "plain", "trash", "note", "contact"];
    assert_eq!(ids(&window), expected);

    request.documents_only = true;
    assert_eq!(ids(&list(&mut h, &request)?), ["note", "contact"]);
    request.document_kind = Some("contact".to_owned());
    assert_eq!(ids(&list(&mut h, &request)?), ["contact"]);
    Ok(())
}

#[test]
fn the_folders_of_a_refused_root_are_not_listed() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO containers (id, organization_id, parent_id, display_name,
           local_created_at, local_updated_at, server_created_at)
         VALUES ('root', 'org', NULL, 'Root', '1', '1', '1'),
                ('below', 'org', 'root', 'Below', '1', '1', '1')",
    ])?;
    assert_eq!(ids(&list(&mut h, &in_folder("root"))?), ["below"]);
    run(
        &h,
        "INSERT INTO security_incidents (id, code, operation, object_kind, object_id,
           organization_id, evidence_hashes, detected_at, last_detected_at)
         VALUES ('1', 'code', 'organization.founder', 'container', 'root', 'org', '[]', '1', '1')",
    )?;
    let window = list(&mut h, &in_folder("root"))?;
    assert_eq!((window.items.len(), window.total_count), (0, 0));
    Ok(())
}

#[test]
fn notes_of_no_folder_are_listed_by_organization() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO document_projection
           (local_id, document_id, container_id, organization_id, title, updated_at)
         VALUES ('a-own', NULL, NULL, 'own', 'A', '1'),
                ('b-other', NULL, '', 'other', 'B', '1'),
                ('c-none', NULL, NULL, NULL, 'C', '1'),
                ('d-linked', 'server-linked', NULL, 'own', 'D', '1'),
                ('e-filed', NULL, 'folder', 'own', 'E', '1')",
        "INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
         SELECT 'documents', local_id, document_id, 'v', updated_at FROM document_projection",
        "INSERT INTO document_container_projection (document_id, container_id, updated_at)
         VALUES ('server-linked', 'folder', '1')",
    ])?;
    let all = ["a-own", "b-other", "c-none"];
    for (accessible, current, expected) in [
        (&[][..], None, &all[..]),
        (&[], Some("own"), &["a-own", "c-none"]),
        (&["own", "third"], None, &["a-own", "c-none"]),
        (&["other"], Some("own"), &["b-other", "c-none"]),
    ] {
        let mut request = in_folder("");
        request.container_id = None;
        request.accessible_organization_ids = texts(accessible);
        request.current_organization_id = current.map(str::to_owned);
        let window = list(&mut h, &request)?;
        assert_eq!(ids(&window), expected, "{accessible:?} {current:?}");
    }
    Ok(())
}

/// Six hundred notes that waited before these, more than are listed as waiting at once.
const WAITING: &[&str] = &[
    "INSERT INTO containers (id, organization_id, parent_id, metadata_document_id, display_name,
       local_created_at, local_updated_at, server_created_at)
     VALUES ('twin', 'org', 'folder', 'server-name', 'Folder', '1', '1', '1'),
            ('new-folder', 'org', 'folder', NULL, 'New', '1', '1', NULL)",
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
     INSERT INTO document_projection (local_id, container_id, updated_at)
     SELECT 'other-' || i, 'elsewhere', '1' FROM n",
    "INSERT INTO document_projection (local_id, document_id, container_id, title, updated_at)
     VALUES ('edited', 'server-edited', 'folder', '1', '1'),
            ('filed', 'server-filed', 'folder', '2', '1'),
            ('linked', 'server-linked', 'folder', '3', '1'),
            ('moved', 'server-moved', 'folder', '4', '1'),
            ('new', NULL, 'folder', '5', '1'),
            ('quiet', 'server-quiet', 'folder', '6', '1'),
            ('twin', 'server-twin', 'folder', '7', '1')",
    "INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
     SELECT 'documents', local_id, document_id, 'v', updated_at FROM document_projection",
    "INSERT INTO document_history_updates
       (id, app_kind, local_id, update_data, origin, created_at, update_id)
     SELECT local_id, 'documents', local_id, '', 'local',
            iif(local_id LIKE 'other-%', '1', '2'), local_id
     FROM document_projection WHERE local_id LIKE 'other-%' OR local_id IN ('edited', 'twin')
     UNION ALL SELECT 'more', 'documents', 'edited', '', 'local', '2', 'more'
     UNION ALL SELECT 'sent', 'documents', 'quiet', '', 'local', '2', NULL
     UNION ALL SELECT 'name', 'container-metadata', 'twin', '', 'local', '2', 'name'
     UNION ALL SELECT 'name-2', 'container-metadata', 'twin', '', 'local', '2', 'name-2'
     UNION ALL SELECT 'name-3', 'container-metadata', 'twin', '', 'local', '2', 'name-3'",
    "UPDATE documents SET sync_failure_code = 'request_too_large', sync_failure_message = 'big'
     WHERE local_id = 'edited'",
    "INSERT INTO document_pending_attachments
       (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at)
     VALUES ('filed', 'a', 'a.txt', 'a', 3, 'sha', '1'), ('filed', 'b', 'b.txt', 'b', 4, 'sha', '1')",
    "INSERT INTO local_intents (id, lane, intent_type, subject_id, local_id, target_container_id,
       sync_status, failure_code, last_error, created_at, updated_at)
     VALUES ('1', 'document.placement', 'document.move', 'server-moved', 'moved', 'folder',
             'denied', 'move_access_denied', 'no', '1', '1'),
            ('2', 'document.placement', 'document.move', 'server-linked', NULL, 'folder',
             'blocked', NULL, NULL, '1', '1'),
            ('3', 'document.placement', 'document.move', 'server-quiet', 'quiet', 'folder',
             'synced', NULL, NULL, '1', '1')",
];

#[test]
fn each_item_tells_what_of_it_waits() -> TestRes {
    let mut h = with_rows(WAITING)?;
    let window = list(&mut h, &in_folder("folder"))?;
    let quiet = ItemSyncState::default;
    let mut edited = quiet();
    edited.blocked = true;
    edited.pending_update_count = 2;
    edited.refusal_code = Some("request_too_large".to_owned());
    edited.last_error = Some("big".to_owned());
    let mut filed = quiet();
    filed.pending_attachment_count = 2;
    filed.pending_attachment_bytes = 7;
    let mut linked = quiet();
    linked.blocked = true;
    linked.has_pending_intent = true;
    let mut moved = linked.clone();
    moved.refusal_code = Some("move_access_denied".to_owned());
    moved.last_error = Some("no".to_owned());
    let mut new = quiet();
    new.local_only = true;
    let mut twin = quiet();
    twin.pending_update_count = 1;
    let mut twin_folder = quiet();
    // What waits of a folder is its name, and its summary says so as well.
    twin_folder.has_pending_intent = true;
    twin_folder.pending_update_count = 3;
    let states = window.items.iter();
    let states: Vec<_> = states
        .map(|it| (id_of(it), it.sync_state.clone().unwrap_or_default()))
        .collect();
    let expected = [
        ("twin", twin_folder),
        ("new-folder", new.clone()),
        ("edited", edited),
        ("filed", filed),
        ("linked", linked),
        ("moved", moved),
        ("new", new),
        ("quiet", quiet()),
        ("twin", twin),
    ];
    assert_eq!(states, expected);
    Ok(())
}

#[test]
fn a_note_waits_behind_the_refused_move_of_a_folder_that_is_not_listed() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO containers (id, organization_id, parent_id, display_name,
           local_created_at, local_updated_at)
         VALUES ('moved', 'org', 'top', 'Moved', '1', '1'),
                ('below', 'org', 'moved', 'Below', '1', '1')",
        "INSERT INTO document_projection (local_id, document_id, container_id, updated_at)
         VALUES ('note', 'server-note', 'below', '1')",
        "INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
         VALUES ('documents', 'note', 'server-note', 'v', '1')",
        "INSERT INTO document_history_updates
           (id, app_kind, local_id, update_data, origin, created_at, update_id)
         VALUES ('1', 'documents', 'note', '', 'local', '1', '1')",
        "INSERT INTO local_intents (id, lane, intent_type, subject_id, target_container_id,
           sync_status, failure_code, last_error, created_at, updated_at)
         VALUES ('1', 'container.move', 'container.move', 'moved', 'top',
                 'denied', 'move_access_denied', 'no', '1', '1')",
    ])?;
    for (folder, code) in [
        ("top", "move_access_denied"),
        ("below", "folder_move_refused"),
    ] {
        let window = list(&mut h, &in_folder(folder))?;
        let state = window.items.first().and_then(|it| it.sync_state.as_ref());
        let shown = state.map(|it| (it.blocked, it.refusal_code.as_deref()));
        assert_eq!(shown, Some((true, Some(code))), "{folder}");
    }
    Ok(())
}

#[test]
fn the_error_belongs_to_the_reason_that_is_shown() {
    use SyncRefusalCode::{
        FolderMoveRefused, FolderPlaceChanged, MoveAccessDenied, RequestTooLarge,
        TwoFactorRequired, WriteAccessDenied,
    };
    let none = (None, None);
    let too_large = (Some("request_too_large"), Some("big"));
    let two_factor = (Some("two_factor_required"), None);
    let moved = (Some("move_access_denied"), Some("no"));
    let behind_a_move = (Some("folder_move_refused"), None);
    for (refusals, code, error) in [
        ([none, none, none], None, None),
        ([too_large, none, moved], Some(RequestTooLarge), Some("big")),
        ([none, none, moved], Some(MoveAccessDenied), Some("no")),
        // An error without a reason is not that of another one.
        (
            [(None, Some("offline")), none, moved],
            Some(MoveAccessDenied),
            Some("no"),
        ),
        ([(None, Some("offline")), none, none], None, Some("offline")),
        ([two_factor, none, moved], Some(TwoFactorRequired), None),
        (
            [two_factor, none, (two_factor.0, Some("no"))],
            Some(TwoFactorRequired),
            Some("no"),
        ),
        (
            [none, (Some("write_access_denied"), None), moved],
            Some(WriteAccessDenied),
            None,
        ),
        (
            [(Some("folder_place_changed"), None), none, moved],
            Some(FolderPlaceChanged),
            None,
        ),
        // The reason of another folder is only shown if there is none of its own.
        (
            [behind_a_move, behind_a_move, moved],
            Some(MoveAccessDenied),
            Some("no"),
        ),
        ([behind_a_move, none, none], Some(FolderMoveRefused), None),
        (
            [(Some("unknown"), Some("big")), none, none],
            None,
            Some("big"),
        ),
    ] {
        let expected = (code, error.map(str::to_owned));
        assert_eq!(leading_refusal(refusals), expected, "{refusals:?}");
    }
}
