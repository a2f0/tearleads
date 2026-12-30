//! Domain-grouped canonical SQLite table definitions.

mod contact_projection;
mod container_search;
mod containers;
mod document_attachments;
mod document_calendar;
mod document_discovery;
mod document_loro_windows;
mod document_projections;
mod document_search;
mod document_sync;
mod documents;
mod identities_and_devices;
mod keying_checkpoints;
mod local_repairs;
mod local_schema_migrations;
mod local_sync;
mod organization_read_models;
mod organizations;
mod principal_history;
mod principal_policies;
mod typed_places;

use super::TableDefinition;

pub(in crate::schema) use containers::CONTAINER_VERIFIED_ATTRIBUTION;
pub(in crate::schema) use document_attachments::BLOB_VERIFIED_ATTRIBUTION;
pub(in crate::schema) use identities_and_devices::OWN_DEVICE_LABELS;
pub(in crate::schema) use keying_checkpoints::TRANSPARENCY_LOG_PINS;
pub(in crate::schema) use local_repairs::LOCAL_REPAIRS;

pub(in crate::schema) const TABLE_GROUPS: &[&[TableDefinition]] = &[
    contact_projection::TABLES,
    container_search::TABLES,
    containers::TABLES,
    document_attachments::TABLES,
    document_calendar::TABLES,
    document_discovery::TABLES,
    document_loro_windows::TABLES,
    document_projections::TABLES,
    document_search::TABLES,
    document_sync::TABLES,
    documents::TABLES,
    identities_and_devices::TABLES,
    keying_checkpoints::TABLES,
    local_repairs::TABLES,
    local_schema_migrations::TABLES,
    local_sync::TABLES,
    organization_read_models::TABLES,
    organizations::TABLES,
    principal_history::TABLES,
    principal_policies::TABLES,
    typed_places::TABLES,
];
