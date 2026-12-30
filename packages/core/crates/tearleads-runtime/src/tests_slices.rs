#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::session_state::WasmEngineState;
use crate::test_host::{
    NativeCallbackHost, call_proto, call_proto_err, list_slice_revisions_proto, nullable_fields,
    save_doc_proto_req, save_document_proto, save_note_proto, set_org_sync_pause_proto,
    setup_migrated_host, slice_rev, sync_step_proto, upsert_container_proto,
};

fn rev_of(revs: &[pb::SliceRevisionEntry], key: &str) -> u64 {
    revs.iter()
        .find(|entry| entry.slice == key)
        .unwrap()
        .revision
}

fn get_snapshot(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    params: pb::get_slice_snapshot_request::Params,
) -> pb::GetSliceSnapshotResponse {
    call_proto(
        host,
        state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest {
            params: Some(params),
        },
    )
    .unwrap()
}

#[test]
fn slice_revisions_isolate_unrelated_mutations_and_reads_never_bump() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut state = WasmEngineState::new();
    let initial = list_slice_revisions_proto(&host, &mut state);
    assert_eq!(initial.len(), SliceId::ALL.len());
    assert_eq!(rev_of(&initial, "explorer"), 0);

    // migrateSchema bumps all 10 slices once.
    let _: pb::MigrateSchemaResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &pb::MigrateSchemaRequest {},
    )
    .unwrap();
    let after_migrate = list_slice_revisions_proto(&host, &mut state);
    for slice in SliceId::ALL {
        assert_eq!(rev_of(&after_migrate, slice.key()), 1);
    }

    // Saving a plain note bumps explorer/session/history/favorites/sync-queues/system-monitor
    // but MUST NOT bump contacts, calendar, runtime, or org-manager.
    save_note_proto(&host, &mut state, "note-1", "ctr-1", "s1", "hello");
    let after_note = list_slice_revisions_proto(&host, &mut state);
    assert_eq!(rev_of(&after_note, "explorer"), 2);
    assert_eq!(rev_of(&after_note, "document-session"), 2);
    assert_eq!(rev_of(&after_note, "contacts"), 1);
    assert_eq!(rev_of(&after_note, "calendar"), 1);
    assert_eq!(rev_of(&after_note, "org-manager"), 1);

    // Pausing an org bumps runtime/org-manager/sync-queues/system-monitor only.
    set_org_sync_pause_proto(&host, &mut state, "org-1", true);
    let after_pause = list_slice_revisions_proto(&host, &mut state);
    assert_eq!(rev_of(&after_pause, "org-manager"), 2);
    assert_eq!(rev_of(&after_pause, "runtime"), 2);
    assert_eq!(rev_of(&after_pause, "explorer"), 2);
    assert_eq!(rev_of(&after_pause, "contacts"), 1);

    // Read-only commands and snapshot fetches NEVER bump any revision.
    let _ = get_snapshot(
        &host,
        &mut state,
        pb::get_slice_snapshot_request::Params::Runtime(pb::RuntimeSliceParams {}),
    );
    let after_read = list_slice_revisions_proto(&host, &mut state);
    assert_eq!(after_read, after_pause);

    // clearSession keeps slice revisions strictly monotonic and bumps all 10 slices.
    let _: pb::ClearSessionResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSystemService/ClearSession",
        &pb::ClearSessionRequest {},
    )
    .unwrap();
    let cleared = list_slice_revisions_proto(&host, &mut state);
    for slice in SliceId::ALL {
        assert_eq!(
            rev_of(&cleared, slice.key()),
            rev_of(&after_pause, slice.key()) + 1
        );
    }
}

fn seed_slice_fixture() -> (NativeCallbackHost, WasmEngineState) {
    let (host, mut state) = setup_migrated_host();
    upsert_container_proto(&host, &mut state, "ctr-root", "org-1", Some("Root"));
    let mut contact = save_doc_proto_req(
        "contact-1",
        "s1",
        Some("ctr-root"),
        None,
        Some("contact"),
        None,
    );
    contact.fields = nullable_fields(&[("firstName", "Ada"), ("lastName", "Lovelace")]);
    let _ = save_document_proto(&host, &mut state, &contact);
    (host, state)
}

#[test]
fn get_slice_snapshot_reads_document_and_explorer_slices() {
    use pb::get_slice_snapshot_request::Params as P;
    use pb::get_slice_snapshot_response::State as S;

    let (host, mut state) = seed_slice_fixture();
    let runtime = get_snapshot(&host, &mut state, P::Runtime(pb::RuntimeSliceParams {}));
    assert_eq!(runtime.slice, "runtime");
    assert!(matches!(runtime.state, Some(S::Runtime(r)) if !r.sync_initialized));

    let mut explorer_params = pb::ExplorerSliceParams::default();
    explorer_params.container_id = Some("ctr-root".to_owned());
    explorer_params.search_query = Some("Ada".to_owned());
    let explorer = get_snapshot(&host, &mut state, P::Explorer(explorer_params));
    let Some(S::Explorer(exp_state)) = explorer.state else {
        panic!("expected explorer state");
    };
    assert_eq!(exp_state.containers[0].id, "ctr-root");
    assert_eq!(exp_state.documents[0].local_id, "contact-1");

    let session = get_snapshot(
        &host,
        &mut state,
        P::DocumentSession(pb::DocumentSessionSliceParams {
            local_id: Some("contact-1".to_owned()),
        }),
    );
    let Some(S::DocumentSession(sess_state)) = session.state else {
        panic!("expected document-session state");
    };
    assert_eq!(sess_state.document.unwrap().document_kind, "contact");

    let history = get_snapshot(
        &host,
        &mut state,
        P::DocumentHistory(pb::DocumentHistorySliceParams {
            local_id: Some("contact-1".to_owned()),
            include_payloads: false,
            limit: None,
        }),
    );
    let Some(S::DocumentHistory(hist_state)) = history.state else {
        panic!("expected document-history state");
    };
    assert_eq!(hist_state.updates.len(), 1);

    let calendar = get_snapshot(
        &host,
        &mut state,
        P::Calendar(pb::CalendarSliceParams::default()),
    );
    assert!(matches!(calendar.state, Some(S::Calendar(_))));
}

#[test]
fn get_slice_snapshot_reads_org_favorites_contacts_monitor_and_rejects_invalid() {
    use pb::get_slice_snapshot_request::Params as P;
    use pb::get_slice_snapshot_response::State as S;

    let (host, mut state) = seed_slice_fixture();
    let queues = get_snapshot(
        &host,
        &mut state,
        P::SyncQueues(pb::SyncQueuesSliceParams::default()),
    );
    assert!(matches!(queues.state, Some(S::SyncQueues(_))));

    let org = get_snapshot(
        &host,
        &mut state,
        P::OrgManager(pb::OrgManagerSliceParams {
            organization_id: Some("org-1".to_owned()),
            requester_user_id: None,
        }),
    );
    let Some(S::OrgManager(org_state)) = org.state else {
        panic!("expected org-manager state");
    };
    assert_eq!(org_state.read_model.unwrap().organization_id, "org-1");

    let favs = get_snapshot(
        &host,
        &mut state,
        P::Favorites(pb::FavoritesSliceParams {
            container_ids: vec!["ctr-root".to_owned(), "missing".to_owned()],
            document_local_ids: vec!["contact-1".to_owned()],
        }),
    );
    let Some(S::Favorites(fav_state)) = favs.state else {
        panic!("expected favorites state");
    };
    assert_eq!(fav_state.containers.len(), 1);
    assert_eq!(fav_state.documents.len(), 1);

    let contacts = get_snapshot(
        &host,
        &mut state,
        P::Contacts(pb::ContactsSliceParams::default()),
    );
    let Some(S::Contacts(contacts_state)) = contacts.state else {
        panic!("expected contacts state");
    };
    assert_eq!(contacts_state.contacts[0].first_name, "Ada");

    let monitor = get_snapshot(
        &host,
        &mut state,
        P::SystemMonitor(pb::SystemMonitorSliceParams::default()),
    );
    let Some(S::SystemMonitor(mon_state)) = monitor.state else {
        panic!("expected system-monitor state");
    };
    assert!(mon_state.table_count > 0);

    let missing_params = call_proto_err(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &pb::GetSliceSnapshotRequest { params: None },
    );
    assert_eq!(missing_params.code, i32::from(ErrorCode::InvalidArgument));
    assert!(
        missing_params.message.contains("'params'"),
        "unexpected error: {}",
        missing_params.message
    );
}

#[test]
fn save_document_bumps_contacts_and_calendar_when_projections_change_or_clear() {
    let (host, mut state) = seed_slice_fixture();

    // Updating an existing contact without repeating documentKind still bumps contacts.
    let rev_before_edit = slice_rev(&host, &mut state, "contacts");
    let mut edit_contact = save_doc_proto_req("contact-1", "s1", None, None, None, None);
    edit_contact.fields = nullable_fields(&[("firstName", "Augusta")]);
    let edited = save_document_proto(&host, &mut state, &edit_contact);
    assert!(edited.contact_projected && edited.contact_changed);
    assert_eq!(
        slice_rev(&host, &mut state, "contacts"),
        rev_before_edit + 1
    );

    // A todo_list with a dueDate creates a calendar item; completing it clears calendar rows
    // and MUST still bump SliceId::Calendar even though calendarItemCount drops to 0.
    let mut todo_add = save_doc_proto_req(
        "todo-1",
        "s1",
        Some("ctr-root"),
        None,
        Some("todo_list"),
        None,
    );
    todo_add.rows = vec![pb::DocumentRowInput {
        id: "t1".to_owned(),
        fields: HashMap::from([
            ("text".to_owned(), "Ship slices".to_owned()),
            ("dueDate".to_owned(), "2026-08-15".to_owned()),
        ]),
    }];
    let added = save_document_proto(&host, &mut state, &todo_add);
    assert_eq!(added.calendar_item_count, 1);
    assert!(added.calendar_changed);
    let rev_before_clear = slice_rev(&host, &mut state, "calendar");

    let mut todo_clear = save_doc_proto_req("todo-1", "s1", None, None, None, None);
    todo_clear.rows = vec![pb::DocumentRowInput {
        id: "t1".to_owned(),
        fields: HashMap::from([
            ("text".to_owned(), "Ship slices".to_owned()),
            ("dueDate".to_owned(), "2026-08-15".to_owned()),
            ("completedAt".to_owned(), "2026-08-10T00:00:00Z".to_owned()),
        ]),
    }];
    let cleared = save_document_proto(&host, &mut state, &todo_clear);
    assert_eq!(cleared.calendar_item_count, 0);
    assert!(cleared.calendar_changed);
    assert_eq!(
        slice_rev(&host, &mut state, "calendar"),
        rev_before_clear + 1
    );
    let cal_snap = get_snapshot(
        &host,
        &mut state,
        pb::get_slice_snapshot_request::Params::Calendar(pb::CalendarSliceParams::default()),
    );
    let Some(pb::get_slice_snapshot_response::State::Calendar(cal_state)) = cal_snap.state else {
        panic!("expected calendar state");
    };
    assert_eq!(cal_state.items.len(), 0);
}

#[test]
fn noop_sync_step_and_timer_do_not_bump_runtime_or_queue_slices() {
    let (host, mut state) = setup_migrated_host();
    let _: pb::SyncInitResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: "https://api.example.test".to_owned(),
            app_kind: None,
            user_id: "u1".to_owned(),
            device_id: "dev-1".to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    )
    .unwrap();
    let _ = sync_step_proto(&host, &mut state);
    let before = list_slice_revisions_proto(&host, &mut state);
    let _ = sync_step_proto(&host, &mut state);
    let _: pb::SyncOnTimerResponse = call_proto(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
        &pb::SyncOnTimerRequest { timer_id: 999 },
    )
    .unwrap();
    let after = list_slice_revisions_proto(&host, &mut state);
    assert_eq!(after, before);
}
