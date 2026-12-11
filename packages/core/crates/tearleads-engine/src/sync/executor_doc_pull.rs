//! Multi-page document pull, DEK/KEK log recovery, writer authorization
//! verification, and transactional projection materialization for
//! [`super::executor::DefaultSyncLaneExecutor`].

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, StoragePort};

use crate::materializer::DocumentMaterializationInput;

use super::SyncError;
use super::document_pull::{
    ApplyPulledPageInput, judge_and_apply_pulled_document_page, pull_document_page,
};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_purge::build_current_frontier;
use super::executor_keys::recover_document_deks_for_pull;
use super::executor_trust::fetch_and_verify_document_projection;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;

const MAX_STATE_STALE_RETRIES: u32 = 3;
const MAX_PULL_PAGES_PER_SYNC: u32 = 64;

#[allow(clippy::too_many_arguments)]
pub(super) fn pull_and_apply_all_pages<S, H, C, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &mut Value,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    for attempt in 0..=MAX_STATE_STALE_RETRIES {
        let (frontier, sent_cursor) = build_current_frontier(
            storage,
            app_kind,
            local_id,
            document_id,
            doc_projection,
            exec.peer_id(),
        )?;
        match pull_document_page(client, &frontier) {
            Ok(first_page) => {
                return apply_response_and_drain_pages(
                    exec,
                    storage,
                    client,
                    crypto,
                    app_kind,
                    local_id,
                    document_id,
                    doc_projection,
                    &frontier,
                    sent_cursor.as_deref(),
                    first_page,
                    now_iso,
                );
            }
            Err(SyncError::HttpStatus {
                status: 409,
                code: Some(ref code),
                ..
            }) if code == "document_sync_state_stale" && attempt < MAX_STATE_STALE_RETRIES => {
                *doc_projection = fetch_and_verify_document_projection(
                    exec,
                    storage,
                    client,
                    held_citations,
                    document_id,
                    now_iso,
                )?;
            }
            Err(err) => return Err(err),
        }
    }
    Err(SyncError::Protocol(format!(
        "document pull exhausted state-stale retries for {document_id}"
    )))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_response_and_drain_pages<S, H, C, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    base_frontier: &DocumentPullFrontier,
    sent_cursor: Option<&str>,
    initial_response: DocumentSyncResponseWire,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let organization_id = extract_doc_org_id(doc_projection)?;
    let primary_container = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .map(str::to_owned);
    let mut response = initial_response;
    let mut is_first_page = true;

    for _page in 0..MAX_PULL_PAGES_PER_SYNC {
        let deks = {
            let caller = exec.caller_keys().clone();
            recover_document_deks_for_pull(
                client,
                crypto,
                document_id,
                doc_projection,
                &response.updates,
                &caller,
                exec.known_container_keks_mut(),
            )?
        };
        let auths = build_document_write_authorizations_for_updates(
            doc_projection,
            &response.content_key_bundles,
            &response.updates,
            exec.group_policies(),
        )?;
        let proj_meta = DocumentMaterializationInput {
            local_id,
            document_id: Some(document_id),
            container_id: primary_container.as_deref(),
            organization_id: Some(organization_id.as_str()),
            icon: None,
            updated_at: now_iso,
        };
        let applied = judge_and_apply_pulled_document_page(
            storage,
            crypto,
            &response,
            &ApplyPulledPageInput {
                app_kind,
                local_id,
                organization_id: &organization_id,
                own_peer_id: exec.peer_id(),
                deks: &deks,
                writer_public_keys: exec.signer_public_keys(),
                document_authorizations: &auths,
                is_first_page,
                sent_processed_cursor: if is_first_page { sent_cursor } else { None },
                rebuild_budget_bytes: None,
                projection_metadata: Some(&proj_meta),
                now_iso,
            },
        )?;
        exec.stats_mut().pull_pages_applied = exec.stats_mut().pull_pages_applied.saturating_add(1);
        if !applied.has_more {
            return Ok(());
        }
        let Some(next_cursor) = response.pull_page.next_cursor.clone() else {
            return Ok(());
        };
        let mut next_frontier = base_frontier.clone();
        next_frontier.local_version_vector = Some(applied.frontier_version_vector);
        next_frontier.processed_through_update_id = None;
        next_frontier.pull_cursor = Some(next_cursor);
        response = pull_document_page(client, &next_frontier)?;
        is_first_page = false;
    }
    Err(SyncError::Protocol(format!(
        "document pull exceeded {MAX_PULL_PAGES_PER_SYNC} pages for {document_id}"
    )))
}
