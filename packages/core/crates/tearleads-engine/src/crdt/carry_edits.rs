//! Carries edits from one copy of a document into another one with a history of its own.

use loro::event::{Diff, DiffBatch, ListDiffItem};
use loro::{
    Container, ContainerID, ContainerTrait as _, ContainerType, LoroDoc, LoroList, LoroMap,
    LoroText, LoroValue, ValueOrContainer,
};
use tearleads_core::canonical::StringMap;

use super::EngineCrdtError;

/// The containers that were made in the target, by the ID that the edits know them by.
type Made = StringMap<ContainerID>;

fn refused(what: &str, id: &ContainerID) -> EngineCrdtError {
    EngineCrdtError::Loro(format!("cannot carry edits over: {what} {id}"))
}

/// The container that an edit puts in place, if it is one.
fn container_id(value: &ValueOrContainer) -> Option<ContainerID> {
    match value {
        ValueOrContainer::Container(it) => Some(it.id()),
        ValueOrContainer::Value(LoroValue::Container(id)) => Some(id.clone()),
        ValueOrContainer::Value(_) => None,
    }
}

/// An empty container of the kind of `id`. Its content is an edit of its own.
fn empty_like(id: &ContainerID) -> Result<Container, EngineCrdtError> {
    match id.container_type() {
        ContainerType::Map => Ok(Container::Map(LoroMap::new())),
        ContainerType::List => Ok(Container::List(LoroList::new())),
        ContainerType::Text => Ok(Container::Text(LoroText::new())),
        _ => Err(refused("documents do not hold", id)),
    }
}

fn carry_into_map(
    map: &LoroMap,
    key: &str,
    value: Option<&ValueOrContainer>,
    made: &mut Made,
) -> Result<(), EngineCrdtError> {
    let Some(value) = value else {
        return Ok(map.delete(key)?);
    };
    if let Some(id) = container_id(value) {
        let new = map.insert_container(key, empty_like(&id)?)?;
        let _ = made.insert(id.to_string(), new.id());
    } else if let ValueOrContainer::Value(value) = value {
        map.insert(key, value.clone())?;
    }
    Ok(())
}

fn carry_into_list(
    list: &LoroList,
    edits: &[ListDiffItem],
    made: &mut Made,
) -> Result<(), EngineCrdtError> {
    let mut at = 0;
    for edit in edits {
        match edit {
            ListDiffItem::Retain { retain } => at += retain,
            ListDiffItem::Delete { delete } => list.delete(at, *delete)?,
            ListDiffItem::Insert { insert, .. } => {
                for value in insert {
                    if let Some(id) = container_id(value) {
                        let new = list.insert_container(at, empty_like(&id)?)?;
                        let _ = made.insert(id.to_string(), new.id());
                    } else if let ValueOrContainer::Value(value) = value {
                        list.insert(at, value.clone())?;
                    }
                    at += 1;
                }
            }
        }
    }
    Ok(())
}

/// Writes `edits`, which [`LoroDoc::diff`] found in another copy of the document, into `target`.
/// Edits of something that `target` has deleted are left out.
///
/// It does what [`LoroDoc::apply_diff`] does, for the text, maps and lists that documents hold.
/// That one also restores trees, movable lists and undone steps, which takes a good percent of the
/// engine's download. It undoes its work if it fails, too. Here, a failure leaves `target` with
/// a part of the edits, so it has to be a copy that the caller then drops.
///
/// # Errors
/// Returns [`EngineCrdtError`] for a container that `target` does not have or that documents do
/// not hold, and if Loro refuses an edit.
pub(crate) fn carry_edits(target: &LoroDoc, edits: &DiffBatch) -> Result<(), EngineCrdtError> {
    let mut made = Made::new();
    for (id, edit) in edits.iter() {
        let here = made.get(&id.to_string()).unwrap_or(id).clone();
        let missing = || refused("no container", id);
        match edit {
            Diff::Text(delta) => {
                let text = target.try_get_text(here).ok_or_else(missing)?;
                if !text.is_deleted() {
                    text.apply_delta(delta)?;
                }
            }
            Diff::Map(delta) => {
                let is_root_metadata = matches!(
                    &here,
                    ContainerID::Root {
                        name,
                        container_type: ContainerType::Map,
                    } if name.as_str() == super::document_shape::DOCUMENT_METADATA_MAP_KEY
                );
                let map = target.try_get_map(here).ok_or_else(missing)?;
                if !map.is_deleted() {
                    for (key, value) in &delta.updated {
                        if is_root_metadata
                            && tearleads_core::keying::document::is_peer_claim_metadata_key(key)
                        {
                            continue;
                        }
                        carry_into_map(&map, key, value.as_ref(), &mut made)?;
                    }
                }
            }
            Diff::List(items) => {
                let list = target.try_get_list(here).ok_or_else(missing)?;
                if !list.is_deleted() {
                    carry_into_list(&list, items, &mut made)?;
                }
            }
            _ => return Err(refused("documents do not hold", id)),
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "carry_edits_tests.rs"]
mod tests;
