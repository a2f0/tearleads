//! Canonical history serialization for comparing two `LoroDoc` oplogs
//! independent of update chunking or snapshot compaction
//! (`packages/loro/src/historyCanonicalization.ts`).

use loro::{
    JsonChange, JsonListOp, JsonMapOp, JsonMovableListOp, JsonOp, JsonOpContent, JsonSchema,
    JsonTextOp, JsonTreeOp, LoroDoc, LoroValue, VersionVector,
};
use serde_json::{Map, Number, Value};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::crdt::EngineCrdtError;

use super::error::EditingError;
use super::history_unit_runs::RunEncoder;

const LORO_CONTAINER_ID_PREFIX: &str = "🦜:";
const LORO_BINARY_PREFIX: &str = "🦜:binary:";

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

#[inline(never)]
fn loro_value_to_json(value: &LoroValue) -> Value {
    match value {
        LoroValue::Null => Value::Null,
        LoroValue::Bool(b) => Value::Bool(*b),
        LoroValue::Double(d) => Number::from_f64(*d).map_or(Value::Null, Value::Number),
        LoroValue::I64(i) => Value::from(*i),
        LoroValue::String(s) => Value::String((**s).clone()),
        LoroValue::Binary(b) => Value::String(format!(
            "{LORO_BINARY_PREFIX}{}",
            encode_canonical_base64(b)
        )),
        LoroValue::List(items) => Value::Array(items.iter().map(loro_value_to_json).collect()),
        LoroValue::Map(entries) => {
            let mut map = Map::new();
            for (k, v) in entries.iter() {
                let _ = map.insert(k.clone(), loro_value_to_json(v));
            }
            Value::Object(map)
        }
        LoroValue::Container(id) => Value::String(format!("{LORO_CONTAINER_ID_PREFIX}{id}")),
    }
}

fn loro_values_to_json(values: &[LoroValue]) -> Vec<Value> {
    values.iter().map(loro_value_to_json).collect()
}

fn json_op_content_to_value(content: &JsonOpContent) -> Result<Value, EditingError> {
    Ok(match content {
        JsonOpContent::List(JsonListOp::Insert { pos, value })
        | JsonOpContent::MovableList(JsonMovableListOp::Insert { pos, value }) => {
            crate::json_obj! {
                "type": "insert",
                "pos": *pos,
                "value": loro_values_to_json(value),
            }
        }
        JsonOpContent::List(JsonListOp::Delete { pos, len, start_id })
        | JsonOpContent::MovableList(JsonMovableListOp::Delete { pos, len, start_id })
        | JsonOpContent::Text(JsonTextOp::Delete { pos, len, start_id }) => crate::json_obj! {
            "type": "delete",
            "pos": *pos,
            "len": *len,
            "start_id": start_id.to_string(),
        },
        JsonOpContent::MovableList(JsonMovableListOp::Move { from, to, elem_id }) => {
            crate::json_obj! {
                "type": "move",
                "from": *from,
                "to": *to,
                "elem_id": elem_id.to_string(),
            }
        }
        JsonOpContent::MovableList(JsonMovableListOp::Set { elem_id, value }) => crate::json_obj! {
            "type": "set",
            "elem_id": elem_id.to_string(),
            "value": loro_value_to_json(value),
        },
        JsonOpContent::Map(JsonMapOp::Insert { key, value }) => crate::json_obj! {
            "type": "insert",
            "key": key,
            "value": loro_value_to_json(value),
        },
        JsonOpContent::Map(JsonMapOp::Delete { key }) => crate::json_obj! {
            "type": "delete",
            "key": key,
        },
        JsonOpContent::Text(JsonTextOp::Insert { pos, text }) => crate::json_obj! {
            "type": "insert",
            "pos": *pos,
            "text": text,
        },
        JsonOpContent::Text(JsonTextOp::Mark {
            start,
            end,
            style_key,
            style_value,
            info,
        }) => crate::json_obj! {
            "type": "mark",
            "start": *start,
            "end": *end,
            "style_key": style_key,
            "style_value": loro_value_to_json(style_value),
            "info": *info,
        },
        JsonOpContent::Text(JsonTextOp::MarkEnd) => crate::json_obj! {
            "type": "mark_end",
        },
        JsonOpContent::Tree(JsonTreeOp::Create {
            target,
            parent,
            fractional_index,
        }) => crate::json_obj! {
            "type": "create",
            "target": target.to_string(),
            "parent": parent.map(|id| id.to_string()),
            "fractional_index": fractional_index.to_string(),
        },
        JsonOpContent::Tree(JsonTreeOp::Move {
            target,
            parent,
            fractional_index,
        }) => crate::json_obj! {
            "type": "move",
            "target": target.to_string(),
            "parent": parent.map(|id| id.to_string()),
            "fractional_index": fractional_index.to_string(),
        },
        JsonOpContent::Tree(JsonTreeOp::Delete { target }) => crate::json_obj! {
            "type": "delete",
            "target": target.to_string(),
        },
        JsonOpContent::Future(wrapper) => {
            let text = serde_json::to_string(wrapper)
                .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))?;
            serde_json::from_str(&text)
                .map_err(|err| EditingError::Crdt(EngineCrdtError::Loro(err.to_string())))?
        }
    })
}

fn json_op_to_value(op: &JsonOp) -> Result<Value, EditingError> {
    Ok(crate::json_obj! {
        "container": op.container.to_string(),
        "content": json_op_content_to_value(&op.content)?,
        "counter": op.counter,
    })
}

fn convert_peer_change(change: &JsonChange) -> Result<(String, PeerChange), EditingError> {
    let mut ops = Vec::with_capacity(change.ops.len());
    for op in &change.ops {
        ops.push(json_op_to_value(op)?);
    }
    Ok((
        change.id.peer.to_string(),
        PeerChange {
            counter: change.id.counter,
            id: change.id.to_string(),
            deps: change.deps.iter().map(ToString::to_string).collect(),
            lamport: i64::from(change.lamport),
            msg: change.msg.clone(),
            timestamp: change.timestamp,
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
    let peers = match &schema.peers {
        Some(list) => Value::Array(list.iter().map(|p| Value::String(p.to_string())).collect()),
        None => Value::Null,
    };
    let mut by_peer: StringMap<Vec<PeerChange>> = StringMap::new();
    for change in &schema.changes {
        let (peer, parsed) = convert_peer_change(change)?;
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
        "schema_version": schema.schema_version,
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

#[cfg(test)]
mod tests {
    use loro::{
        CommitOptions, LoroDoc, LoroList, LoroMap, LoroValue, StyleConfig, StyleConfigMap,
        VersionVector,
    };
    use serde_json::Value;

    use super::{convert_peer_change, json_op_to_value, serialize_canonical_schema};

    #[test]
    fn direct_json_op_conversion_matches_serde_json_to_value() {
        let doc = LoroDoc::new();
        doc.set_peer_id(42).unwrap();
        let mut styles = StyleConfigMap::new();
        styles.insert("bold".into(), StyleConfig::default());
        doc.config_text_style(styles);

        let text = doc.get_text("body");
        text.insert(0, "hello world").unwrap();
        text.mark(0..5, "bold", true).unwrap();
        text.delete(5, 6).unwrap();

        let map = doc.get_map("meta");
        map.insert("n", LoroValue::Null).unwrap();
        map.insert("b", true).unwrap();
        map.insert("i", 7_i64).unwrap();
        map.insert("f", 1.5_f64).unwrap();
        map.insert("s", "abc").unwrap();
        map.insert("bin0", Vec::<u8>::new()).unwrap();
        map.insert("bin1", vec![0xff_u8]).unwrap();
        map.insert("bin2", vec![1_u8, 2]).unwrap();
        map.insert("bin3", vec![1_u8, 2, 3]).unwrap();
        let mut nested_map = std::collections::HashMap::new();
        nested_map.insert("k".to_owned(), LoroValue::from(vec![9_u8, 10]));
        map.insert(
            "nested_val",
            LoroValue::from(vec![
                LoroValue::from(nested_map),
                LoroValue::from(vec![LoroValue::from(1_i64), LoroValue::Bool(false)]),
            ]),
        )
        .unwrap();
        let sub_list = map.insert_container("sub", LoroList::new()).unwrap();
        sub_list.push("x").unwrap();
        map.delete("i").unwrap();
        doc.commit_with(CommitOptions::new().commit_msg("first commit"));

        let list = doc.get_list("items");
        list.insert(0, "one").unwrap();
        list.insert(1, "two").unwrap();
        list.delete(0, 1).unwrap();

        let mlist = doc.get_movable_list("rows");
        mlist.insert(0, "r1").unwrap();
        mlist.insert(1, "r2").unwrap();
        mlist.mov(0, 1).unwrap();
        mlist.set(0, "r2b").unwrap();
        mlist.delete(1, 1).unwrap();

        let tree = doc.get_tree("nodes");
        let n1 = tree.create(None).unwrap();
        let n2 = tree.create(Some(n1)).unwrap();
        tree.mov(n2, None).unwrap();
        tree.delete(n2).unwrap();
        let _nested = map.insert_container("m", LoroMap::new()).unwrap();
        doc.commit_with(CommitOptions::new().commit_msg("second commit"));

        let schema = doc
            .export_json_updates_without_peer_compression(&VersionVector::new(), &doc.oplog_vv())
            .unwrap();
        let expected_root = serde_json::to_value(&schema).unwrap();
        let expected_changes = expected_root["changes"].as_array().unwrap();
        assert_eq!(schema.changes.len(), expected_changes.len());
        assert!(schema.changes.len() >= 2);
        for (change, expected_change) in schema.changes.iter().zip(expected_changes.iter()) {
            let expected_ops = expected_change["ops"].as_array().unwrap();
            let actual_ops: Vec<Value> = change
                .ops
                .iter()
                .map(|op| json_op_to_value(op).unwrap())
                .collect();
            assert_eq!(actual_ops, *expected_ops);

            let (peer, parsed) = convert_peer_change(change).unwrap();
            assert_eq!(parsed.id, format!("{}@{peer}", change.id.counter));
            assert_eq!(
                parsed.id,
                expected_change["id"].as_str().unwrap().to_owned()
            );
            let expected_deps: Vec<String> = expected_change["deps"]
                .as_array()
                .unwrap()
                .iter()
                .map(|d| d.as_str().unwrap().to_owned())
                .collect();
            assert_eq!(parsed.deps, expected_deps);
            assert_eq!(parsed.msg.as_deref(), expected_change["msg"].as_str());
            assert_eq!(parsed.lamport, expected_change["lamport"].as_i64().unwrap());
        }
        let canonical = serialize_canonical_schema(&schema).unwrap();
        assert!(canonical.contains("first commit") && canonical.contains("second commit"));
        assert!(canonical.contains("🦜:binary:/w==") && canonical.contains("🦜:binary:AQI="));
    }
}
