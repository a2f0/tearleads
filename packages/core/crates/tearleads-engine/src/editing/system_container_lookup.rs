//! Finds the folder on this device that already has a system role, or that this
//! device made for one.

use tearleads_client::repos::containers::ContainerRecord;

pub(super) fn find_existing_system_container(
    all: &[ContainerRecord],
    organization_id: &str,
    parent_id: &str,
    slot: &str,
    derived_id: &str,
) -> Option<ContainerRecord> {
    let mut matches: Vec<&ContainerRecord> = all
        .iter()
        .filter(|c| {
            c.organization_id == organization_id
                && c.parent_id.as_deref() == Some(parent_id)
                && c.system_slot.as_deref() == Some(slot)
        })
        .collect();
    tearleads_core::canonical::sort_stable_by(&mut matches, |a, b| {
        b.server_created_at
            .is_some()
            .cmp(&a.server_created_at.is_some())
            .then_with(|| a.id.cmp(&b.id))
    });
    matches.first().copied().cloned().or_else(|| {
        all.iter()
            .find(|c| {
                c.id == derived_id
                    && c.organization_id == organization_id
                    && c.parent_id.as_deref() == Some(parent_id)
                    && c.system_slot.is_none()
                    && c.server_created_at.is_none()
            })
            .cloned()
    })
}
