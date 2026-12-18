#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Read commands on a file-backed engine, which wraps each in one read
//! transaction, against a memory engine, which does not.

use std::fs;

use tearleads_proto::Message as _;
use tearleads_proto::engine::v1::{
    GetContainerRequest, GetContainerResponse, ListDocumentsRequest, ListDocumentsResponse,
    MigrateSchemaRequest, SearchDocumentsRequest, SearchDocumentsResponse,
};

use super::engine_proto_tests::call_native_proto_ok;
use super::{
    call_proto, open_persistent_handle, read_text_doc, save_text_doc, temp_dir, upsert_container,
};
use crate::{tearleads_native_engine_close, tearleads_native_engine_open_memory};

/// What the read commands show, without the timestamps a run stamps.
#[derive(Debug, PartialEq, Eq)]
struct ReadView {
    container_name: Option<String>,
    listed: Vec<String>,
    found: Vec<String>,
    text: String,
}

fn seed(handle: u64) {
    let _ = call_native_proto_ok(
        handle,
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        MigrateSchemaRequest {}.encode_to_vec(),
    );
    upsert_container(handle, "ctr-r", "org-r", "Read Folder");
    for index in 0..3 {
        save_text_doc(
            handle,
            &format!("rdoc-{index}"),
            "ctr-r",
            "read-seed",
            &format!("Body {index} readtoken"),
        );
    }
}

fn read_view(handle: u64) -> ReadView {
    let container: GetContainerResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineContainerService/GetContainer",
        &GetContainerRequest {
            id: "ctr-r".to_owned(),
        },
    );
    let listed: ListDocumentsResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineDocumentService/ListDocuments",
        &ListDocumentsRequest {
            container_id: "ctr-r".to_owned(),
        },
    );
    let mut search_request = SearchDocumentsRequest::default();
    "readtoken".clone_into(&mut search_request.query);
    search_request.limit = Some(25);
    let found: SearchDocumentsResponse = call_proto(
        handle,
        "tearleads.engine.v1.EngineQueryService/SearchDocuments",
        &search_request,
    );
    let mut listed: Vec<String> = listed
        .documents
        .iter()
        .map(|d| d.local_id.clone())
        .collect();
    listed.sort();
    let mut found = found.local_ids.clone();
    found.sort();
    ReadView {
        container_name: container
            .container
            .as_ref()
            .and_then(|c| c.display_name.clone()),
        listed,
        found,
        text: read_text_doc(handle, "rdoc-1"),
    }
}

#[test]
#[allow(unsafe_code)]
fn file_backed_reads_match_memory_and_leave_no_transaction_open() {
    let mut memory = 0_u64;
    let mut err_ptr = 0_u64;
    let mut err_len = 0_u64;
    let rc = unsafe {
        tearleads_native_engine_open_memory(&raw mut memory, &raw mut err_ptr, &raw mut err_len)
    };
    assert_eq!(rc, 0);
    seed(memory);
    let expected = read_view(memory);
    assert_eq!(expected.listed, ["rdoc-0", "rdoc-1", "rdoc-2"]);
    assert_eq!(expected.found, expected.listed);
    assert_eq!(expected.text, "Body 1 readtoken");
    assert_eq!(unsafe { tearleads_native_engine_close(memory) }, 0);

    let root = temp_dir("tearleads-native-engine-read");
    let db_path = root.join("store.sqlite");
    let blob_dir = root.join("blobs");
    fs::create_dir_all(&blob_dir).unwrap();
    let key = [0x5A_u8; 32];
    let db_str = db_path.to_str().unwrap();
    let blob_str = blob_dir.to_str().unwrap();

    let handle = open_persistent_handle(db_str, &key, blob_str);
    seed(handle);
    assert_eq!(read_view(handle), expected);
    // A write after the reads must be its own committed transaction: were a
    // read transaction still open, closing the handle would roll this back.
    save_text_doc(
        handle,
        "rdoc-late",
        "ctr-r",
        "read-seed",
        "Saved after reads",
    );
    assert_eq!(read_view(handle).listed.len(), 4);
    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);

    let reopened = open_persistent_handle(db_str, &key, blob_str);
    assert_eq!(read_text_doc(reopened, "rdoc-late"), "Saved after reads");
    assert_eq!(read_view(reopened).listed.len(), 4);
    assert_eq!(unsafe { tearleads_native_engine_close(reopened) }, 0);

    let _ = fs::remove_dir_all(&root);
}
