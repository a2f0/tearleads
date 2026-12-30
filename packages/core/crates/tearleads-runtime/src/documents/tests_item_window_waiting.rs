//! What each listed item says of the changes that wait for it.

use tearleads_proto::engine::v1::ItemSyncState;

use super::{TestRes, id_of, in_folder, list, with_rows};

/// Six hundred notes that waited before these, more than are listed as waiting at once.
const WAITING: &[&str] = &[
    "INSERT INTO containers (id, organization_id, parent_id, metadata_document_id, display_name,
       local_created_at, local_updated_at, server_created_at)
     VALUES ('twin', 'org', 'folder', 'server-name', 'Folder', '1', '1', '1'),
            ('new-folder', 'org', 'folder', NULL, 'New', '1', '1', NULL),
            ('no-folder', 'org', 'folder', 'name-1', 'New 1', '1', '1', NULL),
            ('no-name', 'org', 'folder', NULL, 'New 2', '1', '1', '1'),
            ('refused', 'org', 'folder', 'name-2', 'Refused', '1', '1', '1')",
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
     INSERT INTO document_projection (local_id, container_id, updated_at)
     SELECT 'other-' || i, 'elsewhere', '1' FROM n",
    "INSERT INTO document_projection (local_id, document_id, container_id, title, updated_at)
     VALUES ('edited', 'server-edited', 'folder', '1', '1'),
            ('filed', 'server-filed', 'folder', '2', '1'),
            ('linked', 'server-linked', 'folder', '3', '1'),
            ('moved', 'server-moved', 'folder', '4', '1'),
            ('new', NULL, 'folder', '5', '1'),
            ('offline', 'server-offline', 'folder', '5a', '1'),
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
     UNION ALL SELECT 'offline', 'documents', 'offline', '', 'local', '2', 'offline'
     UNION ALL SELECT 'sent', 'documents', 'quiet', '', 'local', '2', NULL
     UNION ALL SELECT 'name', 'container-metadata', 'twin', '', 'local', '2', 'name'
     UNION ALL SELECT 'name-2', 'container-metadata', 'twin', '', 'local', '2', 'name-2'
     UNION ALL SELECT 'name-3', 'container-metadata', 'twin', '', 'local', '2', 'name-3'",
    "UPDATE documents SET sync_failure_code = 'request_too_large', sync_failure_message = 'big'
     WHERE local_id = 'edited'",
    "UPDATE documents SET sync_failure_message = 'offline' WHERE local_id = 'offline'",
    "INSERT INTO documents (app_kind, local_id, document_id, sync_failure_code,
       snapshot_end_version, updated_at)
     VALUES ('container-metadata', 'refused', 'name-2', 'write_access_denied', 'v', '1')",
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
             'synced', NULL, NULL, '1', '1'),
            ('4', 'document.placement', 'document.move', 'sent-meanwhile', 'new', 'folder',
             'pending', NULL, NULL, '1', '1')",
];

#[test]
fn each_item_tells_what_of_it_waits() -> TestRes {
    let mut h = with_rows(WAITING)?;
    let mut request = in_folder("folder");
    request.limit = 20;
    let window = list(&mut h, &request)?;
    let quiet = ItemSyncState::default;
    let mut edited = quiet();
    edited.blocked = true;
    edited.pending_update_count = 2;
    edited.refusal_code = Some("request_too_large".to_owned());
    edited.last_error = Some("big".to_owned());
    edited.category = Some("limit-exceeded".to_owned());
    let mut filed = quiet();
    filed.pending_attachment_count = 2;
    filed.pending_attachment_bytes = 7;
    let mut linked = quiet();
    linked.blocked = true;
    linked.has_pending_intent = true;
    let mut moved = linked.clone();
    moved.refusal_code = Some("move_access_denied".to_owned());
    moved.last_error = Some("no".to_owned());
    moved.category = Some("access-lost".to_owned());
    let mut new_folder = quiet();
    new_folder.local_only = true;
    // The row of this note does not name its server ID yet, so only its local ID finds the move.
    let mut new = new_folder.clone();
    new.has_pending_intent = true;
    let mut offline = quiet();
    offline.blocked = true;
    offline.pending_update_count = 1;
    offline.last_error = Some("offline".to_owned());
    offline.category = Some("sync-problem".to_owned());
    // Nothing of its name waits any more, so only the summary of the folder knows.
    let mut refused_folder = quiet();
    refused_folder.blocked = true;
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
        ("new-folder", new_folder.clone()),
        ("no-folder", new_folder.clone()),
        ("no-name", new_folder),
        ("refused", refused_folder),
        ("edited", edited),
        ("filed", filed),
        ("linked", linked),
        ("moved", moved),
        ("new", new),
        ("offline", offline),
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
    for (folder, code, category) in [
        ("top", "move_access_denied", "access-lost"),
        ("below", "folder_move_refused", "waiting"),
    ] {
        let window = list(&mut h, &in_folder(folder))?;
        let state = window.items.first().and_then(|it| it.sync_state.as_ref());
        let shown = state.map(|it| {
            (
                it.blocked,
                it.refusal_code.as_deref(),
                it.category.as_deref(),
            )
        });
        assert_eq!(shown, Some((true, Some(code), Some(category))), "{folder}");
    }
    Ok(())
}

#[test]
fn a_note_waiting_on_a_changed_folder_place_is_marked() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO document_projection (local_id, document_id, container_id, title, updated_at)
         VALUES ('held', 'server-held', 'folder', 'Held', '1'),
                ('other', 'server-other', 'elsewhere', 'Other', '1')",
        "INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
         SELECT 'documents', local_id, document_id, 'v', updated_at FROM document_projection",
        "INSERT INTO document_history_updates
           (id, app_kind, local_id, update_data, origin, created_at, update_id)
         VALUES ('u-held', 'documents', 'held', '', 'local', '1', 'u-held'),
                ('u-other', 'documents', 'other', '', 'local', '1', 'u-other')",
        "INSERT INTO document_typed_places (app_kind, local_id, container_id, path, held_path)
         VALUES ('documents', 'held', 'folder', 'root/a', 'root/b'),
                ('documents', 'other', 'elsewhere', 'root/c', 'root/d')",
    ])?;
    let window = list(&mut h, &in_folder("folder"))?;
    let state = window.items.first().and_then(|it| it.sync_state.as_ref());
    assert_eq!(
        state.map(|it| (
            it.blocked,
            it.refusal_code.as_deref(),
            it.category.as_deref()
        )),
        Some((true, Some("folder_place_changed"), Some("sync-problem"))),
    );
    Ok(())
}

#[test]
fn a_note_with_missing_blob_bytes_surfaces_fallback_and_yields_to_intent_refusal() -> TestRes {
    let mut h = with_rows(&[
        "INSERT INTO document_projection (local_id, document_id, container_id, title, updated_at)
         VALUES ('missing', 'server-missing', 'folder', '1', '1'),
                ('moving', 'server-moving', 'folder', '2', '1')",
        "INSERT INTO documents
           (app_kind, local_id, document_id, sync_failure_code, sync_failure_message,
            snapshot_end_version, updated_at)
         VALUES ('documents', 'missing', 'server-missing', 'blob_bytes_missing', 'gone', 'v', '1'),
                ('documents', 'moving', 'server-moving', 'blob_bytes_missing', 'gone', 'v', '1')",
        "INSERT INTO document_history_updates
           (id, app_kind, local_id, update_data, origin, created_at, update_id)
         VALUES ('u-moving', 'documents', 'moving', '', 'local', '1', 'u-moving')",
        "INSERT INTO local_intents (id, lane, intent_type, subject_id, local_id, target_container_id,
           sync_status, failure_code, last_error, created_at, updated_at)
         VALUES ('mv-1', 'document.placement', 'document.move', 'server-moving', 'moving', 'folder',
                 'denied', 'move_access_denied', 'no', '1', '1')",
    ])?;
    let window = list(&mut h, &in_folder("folder"))?;
    let states: Vec<_> = window
        .items
        .iter()
        .map(|it| {
            let s = it.sync_state.as_ref().unwrap();
            (
                id_of(it),
                s.blocked,
                s.refusal_code.as_deref(),
                s.category.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        states,
        [
            (
                "missing",
                true,
                Some("blob_bytes_missing"),
                Some("sync-problem")
            ),
            (
                "moving",
                true,
                Some("move_access_denied"),
                Some("access-lost")
            ),
        ]
    );
    Ok(())
}
