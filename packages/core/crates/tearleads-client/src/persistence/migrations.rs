//! Local SQLite schema migration ledger validation and state classification.

use tearleads_core::canonical::format_js_number;

use crate::ClientError;

/// Baseline migration step version (`1`).
pub const LOCAL_SCHEMA_BASELINE_VERSION: u32 = 1;
/// Baseline migration step name (`"baseline"`).
pub const LOCAL_SCHEMA_BASELINE_NAME: &str = "baseline";

/// One recorded or declared local SQLite migration step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSchemaStep {
    /// Positive migration version number.
    pub version: u32,
    /// Lowercase `snake_case` migration name.
    pub name: String,
}

/// Classification of a local SQLite database's migration ledger against this
/// build's declared migrations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalSchemaState {
    /// No user tables yet; record every step at creation without executing it.
    Fresh {
        /// Full step list to record in `local_schema_migrations`.
        record: Vec<LocalSchemaStep>,
    },
    /// User tables exist without a ledger; record baseline and run every migration.
    Legacy {
        /// Baseline step to record before running pending migrations.
        record: Vec<LocalSchemaStep>,
        /// Pending migration versions to execute.
        pending_versions: Vec<u32>,
    },
    /// Ledger is valid but behind this build's newest step.
    Behind {
        /// Current highest recorded version.
        version: u32,
        /// Pending migration versions greater than `version`.
        pending_versions: Vec<u32>,
    },
    /// Ledger matches this build's newest step.
    Current {
        /// Current recorded version.
        version: u32,
    },
    /// Database was written by a newer build and must be refused.
    Ahead {
        /// Recorded version found in the ledger.
        version: u32,
        /// Highest version supported by this build.
        supported: u32,
    },
    /// Ledger is malformed, has gaps, or names a different migration history.
    Diverged {
        /// Human-readable reason explaining the mismatch.
        reason: String,
    },
}

fn is_valid_step_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_'))
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn checked_version(raw: f64) -> Option<u32> {
    if raw.is_finite() && raw.fract() == 0.0 && raw >= 0.0 && raw <= f64::from(u32::MAX) {
        Some(raw as u32)
    } else {
        None
    }
}

/// Validates that declared migrations are numbered consecutively from version 2
/// with lowercase `snake_case` names.
///
/// # Errors
///
/// Returns [`ClientError::InvalidArgument`] on any version gap or invalid name.
pub fn validate_local_schema_migrations(migrations: &[(f64, &str)]) -> Result<(), ClientError> {
    for (index, &(raw_version, name)) in migrations.iter().enumerate() {
        let expected = LOCAL_SCHEMA_BASELINE_VERSION
            .checked_add(u32::try_from(index).unwrap_or(u32::MAX))
            .and_then(|v| v.checked_add(1))
            .ok_or_else(|| {
                ClientError::InvalidArgument("Local schema migration version overflow".to_owned())
            })?;
        let Some(version) = checked_version(raw_version) else {
            let formatted_version = format_js_number(raw_version);
            return Err(ClientError::InvalidArgument(format!(
                "Local schema migration {name} has version {formatted_version}; expected {expected}"
            )));
        };
        if version != expected {
            return Err(ClientError::InvalidArgument(format!(
                "Local schema migration {name} has version {version}; expected {expected}"
            )));
        }
        if !is_valid_step_name(name) {
            return Err(ClientError::InvalidArgument(format!(
                "Local schema migration {version} needs a snake_case name"
            )));
        }
    }
    Ok(())
}

/// Classifies a database's `local_schema_migrations` ledger against this
/// build's declared migrations.
#[must_use]
pub fn classify_local_schema(
    ledger: Option<&[(f64, &str)]>,
    has_user_tables: bool,
    migrations: &[(f64, &str)],
) -> LocalSchemaState {
    let baseline = LocalSchemaStep {
        version: LOCAL_SCHEMA_BASELINE_VERSION,
        name: LOCAL_SCHEMA_BASELINE_NAME.to_owned(),
    };
    let mut steps = Vec::with_capacity(migrations.len() + 1);
    steps.push(baseline.clone());
    for &(raw_version, name) in migrations {
        let version = checked_version(raw_version).unwrap_or(0);
        steps.push(LocalSchemaStep {
            version,
            name: name.to_owned(),
        });
    }
    let supported = steps
        .last()
        .map_or(LOCAL_SCHEMA_BASELINE_VERSION, |step| step.version);

    let Some(raw_ledger) = ledger else {
        return LocalSchemaState::Diverged {
            reason: "the ledger has a malformed row".to_owned(),
        };
    };
    if raw_ledger.is_empty() {
        return if has_user_tables {
            LocalSchemaState::Legacy {
                record: vec![baseline],
                pending_versions: steps.iter().skip(1).map(|step| step.version).collect(),
            }
        } else {
            LocalSchemaState::Fresh { record: steps }
        };
    }

    let mut parsed_ledger = Vec::with_capacity(raw_ledger.len());
    for &(raw_version, name) in raw_ledger {
        let Some(version) = checked_version(raw_version) else {
            return LocalSchemaState::Diverged {
                reason: "the ledger has a malformed row".to_owned(),
            };
        };
        parsed_ledger.push(LocalSchemaStep {
            version,
            name: name.to_owned(),
        });
    }
    tearleads_core::canonical::sort_stable_by_key(&mut parsed_ledger, |step| step.version);

    for (index, step) in parsed_ledger.iter().enumerate() {
        let expected =
            LOCAL_SCHEMA_BASELINE_VERSION.saturating_add(u32::try_from(index).unwrap_or(u32::MAX));
        if step.version != expected {
            return LocalSchemaState::Diverged {
                reason: format!(
                    "the ledger records version {} where {expected} belongs",
                    step.version
                ),
            };
        }
    }

    let version = parsed_ledger
        .last()
        .map_or(LOCAL_SCHEMA_BASELINE_VERSION, |step| step.version);
    if version > supported {
        return LocalSchemaState::Ahead { version, supported };
    }

    for (index, step) in parsed_ledger.iter().enumerate() {
        let expected_name = steps.get(index).map_or("unknown", |s| s.name.as_str());
        if expected_name != step.name {
            return LocalSchemaState::Diverged {
                reason: format!(
                    "version {} is {} here but {expected_name} in this build",
                    step.version, step.name
                ),
            };
        }
    }

    if version == supported {
        return LocalSchemaState::Current { version };
    }

    let pending_versions = steps
        .iter()
        .skip(1)
        .filter(|step| step.version > version)
        .map(|step| step.version)
        .collect();
    LocalSchemaState::Behind {
        version,
        pending_versions,
    }
}

/// Formats the refusal message for unopenable [`LocalSchemaState`] variants, or
/// `None` when the database may be opened/migrated.
#[must_use]
pub fn local_schema_state_error(state: &LocalSchemaState) -> Option<String> {
    match state {
        LocalSchemaState::Ahead { version, supported } => Some(format!(
            "Local database schema version {version} is newer than this app supports ({supported}); update the app before opening it"
        )),
        LocalSchemaState::Diverged { reason } => Some(format!(
            "Local database schema history does not match this app: {reason}"
        )),
        LocalSchemaState::Fresh { .. }
        | LocalSchemaState::Legacy { .. }
        | LocalSchemaState::Behind { .. }
        | LocalSchemaState::Current { .. } => None,
    }
}
