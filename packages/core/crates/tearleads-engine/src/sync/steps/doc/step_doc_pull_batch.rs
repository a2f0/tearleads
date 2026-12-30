//! Batch document pull request/response codec and `DrainPullPagesStep` batch
//! pull handlers (`POST /documents/pulls/query`).

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::has_queued_history_updates;
use tearleads_core::canonical::StringMap;

use crate::sync::SyncError;
use crate::sync::documents::document_loro_isolation::{
    LoroWindowPolicy, scope_needs_isolated_pull,
};
use crate::sync::documents::document_sync_types::MAX_DOCUMENT_PULL_BATCH_ITEMS;
use crate::sync::documents::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncResponseWire, parse_document_sync_response,
};
use crate::sync::runner::executor_doc::MAX_STATE_STALE_RETRIES;
use crate::sync::runner::executor_doc_purge::build_current_frontier;
use crate::sync::steps::doc::step_doc_pull::{DrainPullPagesStep, PullPhase};
use crate::sync::steps::doc::step_doc_pull_dek::PullPageContext;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, decode_step_json_response};
use crate::sync::trust::held_people::HeldPeople;

pub(in crate::sync) enum PrimaryBatchOutcome {
    Sync(Box<DocumentSyncResponseWire>),
    Deferred,
    Stale,
}

#[inline(never)]
pub(super) fn build_batch_pull_body(
    frontiers: &[DocumentPullFrontier],
) -> Result<Value, SyncError> {
    let mut items = Vec::with_capacity(frontiers.len());
    for item in frontiers {
        let mut obj = Map::new();
        obj.insert(
            "documentId".to_owned(),
            Value::String(item.document_id.clone()),
        );
        item.write_fields_into(&mut obj)?;
        items.push(Value::Object(obj));
    }
    Ok(crate::json_obj! { "items": items })
}

pub(super) type CachedExtraPull = (String, Option<String>, u32, DocumentSyncResponseWire);

#[inline(never)]
pub(super) fn decode_batch_pull_results(
    resp: &Value,
    primary_doc_id: &str,
    primary_epoch: u32,
    expected_extras: &StringMap<(Option<String>, u32)>,
) -> Result<(PrimaryBatchOutcome, Vec<CachedExtraPull>), SyncError> {
    let raw_results = resp
        .get("results")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= MAX_DOCUMENT_PULL_BATCH_ITEMS)
        .ok_or_else(|| SyncError::protocol("document pulls response missing results"))?;
    let mut primary = PrimaryBatchOutcome::Deferred;
    let mut extras = Vec::new();
    for entry in raw_results {
        let Some(doc_id) = entry
            .get("documentId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if doc_id == primary_doc_id {
            if let Some(sync_val) = entry.get("sync") {
                primary = PrimaryBatchOutcome::Sync(Box::new(parse_document_sync_response(
                    sync_val,
                    primary_doc_id,
                    primary_epoch,
                )?));
            } else if let Some(fail_val) = entry.get("failure") {
                let status = fail_val.get("status").and_then(Value::as_u64);
                let code = fail_val
                    .get("body")
                    .and_then(|b| b.get("code"))
                    .and_then(Value::as_str);
                if status == Some(409) && code == Some("document_sync_state_stale") {
                    primary = PrimaryBatchOutcome::Stale;
                }
            }
        } else if let Some((cursor, epoch)) = expected_extras.get(doc_id)
            && let Some(sync_val) = entry.get("sync")
            && let Ok(parsed) = parse_document_sync_response(sync_val, doc_id, *epoch)
        {
            extras.push((doc_id.to_owned(), cursor.clone(), *epoch, parsed));
        }
    }
    Ok((primary, extras))
}

#[allow(clippy::type_complexity)]
pub(super) fn build_batch_pull_http_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    primary_document_id: &str,
    frontier: &DocumentPullFrontier,
    extra_targets: Vec<(String, String, String)>,
) -> Result<Option<(HttpRequest, StringMap<(Option<String>, u32)>)>, SyncError> {
    let mut batch_frontiers = vec![frontier.clone()];
    let mut expected_extras = StringMap::new();
    for (ak, lid, did) in extra_targets {
        if batch_frontiers.len() >= MAX_DOCUMENT_PULL_BATCH_ITEMS {
            break;
        }
        if did == primary_document_id
            || expected_extras.contains_key(&did)
            || deps.exec.has_prefetched_doc_pull(&did)
        {
            continue;
        }
        let Some(extra_proj) = deps.exec.get_prefetched_doc_projection(&did).cloned() else {
            continue;
        };
        if has_queued_history_updates(deps.storage, &ak, &lid).unwrap_or(true) {
            continue;
        }
        if deps.exec.loro_window_policy() != LoroWindowPolicy::Disabled {
            let own_lifetime_id = deps.exec.ensure_loro_lifetime_id(deps.env.now_ms);
            if scope_needs_isolated_pull(deps.storage, &ak, &lid, &did, &own_lifetime_id)
                .unwrap_or(true)
            {
                continue;
            }
        }
        let Ok(extra_peer_id) = deps.exec.peer_id_for_document(deps.storage, &ak, &lid) else {
            continue;
        };
        let Ok((extra_frontier, extra_cursor)) =
            build_current_frontier(deps.storage, &ak, &lid, &did, &extra_proj, extra_peer_id)
        else {
            continue;
        };
        let _ = expected_extras.insert(did, (extra_cursor, extra_frontier.content_key_epoch));
        batch_frontiers.push(extra_frontier);
    }
    if expected_extras.is_empty() {
        return Ok(None);
    }
    let body = build_batch_pull_body(&batch_frontiers)?;
    let req = deps.env.build_json_request(
        HttpMethod::Post,
        "/documents/pulls/query",
        Some(&body),
        true,
    )?;
    Ok(Some((req, expected_extras)))
}

impl DrainPullPagesStep {
    pub(super) fn build_batch_pull_request<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
        frontier: &DocumentPullFrontier,
        sent_cursor: Option<String>,
        extra_targets: Vec<(String, String, String)>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some((req, expected_extras)) =
            build_batch_pull_http_request(deps, &self.document_id, frontier, extra_targets)?
        else {
            return Ok(None);
        };
        self.phase = PullPhase::AwaitBatchPull {
            stale_attempt,
            frontier: frontier.clone(),
            sent_cursor,
            expected_extras,
        };
        Ok(Some(req))
    }

    pub(super) fn handle_batch_pull_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        stale_attempt: u32,
        frontier: DocumentPullFrontier,
        sent_cursor: Option<String>,
        expected_extras: &StringMap<(Option<String>, u32)>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp_val = decode_step_json_response(raw)?;
        let (primary_outcome, cached_extras) = decode_batch_pull_results(
            &resp_val,
            &frontier.document_id,
            frontier.content_key_epoch,
            expected_extras,
        )?;
        for (did, cursor, epoch, resp) in cached_extras {
            deps.exec
                .insert_prefetched_doc_pull(did, cursor, epoch, resp);
        }
        match primary_outcome {
            PrimaryBatchOutcome::Sync(response) => {
                self.phase = PullPhase::PreparePage(Box::new(PullPageContext {
                    base_frontier: frontier,
                    sent_cursor,
                    response: *response,
                    is_first_page: true,
                    page_count: 0,
                    held: HeldPeople::default(),
                    warmed_claim_authors: false,
                }));
                Ok(())
            }
            PrimaryBatchOutcome::Deferred => {
                self.phase = PullPhase::StartFirstPull { stale_attempt };
                Ok(())
            }
            PrimaryBatchOutcome::Stale if stale_attempt < MAX_STATE_STALE_RETRIES => {
                self.phase = PullPhase::RefreshStaleProjection {
                    next_stale_attempt: stale_attempt.saturating_add(1),
                    sub: Box::new(FetchVerifiedProjectionStep::document(
                        self.document_id.clone(),
                    )),
                };
                Ok(())
            }
            PrimaryBatchOutcome::Stale => Err(SyncError::http_status(
                409,
                Some("document_sync_state_stale".to_owned()),
                "document sync state stale".to_owned(),
                None,
                None,
            )),
        }
    }
}
