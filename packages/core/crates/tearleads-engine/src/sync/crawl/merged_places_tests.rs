#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::{ContainerRecord, VerifiedSessionRoot, upsert_container};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, replace_document_container_links, upsert_document_projection,
};
use tearleads_client::repos::typed_places::{keep_typed_places, waits_for_place};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use super::super::{FoldTarget, fold_local_container};
use super::place_that_only_the_user_reads;
use crate::sync::crawl::places::places_parse::parse_folder_path_for_merge;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::test_support::{note_projection, seed_document_stub};

const NOW: &str = "2026-06-01T00:00:00.000Z";
const ALICE: &str = "alice";
const FOLDER: &str = "container-metadata";
const NOTE: &str = "documents";
const ADMINS: (&str, &str) = ("group", "admins");
const EVERYTHING: [&str; 4] = ["folder", "note", "note-in-folder", "contact"];
const NOTHING: [&str; 0] = [];

type Grants<'a> = &'a [(&'a str, &'a str)];
type Groups = StringMap<GroupPrincipalPolicyRef>;
/// What is tried, who is in the group, the grants of both folders, and what waits then.
type Case<'a> = (
    &'a str,
    Option<&'a [&'a str]>,
    Grants<'a>,
    Grants<'a>,
    &'a [&'a str],
);

fn add_folder(db: &mut NativeSqliteConnection, id: &str, parent: Option<&str>, on_server: bool) {
    let on_server = on_server.then(|| NOW.to_owned());
    let folder = ContainerRecord {
        id: id.to_owned(),
        organization_id: if on_server.is_some() { "org-1" } else { "" }.to_owned(),
        parent_id: parent.map(str::to_owned),
        metadata_document_id: None,
        system_slot: None,
        display_name: Some(id.to_owned()),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: parent.is_none(),
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
        server_created_at: on_server.clone(),
        server_updated_at: on_server,
    };
    upsert_container(db, &folder).unwrap();
}

/// An install where Alice has written something in the device's own folders. The sign-in has
/// just listed those of the account.
fn before_the_merge() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_780_272_000_000).unwrap();
    add_folder(&mut db, "device-root", None, false);
    add_folder(&mut db, "device-contacts", Some("device-root"), false);
    add_folder(&mut db, "folder", Some("device-root"), false);
    keep_typed_places(&mut db, FOLDER, "folder").unwrap();
    for (id, folder) in [
        ("note", "device-root"),
        ("note-in-folder", "folder"),
        ("contact", "device-contacts"),
    ] {
        let note = DocumentProjectionRecord {
            document_id: None,
            ..note_projection(id, "", folder, NOW)
        };
        upsert_document_projection(&mut db, &note, "admin", None).unwrap();
        keep_typed_places(&mut db, NOTE, id).unwrap();
    }
    add_folder(&mut db, "root", None, true);
    add_folder(&mut db, "contacts", Some("root"), true);
    db
}

/// The Admins group, as the check of the folders has read it.
fn admins(members: &[&str]) -> Groups {
    let admins = GroupPrincipalPolicyRef {
        principal_id: "admins".to_owned(),
        version: 1,
        key_epoch: 1,
        state_hash: "admins-1".to_owned(),
        key_fingerprint: String::new(),
        encapsulation_public_key_b64: String::new(),
        member_user_ids: members.iter().map(|&id| id.to_owned()).collect(),
        member_identities: StringMap::new(),
        historical_heads: Vec::new(),
    };
    let mut groups = Groups::new();
    let _ = groups.insert("admins".to_owned(), admins);
    groups
}

fn level(id: &str, grants: Grants<'_>) -> Value {
    let grants = grants
        .iter()
        .map(|(kind, id)| json!({ "subjectType": kind, "subjectId": id, "accessLevel": "admin" }));
    json!({ "state": { "containerId": id, "directGrants": grants.collect::<Vec<_>>() } })
}

fn merge(db: &mut NativeSqliteConnection, from: &str, path: &[Value], groups: &Groups) {
    let into = path.last().unwrap()["state"]["containerId"].as_str();
    let verified = VerifiedSessionRoot {
        organization_id: "org-1".to_owned(),
        container_id: into.unwrap().to_owned(),
        create_signer_user_id: ALICE.to_owned(),
        root_container_id: "root".to_owned(),
        root_create_signer_user_id: ALICE.to_owned(),
        parent_id: (path.len() > 1).then(|| "root".to_owned()),
        system_slot: (path.len() > 1).then(|| "contacts".to_owned()),
    };
    let place = parse_folder_path_for_merge(&json!({ "path": path }))
        .and_then(|levels| place_that_only_the_user_reads(&levels, ALICE, groups));
    let into = FoldTarget {
        container_id: &verified.container_id,
        organization_id: &verified.organization_id,
        verified: Some(&verified),
        root_proof: None,
        place: place.as_deref(),
    };
    fold_local_container(db, from, &into, NOW).unwrap();
}

/// Whether the work has to wait, if its folder is signed at `path` for `readers`.
fn waits(
    db: &mut NativeSqliteConnection,
    kind: &str,
    id: &str,
    path: &str,
    readers: Grants<'_>,
) -> bool {
    let readers: Vec<_> = readers
        .iter()
        .map(|(kind, id)| format!("{kind}:{id}"))
        .collect();
    let folder = path.split('/').next();
    let signed = json!([[folder, path, readers]]).to_string();
    waits_for_place(db, kind, id, &signed, ALICE).unwrap()
}

/// Merges both folders of the device, which are signed so, and tells what waits then.
fn waiting_after_merge(
    db: &mut NativeSqliteConnection,
    root: Grants<'_>,
    contacts: Grants<'_>,
    groups: &Groups,
) -> Vec<&'static str> {
    merge(db, "device-root", &[level("root", root)], groups);
    let path = [level("root", root), level("contacts", contacts)];
    merge(db, "device-contacts", &path, groups);
    let places = [
        (FOLDER, "folder/root//", root.to_vec()),
        (NOTE, "root//", root.to_vec()),
        (NOTE, "folder/root//", root.to_vec()),
        (NOTE, "contacts/root//", [root, contacts].concat()),
    ];
    let written = EVERYTHING.into_iter().zip(places);
    written
        .filter(|(id, (kind, path, readers))| waits(db, kind, id, path, readers))
        .map(|(id, _)| id)
        .collect()
}

#[test]
fn work_from_before_the_sign_in_waits_only_if_somebody_else_reads_it() {
    let alone = Some(&[ALICE][..]);
    let bob = ("user", "bob");
    let cases: [Case<'_>; 9] = [
        ("alone", alone, &[ADMINS], &[], &NOTHING),
        (
            "granted twice",
            alone,
            &[ADMINS, ("user", ALICE)],
            &[ADMINS],
            &NOTHING,
        ),
        (
            "second member",
            Some(&[ALICE, "bob"]),
            &[ADMINS],
            &[],
            &EVERYTHING,
        ),
        (
            "another member",
            Some(&["bob"]),
            &[ADMINS],
            &[],
            &EVERYTHING,
        ),
        ("unknown members", None, &[ADMINS], &[], &EVERYTHING),
        ("no member", Some(&[]), &[ADMINS], &[], &EVERYTHING),
        ("shared root", alone, &[ADMINS, bob], &[], &EVERYTHING),
        (
            "unknown kind",
            alone,
            &[ADMINS, ("team", ALICE)],
            &[],
            &EVERYTHING,
        ),
        ("shared contacts", alone, &[ADMINS], &[bob], &["contact"]),
    ];
    for (case, members, root, contacts, expected) in cases {
        let mut db = before_the_merge();
        let groups = members.map_or_else(Groups::new, admins);
        let waiting = waiting_after_merge(&mut db, root, contacts, &groups);
        assert_eq!(waiting, expected, "{case}");
    }
}

/// The user has agreed with the place in the own root, and not with every later one.
#[test]
fn a_folder_that_is_signed_elsewhere_still_waits_after_the_merge() {
    let mut db = before_the_merge();
    let waiting = waiting_after_merge(&mut db, &[ADMINS], &[], &admins(&[ALICE]));
    assert_eq!(waiting, NOTHING);
    let bobs: Grants<'_> = &[("user", "bob")];
    for (kind, id) in [(FOLDER, "folder"), (NOTE, "note-in-folder")] {
        assert!(waits(&mut db, kind, id, "folder/shared//", bobs), "{id}");
    }
}

/// Grants that the head does not name are no proof that nobody has any.
#[test]
fn a_level_without_grants_or_id_lets_nothing_follow() {
    for broken in ["/state/directGrants", "/state/containerId"] {
        let mut root = level("root", &[]);
        *root.pointer_mut(broken).unwrap() = Value::Null;
        let projection = json!({ "path": [root, level("contacts", &[])] });
        let place = parse_folder_path_for_merge(&projection)
            .and_then(|levels| place_that_only_the_user_reads(&levels, ALICE, &Groups::new()));
        assert_eq!(place, None, "{broken}");
    }
}

#[test]
fn a_contact_in_both_contacts_folders_keeps_one_place() {
    let mut db = before_the_merge();
    seed_document_stub(&mut db, NOTE, "both", "both-on-server");
    let folders = ["device-contacts", "contacts"];
    replace_document_container_links(&mut db, "both", &folders, NOW).unwrap();
    keep_typed_places(&mut db, NOTE, "both").unwrap();
    let waiting = waiting_after_merge(&mut db, &[ADMINS], &[], &admins(&[ALICE]));
    assert_eq!(waiting, NOTHING);
    let places =
        "SELECT container_id||' '||path p FROM document_typed_places WHERE local_id='both'";
    let kept = db.exec(&SqlQuery {
        sql: places.to_owned(),
        bindings: Vec::new(),
    });
    let kept = format!("{:?}", kept.unwrap().rows);
    assert_eq!(
        kept.matches("contacts contacts/root//").count(),
        1,
        "{kept}"
    );
    assert_eq!(kept.matches("contacts/").count(), 1, "{kept}");
}
