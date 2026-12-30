//! Tests for what the engine decides about an organization's people, groups and grants.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, OrgContainerGrantRow, OrgContainerGrantSubject, OrgDirectoryUserRow,
    OrgGroupMemberRole, OrgGroupMemberRow, OrgGroupRow, ReplacedGroupMembership,
    apply_org_read_model_response,
};
use tearleads_proto::engine::v1::{GetOrgReadModelRequest, GetOrgReadModelResponse, OrgReadModel};

use super::stored_read_model;
use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::HostStoragePort;
use crate::tests_proto_dispatch::ProtoHarness;

const ORG: &str = "org-stored";
/// The state of the Members group that the stored directory names.
const MEMBERS_HASH: &str = "members-hash";

fn exec(h: &ProtoHarness, sql: &str, values: &[&str]) -> TestRes<()> {
    let bindings = values.iter().map(|it| SqlValue::Text((*it).to_owned()));
    let _ = HostStoragePort::new(&h.host).exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: bindings.collect(),
    })?;
    Ok(())
}

/// Stores a folder as this device has read it: `name` is empty while it has not.
fn folder(h: &ProtoHarness, id: &str, organization_id: &str, name: &str) -> TestRes<()> {
    exec(
        h,
        r#"INSERT INTO "containers"
             (id, organization_id, display_name, local_created_at, local_updated_at,
              server_created_at)
           VALUES (?1, ?2, NULLIF(?3, ''), '2026-01-01', '2026-01-01', '2026-01-01')"#,
        &[id, organization_id, name],
    )
}

/// The stored directory with these people, groups, members and grants in place of its own.
struct Directory {
    users: Vec<(&'static str, bool)>,
    /// ID, name and whether the group is built in.
    groups: Vec<(&'static str, &'static str, bool)>,
    /// Group and user.
    members: Vec<(&'static str, &'static str)>,
    /// Folder and who may open it.
    grants: Vec<(&'static str, OrgContainerGrantSubject)>,
}

impl Directory {
    fn input(&self) -> TestRes<ApplyOrgReadModelInput> {
        let mut input = stored_read_model();
        let user = input
            .directory_users
            .take()
            .and_then(|it| it.into_iter().next());
        let user = user.ok_or("no user")?;
        let group = input.groups.take().and_then(|it| it.into_iter().next());
        let group = group.ok_or("no group")?;
        let grant = input.grants.take().and_then(|it| it.into_iter().next());
        let grant = grant.ok_or("no grant")?;
        let users = self.users.iter().map(|(id, is_owner)| OrgDirectoryUserRow {
            user_id: (*id).to_owned(),
            is_personal_organization_owner: *is_owner,
            ..user.clone()
        });
        input.directory_users = Some(users.collect());
        let groups = self
            .groups
            .iter()
            .map(|(id, name, is_builtin)| OrgGroupRow {
                group_id: (*id).to_owned(),
                name: (*name).to_owned(),
                is_builtin: *is_builtin,
                ..group.clone()
            });
        input.groups = Some(groups.collect());
        let grants = self
            .grants
            .iter()
            .map(|(id, subject)| OrgContainerGrantRow {
                container_id: (*id).to_owned(),
                subject: subject.clone(),
                ..grant.clone()
            });
        input.grants = Some(grants.collect());
        let mut memberships: Vec<ReplacedGroupMembership> = Vec::new();
        for (group_id, user_id) in &self.members {
            let member = OrgGroupMemberRow {
                organization_id: ORG.to_owned(),
                group_id: (*group_id).to_owned(),
                user_id: (*user_id).to_owned(),
                sort_order: 0,
                state_hash: MEMBERS_HASH.to_owned(),
                role: OrgGroupMemberRole::Admin,
            };
            let of_group = memberships.iter_mut().find(|it| it.group_id == *group_id);
            if let Some(membership) = of_group {
                membership.members.push(member);
            } else {
                memberships.push(ReplacedGroupMembership {
                    group_id: (*group_id).to_owned(),
                    state_hash: MEMBERS_HASH.to_owned(),
                    members: vec![member],
                });
            }
        }
        input.replaced_memberships = memberships;
        Ok(input)
    }

    fn store(&self, h: &ProtoHarness) -> TestRes<()> {
        let input = self.input()?;
        let _ = apply_org_read_model_response(&mut HostStoragePort::new(&h.host), &input)?;
        Ok(())
    }
}

/// One person of each kind, and a folder for nobody.
fn directory() -> Directory {
    Directory {
        users: vec![("owner", true), ("admin", false), ("carol", false)],
        groups: vec![
            ("members", "Members", true),
            ("admins", "Admins", true),
            ("impostors", "Admins", false),
        ],
        members: vec![
            ("members", "carol"),
            ("admins", "admin"),
            ("impostors", "carol"),
        ],
        grants: Vec::new(),
    }
}

fn group(id: &str) -> OrgContainerGrantSubject {
    OrgContainerGrantSubject::Group { id: id.to_owned() }
}

fn person(id: &str) -> OrgContainerGrantSubject {
    OrgContainerGrantSubject::User {
        id: id.to_owned(),
        signing_key_fingerprint: None,
    }
}

fn view(h: &mut ProtoHarness, user_id: Option<&str>) -> TestRes<OrgReadModel> {
    let response: GetOrgReadModelResponse = h.call(
        "tearleads.engine.v1.EngineOrgService/GetOrgReadModel",
        &GetOrgReadModelRequest {
            organization_id: ORG.to_owned(),
            requester_user_id: user_id.map(str::to_owned),
        },
    )?;
    response.read_model.ok_or_else(|| "no read model".into())
}

/// Each grant's folder ID, folder name and group name.
type ShownGrant = (String, Option<String>, Option<String>);

fn shown_grants(h: &mut ProtoHarness) -> TestRes<Vec<ShownGrant>> {
    let grants = view(h, Some("alice"))?.grants.into_iter();
    Ok(grants
        .map(|it| (it.container_id, it.container_name, it.group_name))
        .collect())
}

fn shown(id: &str, folder_name: Option<&str>, group_name: Option<&str>) -> ShownGrant {
    let owned = |it: &str| it.to_owned();
    (owned(id), folder_name.map(owned), group_name.map(owned))
}

#[test]
fn who_runs_the_organization_is_told_by_admins_and_by_who_owns_it() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    directory().store(&h)?;
    // Carol administers a group that only calls itself Admins.
    for (user_id, runs_it) in [
        (Some("owner"), true),
        (Some("admin"), true),
        (Some("carol"), false),
        (Some("stranger"), false),
        (None, false),
    ] {
        let shown = view(&mut h, user_id)?;
        assert_eq!(shown.requester_is_admin, runs_it, "{user_id:?}");
    }
    Ok(())
}

#[test]
fn a_grant_names_its_folder_only_if_the_page_may_show_it() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    folder(&h, "plans", ORG, "Plans")?;
    folder(&h, "unread", ORG, "")?;
    folder(&h, "foreign", "org-other", "Foreign")?;
    let ids = ["plans", "unread", "foreign", "unknown"];
    Directory {
        grants: ids.map(|id| (id, person("carol"))).into(),
        ..directory()
    }
    .store(&h)?;
    let expected = [("plans", Some("Plans")), ("unread", None)];
    let expected = [&expected[..], &[("foreign", None), ("unknown", None)]].concat();
    let expected: Vec<_> = expected
        .into_iter()
        .map(|(id, name)| shown(id, name, None))
        .collect();
    assert_eq!(shown_grants(&mut h)?, expected);

    // The top folder of the organization is refused, and none of its folders is verified.
    exec(
        &h,
        r#"INSERT INTO "security_incidents"
             (id, code, operation, object_kind, object_id, organization_id, evidence_hashes,
              detected_at, last_detected_at, occurrence_count)
           VALUES ('incident', 'code', 'organization.founder', 'container', 'plans', ?1, '{}',
                   '2026-01-01', '2026-01-01', 1)"#,
        &[ORG],
    )?;
    assert_eq!(
        shown_grants(&mut h)?.first(),
        Some(&shown("plans", None, None))
    );
    Ok(())
}

#[test]
fn a_grant_names_the_group_that_has_it() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let subjects = [
        group("admins"),
        group("designers"),
        group("unread"),
        group("unknown"),
        person("carol"),
    ];
    let folders = ["a", "b", "c", "d", "e"];
    let mut stored = directory();
    stored.groups.push(("designers", "Designers", false));
    stored.groups.push(("unread", "", false));
    stored.grants = folders.into_iter().zip(subjects).collect();
    stored.store(&h)?;
    let names = [Some("Admins"), Some("Designers"), Some(""), None, None];
    let expected: Vec<_> = folders
        .into_iter()
        .zip(names)
        .map(|(id, name)| shown(id, None, name))
        .collect();
    assert_eq!(shown_grants(&mut h)?, expected);
    Ok(())
}

#[test]
fn a_grant_to_the_members_is_named_without_the_list_of_groups() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let stored = Directory {
        groups: Vec::new(),
        members: Vec::new(),
        grants: vec![("a", group("members")), ("b", group("admins"))],
        ..directory()
    };
    stored.store(&h)?;
    assert_eq!(
        shown_grants(&mut h)?,
        [shown("a", None, Some("Members")), shown("b", None, None)]
    );
    Ok(())
}

#[test]
fn everything_comes_in_the_order_of_the_server() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let stored = Directory {
        users: vec![("zoe", false), ("adam", false), ("mia", false)],
        groups: vec![("z", "A", false), ("a", "Z", false)],
        members: vec![("z", "mia"), ("z", "adam"), ("z", "zoe")],
        grants: vec![("z", group("z")), ("a", group("z")), ("m", group("a"))],
    };
    stored.store(&h)?;
    let shown = view(&mut h, Some("alice"))?;
    let users = shown.directory_users.iter().map(|it| it.user_id.as_str());
    assert_eq!(users.collect::<Vec<_>>(), ["zoe", "adam", "mia"]);
    let groups = shown.groups.iter().map(|it| it.group_id.as_str());
    assert_eq!(groups.collect::<Vec<_>>(), ["z", "a"]);
    let members = shown.group_members.iter().map(|it| it.user_id.as_str());
    assert_eq!(members.collect::<Vec<_>>(), ["mia", "adam", "zoe"]);
    let folders = shown.grants.iter().map(|it| it.container_id.as_str());
    assert_eq!(folders.collect::<Vec<_>>(), ["z", "a", "m"]);
    Ok(())
}
