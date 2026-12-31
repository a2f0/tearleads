//! Container upsert and visible-container queries for `tearleads-engine-wasm`.

use tearleads_client::persistence::projections::normalize_document_search_text;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, list_all_containers, upsert_container};
use tearleads_client::repos::refused_roots::without_refused_roots;
use tearleads_client::repos::run_in_savepoint;
use tearleads_client::repos::search::{
    delete_container_search_entry, upsert_container_search_entry,
};
use tearleads_core::canonical::StringSet;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) fn upsert_container_core<H: EngineHostCallbacks>(
    host: &H,
    record: &ContainerRecord,
) -> Result<(), (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    run_in_savepoint(&mut storage, "engine_upsert_container", |tx| {
        upsert_container(tx, record)?;
        if let Some(ref name) = record.display_name {
            let normalized = normalize_document_search_text(name, 512);
            upsert_container_search_entry(tx, &record.id, name, &normalized)?;
        } else {
            let _ = delete_container_search_entry(tx, &record.id)?;
        }
        Ok(())
    })
    .map_err(crate::cmd_errors::repo_err)
}

/// The folders that the page may show, see [`without_refused_roots`].
pub(crate) fn shown_container_ids<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringSet, (&'static str, String)> {
    let all = list_all_containers(storage)
        .and_then(|all| without_refused_roots(storage, all))
        .map_err(crate::cmd_errors::repo_err)?;
    let ids = all.into_iter().map(|it| it.id);
    Ok(tearleads_core::canonical::StringSet::from_iter(ids))
}
