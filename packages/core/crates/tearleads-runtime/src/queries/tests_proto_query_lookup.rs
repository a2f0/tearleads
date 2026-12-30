//! Tests of `EngineQueryService/FindDocumentSummary`, the lookup of one remote
//! document by its remote ID.

use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, DocumentVoidStage, DocumentVoidVerdict, MAX_LORO_RUNTIME_ATTEMPTS,
    record_document_sync_verdicts,
};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_engine::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use tearleads_proto::engine::v1::{
    FindDocumentSummaryRequest, FindDocumentSummaryResponse, ListDocumentFinalVoidUpdateIdsRequest,
    ListDocumentFinalVoidUpdateIdsResponse, SaveDocumentRequest, SaveDocumentResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const FIND: &str = "tearleads.engine.v1.EngineQueryService/FindDocumentSummary";
const VOIDS: &str = "tearleads.engine.v1.EngineQueryService/ListDocumentFinalVoidUpdateIds";
const REMOTE: &str = "7b0f6f9e-5f0e-4c3e-9c5c-0c1f3f0a0001";

fn save(
    h: &mut ProtoHarness,
    container_id: &str,
    local_id: &str,
    document_id: Option<&str>,
    kind: &str,
) -> TestRes<()> {
    let mut req = SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.document_id = document_id.map(str::to_owned);
    req.container_id = Some(container_id.to_owned());
    req.organization_id = Some("org-q".to_owned());
    req.document_kind = Some(kind.to_owned());
    req.text = Some(local_id.to_owned());
    "query-lookup-seed".clone_into(&mut req.runtime_peer_seed);
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &req)?;
    Ok(())
}

/// The local ID of the row that answers for `document_id`.
fn find(
    h: &mut ProtoHarness,
    document_id: &str,
    container_id: Option<&str>,
    require_hydrated: bool,
) -> TestRes<Option<String>> {
    let request = FindDocumentSummaryRequest {
        document_id: document_id.to_owned(),
        container_id: container_id.map(str::to_owned),
        require_hydrated,
    };
    let found: FindDocumentSummaryResponse = h.call(FIND, &request)?;
    Ok(found.document.map(|document| document.local_id.clone()))
}

#[test]
fn a_document_is_found_by_its_remote_id() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-q", "org-q")?.container_id;
    assert_eq!(find(&mut h, REMOTE, None, false)?, None);

    // Before it has a remote ID, a row can only match by its own.
    save(&mut h, &root, REMOTE, None, "note")?;
    assert_eq!(find(&mut h, REMOTE, None, false)?.as_deref(), Some(REMOTE));
    save(&mut h, &root, "synced", Some(REMOTE), "note")?;
    assert_eq!(
        find(&mut h, REMOTE, None, false)?.as_deref(),
        Some("synced")
    );
    // A local ID says nothing about a row that has another remote ID.
    assert_eq!(find(&mut h, "synced", None, false)?, None);

    let empty = FindDocumentSummaryRequest::default();
    h.expect_err(FIND, &empty, ErrorCode::InvalidArgument)?;
    Ok(())
}

#[test]
fn the_kind_that_listings_hide_is_found() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-q", "org-q")?.container_id;
    let kind = ORGANIZATION_PROFILE_DOCUMENT_KIND;
    save(&mut h, &root, REMOTE, Some(REMOTE), kind)?;
    assert_eq!(
        find(&mut h, REMOTE, Some(&root), false)?.as_deref(),
        Some(REMOTE)
    );
    Ok(())
}

#[test]
fn a_container_holds_its_documents_and_its_links() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-q", "org-q")?.container_id;
    for (id, name) in [("linked-q", "Linked"), ("other-q", "Other")] {
        let _ = create_child(&mut h, &root, "org-q", id, name, true)?;
    }
    save(&mut h, &root, "synced", Some(REMOTE), "note")?;
    replace_document_container_links(
        &mut HostStoragePort::new(&h.host),
        REMOTE,
        &[&root, "linked-q"],
        "2026-12-19T00:00:00.000Z",
    )?;
    for holder in [root.as_str(), "linked-q"] {
        assert_eq!(
            find(&mut h, REMOTE, Some(holder), false)?.as_deref(),
            Some("synced"),
            "{holder}"
        );
    }
    assert_eq!(find(&mut h, REMOTE, Some("other-q"), false)?, None);
    Ok(())
}

#[test]
fn a_placeholder_is_found_until_content_is_required() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-q", "org-q")?.container_id;
    save(&mut h, &root, REMOTE, Some(REMOTE), "note")?;
    assert_eq!(find(&mut h, REMOTE, None, true)?.as_deref(), Some(REMOTE));
    // What a listing leaves until the document itself arrives.
    HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: "UPDATE documents SET snapshot_end_version = ''".to_owned(),
        bindings: Vec::new(),
    })?;
    assert_eq!(find(&mut h, REMOTE, None, true)?, None);
    assert_eq!(find(&mut h, REMOTE, None, false)?.as_deref(), Some(REMOTE));
    Ok(())
}

fn list_final_voids(h: &mut ProtoHarness, document_id: &str) -> TestRes<Vec<String>> {
    let resp: ListDocumentFinalVoidUpdateIdsResponse = h.call(
        VOIDS,
        &ListDocumentFinalVoidUpdateIdsRequest {
            document_id: document_id.to_owned(),
        },
    )?;
    Ok(resp.update_ids)
}

fn void_verdict(
    update_id: &str,
    stage: DocumentVoidStage,
    attempts: Option<i64>,
) -> DocumentVoidVerdict {
    DocumentVoidVerdict {
        update_id: update_id.to_owned(),
        stage,
        message: "void".to_owned(),
        attempts,
    }
}

fn record_voids(
    h: &ProtoHarness,
    local_id: &str,
    document_id: &str,
    judge: &str,
    voids: &[DocumentVoidVerdict],
) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    let _ = record_document_sync_verdicts(
        &mut storage,
        &DocumentSyncVerdictInput {
            app_kind: "documents",
            local_id,
            document_id,
            judge,
            now_iso: "2026-12-21T00:00:00.000Z",
            accepted_update_ids: &[],
            voids,
            preemptions: &[],
            pull_page: None,
        },
    )?;
    Ok(())
}

#[test]
fn final_void_update_ids_filter_unsettled_and_other_judges() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let root = boot_root(&mut h, "root-v", "org-v")?.container_id;
    let empty = ListDocumentFinalVoidUpdateIdsRequest::default();
    h.expect_err(VOIDS, &empty, ErrorCode::InvalidArgument)?;
    assert_eq!(list_final_voids(&mut h, REMOTE)?.len(), 0);

    save(&mut h, &root, "loc-v", Some(REMOTE), "note")?;
    save(&mut h, &root, "loc-v-old", Some(REMOTE), "note")?;
    save(&mut h, &root, "loc-other", Some("other-doc"), "note")?;

    record_voids(
        &h,
        "loc-v",
        REMOTE,
        DOCUMENT_VERDICT_JUDGE,
        &[
            void_verdict("upd-span", DocumentVoidStage::Decrypt, None),
            void_verdict(
                "upd-runtime-pending",
                DocumentVoidStage::LoroRuntime,
                Some(MAX_LORO_RUNTIME_ATTEMPTS - 1),
            ),
            void_verdict(
                "upd-runtime-final",
                DocumentVoidStage::LoroRuntime,
                Some(MAX_LORO_RUNTIME_ATTEMPTS),
            ),
        ],
    )?;
    record_voids(
        &h,
        "loc-v-old",
        REMOTE,
        "void-rules-old:loro-rs-0.0.0",
        &[void_verdict(
            "upd-stale-judge",
            DocumentVoidStage::Decrypt,
            None,
        )],
    )?;
    record_voids(
        &h,
        "loc-other",
        "other-doc",
        DOCUMENT_VERDICT_JUDGE,
        &[void_verdict(
            "upd-other-doc",
            DocumentVoidStage::Decrypt,
            None,
        )],
    )?;

    assert_eq!(
        list_final_voids(&mut h, REMOTE)?,
        vec!["upd-runtime-final".to_owned(), "upd-span".to_owned()]
    );
    Ok(())
}
