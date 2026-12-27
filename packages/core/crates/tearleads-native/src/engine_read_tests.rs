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
    call_proto, open_memory_handle, open_persistent_handle, read_text_doc, save_text_doc, temp_dir,
    upsert_container,
};
use crate::tearleads_native_engine_close;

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
    let memory = open_memory_handle();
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

#[test]
#[allow(unsafe_code)]
fn persistent_engine_close_drops_sqlite_and_write_guard_with_active_poller() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::thread;
    use std::time::Duration;

    use crate::engine_entry::lookup_engine;
    use crate::{
        tearleads_native_engine_enable_native_sync, tearleads_native_engine_open_persistent,
        tearleads_native_engine_poll_events,
    };

    static CLOSED: AtomicBool = AtomicBool::new(false);
    static AFTER_CLOSE_CALLS: AtomicUsize = AtomicUsize::new(0);
    extern "C" fn guard_fn() -> i32 {
        if CLOSED.load(Ordering::Acquire) {
            AFTER_CLOSE_CALLS.fetch_add(1, Ordering::AcqRel);
        }
        0
    }

    CLOSED.store(false, Ordering::Release);
    AFTER_CLOSE_CALLS.store(0, Ordering::Release);
    let root = temp_dir("tearleads-native-close-poller-guard");
    let db_str = root.join("store.sqlite").to_string_lossy().into_owned();
    let blob_dir = root.join("blobs");
    fs::create_dir_all(&blob_dir).unwrap();
    let blob_str = blob_dir.to_string_lossy().into_owned();
    let key = [0x61_u8; 32];
    let (mut handle, mut err_ptr, mut err_len) = (0_u64, 0_u64, 0_u64);
    let rc = unsafe {
        tearleads_native_engine_open_persistent(
            db_str.as_ptr(),
            u64::try_from(db_str.len()).unwrap(),
            key.as_ptr(),
            u64::try_from(key.len()).unwrap(),
            blob_str.as_ptr(),
            u64::try_from(blob_str.len()).unwrap(),
            guard_fn as *const () as usize as u64,
            &raw mut handle,
            &raw mut err_ptr,
            &raw mut err_len,
        )
    };
    let _ = super::take_bytes(err_ptr, err_len);
    assert_eq!(rc, 0);

    // Hold a strong Arc<NativeEngineEntry> AND run a concurrent poll_events thread.
    let held_entry = lookup_engine(handle).unwrap();
    let cfg = r#"{"enabled":true}"#;
    let (mut ep, mut el) = (0_u64, 0_u64);
    assert_eq!(
        unsafe {
            tearleads_native_engine_enable_native_sync(
                handle,
                cfg.as_ptr(),
                u64::try_from(cfg.len()).unwrap(),
                &raw mut ep,
                &raw mut el,
            )
        },
        0
    );
    let out: serde_json::Value = serde_json::from_slice(&super::take_bytes(ep, el)).unwrap();
    let epoch = out["epoch"].as_u64().unwrap();
    assert!(epoch >= 1);
    let poller = thread::spawn(move || {
        let (mut p, mut l) = (0_u64, 0_u64);
        assert_eq!(
            unsafe {
                tearleads_native_engine_poll_events(handle, epoch, 5_000, &raw mut p, &raw mut l)
            },
            0
        );
        super::take_bytes(p, l)
    });
    thread::sleep(Duration::from_millis(30));

    assert_eq!(unsafe { tearleads_native_engine_close(handle) }, 0);
    CLOSED.store(true, Ordering::Release);
    // Instance (SQLite + blob write guard) must already be dropped synchronously
    // inside close, even while held_entry and poller still own Arc<NativeEngineEntry>.
    assert!(held_entry.instance.lock().unwrap().is_none());
    let _ = poller.join().unwrap();
    drop(held_entry);
    assert_eq!(AFTER_CLOSE_CALLS.load(Ordering::Acquire), 0);
    let _ = fs::remove_dir_all(&root);
}
