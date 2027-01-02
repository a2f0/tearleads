//! What the attribution tests ask of a device: its ledger of who wrote which
//! part of a note, and the history it can verify.

#![allow(clippy::expect_used)]

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::repos::document_attribution::{
    VerifiedAttributionSpan, list_document_verified_attribution,
};
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_engine::auth::enrolled_signer::EnrolledSigner;
use tearleads_proto::engine::v1 as pb;

use super::peer_claim_tests::queue_relayed_delta_on_device;
use crate::AppWorld;
use crate::app_device::{APP_KIND, AppDevice};
use crate::app_rpc::rpc;
use crate::attribution_parity_tests::{
    ledger_to_parity, run_verify_history, verify_report_to_parity,
};
use crate::error::SimError;

/// Who wrote the note `local_id`, as `device` recorded it.
pub(crate) fn ledger_of(
    world: &mut AppWorld,
    device: &str,
    local_id: &str,
) -> Result<Vec<VerifiedAttributionSpan>, SimError> {
    let db = world.device(device)?.database()?;
    Ok(list_document_verified_attribution(db, APP_KIND, local_id)?)
}

/// The part of the ledger that the CRDT peer `peer` wrote.
pub(crate) fn span_of_peer(
    ledger: &[VerifiedAttributionSpan],
    peer: u64,
) -> &VerifiedAttributionSpan {
    let peer_id = peer.to_string();
    ledger
        .iter()
        .find(|span| span.peer_id == peer_id)
        .unwrap_or_else(|| panic!("peer {peer} is missing from {ledger:?}"))
}

/// `verifyHistory` on `device` verifies the note and finds the writers of
/// `ledger`. Returns its report.
pub(crate) fn assert_history_matches(
    world: &mut AppWorld,
    device: &str,
    (local_id, document_id): (&str, &str),
    ledger: &[VerifiedAttributionSpan],
) -> Result<Value, SimError> {
    let report = run_verify_history(world, device, local_id, document_id)?;
    assert_eq!(
        report.get("status").and_then(Value::as_str),
        Some("verified")
    );
    assert_eq!(verify_report_to_parity(&report), ledger_to_parity(ledger));
    Ok(report)
}

/// `device` uploads `imported_bytes` as part of an update of its own, and every
/// device that is online receives it. `mutate_doc` may add to that update.
pub(crate) fn relay_delta(
    world: &mut AppWorld,
    device: &str,
    (local_id, document_id): (&str, &str),
    imported_bytes: &[u8],
    mutate_doc: impl FnOnce(&LoroDoc),
) -> Result<(), SimError> {
    let relayer = world.device(device)?;
    queue_relayed_delta_on_device(relayer, local_id, imported_bytes, mutate_doc)?;
    relayer.request_document_sync(local_id, document_id)?;
    relayer.step()?;
    world.settle()
}

/// The folder that holds `document_id`.
pub(crate) fn folder_of(dev: &mut AppDevice, document_id: &str) -> Result<String, SimError> {
    list_document_container_links(dev.database()?, document_id)?
        .into_iter()
        .next()
        .ok_or_else(|| SimError::Internal(format!("no folder holds {document_id}")))
}

/// Signs as the device does.
pub(crate) fn enrolled_signer(dev: &mut AppDevice) -> Result<EnrolledSigner, SimError> {
    EnrolledSigner::from_enrollment(&dev.enrollment()?)
        .map_err(|e| SimError::Internal(format!("from_enrollment: {e}")))
}

/// Who wrote which characters of the note `local_id`, as the app shows it.
pub(crate) fn text_blame(
    dev: &mut AppDevice,
    local_id: &str,
) -> Result<pb::DocumentTextBlame, SimError> {
    let response: pb::InspectDocumentBlameResponse = dev.call(
        rpc!(Document, InspectDocumentBlame),
        &pb::InspectDocumentBlameRequest {
            local_id: local_id.to_owned(),
            stop_index: None,
            app_kind: None,
            max_characters: None,
        },
    )?;
    Ok(response
        .blame
        .expect("blame report")
        .text_blame
        .expect("text blame"))
}
