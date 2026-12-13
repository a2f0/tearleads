//! Shared SQL row helpers and visibility scope resolution (`resolve_scope_filter`)
//! for `searchDocuments`, `queryCalendar`, `listCalendarSources`, and document
//! summary queries in `tearleads-engine-wasm`.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers};

use crate::commands::{opt_bool, opt_str};

pub(crate) fn sql_str(row: &SqlRow, key: &str) -> Option<String> {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub(crate) fn sql_raw_str(row: &SqlRow, key: &str) -> String {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) => s.clone(),
        _ => String::new(),
    }
}

pub(crate) fn sql_u64(row: &SqlRow, key: &str) -> u64 {
    match row.columns.get(key) {
        Some(SqlValue::Integer(n)) => u64::try_from(*n).unwrap_or(0),
        _ => 0,
    }
}

pub(crate) fn sql_placeholders(len: usize) -> String {
    (1..=len)
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn parse_opt_str_list(
    params: &Value,
    field: &str,
) -> Result<Option<Vec<String>>, (&'static str, String)> {
    let Some(raw) = params.get(field) else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let Some(arr) = raw.as_array() else {
        return Err((
            "invalid_params",
            format!("optional field '{field}' must be an array of strings"),
        ));
    };
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(s) = entry.as_str().filter(|v| !v.is_empty()) else {
            return Err((
                "invalid_params",
                format!("every entry in '{field}' must be a non-empty string"),
            ));
        };
        out.push(s.to_owned());
    }
    Ok(Some(out))
}

pub(crate) fn opt_offset(params: &Value) -> Result<usize, (&'static str, String)> {
    match params.get("offset") {
        None | Some(Value::Null) => Ok(0),
        Some(raw) => raw
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .ok_or_else(|| {
                (
                    "invalid_params",
                    "optional field 'offset' must be a non-negative integer".to_owned(),
                )
            }),
    }
}

/// Shared visibility scope filter for `searchDocuments`, `queryCalendar`, and
/// `listCalendarSources`.
pub(crate) struct ScopeFilter {
    pub(crate) allowed_container_ids: Option<BTreeSet<String>>,
    pub(crate) all_containers: BTreeMap<String, ContainerRecord>,
}

struct ParsedScopeParams<'a> {
    scope_kind: Option<&'a str>,
    folder_cid: Option<&'a str>,
    include_subfolders: bool,
    include_trash: bool,
    trash_ids_list: Option<Vec<String>>,
    org_id: Option<&'a str>,
    visible_slots: Option<Vec<String>>,
}

fn opt_scope_bool(
    scope_obj: Option<&Value>,
    params: &Value,
    field: &str,
    default: bool,
) -> Result<bool, (&'static str, String)> {
    match scope_obj.and_then(|s| s.get(field)) {
        Some(Value::Bool(b)) => Ok(*b),
        Some(Value::Null) | None => opt_bool(params, field, default),
        Some(_) => Err(("invalid_params", format!("scope.{field} must be a boolean"))),
    }
}

#[inline(never)]
fn parse_scope_params(params: &Value) -> Result<ParsedScopeParams<'_>, (&'static str, String)> {
    let scope_obj = match params.get("scope") {
        None | Some(Value::Null) => None,
        Some(v) if v.is_object() => Some(v),
        Some(v) if v.is_string() => None,
        Some(_) => {
            return Err((
                "invalid_params",
                "optional field 'scope' must be a string or JSON object".to_owned(),
            ));
        }
    };
    let scope_kind = match scope_obj {
        Some(s) => opt_str(s, "kind")?,
        None => opt_str(params, "scope")?,
    };
    let folder_cid = match scope_obj {
        Some(s) => match opt_str(s, "containerId")? {
            Some(v) => Some(v),
            None => opt_str(params, "containerId")?,
        },
        None => opt_str(params, "containerId")?,
    };
    let include_subfolders = opt_scope_bool(scope_obj, params, "includeSubfolders", true)?;
    let include_trash = opt_scope_bool(scope_obj, params, "includeTrash", false)?;
    let trash_ids_list = match scope_obj {
        Some(s) => match parse_opt_str_list(s, "trashContainerIds")? {
            Some(v) => Some(v),
            None => parse_opt_str_list(params, "trashContainerIds")?,
        },
        None => parse_opt_str_list(params, "trashContainerIds")?,
    };
    let org_id = match scope_obj {
        Some(s) => match opt_str(s, "organizationId")? {
            Some(v) => Some(v),
            None => {
                opt_str(params, "organizationId")?.or(opt_str(params, "currentOrganizationId")?)
            }
        },
        None => opt_str(params, "organizationId")?.or(opt_str(params, "currentOrganizationId")?),
    };
    let visible_slots = parse_opt_str_list(params, "visibleSystemSlots")?;
    Ok(ParsedScopeParams {
        scope_kind,
        folder_cid,
        include_subfolders,
        include_trash,
        trash_ids_list,
        org_id,
        visible_slots,
    })
}

/// Resolves visible container IDs matching optional scope/folder/org/trash/slot
/// parameters. Returns `allowed_container_ids: None` when no scope filters were
/// supplied (preserving legacy unscoped behavior).
#[inline(never)]
pub(crate) fn resolve_scope_filter<S: StoragePort + ?Sized>(
    storage: &mut S,
    params: &Value,
) -> Result<ScopeFilter, (&'static str, String)> {
    let all_vec = list_all_containers(storage).map_err(|e| ("repo_error", e.to_string()))?;
    let all_containers: BTreeMap<String, ContainerRecord> =
        all_vec.iter().map(|c| (c.id.clone(), c.clone())).collect();
    let parsed = parse_scope_params(params)?;
    let has_any_scope = parsed.scope_kind.is_some()
        || parsed.folder_cid.is_some()
        || parsed.org_id.is_some()
        || parsed.trash_ids_list.is_some()
        || parsed.visible_slots.is_some();
    if !has_any_scope {
        return Ok(ScopeFilter {
            allowed_container_ids: None,
            all_containers,
        });
    }

    let trash_roots: BTreeSet<String> = parsed
        .trash_ids_list
        .unwrap_or_default()
        .into_iter()
        .collect();
    let visible_slot_set: Option<BTreeSet<String>> =
        parsed.visible_slots.map(|v| v.into_iter().collect());

    let mut children_by_parent: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for c in &all_vec {
        if let Some(ref pid) = c.parent_id {
            children_by_parent
                .entry(pid.clone())
                .or_default()
                .push(c.id.clone());
        }
    }

    let mut excluded_containers = BTreeSet::new();
    if !parsed.include_trash && !trash_roots.is_empty() {
        collect_descendants(
            &children_by_parent,
            trash_roots.iter().cloned().collect(),
            None,
            &mut excluded_containers,
        );
    }
    if let Some(ref slots) = visible_slot_set {
        let hidden_slot_roots: Vec<String> = all_vec
            .iter()
            .filter(|c| {
                c.system_slot
                    .as_deref()
                    .is_some_and(|s| !s.is_empty() && !slots.contains(s))
            })
            .map(|c| c.id.clone())
            .collect();
        if !hidden_slot_roots.is_empty() {
            collect_descendants(
                &children_by_parent,
                hidden_slot_roots,
                None,
                &mut excluded_containers,
            );
        }
    }

    let mut allowed = BTreeSet::new();
    if let Some(root_cid) = parsed.folder_cid {
        if parsed.include_subfolders {
            let skip = (!trash_roots.contains(root_cid)).then_some(&excluded_containers);
            collect_descendants(
                &children_by_parent,
                vec![root_cid.to_owned()],
                skip,
                &mut allowed,
            );
        } else {
            allowed.insert(root_cid.to_owned());
        }
    } else {
        for c in &all_vec {
            if excluded_containers.contains(&c.id) {
                continue;
            }
            if let Some(org) = parsed.org_id
                && !c.organization_id.is_empty()
                && c.organization_id != org
            {
                continue;
            }
            allowed.insert(c.id.clone());
        }
    }

    Ok(ScopeFilter {
        allowed_container_ids: Some(allowed),
        all_containers,
    })
}

fn collect_descendants(
    children_by_parent: &BTreeMap<String, Vec<String>>,
    mut stack: Vec<String>,
    excluded: Option<&BTreeSet<String>>,
    out: &mut BTreeSet<String>,
) {
    while let Some(cid) = stack.pop() {
        if excluded.is_some_and(|ex| ex.contains(&cid)) {
            continue;
        }
        if out.insert(cid.clone())
            && let Some(kids) = children_by_parent.get(&cid)
        {
            stack.extend(kids.iter().cloned());
        }
    }
}
