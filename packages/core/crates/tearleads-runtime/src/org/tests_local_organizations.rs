//! `ListLocalOrganizations`: which organizations a device lists, in which order, and
//! where it takes their names and roots from.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_core::keying::container::{
    derive_organization_metadata_container_system_slot,
    derive_organization_roster_profile_container_system_slot,
};
use tearleads_engine::projectors::ORGANIZATION_PROFILE_DOCUMENT_KIND;
use tearleads_proto::engine::v1::{
    ListLocalOrganizationsRequest, ListLocalOrganizationsResponse, NullableStringValue,
    SaveDocumentRequest, SaveDocumentResponse,
};

use crate::containers::tests_proto_containers::TestRes;
use crate::documents::tests_proto_documents::doc_rpc;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const LIST: &str = "tearleads.engine.v1.EngineOrgService/ListLocalOrganizations";
const ORG: &str = "org-1";
const PROFILE_ID: &str = "remote-profile";

fn exec(h: &ProtoHarness, sql: &str, bindings: &[&str]) -> TestRes {
    let text = |text: &&str| SqlValue::Text((*text).to_owned());
    let changed = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: bindings.iter().map(text).collect(),
    })?;
    assert!(changed.rows_affected > 0, "{sql}");
    Ok(())
}

/// Stores a folder made on `day`. An empty `parent` or `slot` is none.
fn folder(h: &ProtoHarness, id: &str, org: &str, [parent, slot]: [&str; 2], day: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "containers" (id, organization_id, parent_id, system_slot,
             effective_access_level, root_lane_member, local_created_at, local_updated_at,
             server_created_at)
           VALUES (?1, ?2, NULLIF(?3, ''), NULLIF(?4, ''), 'admin', 0, ?5, ?5, ?5)"#,
        &[id, org, parent, slot, day],
    )
}

fn root(h: &ProtoHarness, id: &str, org: &str, day: &str) -> TestRes {
    folder(h, id, org, ["", ""], day)
}

/// Stores what the server said about `org`, with its profile.
fn read_model(h: &ProtoHarness, org: &str, updated_at: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "organization_read_model_state" VALUES
             (?1, 'cursor', ?3, 'members', 'hash', 'hash', 1, 1, 'key', 1, ?2)"#,
        &[org, updated_at, PROFILE_ID],
    )
}

/// The user paused the sync of `org`.
fn pause(h: &ProtoHarness, org: &str) -> TestRes {
    exec(
        h,
        r#"INSERT INTO "organization_sync_pauses" VALUES (?1)"#,
        &[org],
    )
}

fn names_slot(org: &str) -> TestRes<String> {
    Ok(derive_organization_metadata_container_system_slot(org)?)
}

fn roster_slot(org: &str) -> TestRes<String> {
    Ok(derive_organization_roster_profile_container_system_slot(
        org,
    )?)
}

fn claim(h: &ProtoHarness, folder_id: &str, slot: Option<&str>) -> TestRes {
    let mut storage = HostStoragePort::new(&h.host);
    Ok(save_container_role_claim(&mut storage, folder_id, slot)?)
}

/// Saves a document with the field `name`, as the editor does.
fn save(h: &mut ProtoHarness, local_id: &str, folder_id: &str, kind: &str, name: &str) -> TestRes {
    let mut req = SaveDocumentRequest::default();
    local_id.clone_into(&mut req.local_id);
    req.container_id = Some(folder_id.to_owned());
    req.organization_id = Some(ORG.to_owned());
    req.document_kind = Some(kind.to_owned());
    let value = Some(name.to_owned());
    let _ = req
        .fields
        .insert("name".to_owned(), NullableStringValue { value });
    "local-organizations".clone_into(&mut req.runtime_peer_seed);
    let _: SaveDocumentResponse = h.call(&doc_rpc("SaveDocument"), &req)?;
    Ok(())
}

fn save_profile(h: &mut ProtoHarness, local_id: &str, folder_id: &str, name: &str) -> TestRes {
    save(
        h,
        local_id,
        folder_id,
        ORGANIZATION_PROFILE_DOCUMENT_KIND,
        name,
    )
}

fn set_remote_id(h: &ProtoHarness, local_id: &str) -> TestRes {
    exec(
        h,
        r#"UPDATE "document_projection" SET document_id = ?2 WHERE local_id = ?1"#,
        &[local_id, PROFILE_ID],
    )
}

fn make_unreadable(h: &ProtoHarness, local_id: &str) -> TestRes {
    exec(
        h,
        r#"UPDATE "document_history_updates" SET update_data = 'AAAA' WHERE local_id = ?1"#,
        &[local_id],
    )
}

type Listed = (String, Option<String>, Option<String>);

fn list(h: &mut ProtoHarness) -> TestRes<Vec<Listed>> {
    let found: ListLocalOrganizationsResponse = h.call(LIST, &ListLocalOrganizationsRequest {})?;
    let organizations = found.organizations.into_iter();
    Ok(organizations
        .map(|it| (it.organization_id, it.name, it.root_container_id))
        .collect())
}

/// The name of the only organization.
fn name(h: &mut ProtoHarness) -> TestRes<Option<String>> {
    match list(h)?.as_slice() {
        [(id, name, _)] if id == ORG => Ok(name.clone()),
        other => Err(format!("expected {ORG} alone, not {other:?}").into()),
    }
}

/// The root of the only organization.
fn root_id(h: &mut ProtoHarness) -> TestRes<Option<String>> {
    Ok(list(h)?.into_iter().next().and_then(|(_, _, root)| root))
}

/// A device with the root of one organization and its folder of group names.
fn device() -> TestRes<ProtoHarness> {
    let h = ProtoHarness::open_migrated()?;
    folder(&h, "names", ORG, ["", &names_slot(ORG)?], "2026-01-01")?;
    root(&h, "root", ORG, "2026-01-02")?;
    Ok(h)
}

#[test]
fn those_with_a_root_come_first_and_then_age_and_id_decide() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    root(&h, "root-b", "org-b", "2026-02-02")?;
    root(&h, "root-a", "org-a", "2026-02-02")?;
    root(&h, "root-c", "org-c", "2026-02-01")?;
    // The age of the root counts, not that of an older folder.
    folder(&h, "child-c", "org-c", ["root-c", ""], "2026-01-01")?;
    folder(&h, "child-a", "org-a", ["root-a", ""], "2026-01-01")?;
    // Without a root it is that of the oldest folder, whatever the server said since.
    folder(&h, "shared-1", "org-f", ["gone", ""], "2026-01-09")?;
    folder(&h, "shared-2", "org-f", ["gone", ""], "2026-01-05")?;
    folder(&h, "shared-3", "org-f", ["gone", ""], "2026-01-08")?;
    read_model(&h, "org-f", "2026-01-01")?;
    folder(&h, "shared-e", "org-e", ["gone", ""], "2026-01-06")?;
    folder(&h, "shared-g", "org-g", ["gone", ""], "2026-01-03")?;
    read_model(&h, "org-d", "2026-01-04")?;
    let founder = r#"INSERT INTO "organization_founders" VALUES (?1, 'user', 'key', 'hash')"#;
    exec(&h, founder, &["org-i"])?;
    pause(&h, "org-h")?;
    pause(&h, "org-c")?;
    pause(&h, "org-d")?;

    let shown = list(&mut h)?;
    let shown: Vec<_> = shown
        .iter()
        .map(|(id, _, root)| (id.as_str(), root.as_deref()))
        .collect();
    let expected = [
        ("org-c", Some("root-c")),
        ("org-a", Some("root-a")),
        ("org-b", Some("root-b")),
        // No date at all.
        ("org-h", None),
        ("org-i", None),
        ("org-g", None),
        ("org-d", None),
        ("org-f", None),
        ("org-e", None),
    ];
    assert_eq!(shown, expected);
    Ok(())
}

#[test]
fn the_folders_from_before_the_first_sign_in_are_listed() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    root(&h, "local-root", "", "2026-02-02")?;
    let expected = (String::new(), None, Some("local-root".to_owned()));
    assert_eq!(list(&mut h)?, [expected]);
    Ok(())
}

#[test]
fn the_root_is_the_first_folder_without_a_parent_or_a_role() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    let slot = names_slot(ORG)?;
    let roster = roster_slot(ORG)?;
    folder(&h, "a-child", ORG, ["d-root", ""], "2026-01-01")?;
    folder(&h, "b-names", ORG, ["", &slot], "2026-01-01")?;
    folder(&h, "b-roster", ORG, ["", &roster], "2026-01-01")?;
    root(&h, "c-claimed", ORG, "2026-01-01")?;
    claim(&h, "c-claimed", Some(&slot))?;
    root(&h, "c-roster-claimed", ORG, "2026-01-01")?;
    claim(&h, "c-roster-claimed", Some(&roster))?;
    assert_eq!(root_id(&mut h)?, None);

    root(&h, "d-root", ORG, "2026-01-03")?;
    root(&h, "e-root", ORG, "2026-01-01")?;
    assert_eq!(root_id(&mut h)?.as_deref(), Some("d-root"));

    // Only reserved org roots for this org are roots by design. Another org's
    // reserved role claimed for a root is no reason to hide the user's folders.
    claim(&h, "d-root", Some(&names_slot("org-2")?))?;
    assert_eq!(root_id(&mut h)?.as_deref(), Some("d-root"));
    claim(&h, "d-root", Some(&roster_slot("org-2")?))?;
    assert_eq!(root_id(&mut h)?.as_deref(), Some("d-root"));
    Ok(())
}

#[test]
fn a_refused_root_is_none_but_its_organization_stays() -> TestRes {
    let mut h = ProtoHarness::open_migrated()?;
    root(&h, "root", ORG, "2026-01-01")?;
    exec(
        &h,
        r#"INSERT INTO "security_incidents"
             (id, code, operation, object_kind, object_id, organization_id, evidence_hashes,
              detected_at, last_detected_at, occurrence_count)
           VALUES ('incident', 'code', 'organization.founder', 'container', ?1, ?2, '{}',
                   '2026-01-01', '2026-01-01', 1)"#,
        &["root", ORG],
    )?;
    assert_eq!(list(&mut h)?, [(ORG.to_owned(), None, None)]);
    Ok(())
}

#[test]
fn the_best_document_gives_the_name() -> TestRes {
    let mut h = device()?;
    read_model(&h, ORG, "2026-01-01")?;
    pause(&h, ORG)?;
    assert_eq!(name(&mut h)?, None);

    // The newest document in the folder of group names that has a name.
    for (id, folder_id, name, day) in [
        ("elsewhere", "root", "Elsewhere", "0"),
        ("a", "names", "Old", "1"),
        ("b", "names", "New", "2"),
        ("c", "names", " ", "3"),
    ] {
        save_profile(&mut h, id, folder_id, name)?;
        let sql = r#"UPDATE "document_projection" SET updated_at = ?2 WHERE local_id = ?1"#;
        exec(&h, sql, &[id, day])?;
    }
    assert_eq!(name(&mut h)?.as_deref(), Some("New"));

    // Then the profile that the server names, if the document is one.
    save(&mut h, "tool", "root", "tool", "Drill")?;
    set_remote_id(&h, "tool")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("New"));
    set_remote_id(&h, "elsewhere")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Elsewhere"));
    save_profile(&mut h, PROFILE_ID, "root", "Served")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Served"));

    // And before all of them the one that this device made.
    save_profile(&mut h, "org-profile:org-1", "root", " \n")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Served"));
    save_profile(&mut h, "org-profile:org-1", "root", "  Made here ")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Made here"));

    // What the server has deleted for good names nothing.
    let purge = r#"UPDATE "documents" SET sync_failure_code = 'remotely_purged'
        WHERE local_id = ?1"#;
    exec(&h, purge, &["org-profile:org-1"])?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Served"));
    Ok(())
}

#[test]
fn only_a_folder_with_a_proven_role_gives_the_name() -> TestRes {
    let mut h = device()?;
    save_profile(&mut h, "profile", "names", "Acme")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Acme"));

    claim(&h, "names", Some(&names_slot(ORG)?))?;
    assert_eq!(name(&mut h)?, None);
    assert_eq!(root_id(&mut h)?.as_deref(), Some("root"));
    // Nor does it as long as another role is claimed for it.
    claim(&h, "names", Some("sys_v1_contacts"))?;
    assert_eq!(name(&mut h)?, None);
    claim(&h, "names", None)?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Acme"));

    let set_slot = r#"UPDATE "containers" SET system_slot = ?1 WHERE id = 'names'"#;
    exec(&h, set_slot, &[&names_slot("org-2")?])?;
    assert_eq!(name(&mut h)?, None, "the role is that of another one");

    // A child folder carrying the metadata slot cannot supply the org name.
    let mut child = ProtoHarness::open_migrated()?;
    root(&child, "root", ORG, "2026-01-02")?;
    folder(
        &child,
        "a-child-names",
        ORG,
        ["root", &names_slot(ORG)?],
        "2026-01-01",
    )?;
    save_profile(&mut child, "spoof", "a-child-names", "Child Spoof")?;
    assert_eq!(name(&mut child)?, None);
    Ok(())
}

#[test]
fn the_title_of_a_profile_is_its_name() -> TestRes {
    let mut h = device()?;
    let local_id = "org-profile:org-1";
    save_profile(&mut h, local_id, "root", "  Acme  ")?;
    let read = name(&mut h)?;
    make_unreadable(&h, local_id)?;
    assert_eq!(name(&mut h)?, read, "it is not read again");
    assert_eq!(read.as_deref(), Some("Acme"));
    Ok(())
}

#[test]
fn the_title_of_a_profile_without_a_name_is_none() -> TestRes {
    let mut h = device()?;
    let local_id = "org-profile:org-1";
    save_profile(&mut h, local_id, "root", "  ")?;
    assert_eq!(name(&mut h)?, None);
    save_profile(&mut h, local_id, "root", " Organization Profile ")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Organization Profile"));

    // Nor is that of another kind: that of a note is its first line. A stored document
    // keeps its kind, so this is a new one.
    let mut h = device()?;
    save(&mut h, local_id, "root", "note", " Acme ")?;
    assert_eq!(name(&mut h)?.as_deref(), Some("Acme"));
    Ok(())
}

#[test]
fn an_unreadable_document_only_leaves_its_organization_unnamed() -> TestRes {
    let mut h = device()?;
    root(&h, "root-2", "org-2", "2026-01-03")?;
    save_profile(&mut h, "org-profile:org-2", "root-2", "Second")?;
    save_profile(&mut h, "org-profile:org-1", "root", "Organization Profile")?;
    make_unreadable(&h, "org-profile:org-1")?;
    let expected = [
        (ORG.to_owned(), None, Some("root".to_owned())),
        (
            "org-2".to_owned(),
            Some("Second".to_owned()),
            Some("root-2".to_owned()),
        ),
    ];
    assert_eq!(list(&mut h)?, expected);

    // Another document may still have the name.
    save_profile(&mut h, "profile", "names", "First")?;
    let first = list(&mut h)?.into_iter().next();
    assert_eq!(
        first.and_then(|(_, name, _)| name).as_deref(),
        Some("First")
    );
    Ok(())
}

#[test]
fn a_server_named_profile_must_be_an_org_profile_in_that_organization() -> TestRes {
    // Empty database returns empty list.
    let mut empty = ProtoHarness::open_migrated()?;
    assert_eq!(list(&mut empty)?, []);

    // Non-profile document whose local_id matches profile_document_id is ignored.
    let mut h = device()?;
    read_model(&h, ORG, "2026-01-01")?;
    save(&mut h, PROFILE_ID, "root", "tool", "Drill")?;
    assert_eq!(name(&mut h)?, None);

    // A profile belonging to another organization cannot spoof ORG's name (by local_id or document_id).
    let mut cross = device()?;
    root(&cross, "root-2", "org-2", "2026-01-03")?;
    read_model(&cross, ORG, "2026-01-01")?;
    let mut req = SaveDocumentRequest::default();
    PROFILE_ID.clone_into(&mut req.local_id);
    req.container_id = Some("root-2".to_owned());
    req.organization_id = Some("org-2".to_owned());
    req.document_kind = Some(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned());
    let _ = req.fields.insert(
        "name".to_owned(),
        NullableStringValue {
            value: Some("Spoofed".to_owned()),
        },
    );
    "local-organizations".clone_into(&mut req.runtime_peer_seed);
    let _: SaveDocumentResponse = cross.call(&doc_rpc("SaveDocument"), &req)?;
    set_remote_id(&cross, PROFILE_ID)?;

    let listed = list(&mut cross)?;
    let org_entry = listed.iter().find(|(id, _, _)| id == ORG);
    assert_eq!(org_entry.and_then(|(_, n, _)| n.as_deref()), None);

    // A document in another org whose local_id matches org-profile:<ORG> cannot spoof ORG either.
    let mut made_req = SaveDocumentRequest::default();
    format!("org-profile:{ORG}").clone_into(&mut made_req.local_id);
    made_req.container_id = Some("root-2".to_owned());
    made_req.organization_id = Some("org-2".to_owned());
    made_req.document_kind = Some(ORGANIZATION_PROFILE_DOCUMENT_KIND.to_owned());
    let _ = made_req.fields.insert(
        "name".to_owned(),
        NullableStringValue {
            value: Some("Cross Org Spoof".to_owned()),
        },
    );
    "local-organizations".clone_into(&mut made_req.runtime_peer_seed);
    let _: SaveDocumentResponse = cross.call(&doc_rpc("SaveDocument"), &made_req)?;
    let listed = list(&mut cross)?;
    let org_entry = listed.iter().find(|(id, _, _)| id == ORG);
    assert_eq!(org_entry.and_then(|(_, n, _)| n.as_deref()), None);
    Ok(())
}
