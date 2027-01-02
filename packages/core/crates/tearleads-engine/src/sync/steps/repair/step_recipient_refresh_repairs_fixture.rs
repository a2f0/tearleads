//! Runs the repair of a folder or a document against a server that a test describes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::steps::repair::step_repair::RepairDocumentAncestorsStep;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client,
};
use crate::sync::transport::lane_ports::SyncLanePorts;

use super::{CLOCK, Repaired};

/// Runs `lane`'s repair of `folder`. `reads` answers a request for a user or a
/// group, and `answer` every write.
pub(in crate::sync) fn repair(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
) -> Repaired {
    repair_while(lane, storage, folder, reads, answer, |_, _| ())
}

/// [`repair`], with `meanwhile` running before each of its steps.
pub(in crate::sync) fn repair_while(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
    meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let document = json!({ "authorizingContainerPaths": [folder] });
    let document = ("doc-1".to_owned(), document);
    repair_document_while(lane, storage, document, folder, reads, answer, meanwhile)
}

/// [`repair_while`] for a document in `folder` that the server can be asked for.
pub(in crate::sync) fn repair_document_while(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    (document_id, document): (String, Value),
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
    meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let step = RepairDocumentAncestorsStep::new(document_id, document.clone());
    let step = (step, &document);
    repair_step_while(lane, storage, step, folder, reads, answer, meanwhile)
}

/// [`repair_while`] for a `folder` that this device holds.
pub(in crate::sync) fn repair_held_folder(
    (lane, storage): (&mut DefaultSyncLaneExecutor, &mut NativeSqliteConnection),
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    answer: impl FnMut(&Value) -> HttpResponse,
    meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let id = folder["containerId"].as_str().unwrap().to_owned();
    let step = RepairDocumentAncestorsStep::of_folder(id, folder.clone());
    let step = (step, &Value::Null);
    repair_step_while(lane, storage, step, folder, reads, answer, meanwhile)
}

fn repair_step_while(
    lane: &mut DefaultSyncLaneExecutor,
    storage: &mut NativeSqliteConnection,
    (mut step, document): (RepairDocumentAncestorsStep, &Value),
    folder: &Value,
    reads: impl Fn(&HttpRequest) -> Option<HttpResponse>,
    mut answer: impl FnMut(&Value) -> HttpResponse,
    mut meanwhile: impl FnMut(&mut NativeSqliteConnection, &mut DefaultSyncLaneExecutor),
) -> Repaired {
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if let Some(found) = reads(request) {
            return found;
        }
        if request
            .url
            .ends_with("/containers/writer-projections/query")
        {
            return encode_container_query_response(&[folder]);
        }
        if request.url.ends_with("/documents/writer-projections/query")
            && document.get("documentId").is_some()
        {
            return encode_document_query_response(document);
        }
        answer(&serde_json::from_slice(&request.body).unwrap())
    });
    // Only what the repair itself reads counts here, and not whom a write asks first.
    let folders = folder["path"].as_array().unwrap().iter();
    let named = folders.filter_map(|it| it["state"]["referencedUserDeviceHeads"].as_array());
    let people = named.flatten().filter_map(|head| head["userId"].as_str());
    lane.has_asked(folder["organizationId"].as_str().unwrap(), people);

    let mut warmed = StringSet::new();
    let result = run_step_machine_blocking(
        lane,
        &mut SyncLanePorts::new(
            storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            &PureRustBulkCrypto,
            &mut SplitMixRng(0xF0DE),
            &mut HeldProjectionCitations::default(),
        ),
        SIGNED_AT,
        |deps, incoming| {
            meanwhile(deps.storage, deps.exec);
            step.step(deps, incoming, &mut warmed)
        },
    );
    Repaired::new(http.requests, result.map(drop))
}
