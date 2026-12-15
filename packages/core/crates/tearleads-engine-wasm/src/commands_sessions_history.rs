//! Document history/blame inspection and bounded index backfill command
//! handlers for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_engine::crdt::decode_base64;
use tearleads_engine::editing::{
    DEFAULT_BACKFILL_BATCH_LIMIT, DOCUMENTS_APP_KIND, DocumentFoundingUpdate,
    DocumentHistoryViewer, MAX_BLAME_CHARACTER_COUNT, compute_document_blame_report,
    read_local_founding_update_from_storage, run_index_backfill_batch_with_cursor,
};
use zeroize::Zeroizing;

use crate::commands::{opt_bool, opt_limit, opt_str, req_str};
use crate::commands_sessions_encode::{
    encode_backfill_result, encode_blame_report, encode_founding_update, encode_history_change,
    encode_history_stop, encode_history_view,
};
use crate::commands_sessions_parse::{map_editing_error, parse_attribution_segments};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

fn open_inspect_viewer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    snapshot_base64: Option<&str>,
) -> Result<DocumentHistoryViewer, (&'static str, String)> {
    if let Some(encoded_snapshot) = snapshot_base64 {
        // An empty base64 string decodes to 0 bytes; `open_from_snapshot_bytes`
        // treats an empty slice as a fresh empty viewer before `import_snapshot`.
        let bytes = if encoded_snapshot.is_empty() {
            Zeroizing::new(Vec::new())
        } else {
            Zeroizing::new(
                decode_base64(encoded_snapshot)
                    .map_err(|err| ("invalid_params", err.to_string()))?,
            )
        };
        return DocumentHistoryViewer::open_from_snapshot_bytes(&bytes)
            .map_err(|err| map_editing_error(&err));
    }
    DocumentHistoryViewer::open_from_storage(storage, app_kind, local_id)
        .map_err(|err| map_editing_error(&err))?
        .ok_or_else(|| {
            (
                "not_found",
                format!("no persisted history found for document '{local_id}'"),
            )
        })
}

fn read_optional_founding_update<H: EngineHostCallbacks>(
    viewer: &mut DocumentHistoryViewer,
    storage: &mut HostStoragePort<'_, H>,
    app_kind: &str,
    local_id: &str,
    from_snapshot: bool,
) -> Result<Option<Value>, (&'static str, String)> {
    if from_snapshot {
        if viewer.stops().is_empty() {
            return Ok(None);
        }
        let content = viewer.view_at(0).map_err(|err| map_editing_error(&err))?;
        let seed_tag = content.seed_tag.clone();
        return Ok(Some(encode_founding_update(&DocumentFoundingUpdate {
            content,
            seed_tag,
            writer_user_id: None,
        })));
    }
    Ok(
        read_local_founding_update_from_storage(storage, app_kind, local_id)
            .map_err(|err| map_editing_error(&err))?
            .as_ref()
            .map(encode_founding_update),
    )
}

pub(crate) fn cmd_inspect_document_history<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let local_id = req_str(params, "localId")?;
    let app_kind = opt_str(params, "appKind")?.unwrap_or(DOCUMENTS_APP_KIND);
    let include_diff = opt_bool(params, "includeDiff", true)?;
    let include_founding = opt_bool(params, "includeFoundingUpdate", false)?;
    let segments = parse_attribution_segments(params)?;
    let include_blame = opt_bool(params, "includeBlame", segments.is_some())?;
    let snapshot_base64 = match params.get("snapshotBase64") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(raw.as_str().ok_or_else(|| {
            (
                "invalid_params",
                "optional 'snapshotBase64' must be a string".to_owned(),
            )
        })?),
    };
    let stop_index = match params.get("stopIndex") {
        None | Some(Value::Null) => None,
        Some(raw) => {
            let n = raw.as_i64().ok_or_else(|| {
                (
                    "invalid_params",
                    "optional 'stopIndex' must be an integer >= -1".to_owned(),
                )
            })?;
            Some(isize::try_from(n).map_err(|_| {
                (
                    "invalid_params",
                    "optional 'stopIndex' out of range".to_owned(),
                )
            })?)
        }
    };

    let mut storage = HostStoragePort::new(host);
    let mut viewer = open_inspect_viewer(&mut storage, app_kind, local_id, snapshot_base64)?;
    let stop_count = viewer.stops().len();
    let stops: Vec<Value> = viewer.stops().iter().map(encode_history_stop).collect();
    let latest_index = isize::try_from(stop_count).unwrap_or(0) - 1;
    let head_version: Vec<Value> = viewer
        .version_at(latest_index)
        .map_err(|err| map_editing_error(&err))?
        .into_iter()
        .map(|entry| {
            json!({
                "peerId": entry.peer_id.to_string(),
                "counter": entry.counter,
            })
        })
        .collect();

    let (view, diff) = if let Some(idx) = stop_index {
        let v = viewer.view_at(idx).map_err(|err| map_editing_error(&err))?;
        let d = if include_diff && idx >= 0 {
            let u = usize::try_from(idx).unwrap_or(0);
            Some(viewer.diff_at(u).map_err(|err| map_editing_error(&err))?)
        } else {
            None
        };
        (
            Some(encode_history_view(&v)),
            d.as_ref().map(encode_history_change),
        )
    } else {
        (None, None)
    };

    let target_index = stop_index.unwrap_or(latest_index);
    let founding_update = if include_founding {
        read_optional_founding_update(
            &mut viewer,
            &mut storage,
            app_kind,
            local_id,
            snapshot_base64.is_some(),
        )?
    } else {
        None
    };

    let blame = if include_blame {
        let doc = viewer
            .checkout_at(target_index)
            .map_err(|err| map_editing_error(&err))?;
        let segs = segments.as_deref().unwrap_or(&[]);
        let report = compute_document_blame_report(doc, segs, MAX_BLAME_CHARACTER_COUNT)
            .map_err(|err| map_editing_error(&err))?;
        Some(encode_blame_report(&report))
    } else {
        None
    };

    Ok(json!({
        "localId": local_id,
        "stopCount": stop_count,
        "stops": stops,
        "headVersion": head_version,
        "view": view,
        "diff": diff,
        "foundingUpdate": founding_update,
        "blame": blame,
    }))
}

pub(crate) fn cmd_run_index_backfill_batch<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let read_only = opt_bool(params, "readOnly", false)?;
    let after_cursor = opt_str(params, "afterDocumentLocalId")?;
    let batch_limit = if read_only {
        0
    } else {
        opt_limit(params, "batchLimit", DEFAULT_BACKFILL_BATCH_LIMIT, 500)?
    };
    let mut storage = HostStoragePort::new(host);
    let result = run_index_backfill_batch_with_cursor(&mut storage, batch_limit, after_cursor)
        .map_err(|err| map_editing_error(&err))?;
    Ok(encode_backfill_result(&result))
}
