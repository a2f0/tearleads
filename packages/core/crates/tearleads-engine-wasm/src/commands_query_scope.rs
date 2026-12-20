//! Shared SQL row helpers and visibility scope resolution (`resolve_scope_filter_parsed`)
//! for `searchDocuments`, `queryCalendar`, `listCalendarSources`, and document
//! summary queries in `tearleads-engine-wasm`.

use std::collections::BTreeSet;

#[cfg(test)]
use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, get_container, list_all_containers};
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;

#[cfg(test)]
use crate::commands::{opt_bool, opt_str};

#[inline(never)]
pub(crate) fn sql_str(row: &SqlRow, key: &str) -> Option<String> {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

#[inline(never)]
pub(crate) fn sql_raw_str(row: &SqlRow, key: &str) -> String {
    match row.columns.get(key) {
        Some(SqlValue::Text(s)) => s.clone(),
        _ => String::new(),
    }
}

#[inline(never)]
pub(crate) fn sql_u64(row: &SqlRow, key: &str) -> u64 {
    match row.columns.get(key) {
        Some(SqlValue::Integer(n)) => u64::try_from(*n).unwrap_or(0),
        _ => 0,
    }
}

#[inline(never)]
pub(crate) fn sql_placeholders_from(start: usize, len: usize) -> String {
    (start..start + len)
        .map(|i| format!("?{i}"))
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn sql_placeholders(len: usize) -> String {
    sql_placeholders_from(1, len)
}

/// Counts unhydrated visible documents matching optional scope & kind filters
/// directly in SQL without materializing projection rows into Rust.
#[inline(never)]
pub(crate) fn count_unhydrated_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    allowed_containers: Option<&BTreeSet<String>>,
    document_kinds: Option<&[String]>,
) -> Result<u64, (&'static str, String)> {
    if allowed_containers.is_some_and(BTreeSet::is_empty)
        || document_kinds.is_some_and(<[String]>::is_empty)
    {
        return Ok(0);
    }
    let exec_chunk =
        |st: &mut S, cids: Option<&[&String]>| -> Result<u64, (&'static str, String)> {
            let mut clauses = vec![
                "d.document_id IS NOT NULL".to_owned(),
                "COALESCE(d.snapshot_end_version, '') = ''".to_owned(),
                "p.document_kind <> ?1".to_owned(),
            ];
            let mut bindings = vec![SqlValue::Text(
                ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned(),
            )];
            if let Some(kinds) = document_kinds {
                let ph = sql_placeholders_from(bindings.len() + 1, kinds.len());
                clauses.push(format!("p.document_kind IN ({ph})"));
                bindings.extend(kinds.iter().cloned().map(SqlValue::Text));
            }
            if let Some(chunk) = cids {
                let ph = sql_placeholders_from(bindings.len() + 1, chunk.len());
                clauses.push(format!("p.container_id IN ({ph})"));
                bindings.extend(chunk.iter().map(|s| SqlValue::Text((*s).clone())));
            }
            let res = st
                .exec(&SqlQuery {
                    sql: format!(
                        r#"SELECT COUNT(*) AS cnt
                       FROM "document_projection" p
                       INNER JOIN "documents" d
                         ON d.app_kind = 'documents' AND d.local_id = p.local_id
                       WHERE {}"#,
                        clauses.join(" AND ")
                    ),
                    bindings,
                })
                .map_err(crate::cmd_errors::repo_err)?;
            Ok(res.rows.first().map_or(0, |r| sql_u64(r, "cnt")))
        };
    let Some(allowed) = allowed_containers else {
        return exec_chunk(storage, None);
    };
    let all_cids: Vec<&String> = allowed.iter().collect();
    let mut total = 0_u64;
    for chunk in all_cids.chunks(200) {
        total = total.saturating_add(exec_chunk(storage, Some(chunk))?);
    }
    Ok(total)
}

#[cfg(test)]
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

#[cfg(test)]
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
    /// Containers eligible to appear as folder-search results themselves.
    /// Differs from `allowed_container_ids` in folder scope: a folder-scoped
    /// search excludes the scoped folder itself and includes either its direct
    /// visible children (`!include_subfolders`) or its visible descendants
    /// (`include_subfolders`).
    pub(crate) allowed_search_container_ids: Option<BTreeSet<String>>,
    pub(crate) all_containers: tearleads_core::canonical::StringMap<ContainerRecord>,
}

pub(crate) struct ParsedScopeParams<'a> {
    pub(crate) scope_kind: Option<&'a str>,
    pub(crate) folder_cid: Option<&'a str>,
    pub(crate) include_subfolders: bool,
    pub(crate) include_trash: bool,
    pub(crate) trash_ids_list: Option<Vec<String>>,
    pub(crate) org_id: Option<&'a str>,
    pub(crate) visible_slots: Option<Vec<String>>,
}

#[cfg(test)]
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
#[cfg(test)]
pub(crate) fn parse_scope_params(
    params: &Value,
) -> Result<ParsedScopeParams<'_>, (&'static str, String)> {
    let scope_obj = match params.get("scope") {
        None | Some(Value::Null) => None,
        Some(v) if v.is_object() => Some(v),
        Some(v) if v.is_string() => None,
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "optional field 'scope' must be a string or JSON object",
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

impl ScopeFilter {
    fn of_ids(
        ids: Option<BTreeSet<String>>,
        all_containers: tearleads_core::canonical::StringMap<ContainerRecord>,
    ) -> Self {
        Self {
            allowed_container_ids: ids.clone(),
            allowed_search_container_ids: ids,
            all_containers,
        }
    }
}

/// Whether the page has a folder open that was refused since. Nothing in it is found.
fn open_folder_is_hidden<S: StoragePort + ?Sized>(
    storage: &mut S,
    parsed: &ParsedScopeParams<'_>,
    all_containers: &tearleads_core::canonical::StringMap<ContainerRecord>,
) -> Result<bool, (&'static str, String)> {
    if let Some(id) = parsed.folder_cid
        && all_containers.get(id).is_none()
    {
        let known = get_container(storage, id).map_err(crate::cmd_errors::repo_err)?;
        return Ok(known.is_some());
    }
    Ok(false)
}

/// Resolves visible container IDs matching optional scope/folder/org/trash/slot
/// parameters. Returns `allowed_container_ids: None` when no scope filters were
/// supplied (preserving legacy unscoped behavior) and no folder is hidden.
#[inline(never)]
pub(crate) fn resolve_scope_filter_parsed<S: StoragePort + ?Sized>(
    storage: &mut S,
    parsed: &ParsedScopeParams<'_>,
) -> Result<ScopeFilter, (&'static str, String)> {
    let all_vec = list_all_containers(storage).map_err(crate::cmd_errors::repo_err)?;
    let listed = all_vec.len();
    let all_vec = without_refused_roots(storage, all_vec).map_err(crate::cmd_errors::repo_err)?;
    let all_containers = tearleads_core::canonical::StringMap::from_pairs(
        all_vec.iter().map(|c| (c.id.clone(), c.clone())),
    );
    if parsed.scope_kind == Some("folder") && parsed.folder_cid.is_none() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "scope.kind 'folder' requires 'containerId'",
        ));
    }
    let has_any_scope = parsed.scope_kind.is_some()
        || parsed.folder_cid.is_some()
        || parsed.org_id.is_some()
        || parsed.trash_ids_list.is_some()
        || parsed.visible_slots.is_some();
    if !has_any_scope {
        let shown = (all_vec.len() < listed).then(|| {
            let ids = all_vec.iter().map(|it| it.id.clone());
            tearleads_core::canonical::collect_btree_set(ids)
        });
        return Ok(ScopeFilter::of_ids(shown, all_containers));
    }
    if open_folder_is_hidden(storage, parsed, &all_containers)? {
        return Ok(ScopeFilter::of_ids(Some(BTreeSet::new()), all_containers));
    }

    let trash_roots: BTreeSet<String> = tearleads_core::canonical::collect_btree_set(
        parsed.trash_ids_list.iter().flatten().cloned(),
    );
    let visible_slot_set: Option<BTreeSet<String>> = parsed
        .visible_slots
        .as_ref()
        .map(|slots| tearleads_core::canonical::collect_btree_set(slots.iter().cloned()));

    let children_by_parent = build_children_by_parent(&all_vec);

    let excluded_containers = build_excluded_containers(
        &all_vec,
        &children_by_parent,
        parsed.include_trash,
        &trash_roots,
        visible_slot_set.as_ref(),
    );

    let mut allowed = BTreeSet::new();
    let mut allowed_search_containers = BTreeSet::new();
    if let Some(root_cid) = parsed.folder_cid {
        let skip = (!trash_roots.contains(root_cid)).then_some(&excluded_containers);
        if parsed.include_subfolders {
            collect_descendants(
                &children_by_parent,
                vec![root_cid.to_owned()],
                skip,
                &mut allowed,
            );
            for cid in &allowed {
                if cid != root_cid {
                    allowed_search_containers.insert(cid.clone());
                }
            }
        } else {
            allowed.insert(root_cid.to_owned());
            if let Some(kids) = children_by_parent.get(root_cid) {
                for kid in kids {
                    if skip.is_some_and(|ex| ex.contains(kid)) {
                        continue;
                    }
                    allowed_search_containers.insert(kid.clone());
                }
            }
        }
        if let Some(org) = parsed.org_id {
            let matches_org = |cid: &String| {
                all_containers
                    .get(cid)
                    .is_some_and(|c| c.organization_id.is_empty() || c.organization_id == org)
            };
            allowed.retain(matches_org);
            allowed_search_containers.retain(matches_org);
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
            allowed_search_containers.insert(c.id.clone());
        }
    }

    Ok(ScopeFilter {
        allowed_container_ids: Some(allowed),
        allowed_search_container_ids: Some(allowed_search_containers),
        all_containers,
    })
}

fn build_children_by_parent(
    all_vec: &[ContainerRecord],
) -> tearleads_core::canonical::StringMap<Vec<String>> {
    let mut map: tearleads_core::canonical::StringMap<Vec<String>> =
        tearleads_core::canonical::StringMap::new();
    for c in all_vec {
        if let Some(ref pid) = c.parent_id
            && let Some(kids) = map.get_or_insert_with(pid, Vec::new)
        {
            kids.push(c.id.clone());
        }
    }
    map
}

fn build_excluded_containers(
    all_vec: &[ContainerRecord],
    children_by_parent: &tearleads_core::canonical::StringMap<Vec<String>>,
    include_trash: bool,
    trash_roots: &BTreeSet<String>,
    visible_slot_set: Option<&BTreeSet<String>>,
) -> BTreeSet<String> {
    let mut excluded = BTreeSet::new();
    if !include_trash && !trash_roots.is_empty() {
        collect_descendants(
            children_by_parent,
            trash_roots.iter().cloned().collect(),
            None,
            &mut excluded,
        );
    }
    if let Some(slots) = visible_slot_set {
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
            collect_descendants(children_by_parent, hidden_slot_roots, None, &mut excluded);
        }
    }
    excluded
}

fn collect_descendants(
    children_by_parent: &tearleads_core::canonical::StringMap<Vec<String>>,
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
