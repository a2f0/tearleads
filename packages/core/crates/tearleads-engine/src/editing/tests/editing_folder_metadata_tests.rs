//! What a rename, a new icon and a new primary document leave in a folder's metadata
//! document, and which of them are refused.

use loro::LoroDoc;
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_core::keying::document::peer_claim::peer_claim_metadata_key;

use super::session_fixture::{CREATED_AT, EditingDevice, TestResult};
use crate::crdt::document_shape::DOCUMENT_METADATA_MAP_KEY;
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, EditingError, EnsureSystemContainerInput, ProjectionContainerNode,
    ensure_system_container, rename_container, set_container_icon, set_container_primary_document,
};
use crate::sync::peer_claim::PeerClaimSigner;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::{RecordWriter, RecordWriterScope, resolve_record_writer_for_signer};
use crate::test_support::{local_folder, peer_claim_signer};

const LATER: &str = "2026-04-02T00:00:00Z";
const SYSTEM_SLOT: &str = "sys_v1_contacts";

/// A root with a folder in it that the server knows, and that has no icon.
fn device_with_folder(access: &str) -> TestResult<EditingDevice> {
    let mut device = EditingDevice::new("folder-metadata", 61, &["root"])?;
    upsert_container(
        &mut device.conn,
        &ContainerRecord {
            parent_id: Some("root".to_owned()),
            metadata_document_id: Some("meta-folder".to_owned()),
            system_slot: Some(SYSTEM_SLOT.to_owned()),
            display_name: Some("Plans".to_owned()),
            effective_access_level: access.to_owned(),
            ..local_folder("folder")
        },
    )?;
    Ok(device)
}

/// The writer of `device` in the metadata of the folder.
fn writer_of(device: &mut EditingDevice, signer: &PeerClaimSigner) -> TestResult<RecordWriter> {
    Ok(resolve_record_writer_for_signer(
        &mut device.conn,
        &mut device.rng,
        &RecordWriterScope {
            app_kind: CONTAINER_METADATA_APP_KIND,
            local_id: "folder",
            document_id_hint: Some("meta-folder"),
            runtime_seed: "seed",
            user_id: Some(&signer.user_id),
            device_signing_public_key: Some(&signer.public_key),
        },
    )?)
}

fn rename(
    device: &mut EditingDevice,
    container_id: &str,
    name: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let writer = RecordWriter {
        peer_id: 71,
        new_row_salt: None,
        peer_salt: None,
    };
    let (conn, rng) = (&mut device.conn, &mut device.rng);
    rename_container(conn, rng, container_id, name, &writer, None, LATER)
}

/// The stored metadata document of the folder.
fn metadata_of(device: &mut EditingDevice) -> TestResult<LoroDoc> {
    let stored = reconstruct_document_from_storage(
        &mut device.conn,
        CONTAINER_METADATA_APP_KIND,
        "folder",
        99,
    )?;
    Ok(stored.doc)
}

/// How many peers say in the folder's metadata document which device they are.
fn claims(device: &mut EditingDevice) -> TestResult<usize> {
    let doc = metadata_of(device)?;
    let metadata = doc.get_map(DOCUMENT_METADATA_MAP_KEY);
    let peers = doc.oplog_vv();
    Ok(peers
        .iter()
        .filter(|(peer, _)| metadata.get(&peer_claim_metadata_key(**peer)).is_some())
        .count())
}

#[test]
fn a_rename_needs_a_name_and_a_folder_that_the_user_may_change() -> TestResult {
    let mut device = device_with_folder("write")?;
    for (folder, name, reason) in [
        ("folder", "  ", "container name must be non-empty"),
        ("root", "Plans", "cannot rename root container 'root'"),
    ] {
        let refused = rename(&mut device, folder, name).unwrap_err();
        assert!(
            matches!(&refused, EditingError::InvalidInput(text) if text == reason),
            "{refused:?}"
        );
    }
    let refused = rename(&mut device, "missing", "Plans").unwrap_err();
    assert!(
        matches!(&refused, EditingError::ContainerNotFound(id) if id == "missing"),
        "{refused:?}"
    );
    let renamed = rename(&mut device, "folder", " Budget ")?;
    assert_eq!(renamed.name, "Budget");

    let mut reader = device_with_folder("read")?;
    let refused = rename(&mut reader, "folder", "Budget").unwrap_err();
    assert!(
        matches!(&refused, EditingError::ReadOnlyAccess(id) if id == "folder"),
        "{refused:?}"
    );
    let stored = get_container(&mut reader.conn, "folder")?.ok_or("no folder")?;
    assert_eq!(stored.display_name.as_deref(), Some("Plans"));
    Ok(())
}

#[test]
fn the_name_that_a_folder_has_already_is_not_written_again() -> TestResult {
    let mut device = device_with_folder("write")?;
    // Nothing of this folder is in its metadata document yet.
    for (name, operations) in [("Plans", 0), ("Budget", 2), (" Budget ", 2), ("Plans", 3)] {
        let _ = rename(&mut device, "folder", name)?;
        assert_eq!(metadata_of(&mut device)?.len_ops(), operations, "{name}");
    }
    Ok(())
}

#[test]
fn every_change_of_a_folder_says_which_device_made_it() -> TestResult {
    type Change =
        fn(&mut EditingDevice, &RecordWriter, Option<&PeerClaimSigner>) -> Result<(), EditingError>;
    let changes: [(&str, Change); 4] = [
        ("name", |it, writer, signer| {
            let (conn, rng) = (&mut it.conn, &mut it.rng);
            rename_container(conn, rng, "folder", "Budget", writer, signer, LATER).map(drop)
        }),
        ("icon", |it, writer, signer| {
            let (conn, rng) = (&mut it.conn, &mut it.rng);
            set_container_icon(
                conn,
                rng,
                "folder",
                Some("lucide:star"),
                writer,
                signer,
                LATER,
            )
            .map(drop)
        }),
        ("primary document", |it, writer, signer| {
            let (conn, rng) = (&mut it.conn, &mut it.rng);
            set_container_primary_document(conn, rng, "folder", None, writer, signer, LATER)
                .map(drop)
        }),
        ("system folder", |it, _, signer| {
            let input = EnsureSystemContainerInput {
                parent_id: "root",
                organization_id: "org-1",
                system_slot: SYSTEM_SLOT,
                local_copy_id: None,
                name: "Plans",
                icon: Some("lucide:star"),
                defer_remote_sync: true,
                promote_local_only: false,
                await_parent_listing: false,
                runtime_seed: "seed",
                user_id: None,
                now_iso: CREATED_AT,
            };
            ensure_system_container(&mut it.conn, &mut it.rng, &input, signer).map(drop)
        }),
    ];
    let uuid = "11111111-1111-4111-8111-111111111111";
    let signer = peer_claim_signer(7, "alice", uuid, &"a".repeat(64));
    for (what, change) in changes {
        for (claim_signer, expected) in [(Some(&signer), 1), (None, 0)] {
            let mut device = device_with_folder("write")?;
            let writer = writer_of(&mut device, &signer)?;
            change(&mut device, &writer, claim_signer)?;
            assert_eq!(claims(&mut device)?, expected, "{what}");
        }
    }
    Ok(())
}
