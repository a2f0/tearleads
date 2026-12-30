//! The pages of a folder: which items there are, in which order, and what of them waits.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_proto::engine::v1::window_item::Item;
use tearleads_proto::engine::v1::{
    ItemWindowSort, ListItemWindowRequest, ListItemWindowResponse, WindowItem,
};

use super::leading_refusal;
use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::HostStoragePort;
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
        assert_eq!(leading_refusal(&refusals), expected, "{refusals:?}");
    }
}

#[test]
fn empty_filter_fields_are_refused() -> TestRes {
    let mut h = with_rows(&[])?;
    let mut bad_container = in_folder("");
    bad_container.container_id = Some(String::new());
    let mut bad_kind = in_folder("folder");
    bad_kind.document_kind = Some(String::new());
    let mut bad_org = in_folder("folder");
    bad_org.current_organization_id = Some(String::new());
    let mut bad_accessible = in_folder("folder");
    bad_accessible.accessible_organization_ids = texts(&[""]);
    let mut bad_slot = in_folder("folder");
    bad_slot.visible_system_slots = texts(&["contacts", ""]);
    let mut bad_foreign = in_folder("folder");
    bad_foreign.visible_foreign_names = texts(&[""]);
    let mut bad_sort = in_folder("folder");
    bad_sort.sort = 99;
    for (name, request) in [
        ("container_id", bad_container),
        ("document_kind", bad_kind),
        ("current_organization_id", bad_org),
        ("accessible_organization_ids", bad_accessible),
        ("visible_system_slots", bad_slot),
        ("visible_foreign_names", bad_foreign),
        ("sort", bad_sort),
    ] {
        let err = list(&mut h, &request).expect_err(name);
        assert!(
            err.to_string().contains("unexpected RPC error (2):"),
            "{name}: {err}"
        );
    }
    Ok(())
}

#[path = "tests_item_window_waiting.rs"]
mod waiting;
