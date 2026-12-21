//! Sequence operation run coalescing for canonical history identity
//! (`packages/loro/src/historyUnitRuns.ts`).

use serde_json::{Map, Value};

#[derive(Clone, Copy, PartialEq, Eq)]
enum SequenceKind {
    Text,
    List,
}

fn sequence_kind(container: &str) -> Option<SequenceKind> {
    if container.ends_with(":Text") {
        Some(SequenceKind::Text)
    } else if container.ends_with(":List") || container.ends_with(":MovableList") {
        Some(SequenceKind::List)
    } else {
        None
    }
}

pub(super) fn parse_id_str(id: &str) -> Option<(i32, String)> {
    let (counter_str, peer) = id.split_once('@')?;
    let counter = counter_str.parse::<i32>().ok()?;
    Some((counter, peer.to_owned()))
}

struct RunStart {
    container: String,
    counter: i32,
    pos: i64,
}

enum Run {
    Text {
        container: String,
        counter: i32,
        pos: i64,
        length: i32,
        parts: Vec<String>,
    },
    List {
        container: String,
        counter: i32,
        pos: i64,
        values: Vec<Value>,
    },
    Delete {
        container: String,
        counter: i32,
        pos: i64,
        direction: i8,
        length: i32,
        peer: String,
        target: i32,
    },
}

impl Run {
    fn container(&self) -> &str {
        match self {
            Self::Text { container, .. }
            | Self::List { container, .. }
            | Self::Delete { container, .. } => container,
        }
    }

    fn counter(&self) -> i32 {
        match self {
            Self::Text { counter, .. }
            | Self::List { counter, .. }
            | Self::Delete { counter, .. } => *counter,
        }
    }

    fn len(&self) -> i32 {
        match self {
            Self::Text { length, .. } | Self::Delete { length, .. } => *length,
            Self::List { values, .. } => i32::try_from(values.len()).unwrap_or(i32::MAX),
        }
    }

    fn into_operation_value(self) -> Value {
        match self {
            Self::Text {
                container,
                counter,
                pos,
                parts,
                ..
            } => crate::json_obj! {
                "container": container,
                "content": crate::json_obj! {
                    "pos": pos,
                    "text": parts.concat(),
                    "type": "insert",
                },
                "counter": counter,
            },
            Self::List {
                container,
                counter,
                pos,
                values,
            } => crate::json_obj! {
                "container": container,
                "content": crate::json_obj! {
                    "pos": pos,
                    "type": "insert",
                    "value": values,
                },
                "counter": counter,
            },
            Self::Delete {
                container,
                counter,
                pos,
                direction,
                length,
                peer,
                target,
            } => {
                let backward = direction == -1;
                let lowest = if backward {
                    target - (length - 1)
                } else {
                    target
                };
                let signed_len = if backward { -length } else { length };
                crate::json_obj! {
                    "container": container,
                    "content": crate::json_obj! {
                        "len": signed_len,
                        "pos": pos,
                        "start_id": format!("{lowest}@{peer}"),
                        "type": "delete",
                    },
                    "counter": counter,
                }
            }
        }
    }
}

fn start_insert_run(
    start: RunStart,
    kind: SequenceKind,
    content: &Map<String, Value>,
) -> Option<Run> {
    if let Some(text) = content.get("text").and_then(Value::as_str) {
        if kind != SequenceKind::Text || text.is_empty() {
            return None;
        }
        let length = i32::try_from(text.chars().count()).ok()?;
        return Some(Run::Text {
            container: start.container,
            counter: start.counter,
            pos: start.pos,
            length,
            parts: vec![text.to_owned()],
        });
    }
    let values = content.get("value").and_then(Value::as_array)?;
    if kind != SequenceKind::List || values.is_empty() {
        return None;
    }
    Some(Run::List {
        container: start.container,
        counter: start.counter,
        pos: start.pos,
        values: values.clone(),
    })
}

fn start_delete_run(start: RunStart, content: &Map<String, Value>) -> Option<Run> {
    let start_id = content.get("start_id").and_then(Value::as_str)?;
    let raw_len = content.get("len").and_then(Value::as_i64)?;
    let len_i32 = i32::try_from(raw_len).ok()?;
    if len_i32 == 0 {
        return None;
    }
    let (lowest, peer) = parse_id_str(start_id)?;
    let length = len_i32.checked_abs()?;
    let direction: i8 = if length == 1 {
        0
    } else if len_i32 > 0 {
        1
    } else {
        -1
    };
    let target = if direction == -1 {
        lowest + length - 1
    } else {
        lowest
    };
    Some(Run::Delete {
        container: start.container,
        counter: start.counter,
        pos: start.pos,
        direction,
        length,
        peer,
        target,
    })
}

fn start_run(op: &Value) -> Option<Run> {
    let obj = op.as_object()?;
    let container = obj.get("container").and_then(Value::as_str)?;
    let counter = i32::try_from(obj.get("counter").and_then(Value::as_i64)?).ok()?;
    let content = obj.get("content").and_then(Value::as_object)?;
    let kind = sequence_kind(container)?;
    let pos = content.get("pos").and_then(Value::as_i64)?;
    let start = RunStart {
        container: container.to_owned(),
        counter,
        pos,
    };
    match content.get("type").and_then(Value::as_str) {
        Some("insert") if content.len() == 3 => start_insert_run(start, kind, content),
        Some("delete") if content.len() == 4 => start_delete_run(start, content),
        _ => None,
    }
}

fn continue_delete_run(run: &mut Run, next: Run) -> Option<Run> {
    let Run::Delete {
        pos: run_pos,
        direction: run_dir,
        length: run_len,
        peer: run_peer,
        target: run_target,
        ..
    } = run
    else {
        return Some(next);
    };
    let Run::Delete {
        container,
        counter,
        pos: next_pos,
        direction: next_dir,
        length: next_len,
        peer: next_peer,
        target: next_target,
    } = next
    else {
        return Some(next);
    };
    let last = *run_len - 1;
    let last_pos = if *run_dir == -1 {
        *run_pos - i64::from(last)
    } else {
        *run_pos
    };
    let last_target = *run_target + i32::from(*run_dir) * last;
    let step: i8 = if next_pos == last_pos && next_target == last_target + 1 {
        1
    } else if next_pos == last_pos - 1 && next_target == last_target - 1 {
        -1
    } else {
        0
    };
    if next_peer != *run_peer || step == 0 || *run_dir == -step {
        return Some(Run::Delete {
            container,
            counter,
            pos: next_pos,
            direction: next_dir,
            length: next_len,
            peer: next_peer,
            target: next_target,
        });
    }
    *run_dir = step;
    if next_dir != -step {
        *run_len += next_len;
        return None;
    }
    *run_len += 1;
    Some(Run::Delete {
        container,
        counter: counter + 1,
        pos: if next_dir == -1 {
            next_pos - 1
        } else {
            next_pos
        },
        direction: if next_len > 2 { next_dir } else { 0 },
        length: next_len - 1,
        peer: next_peer,
        target: next_target + i32::from(next_dir),
    })
}

fn continue_run(run: &mut Run, next: Run) -> Option<Run> {
    let run_len = run.len();
    if next.container() != run.container() || next.counter() != run.counter() + run_len {
        return Some(next);
    }
    if matches!(run, Run::Delete { .. }) && matches!(next, Run::Delete { .. }) {
        return continue_delete_run(run, next);
    }
    match (run, next) {
        (
            Run::Text {
                pos: run_pos,
                length: run_length,
                parts: run_parts,
                ..
            },
            Run::Text {
                pos: next_pos,
                length: next_length,
                mut parts,
                container,
                counter,
            },
        ) => {
            if next_pos != *run_pos + i64::from(*run_length) {
                return Some(Run::Text {
                    container,
                    counter,
                    pos: next_pos,
                    length: next_length,
                    parts,
                });
            }
            run_parts.append(&mut parts);
            *run_length += next_length;
            None
        }
        (
            Run::List {
                pos: run_pos,
                values: run_values,
                ..
            },
            Run::List {
                pos: next_pos,
                mut values,
                container,
                counter,
            },
        ) => {
            let run_values_len = i64::try_from(run_values.len()).unwrap_or(i64::MAX);
            if next_pos != *run_pos + run_values_len {
                return Some(Run::List {
                    container,
                    counter,
                    pos: next_pos,
                    values,
                });
            }
            run_values.append(&mut values);
            None
        }
        (_, other) => Some(other),
    }
}

#[derive(Default)]
pub(super) struct RunEncoder {
    encoded: Vec<Value>,
    current: Option<Run>,
}

impl RunEncoder {
    pub(super) fn push(&mut self, op: Value) {
        let Some(next) = start_run(&op) else {
            self.close_run();
            self.encoded.push(op);
            return;
        };
        let rest = match self.current.as_mut() {
            None => Some(next),
            Some(run) => continue_run(run, next),
        };
        if let Some(remaining) = rest {
            self.close_run();
            self.current = Some(remaining);
        }
    }

    fn close_run(&mut self) {
        if let Some(run) = self.current.take() {
            self.encoded.push(run.into_operation_value());
        }
    }

    pub(super) fn finish(mut self) -> Vec<Value> {
        self.close_run();
        self.encoded
    }
}
