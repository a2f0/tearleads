//! Canonical history serialization for comparing two `LoroDoc` oplogs
//! independent of update chunking or snapshot compaction
//! (`packages/loro/src/historyCanonicalization.ts`).

use loro::{JsonSchema, LoroDoc, VersionVector};
use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::crdt::EngineCrdtError;

use super::error::EditingError;
use super::history_unit_runs::{RunEncoder, parse_id_str};

struct PeerChange {
    counter: i32,
    id: String,
    deps: Vec<String>,
    lamport: i64,
    msg: Option<String>,
    timestamp: i64,
    ops: Vec<Value>,
}

struct OpenChange {
    counter: i32,
    id: String,
    deps: Vec<String>,
    lamport: i64,
    msg: Option<String>,
    timestamp: i64,
    encoder: RunEncoder,
}

impl OpenChange {
    fn continues(&self, next: &PeerChange, peer: &str) -> bool {
        let prev_id = format!("{}@{peer}", next.counter - 1);
        next.deps.len() == 1
            && next.deps.first().map(String::as_str) == Some(prev_id.as_str())
            && next.lamport == self.lamport + i64::from(next.counter - self.counter)
            && next.timestamp == self.timestamp
            && next.msg == self.msg
    }

    fn close(mut self) -> Value {
        tearleads_core::canonical::sort_stable_by(&mut self.deps, std::cmp::Ord::cmp);
        crate::json_obj! {
            "deps": self.deps,
            "id": self.id,
            "lamport": self.lamport,
            "msg": self.msg,
            "ops": self.encoder.finish(),
            "timestamp": self.timestamp,
        }
    }
}

fn parse_peer_change(change: Value) -> Option<(String, PeerChange)> {
    let Value::Object(mut obj) = change else {
        return None;
    };
    let id = obj.remove("id")?.as_str()?.to_owned();
    let (counter, peer) = parse_id_str(&id)?;
    let deps = obj
        .remove("deps")
        .and_then(|v| match v {
            Value::Array(arr) => Some(
                arr.into_iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect(),
            ),
            _ => None,
        })
        .unwrap_or_default();
    let lamport = obj.remove("lamport")?.as_i64()?;
    let timestamp = obj.remove("timestamp")?.as_i64()?;
    let msg = obj
        .remove("msg")
        .and_then(|v| v.as_str().map(str::to_owned));
    let ops = match obj.remove("ops") {
        Some(Value::Array(arr)) => arr,
        _ => Vec::new(),
    };
    Some((
        peer,
        PeerChange {
            counter,
            id,
            deps,
            lamport,
            msg,
            timestamp,
            ops,
        },
    ))
}

fn canonical_peer_changes(peer: &str, mut changes: Vec<PeerChange>) -> Vec<Value> {
    tearleads_core::canonical::sort_stable_by_key(&mut changes, |change| change.counter);
    let mut canonical = Vec::new();
    let mut open: Option<OpenChange> = None;
    for next in changes {
        let should_continue = open.as_ref().is_some_and(|cur| cur.continues(&next, peer));
        if !should_continue {
            if let Some(prev) = open.take() {
                canonical.push(prev.close());
            }
            open = Some(OpenChange {
                counter: next.counter,
                id: next.id,
                deps: next.deps,
                lamport: next.lamport,
                msg: next.msg,
                timestamp: next.timestamp,
                encoder: RunEncoder::default(),
            });
        }
        if let Some(cur) = open.as_mut() {
            for op in next.ops {
                cur.encoder.push(op);
            }
        }
    }
    if let Some(prev) = open.take() {
        canonical.push(prev.close());
    }
    canonical
}

fn canonicalize_value(value: &Value) -> Value {
    match value {
        Value::Null => crate::json_arr!["null"],
        Value::Bool(b) => crate::json_arr!["boolean", *b],
        Value::Number(n) => crate::json_arr!["number", n.to_string()],
        Value::String(s) => crate::json_arr!["string", s],
        Value::Array(arr) => {
            let items: Vec<Value> = arr.iter().map(canonicalize_value).collect();
            crate::json_arr!["array", items]
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            tearleads_core::canonical::sort_stable_by(&mut entries, |(lk, _), (rk, _)| lk.cmp(rk));
            let pairs: Vec<Value> = entries
                .into_iter()
                .map(|(k, v)| crate::json_arr![k, canonicalize_value(v)])
                .collect();
            crate::json_arr!["object", pairs]
        }
    }
}

fn serialize_canonical_schema(schema: &JsonSchema) -> Result<String, EditingError> {
    let val = serde_json::to_value(schema)
        .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))?;
    let Value::Object(mut root) = val else {
        return Err(EditingError::Crdt(EngineCrdtError::Loro(
            "exported Loro JSON history was not an object".to_owned(),
        )));
    };
    let schema_version = root.remove("schema_version").unwrap_or(Value::Null);
    let peers = root.remove("peers").unwrap_or(Value::Null);
    let raw_changes = match root.remove("changes") {
        Some(Value::Array(arr)) => arr,
        _ => Vec::new(),
    };
    let mut by_peer: StringMap<Vec<PeerChange>> = StringMap::new();
    for raw in raw_changes {
        let Some((peer, parsed)) = parse_peer_change(raw) else {
            return Err(EditingError::Crdt(EngineCrdtError::Loro(
                "malformed change in exported Loro JSON history".to_owned(),
            )));
        };
        if let Some(changes) = by_peer.get_or_insert_default(&peer) {
            changes.push(parsed);
        }
    }
    let mut canonical_changes = Vec::new();
    for (peer, peer_changes) in by_peer.into_sorted_vec() {
        canonical_changes.extend(canonical_peer_changes(&peer, peer_changes));
    }
    let payload = crate::json_obj! {
        "changes": canonical_changes,
        "peers": peers,
        "schema_version": schema_version,
    };
    serde_json::to_string(&canonicalize_value(&payload))
        .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))
}

/// Returns the canonical serialized history identity of `doc` through `end_vv`,
/// invariant under update chunking and snapshot compaction.
pub(super) fn canonical_history_identity(
    doc: &LoroDoc,
    end_vv: &VersionVector,
) -> Result<String, EditingError> {
    let schema = doc
        .export_json_updates_without_peer_compression(&VersionVector::new(), end_vv)
        .map_err(EngineCrdtError::from)?;
    serialize_canonical_schema(&schema)
}
