//! `GET /containers/:id/kek-log`: every key a folder ever had, each sealed under
//! the next, so that a device that joins later can read what came before.

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use crate::server_http::json_response;
use crate::server_types::SimServer;

/// Epochs on one page, as in the real API.
const PAGE_LIMIT: usize = 256;

fn epoch_of(entry: &Value) -> Option<u64> {
    entry.get("containerKeyEpoch")?.as_u64()
}

fn log_entry(kek_level: &Value, bridge: Option<&Value>) -> Value {
    let field = |name: &str| kek_level.get(name).cloned().unwrap_or(Value::Null);
    json!({
        "accessManifestHash": field("accessManifestHash"),
        "bridge": bridge,
        "containerKeyEpoch": field("containerKeyEpoch"),
        "containerKeyEpochId": field("containerKeyEpochId"),
        "keyring": field("keyring"),
        "parentContainerKeyEpochId": field("parentContainerKeyEpochId"),
        "wraps": field("wraps"),
    })
}

/// Adds the key that `kek_level` introduces. A change that keeps the key, such as
/// a share, only adds its wraps to the entry that is there.
pub(crate) fn log_container_key(
    srv: &mut SimServer,
    container_id: &str,
    kek_level: &Value,
    bridge: Option<&Value>,
) {
    if epoch_of(kek_level).is_none() {
        return;
    }
    let log = srv
        .projections
        .container_key_logs
        .entry(container_id.to_owned())
        .or_default();
    if let Some(known) = log
        .last_mut()
        .filter(|entry| epoch_of(entry) == epoch_of(kek_level))
    {
        let kept = known.get_mut("wraps").and_then(Value::as_array_mut);
        let wraps = kek_level.get("wraps").and_then(Value::as_array);
        if let (Some(kept), Some(wraps)) = (kept, wraps) {
            for wrap in wraps {
                if !kept.contains(wrap) {
                    kept.push(wrap.clone());
                }
            }
        }
        return;
    }
    log.push(log_entry(kek_level, bridge));
}

/// The key of a folder that a test wrote into the server, and nobody changed yet.
fn seeded_key(srv: &SimServer, container_id: &str) -> Option<Value> {
    let projection = &srv.projections.containers.get(container_id)?.projection;
    let level = projection.get("containerKeks")?.as_array()?.last()?;
    epoch_of(level).map(|_| log_entry(level, None))
}

/// Answers the route, or `None` for any other.
pub(crate) fn handle_key_log_route(
    srv: &SimServer,
    user_id: &str,
    path: &str,
) -> Option<HttpResponse> {
    let (pathname, query) = path.split_once('?').unwrap_or((path, ""));
    let container_id = pathname
        .strip_prefix("/containers/")?
        .strip_suffix("/kek-log")?;
    let Some(container) = srv.containers.get(container_id) else {
        let missing = json!({ "error": "Container not found" });
        return Some(json_response(404, &missing));
    };
    if srv
        .effective_container_access(container_id, user_id)
        .is_none()
    {
        return Some(json_response(403, &json!({ "error": "Forbidden" })));
    }
    let number = |name: &str| {
        query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .find_map(|(key, value)| (key == name).then(|| value.parse::<u64>().ok())?)
            .unwrap_or(0)
    };
    let (after, keyring_for) = (number("afterKeyEpoch"), number("keyringForEpoch"));
    let log = srv.projections.container_key_logs.get(container_id);
    let seeded = log.is_none().then(|| seeded_key(srv, container_id));
    let mut later = log
        .into_iter()
        .flatten()
        .chain(seeded.iter().flatten())
        .filter(|entry| epoch_of(entry).is_some_and(|epoch| epoch > after));
    let mut epochs: Vec<Value> = later.by_ref().take(PAGE_LIMIT).cloned().collect();
    let has_more = later.next().is_some();
    for entry in &mut epochs {
        let keeps_keyring = epoch_of(entry) == Some(keyring_for);
        let Some(entry) = entry.as_object_mut() else {
            continue;
        };
        if !keeps_keyring {
            entry.insert("keyring".to_owned(), Value::Null);
        }
        if let Some(wraps) = entry.get_mut("wraps").and_then(Value::as_array_mut) {
            wraps.retain(|wrap| is_readable(srv, &container.organization_id, user_id, wrap));
        }
    }
    Some(json_response(
        200,
        &json!({ "containerId": container_id, "epochs": epochs, "hasMore": has_more }),
    ))
}

/// Whether `user_id` could open `wrap`. Nobody is told who else has one.
fn is_readable(srv: &SimServer, organization_id: &str, user_id: &str, wrap: &Value) -> bool {
    let field = |name: &str| wrap.get(name).and_then(Value::as_str).unwrap_or_default();
    match field("recipientKind") {
        "container" => true,
        "group" => srv
            .org_read_models
            .get(organization_id)
            .is_some_and(|model| model.is_group_member(field("recipientId"), user_id)),
        _ => field("recipientId") == user_id,
    }
}
