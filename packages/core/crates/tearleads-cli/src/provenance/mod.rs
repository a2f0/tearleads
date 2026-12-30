//! CLI commands for verified provenance inspection (`attribution`) and full
//! signed document history verification (`history verify`).

mod cmd_attribution;
mod cmd_history;
mod cmd_provenance;
mod format;
#[cfg(test)]
mod provenance_cmd_tests;
#[cfg(test)]
mod tests;

pub(crate) use self::cmd_attribution::run_attribution;
pub(crate) use self::cmd_history::run_history;
pub(crate) use self::cmd_provenance::run_provenance;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_attachment_projections_by_storage_key,
};
use tearleads_client::repos::blob_attribution::list_blob_verified_attribution_by_blob_ids;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{find_document_by_server_id, get_document};
use tearleads_client::repos::own_device_labels::list_own_device_labels;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::document::canonical_peer_owner_device_id;
use tearleads_engine::sync::peer_claim::format_own_device_label;
use tearleads_host::vfs::{VfsEntryKind, vfs_stat};

use std::path::PathBuf;

use crate::args::{
    Command, FLAG_FORCE, FLAG_JSON, FLAG_OFFLINE, FlagValues, HistoryCommand, ProvenanceCommand,
    expect_one_arg,
};
use crate::error::CliError;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;

/// Builds `Command::Attribution` or `Command::History` from parsed flags and positionals.
pub(crate) fn build_provenance_command(
    cmd: &str,
    rest: &[String],
    p: &FlagValues,
) -> Result<Command, CliError> {
    match cmd {
        "attribution" => {
            let target = expect_one_arg("attribution", rest, "<target>")?;
            Ok(Command::Attribution {
                target,
                offline: p.has(FLAG_OFFLINE),
                json: p.has(FLAG_JSON),
            })
        }
        "history" => {
            let Some(sub) = rest.first().map(String::as_str) else {
                return Err(CliError::Usage(
                    "history requires a subcommand: verify".to_owned(),
                ));
            };
            let tail = rest.get(1..).unwrap_or(&[]);
            match sub {
                "verify" => {
                    let target = expect_one_arg("history verify", tail, "<doc>")?;
                    Ok(Command::History(HistoryCommand::Verify {
                        target,
                        json: p.has(FLAG_JSON),
                    }))
                }
                other => Err(CliError::Usage(format!(
                    "unknown history subcommand '{other}' (expected verify)"
                ))),
            }
        }
        "provenance" => build_provenance_subcommand(rest, p),
        _ => Err(CliError::Usage(format!("unknown command '{cmd}'"))),
    }
}

fn build_provenance_subcommand(rest: &[String], p: &FlagValues) -> Result<Command, CliError> {
    let Some(sub) = rest.first().map(String::as_str) else {
        return Err(CliError::Usage(
            "provenance requires a subcommand: export or verify".to_owned(),
        ));
    };
    let tail = rest.get(1..).unwrap_or(&[]);
    match sub {
        "export" => {
            let target = expect_one_arg("provenance export", tail, "<doc>")?;
            let output = p.output.clone().ok_or_else(|| {
                CliError::Usage(
                    "provenance export requires -o / --output <file.tlproof>".to_owned(),
                )
            })?;
            Ok(Command::Provenance(ProvenanceCommand::Export {
                target,
                output,
                trust_manifest: p.trust_manifest.clone(),
                force: p.has(FLAG_FORCE),
                json: p.has(FLAG_JSON),
            }))
        }
        "verify" => {
            let path = expect_one_arg("provenance verify", tail, "<bundle.tlproof>")?;
            if path.is_empty() {
                return Err(CliError::Usage(
                    "provenance verify requires a non-empty <bundle.tlproof> path".to_owned(),
                ));
            }
            Ok(Command::Provenance(ProvenanceCommand::Verify {
                bundle: PathBuf::from(path),
                trust_manifest: p.trust_manifest.clone(),
                json: p.has(FLAG_JSON),
            }))
        }
        other => Err(CliError::Usage(format!(
            "unknown provenance subcommand '{other}' (expected export or verify)"
        ))),
    }
}

/// Resolved target for `tearleads attribution <target>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum AttributionTarget {
    Container {
        container_id: String,
        display_name: Option<String>,
        metadata_document_id: Option<String>,
    },
    Document {
        local_id: String,
        document_id: Option<String>,
    },
    Blob {
        blob_id: String,
        local_id: Option<String>,
        slot_id: Option<String>,
    },
}

/// Resolves `<target>` (VFS path, container ID, local/server document ID, blob ID,
/// or attachment storage key) against the local SQLite store.
pub(super) fn resolve_attribution_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    target: &str,
) -> Result<AttributionTarget, CliError> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(CliError::Usage("target cannot be empty".to_owned()));
    }
    if trimmed.starts_with('/') {
        return resolve_vfs_target(storage, trimmed);
    }
    if let Some(ctr) = get_container(storage, trimmed)? {
        return Ok(AttributionTarget::Container {
            container_id: ctr.id,
            display_name: ctr.display_name,
            metadata_document_id: ctr.metadata_document_id,
        });
    }
    if let Some(doc) = get_document(storage, DOCUMENTS_APP_KIND, trimmed)? {
        return Ok(AttributionTarget::Document {
            local_id: doc.local_id,
            document_id: doc.document_id,
        });
    }
    if let Some(doc) = find_document_by_server_id(storage, DOCUMENTS_APP_KIND, trimmed)? {
        return Ok(AttributionTarget::Document {
            local_id: doc.local_id,
            document_id: doc.document_id,
        });
    }
    let blob_events = list_blob_verified_attribution_by_blob_ids(storage, &[trimmed.to_owned()])?;
    if !blob_events.is_empty() {
        return Ok(AttributionTarget::Blob {
            blob_id: trimmed.to_owned(),
            local_id: None,
            slot_id: None,
        });
    }
    let by_storage_key = list_attachment_projections_by_storage_key(storage, trimmed)?;
    if let Some(proj) = by_storage_key.first() {
        return Ok(AttributionTarget::Blob {
            blob_id: proj.blob_id.clone().unwrap_or_default(),
            local_id: Some(proj.local_id.clone()),
            slot_id: Some(proj.slot_id.clone()),
        });
    }
    Err(CliError::Runtime(format!(
        "target '{trimmed}' was not found in the local store"
    )))
}

fn resolve_vfs_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    path: &str,
) -> Result<AttributionTarget, CliError> {
    let attr = vfs_stat(storage, path)?;
    if attr.entity_id == "root" {
        return Err(CliError::Usage(
            "pass a specific folder, document, or attachment path instead of '/'".to_owned(),
        ));
    }
    if let Some(doc_local) = attr.entity_id.strip_suffix(":attachments") {
        let doc = get_document(storage, DOCUMENTS_APP_KIND, doc_local)?;
        return Ok(AttributionTarget::Document {
            local_id: doc_local.to_owned(),
            document_id: doc.and_then(|d| d.document_id),
        });
    }
    match attr.kind {
        VfsEntryKind::Directory => {
            let ctr = get_container(storage, &attr.entity_id)?;
            Ok(AttributionTarget::Container {
                container_id: attr.entity_id,
                display_name: ctr.as_ref().and_then(|c| c.display_name.clone()),
                metadata_document_id: ctr.and_then(|c| c.metadata_document_id),
            })
        }
        VfsEntryKind::File => {
            if let Some((local_id, slot_id)) = attr.entity_id.split_once(':') {
                let projections = list_attachment_blob_projections(storage, local_id)?;
                let blob_id = projections
                    .into_iter()
                    .find(|p| p.slot_id == slot_id)
                    .and_then(|p| p.blob_id)
                    .unwrap_or_default();
                return Ok(AttributionTarget::Blob {
                    blob_id,
                    local_id: Some(local_id.to_owned()),
                    slot_id: Some(slot_id.to_owned()),
                });
            }
            let doc = get_document(storage, DOCUMENTS_APP_KIND, &attr.entity_id)?;
            Ok(AttributionTarget::Document {
                local_id: attr.entity_id,
                document_id: doc.and_then(|d| d.document_id),
            })
        }
    }
}

/// Resolves own-device human labels from `user_device_state` for display alongside
/// own device IDs in CLI output.
pub(super) fn load_own_device_labels<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    own_user_id: &str,
) -> StringMap<String> {
    if api_origin.is_empty() || own_user_id.is_empty() {
        return StringMap::new();
    }
    let Ok(records) = list_own_device_labels(storage, api_origin, own_user_id) else {
        return StringMap::new();
    };
    let mut out = StringMap::new();
    for (device_id, rec) in records {
        if let Some(label) = format_own_device_label(&rec) {
            let _ = out.insert(device_id, label);
        }
    }
    out
}

pub(super) fn resolve_device_label(
    user_id: &str,
    device_id: &str,
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> Option<String> {
    if user_id.is_empty() || device_id.is_empty() || user_id != own_user_id {
        return None;
    }
    let canonical = canonical_peer_owner_device_id(device_id);
    device_labels.get(canonical).cloned()
}

pub(super) fn format_actor(
    user_id: &str,
    device_id: &str,
    device_label: Option<&str>,
    key_fingerprint: &str,
) -> String {
    let fp_short: String = key_fingerprint.chars().take(12).collect();
    match device_label {
        Some(lbl) => format!("{user_id} [{lbl} ({device_id})] ({fp_short})"),
        None if !device_id.is_empty() => format!("{user_id} [{device_id}] ({fp_short})"),
        None => format!("{user_id} ({fp_short})"),
    }
}
