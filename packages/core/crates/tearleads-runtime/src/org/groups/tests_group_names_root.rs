//! The folder that keeps an organization's group names, where the page or a start
//! looks for the user's own root.

#![allow(clippy::unwrap_used)]

use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_core::keying::container::{
    derive_organization_metadata_container_system_slot,
    derive_organization_roster_profile_container_system_slot,
};
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse, ListContainersRequest,
    ListContainersResponse,
};

use crate::containers::tests_listed_roles::{LISTED_NAME, SLOT};
use crate::containers::tests_proto_containers::{TestRes, boot_root, create_child, ctr_rpc};
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

/// The page takes a root without a role for the user's own. With an honest server
/// too, a new device has not read the head of a reserved org root (`Organization
/// Metadata` or `Roster Profiles`) yet, so neither unproven root may be mistaken
/// for the user's own data root.
#[test]
fn the_page_takes_the_folder_of_group_names_for_nobodys_own_root() -> TestRes {
    let names = derive_organization_metadata_container_system_slot("org-1").unwrap();
    let roster = derive_organization_roster_profile_container_system_slot("org-1").unwrap();
    let of_another = derive_organization_metadata_container_system_slot("org-2").unwrap();
    let roster_other = derive_organization_roster_profile_container_system_slot("org-2").unwrap();
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root", "org-1")?;
    let _ = create_child(&mut h, "root", "org-1", "folder", "Shared", true)?;
    let mut second = get_container(&mut HostStoragePort::new(&h.host), "root")?.unwrap();
    "second-root".clone_into(&mut second.id);
    upsert_container(&mut HostStoragePort::new(&h.host), &second)?;
    for (id, claim, is_shown) in [
        ("second-root", names.as_str(), true),
        ("second-root", roster.as_str(), true),
        ("second-root", of_another.as_str(), false),
        ("second-root", roster_other.as_str(), false),
        ("second-root", SLOT, false),
        ("folder", names.as_str(), false),
        ("folder", roster.as_str(), false),
    ] {
        save_container_role_claim(&mut HostStoragePort::new(&h.host), id, Some(claim))?;
        let listed: ListContainersResponse = h.call(
            &ctr_rpc("ListContainers"),
            &ListContainersRequest::default(),
        )?;
        let folder = listed.containers.into_iter().find(|c| c.id == id).unwrap();
        let shown = is_shown.then(|| claim.to_owned());
        assert_eq!(folder.system_slot, shown, "{id} {claim}");
        assert_eq!(folder.claimed_system_slot.as_deref(), Some(claim));
    }
    Ok(())
}

/// A session can know its organization and not yet its root.
#[test]
fn a_start_without_a_known_root_takes_no_folder_of_group_names() -> TestRes {
    let names = derive_organization_metadata_container_system_slot("org-1").unwrap();
    let roster = derive_organization_roster_profile_container_system_slot("org-1").unwrap();
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root", "org-1")?;
    let mut first = get_container(&mut HostStoragePort::new(&h.host), "root")?.unwrap();
    "a-root".clone_into(&mut first.id);
    first.metadata_document_id = Some(LISTED_NAME.to_owned());
    upsert_container(&mut HostStoragePort::new(&h.host), &first)?;
    for (claim, expected) in [
        (None, "a-root"),
        (Some(names.as_str()), "root"),
        (Some(roster.as_str()), "root"),
    ] {
        save_container_role_claim(&mut HostStoragePort::new(&h.host), "a-root", claim)?;
        let started: BootstrapLocalRootContainerResponse = h.call(
            &ctr_rpc("BootstrapLocalRootContainer"),
            &BootstrapLocalRootContainerRequest {
                container_id: None,
                organization_id: Some("org-1".to_owned()),
                runtime_peer_seed: Some("seed-ctr".to_owned()),
                user_id: Some("user-1".to_owned()),
            },
        )?;
        assert_eq!(
            (started.container_id.as_str(), started.created),
            (expected, false)
        );
    }
    Ok(())
}
