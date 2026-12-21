use std::collections::BTreeMap;

use tearleads_proto::engine::v1::{
    ApplyDocumentSessionEditRequest, ApplyDocumentSessionEditResponse, ApplySessionEditOperation,
    ContactsSliceParams, DocumentSessionCommitMode, DocumentSessionEdit, ExplorerSliceParams,
    GetSliceSnapshotRequest, GetSliceSnapshotResponse, ListSliceRevisionsRequest,
    ListSliceRevisionsResponse, MigrateSchemaRequest, MigrateSchemaResponse, NullableStringValue,
    OpenDocumentSessionRequest, OpenDocumentSessionResponse, SaveDocumentRequest,
    SaveDocumentResponse, SetOrgSyncPauseRequest, SetOrgSyncPauseResponse, SetTextSessionEdit,
    UpsertContainerRequest, UpsertContainerResponse, apply_document_session_edit_request,
    document_session_edit, get_slice_snapshot_request, get_slice_snapshot_response,
};

use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;

fn slice_rev_map(h: &mut ProtoHarness) -> TestRes<BTreeMap<String, u64>> {
    let resp: ListSliceRevisionsResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &ListSliceRevisionsRequest {},
    )?;
    Ok(resp
        .revisions
        .into_iter()
        .map(|entry| (entry.slice, entry.revision))
        .collect())
}

fn assert_bumped_only(
    before: &BTreeMap<String, u64>,
    after: &BTreeMap<String, u64>,
    expected_bumped: &[&str],
) {
    assert_eq!(before.len(), after.len());
    for (slice, &prev) in before {
        let next = after[slice];
        let delta = u64::from(expected_bumped.contains(&slice.as_str()));
        assert_eq!(next, prev + delta, "slice {slice} revision mismatch");
    }
}

fn upsert_slice_folder(h: &mut ProtoHarness) -> TestRes<()> {
    let _: UpsertContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/UpsertContainer",
        &UpsertContainerRequest {
            id: "ctr-slice-1".to_owned(),
            organization_id: "org-slice-1".to_owned(),
            display_name: Some("Slice Folder".to_owned()),
            ..Default::default()
        },
    )?;
    Ok(())
}

fn save_doc_proto(
    h: &mut ProtoHarness,
    local_id: &str,
    kind: &str,
    text: Option<&str>,
    fields: &[(&str, &str)],
) -> TestRes<()> {
    let fields = fields
        .iter()
        .map(|(k, v)| {
            (
                (*k).to_owned(),
                NullableStringValue {
                    value: Some((*v).to_owned()),
                },
            )
        })
        .collect();
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some("ctr-slice-1".to_owned());
    req.document_kind = Some(kind.to_owned());
    req.runtime_peer_seed = "slice-seed-1".to_owned();
    req.text = text.map(str::to_owned);
    req.fields = fields;
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &req,
    )?;
    Ok(())
}

#[test]
fn proto_slice_revisions_isolate_container_contact_and_org_mutations() -> TestRes<()> {
    let mut h = ProtoHarness::open()?;

    let r0 = slice_rev_map(&mut h)?;
    assert_eq!(r0.len(), 10);
    assert!(r0.values().all(|&rev| rev == 0));

    let _: MigrateSchemaResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    )?;
    let r1 = slice_rev_map(&mut h)?;
    assert!(r1.values().all(|&rev| rev == 1));

    upsert_slice_folder(&mut h)?;
    let r2 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r1,
        &r2,
        &["explorer", "favorites", "org-manager", "system-monitor"],
    );

    save_doc_proto(
        &mut h,
        "contact-slice-1",
        "contact",
        None,
        &[("firstName", "Ada"), ("lastName", "Lovelace")],
    )?;
    let r3 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r2,
        &r3,
        &[
            "explorer",
            "document-session",
            "document-history",
            "favorites",
            "sync-queues",
            "system-monitor",
            "contacts",
        ],
    );

    let _: SetOrgSyncPauseResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/SetOrgSyncPause",
        &SetOrgSyncPauseRequest {
            organization_id: "org-slice-1".to_owned(),
            paused: true,
            resume_nonce: None,
        },
    )?;
    let r4 = slice_rev_map(&mut h)?;
    assert_bumped_only(
        &r3,
        &r4,
        &["runtime", "org-manager", "sync-queues", "system-monitor"],
    );

    let contacts_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Contacts(
                ContactsSliceParams {
                    container_id: None,
                    limit: None,
                },
            )),
        },
    )?;
    assert_eq!(contacts_snap.revision, r4["contacts"]);
    assert!(matches!(
        contacts_snap.state,
        Some(get_slice_snapshot_response::State::Contacts(ref state))
            if state.contacts.len() == 1 && state.contacts[0].first_name == "Ada"
    ));
    assert_bumped_only(&r4, &slice_rev_map(&mut h)?, &[]);

    Ok(())
}

#[test]
fn proto_slice_revisions_isolate_stage_only_session_edits_and_snapshots() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_doc_proto(&mut h, "note-slice-1", "note", Some("Initial"), &[])?;

    let mut open_req = OpenDocumentSessionRequest::default();
    open_req.local_id = "note-slice-1".to_owned();
    open_req.runtime_peer_seed = "slice-seed-1".to_owned();
    let _: OpenDocumentSessionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/OpenDocumentSession",
        &open_req,
    )?;
    let before = slice_rev_map(&mut h)?;

    let _: ApplyDocumentSessionEditResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/ApplyDocumentSessionEdit",
        &ApplyDocumentSessionEditRequest {
            local_id: "note-slice-1".to_owned(),
            operation: Some(
                apply_document_session_edit_request::Operation::EditOperation(
                    ApplySessionEditOperation {
                        edit: Some(DocumentSessionEdit {
                            edit: Some(document_session_edit::Edit::SetText(SetTextSessionEdit {
                                text: "Draft edit".to_owned(),
                            })),
                        }),
                        commit_mode: DocumentSessionCommitMode::StageOnly.into(),
                        user_id: Some("user-1".to_owned()),
                        base_version: None,
                    },
                ),
            ),
            encryption: None,
        },
    )?;
    let after = slice_rev_map(&mut h)?;
    assert_bumped_only(&before, &after, &["document-session"]);

    let explorer_snap: GetSliceSnapshotResponse = h.call(
        "tearleads.engine.v1.EngineSliceService/GetSliceSnapshot",
        &GetSliceSnapshotRequest {
            params: Some(get_slice_snapshot_request::Params::Explorer(
                ExplorerSliceParams {
                    organization_id: None,
                    container_id: Some("ctr-slice-1".to_owned()),
                    search_query: None,
                    limit: None,
                },
            )),
        },
    )?;
    assert_eq!(explorer_snap.revision, after["explorer"]);
    assert!(matches!(
        explorer_snap.state,
        Some(get_slice_snapshot_response::State::Explorer(ref state))
            if state.documents.len() == 1
    ));
    assert_bumped_only(&after, &slice_rev_map(&mut h)?, &[]);

    Ok(())
}
