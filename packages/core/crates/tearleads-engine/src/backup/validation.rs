//! Backup DDL validation, `local_schema_migrations` restorability checking,
//! and principal-identity backup table validation matching
//! `backupSchemaValidation.ts` and `principalBackupValidation.ts`.

use serde_json::Value as JsonValue;
use tearleads_client::backup::BackupError;
use tearleads_client::backup::schema::{BackupCreateKind, validate_create_statement};
use tearleads_client::backup::table::{BackupIndex, BackupSqlValue, BackupTable};
use tearleads_client::persistence::migrations::{
    LocalSchemaStep, classify_local_schema, local_schema_state_error,
};
use tearleads_client::schema::{LOCAL_SCHEMA_MIGRATIONS_TABLE, canonical_local_schema_steps};
use tearleads_core::canonical::StringSet;

const PRINCIPAL_IDENTITY_TABLES: &[&str] = &[
    "principal_policy_bundles",
    "principal_history_prefixes",
    "principal_history_entries",
    "principal_history_stages",
    "principal_mutation_journal",
    "organization_provisioning_attempts",
];

const HEAD_FIELDS: &[&str] = &[
    "principalType",
    "principalId",
    "version",
    "keyEpoch",
    "keyFingerprint",
    "stateHash",
];

const OBSOLETE_PRINCIPAL_MSG: &str = "Backup contains obsolete principal identity format and cannot be migrated. Preserve the source database; restoring this format is not supported.";

fn invalid_principal(table_name: &str) -> BackupError {
    BackupError::Invalid(format!(
        "Backup contains invalid principal identity data in {table_name}. Preserve the source database and investigate the damaged data or use an intact backup."
    ))
}

fn is_lowercase_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_projection_array(val: &JsonValue) -> bool {
    let Some(arr) = val.as_array() else {
        return false;
    };
    let mut seen_users = tearleads_core::canonical::StringSet::new();
    for item in arr {
        let Some(obj) = item.as_object() else {
            return false;
        };
        let Some(user_id) = obj.get("userId").and_then(JsonValue::as_str) else {
            return false;
        };
        if user_id.is_empty() || user_id.trim() != user_id {
            return false;
        }
        let Some(role) = obj.get("role").and_then(JsonValue::as_str) else {
            return false;
        };
        if role != "admin" && role != "member" {
            return false;
        }
        let Some(fp) = obj
            .get("identityBundleFingerprint")
            .and_then(JsonValue::as_str)
        else {
            return false;
        };
        if !is_lowercase_sha256_hex(fp) {
            return false;
        }
        if !seen_users.insert_str(user_id) {
            return false;
        }
    }
    true
}

fn validate_embedded_projections(root: &JsonValue) -> bool {
    let mut stack = vec![root];
    while let Some(next) = stack.pop() {
        match next {
            JsonValue::Array(items) => {
                for item in items {
                    stack.push(item);
                }
            }
            JsonValue::Object(map) => {
                for (key, child) in map {
                    if key == "projection" || key == "currentProjection" {
                        if !validate_projection_array(child) {
                            return false;
                        }
                    } else {
                        stack.push(child);
                    }
                }
            }
            _ => {}
        }
    }
    true
}

fn validate_head_object(val: &JsonValue) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.keys().any(|k| !HEAD_FIELDS.contains(&k.as_str())) {
        return false;
    }
    let pt_ok = matches!(
        obj.get("principalType").and_then(JsonValue::as_str),
        Some("organization" | "group" | "user")
    );
    let pid_ok = obj
        .get("principalId")
        .and_then(JsonValue::as_str)
        .is_some_and(|s| !s.is_empty());
    let ver_ok = obj
        .get("version")
        .and_then(JsonValue::as_u64)
        .is_some_and(|v| v >= 1);
    let epoch_ok = obj
        .get("keyEpoch")
        .and_then(JsonValue::as_u64)
        .is_some_and(|v| v >= 1);
    let fp_ok = obj
        .get("keyFingerprint")
        .and_then(JsonValue::as_str)
        .is_some_and(is_lowercase_sha256_hex);
    let hash_ok = obj
        .get("stateHash")
        .and_then(JsonValue::as_str)
        .is_some_and(is_lowercase_sha256_hex);
    pt_ok && pid_ok && ver_ok && epoch_ok && fp_ok && hash_ok
}

fn validate_current_value(val: &JsonValue) -> bool {
    if val.is_null() {
        return true;
    }
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.contains_key("principalType") {
        return validate_head_object(val);
    }
    obj.get("currentState").is_some_and(JsonValue::is_object)
        && obj.get("currentPayload").is_some_and(JsonValue::is_object)
        && obj
            .get("currentProjection")
            .is_some_and(JsonValue::is_array)
        && obj.get("currentGrants").is_some_and(JsonValue::is_array)
        && obj
            .get("currentMemberEnvelopes")
            .is_some_and(JsonValue::is_array)
        && validate_embedded_projections(val)
}

fn read_json_col(
    row: &tearleads_core::canonical::StringMap<&BackupSqlValue>,
    col: &str,
) -> Option<JsonValue> {
    let BackupSqlValue::String(raw) = row.get(col).copied()? else {
        return None;
    };
    serde_json::from_str(raw).ok()
}

fn validate_principal_row_json(
    table_lower: &str,
    row: &tearleads_core::canonical::StringMap<&BackupSqlValue>,
) -> bool {
    match table_lower {
        "principal_policy_bundles" => {
            let (Some(st), Some(pay), Some(proj), Some(grants), Some(envs), Some(prev)) = (
                read_json_col(row, "current_state_json"),
                read_json_col(row, "current_payload_json"),
                read_json_col(row, "current_projection_json"),
                read_json_col(row, "current_grants_json"),
                read_json_col(row, "current_member_envelopes_json"),
                read_json_col(row, "previous_states_json"),
            ) else {
                return false;
            };
            st.is_object()
                && pay.is_object()
                && validate_projection_array(&proj)
                && grants.is_array()
                && envs.is_array()
                && prev.is_array()
                && validate_embedded_projections(&st)
                && validate_embedded_projections(&pay)
                && validate_embedded_projections(&prev)
        }
        "principal_history_prefixes" => {
            let (Some(head), Some(cur)) = (
                read_json_col(row, "head_json"),
                read_json_col(row, "current_json"),
            ) else {
                return false;
            };
            validate_head_object(&head) && validate_current_value(&cur)
        }
        "principal_history_stages" => {
            read_json_col(row, "current_json").is_some_and(|cur| validate_current_value(&cur))
        }
        "principal_history_entries" => read_json_col(row, "entry_json")
            .is_some_and(|entry| entry.is_object() && validate_embedded_projections(&entry)),
        "principal_mutation_journal" => {
            let Some(val) = read_json_col(row, "serialized_request") else {
                return false;
            };
            let Some(obj) = val.as_object() else {
                return false;
            };
            matches!(
                obj.get("kind").and_then(JsonValue::as_str),
                Some("compound" | "group-create" | "group-delete")
            ) && obj.get("request").is_some_and(JsonValue::is_object)
                && validate_embedded_projections(&val)
        }
        "organization_provisioning_attempts" => {
            let Some(val) = read_json_col(row, "serialized_artifacts") else {
                return false;
            };
            let Some(obj) = val.as_object() else {
                return false;
            };
            obj.get("initialAdminGroup")
                .is_some_and(JsonValue::is_object)
                && obj
                    .get("initialMemberGroup")
                    .is_some_and(JsonValue::is_object)
                && obj
                    .get("initialOrganizationPolicy")
                    .is_some_and(JsonValue::is_object)
                && validate_embedded_projections(&val)
        }
        _ => true,
    }
}

fn validate_principal_identity_backup_table(
    table: &BackupTable,
    declared_columns: &[String],
) -> Result<(), BackupError> {
    let table_lower = table.name.to_ascii_lowercase();
    if !PRINCIPAL_IDENTITY_TABLES.contains(&table_lower.as_str()) {
        return Ok(());
    }
    let mut declared_set = StringSet::new();
    for col in declared_columns {
        if !declared_set.insert(col.to_ascii_lowercase()) {
            return Err(invalid_principal(&table.name));
        }
    }
    let mut meta_set = StringSet::new();
    for col in &table.columns {
        if !meta_set.insert(col.to_ascii_lowercase()) {
            return Err(invalid_principal(&table.name));
        }
    }
    if meta_set != declared_set {
        return Err(invalid_principal(&table.name));
    }
    if !meta_set.contains("identity_bundle_format") {
        return Err(BackupError::Invalid(OBSOLETE_PRINCIPAL_MSG.to_owned()));
    }
    for row in &table.rows {
        let mut normalized = tearleads_core::canonical::StringMap::new();
        for col in &table.columns {
            if let Some(val) = row.get(col) {
                normalized.insert(col.to_ascii_lowercase(), val);
            }
        }
        match normalized.get("identity_bundle_format").copied() {
            Some(BackupSqlValue::Number(n)) if (*n - 1.0).abs() == 0.0 => {}
            _ => return Err(BackupError::Invalid(OBSOLETE_PRINCIPAL_MSG.to_owned())),
        }
        if !validate_principal_row_json(&table_lower, &normalized) {
            return Err(invalid_principal(&table.name));
        }
    }
    Ok(())
}

/// Validates all backup `CREATE TABLE` / `CREATE [UNIQUE] INDEX` DDL statements,
/// checks case-insensitive name uniqueness, validates any principal-identity
/// tables against format v1 + projection invariants, and verifies any included
/// `local_schema_migrations` ledger is compatible with this build.
///
/// # Errors
/// Returns [`BackupError::Invalid`] if any DDL statement, duplicate name,
/// principal-identity row, or migration ledger is invalid or ahead/diverged.
pub fn validate_backup_schema(
    tables: &[BackupTable],
    indexes: &[BackupIndex],
) -> Result<(), BackupError> {
    let mut seen_tables = StringSet::new();
    for table in tables {
        if !seen_tables.insert(table.name.to_ascii_lowercase()) {
            return Err(BackupError::Invalid(format!(
                "Backup schema lists table {} more than once.",
                table.name
            )));
        }
        let declared_columns =
            validate_create_statement(BackupCreateKind::Table, &table.name, &table.sql, None)?;
        validate_principal_identity_backup_table(table, &declared_columns)?;
    }
    let mut seen_indexes = StringSet::new();
    for index in indexes {
        if !seen_indexes.insert(index.name.to_ascii_lowercase()) {
            return Err(BackupError::Invalid(format!(
                "Backup schema lists index {} more than once.",
                index.name
            )));
        }
        let _ = validate_create_statement(
            BackupCreateKind::Index,
            &index.name,
            &index.sql,
            Some(&index.table_name),
        )?;
    }
    validate_backup_migration_ledger(tables)
}

fn validate_backup_migration_ledger(tables: &[BackupTable]) -> Result<(), BackupError> {
    let Some(ledger_table) = tables
        .iter()
        .find(|t| t.name.eq_ignore_ascii_case(LOCAL_SCHEMA_MIGRATIONS_TABLE))
    else {
        return Ok(());
    };
    let mut steps = Vec::with_capacity(ledger_table.rows.len());
    for row in &ledger_table.rows {
        let version = match row.get("version") {
            Some(BackupSqlValue::Number(n))
                if n.is_finite() && n.fract() == 0.0 && *n >= 1.0 && *n <= f64::from(u32::MAX) =>
            {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                {
                    *n as u32
                }
            }
            _ => {
                return Err(BackupError::Invalid(
                    "Backup schema ledger contains an invalid version.".to_owned(),
                ));
            }
        };
        let name = match row.get("name") {
            Some(BackupSqlValue::String(s)) if !s.is_empty() => s.clone(),
            _ => {
                return Err(BackupError::Invalid(
                    "Backup schema ledger contains an invalid step name.".to_owned(),
                ));
            }
        };
        steps.push(LocalSchemaStep { version, name });
    }
    tearleads_core::canonical::sort_stable_by_key(&mut steps, |s| s.version);
    let canonical = canonical_local_schema_steps();
    // `classify_local_schema` expects the post-baseline migrations (`v2..=v25`)
    // as `declared` because it prepends the v1 `baseline` entry internally.
    let declared_pairs: Vec<(f64, &str)> = canonical
        .iter()
        .filter(|s| s.version > 1)
        .map(|s| (f64::from(s.version), s.name.as_str()))
        .collect();
    let step_pairs: Vec<(f64, &str)> = steps
        .iter()
        .map(|s| (f64::from(s.version), s.name.as_str()))
        .collect();
    let has_user_tables = tables
        .iter()
        .any(|t| !t.name.eq_ignore_ascii_case(LOCAL_SCHEMA_MIGRATIONS_TABLE));
    let state = classify_local_schema(Some(&step_pairs), has_user_tables, &declared_pairs);
    if let Some(msg) = local_schema_state_error(&state) {
        return Err(BackupError::Invalid(msg));
    }
    Ok(())
}
