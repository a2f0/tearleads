//! Sync reads the names of the groups that the host shows, in the background.

use tearleads_client::repos::group_names::list_group_names;
use tearleads_client::repos::incidents::list_security_incidents;

use tearleads_proto::engine::v1::{SyncWantGroupNamesRequest, SyncWantGroupNamesResponse};

use super::*;
use crate::org::commands_org_read_model::get_org_read_model_core;
use crate::org::proto_org_encode::encode_org_read_model_proto;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::tests_proto_dispatch::call_proto;

const NOTHING: [&str; 0] = [];
const WANT: &str = "tearleads.engine.v1.EngineSyncService/SyncWantGroupNames";
const QUERY: &str = "/writer-projections/query";

#[path = "tests_group_names_several.rs"]
mod several;

/// Alice's organization on the server, and an app that has only listed its groups.
struct Names {
    server: Groups,
    /// The container that seals the names, as the server has it.
    folder: Value,
    device: Groups,
    /// What the server answers instead of a policy.
    refusal: Option<(u16, Value)>,
    /// Which principals that is for.
    is_refused: fn(&str) -> bool,
    /// How long the server takes for each answer.
    answers_after_ms: u64,
    /// The slices that the last step told the host to read again.
    changed: String,
}

impl Names {
    /// The app of Alice, or of Bob, whom the organization has in Members alone.
    fn of(user_id: &str) -> Self {
        let mut server = Groups::new();
        let _ = server.create();
        Self::on(server, user_id)
    }

    fn on(mut server: Groups, user_id: &str) -> Self {
        if user_id == BOB_ID {
            let mut join = add_bob();
            join["groupId"] = json!(MEMBER_GRP);
            let _ = server.commit("addUserToGroup", &join);
        }
        let folder = create(&[&server.folder])["metadataProjection"].clone();
        let mut device = with_groups(&server, &[]);
        device.state = start_app(&device.host, user_id, true);
        device.fx.alice.verify_as(&device.host, USER_ID);
        let mut names = Self {
            server,
            folder,
            device,
            refusal: None,
            is_refused: |_| true,
            answers_after_ms: 0,
            changed: String::new(),
        };
        names.list_groups();
        names.install_keys(user_id);
        names
    }

    fn install_keys(&mut self, user_id: &str) {
        let keys = [&self.device.fx.alice, &self.device.fx.bob][usize::from(user_id == BOB_ID)];
        let mut req = live_actor(keys, ORG_ID).credentials_proto("seed");
        let author = req.author.as_mut().unwrap();
        author.signer_device_id = Some("dev-1".to_owned());
        user_id.clone_into(&mut author.signer_user_id);
        let _ = crate::test_host::sync_install_credentials_proto(
            &self.device.host,
            &mut self.device.state,
            &req,
        );
    }

    fn sql(&self, sql: &str, bindings: &[&str]) {
        let bindings = bindings.iter().map(|it| SqlValue::Text((*it).to_owned()));
        let query = SqlQuery {
            sql: sql.to_owned(),
            bindings: bindings.collect(),
        };
        let _ = HostStoragePort::new(&self.device.host)
            .exec(&query)
            .unwrap();
    }

    /// Stores the list of groups as the server has it now, as sync does.
    fn list_groups(&self) {
        let hash_of = |id| {
            let policy = served_policy(&self.server.host, id);
            policy["currentState"]["stateHash"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        self.sql(
            r#"INSERT OR REPLACE INTO "organization_read_model_state"
                 (organization_id, cursor, profile_document_id, member_group_id,
                  member_group_state_hash, organization_state_hash, organization_state_version,
                  organization_key_epoch, organization_key_fingerprint,
                  organization_member_count, updated_at)
               VALUES (?1, 'c1', NULL, ?2, ?3, ?4, 1, 1, ?4, 2, ?5)"#,
            &[
                ORG_ID,
                MEMBER_GRP,
                &hash_of(MEMBER_GRP),
                &hash_of(ORG_ID),
                NOW_ISO,
            ],
        );
        for (id, name) in [
            (ADMIN_GRP, "Admins"),
            (MEMBER_GRP, "Members"),
            (GROUP_ID, ""),
        ] {
            self.sql(
                r#"INSERT OR REPLACE INTO "organization_read_model_groups"
                     (organization_id, group_id, sort_order, name, created_at, is_builtin,
                      state_hash, state_version, key_epoch, key_fingerprint, member_count)
                   VALUES (?1, ?2, 0, ?3, ?4, ?3 <> '', ?5, 1, 1, ?5, 1)"#,
                &[ORG_ID, id, name, NOW_ISO, &hash_of(id)],
            );
        }
    }

    fn want(&mut self) {
        self.ask_for_names_of(ORG_ID).unwrap();
    }

    fn ask_for_names_of(&mut self, organization_id: &str) -> Result<(), String> {
        let request = SyncWantGroupNamesRequest {
            organization_id: organization_id.to_owned(),
        };
        let Groups { host, state, .. } = &mut self.device;
        let answer = call_proto::<_, SyncWantGroupNamesResponse>(host, state, WANT, &request);
        let answer = answer.map_err(|err| err.to_string())?;
        assert!(answer.status.is_some());
        Ok(())
    }

    /// The name that `group_id` is shown with, and whether nobody can read it.
    fn shown_for(&self, group_id: &str) -> (String, bool) {
        let read = get_org_read_model_core(&self.device.host, ORG_ID, None).unwrap();
        let mut groups = encode_org_read_model_proto(read).groups.into_iter();
        let group = groups.find(|it| it.group_id == group_id).unwrap();
        (group.name, group.name_unreadable)
    }

    /// The answer to what the names need, or `None` for the rest of sync.
    fn answer(&self, url: &str) -> Option<(u16, Value)> {
        if url.ends_with(QUERY) {
            return Some((200, served(&self.folder)));
        }
        let (_, id) = url
            .split('?')
            .next()?
            .strip_suffix("/policy")?
            .rsplit_once('/')?;
        let refusal = self.refusal.clone().filter(|_| (self.is_refused)(id));
        Some(refusal.unwrap_or_else(|| {
            (
                200,
                super::super::served_policy_for_url(&self.server.host, id, url),
            )
        }))
    }

    /// Runs sync until it has nothing more to send, and returns what it asked for the
    /// names: the ID of a principal, or the query for the container.
    fn step(&mut self) -> Vec<String> {
        let next = crate::test_host::sync_step_proto(&self.device.host, &mut self.device.state);
        self.answer_all(next)
    }

    fn answer_all(&mut self, mut next: tearleads_proto::engine::v1::SyncStatus) -> Vec<String> {
        let mut asked = Vec::new();
        self.changed.clear();
        loop {
            for eff in &next.effects {
                let _ = std::fmt::Write::write_fmt(&mut self.changed, format_args!("{eff:?}"));
            }
            if next.active_http_request_ids.is_empty() {
                return asked;
            }
            let (id, _, url, _) = crate::test_host::find_proto_http(&next).expect("sendHttp");
            let (status, answer) = self.answer(&url).map_or_else(
                || (503, json!({ "error": "not now" })),
                |answer| {
                    let path = url.split('?').next().unwrap();
                    let path = path.strip_suffix("/policy").unwrap_or(path);
                    asked.push(path.rsplit('/').next().unwrap().to_owned());
                    answer
                },
            );
            let Groups { host, state, .. } = &mut self.device;
            host.advance_ms(self.answers_after_ms);
            next = crate::test_host::deliver_http_json_proto(
                host,
                state,
                id,
                u32::from(status),
                &answer,
            );
        }
    }

    /// As [`Self::shown_for`], of the custom group.
    fn shown(&self) -> (String, bool) {
        self.shown_for(GROUP_ID)
    }

    fn incidents(&self) -> Vec<String> {
        let mut storage = HostStoragePort::new(&self.device.host);
        let found = list_security_incidents(&mut storage, 10).unwrap();
        found.into_iter().map(|it| it.operation).collect()
    }
}

fn family() -> (String, bool) {
    ("Family Care".to_owned(), false)
}

fn unread() -> (String, bool) {
    (String::new(), false)
}

#[test]
fn a_name_is_read_once_after_the_host_asked_for_it() {
    for user_id in [USER_ID, BOB_ID] {
        let mut names = Names::of(user_id);
        assert_eq!(names.step(), NOTHING, "{user_id}: nobody shows them");
        names.want();
        let asked = names.step();
        assert_eq!(
            asked.iter().filter(|it| *it == "query").count(),
            1,
            "{asked:?}"
        );
        assert_eq!(names.shown(), family(), "{user_id}: {asked:?}");
        assert!(names.changed.contains("org-manager"), "{}", names.changed);

        names.want();
        assert_eq!(names.step(), NOTHING, "{user_id}: it is stored");
        // Nor after a restart.
        names.device.state = start_app(&names.device.host, user_id, true);
        names.install_keys(user_id);
        names.want();
        assert_eq!(names.step(), NOTHING, "{user_id}: it still is");
        assert_eq!(names.shown(), family());
        assert_eq!(names.incidents(), NOTHING);
    }
}

#[test]
fn whoever_makes_a_group_has_its_name_at_once() {
    let names = Names::of(USER_ID);
    let policy = served_policy(&names.server.host, GROUP_ID);
    let mut storage = HostStoragePort::new(&names.server.host);
    let stored = list_group_names(&mut storage, ORG_ID).unwrap();
    let [name] = stored.as_slice() else {
        panic!("one group was made: {stored:?}");
    };
    assert_eq!(name.group_id, GROUP_ID);
    assert_eq!(
        policy["currentState"]["stateHash"],
        name.state_hash.as_str()
    );
    assert_eq!(name.name.as_deref(), Some("Family Care"));
}

/// The server has made the group by then, and sync can read the name.
#[test]
fn a_group_is_made_also_if_its_name_cannot_be_stored() {
    let mut server = Groups::new();
    run_sql(&server.host, "DROP TABLE organization_group_names");
    let made = server.create();
    assert!(made.body["initialGroupPolicy"].is_object());
}

/// As the page may do when it has read who the device belongs to.
#[test]
fn sync_still_reads_the_names_after_it_was_started_again() {
    for (user_id, reads) in [(USER_ID, true), (BOB_ID, false)] {
        let mut names = Names::of(USER_ID);
        names.want();
        let next = crate::test_host::sync_start_session_proto(
            &names.device.host,
            &mut names.device.state,
            (API, user_id, "dev-1"),
            ("tok-2", 1_775_044_800_000_u64, None),
        );
        let mut asked = names.answer_all(next);
        names.install_keys(user_id);
        asked.extend(names.step());
        assert_eq!(asked != NOTHING, reads, "{user_id}: {asked:?}");
        assert_eq!(names.shown() == family(), reads, "{user_id}");
    }
}

#[test]
fn a_group_keeps_its_name_until_the_one_in_its_new_state_is_read() {
    let mut names = Names::of(USER_ID);
    names.want();
    let _ = names.step();
    let _ = names.server.commit("addUserToGroup", &add_bob());
    names.list_groups();
    assert_eq!(names.shown(), family(), "not read again yet");
    let sync = names.device.state.sync.as_mut().unwrap();
    sync.plan_organization_checks(&names.device.host);
    // The signed states say that the sealed name is the same, so no key is needed for it.
    assert_eq!(names.step(), [ORG_ID, GROUP_ID]);
    assert_eq!(names.shown(), family());
    assert_eq!(names.step(), NOTHING);
}

#[test]
fn a_name_that_was_missed_is_asked_for_again_after_a_while() {
    for (status, code, returns) in [
        (503, "unavailable", true),
        (403, "organization_two_factor_required", true),
        (403, "forbidden", false),
        (404, "group_not_found", false),
    ] {
        let mut names = Names::of(USER_ID);
        let refusal = json!({ "error": "no", "code": code });
        names.refusal = Some((status, refusal));
        names.want();
        assert_ne!(names.step(), NOTHING);
        assert_eq!(names.shown(), unread(), "{code}");
        names.refusal = None;
        names.want();
        assert_eq!(names.step(), NOTHING, "{code}: not at once");

        names.device.host.advance_ms(3_600_000);
        assert_eq!(names.step() != NOTHING, returns, "{code}: later");
        // Whoever holds the key may have changed what the server gives out.
        let mut join = add_bob();
        join["groupId"] = json!(MEMBER_GRP);
        let _ = names.server.commit("addUserToGroup", &join);
        names.list_groups();
        names.want();
        let _ = names.step();
        assert_eq!(names.shown(), family(), "{code}");
    }
}

/// A server that hangs is left alone for as long as one that refuses at once.
#[test]
fn the_wait_begins_when_the_answer_has_come() {
    let mut names = Names::of(USER_ID);
    names.refusal = Some((503, json!({ "error": "no" })));
    names.answers_after_ms = 30_000;
    names.want();
    let mut asked = names.step();
    asked.sort_unstable();
    let requests = asked.len();
    asked.dedup();
    assert_ne!(asked, NOTHING);
    assert_eq!(requests, asked.len(), "it asked again at once: {asked:?}");
    names.want();
    assert_eq!(names.step(), NOTHING);
    names.device.host.advance_ms(10_000);
    assert_ne!(names.step(), NOTHING);
}

#[test]
fn a_refused_name_is_asked_for_again_after_a_reset() {
    let mut names = Names::of(USER_ID);
    names.refusal = Some((404, json!({ "error": "no", "code": "group_not_found" })));
    names.want();
    assert_ne!(names.step(), NOTHING);
    names.refusal = None;
    let _ = crate::test_host::clear_remote_sync_state_proto(
        &names.device.host,
        &mut names.device.state,
        ORG_ID,
        None,
        None,
    )
    .unwrap();
    names.list_groups();
    assert_ne!(names.step(), NOTHING);
    assert_eq!(names.shown(), family());
}

/// The server may call any group a custom one.
#[test]
fn a_name_that_nobody_can_read_is_not_asked_for_again() {
    let mut names = Names::of(USER_ID);
    let policy = served_policy(&names.server.host, MEMBER_GRP);
    let hash = policy["currentState"]["stateHash"].as_str().unwrap();
    names.sql(
        r#"UPDATE "organization_read_model_groups" SET is_builtin = 0, name = '', state_hash = ?2
           WHERE group_id = ?1"#,
        &[MEMBER_GRP, hash],
    );
    names.want();
    let _ = names.step();
    assert_eq!(names.shown_for(MEMBER_GRP), (String::new(), true));
    assert_eq!(names.shown(), family(), "the others are read");
    names.device.host.advance_ms(3_600_000);
    names.want();
    assert_eq!(names.step(), NOTHING);

    // The server takes it back.
    names.list_groups();
    let members = ("Members".to_owned(), false);
    assert_eq!(names.shown_for(MEMBER_GRP), members);
}

#[test]
fn the_host_asks_for_the_names_of_one_organization() {
    let mut names = Names::of(USER_ID);
    let changes = |names: &mut Names| {
        crate::test_host::list_slice_revisions_proto(&names.device.host, &mut names.device.state)
    };
    let before = changes(&mut names);
    let refusal = names.ask_for_names_of("").unwrap_err();
    assert!(refusal.contains("organizationId"), "{refusal}");
    assert_eq!(changes(&mut names), before);
    names.want();
    assert_ne!(
        changes(&mut names),
        before,
        "the host reads the status again"
    );
}

/// Bob has left the group, and this device knows the organization from before that. Also
/// returns the organization's policy from before he joined.
fn after_bob_left() -> (Names, Value) {
    let mut names = Names::of(USER_ID);
    let old = served_policy(&names.server.host, ORG_ID);
    let _ = names.server.commit("addUserToGroup", &add_bob());
    names.list_groups();
    names.want();
    let _ = names.step();
    assert_eq!(names.shown(), family());

    let leave = json!({ "groupId": GROUP_ID, "userId": BOB_ID });
    let _ = names.server.commit("removeUserFromGroup", &leave);
    names.list_groups();
    (names, old)
}

/// Nothing else has verified anything meanwhile, so asking again would bring the same.
#[test]
fn an_older_state_is_recorded_without_asking_again() {
    let (mut names, old) = after_bob_left();
    names.refusal = Some((200, old));
    names.want();
    assert_eq!(names.step(), [ORG_ID]);
    assert_eq!(names.incidents(), ["principal.policy.recover"]);
}

#[test]
fn a_policy_that_nobody_signed_names_no_group() {
    let mut names = Names::of(USER_ID);
    let mut forged = served_policy(&names.server.host, ORG_ID);
    forged["currentState"]["keyFingerprint"] = json!("f".repeat(64));
    names.refusal = Some((200, forged));
    names.want();
    let _ = names.step();
    assert_eq!(names.shown(), unread());
    assert_eq!(names.incidents(), ["principal.policy.recover"]);
    assert!(
        names.changed.contains("system-monitor"),
        "{}",
        names.changed
    );
}

#[test]
fn names_wait_for_a_connection_and_for_the_end_of_a_pause() {
    let mut names = Names::of(USER_ID);
    crate::test_host::set_org_sync_pause_proto(
        &names.device.host,
        &mut names.device.state,
        ORG_ID,
        true,
    );
    names.want();
    assert_eq!(names.step(), NOTHING, "it is paused");
    crate::test_host::set_org_sync_pause_proto(
        &names.device.host,
        &mut names.device.state,
        ORG_ID,
        false,
    );

    // The connection goes while the first request is out.
    let mut next = crate::test_host::sync_step_proto(&names.device.host, &mut names.device.state);
    while let Some((id, _, url, _)) = crate::test_host::find_proto_http(&next)
        && names.answer(&url).is_none()
    {
        let Groups { host, state, .. } = &mut names.device;
        next = crate::test_host::deliver_http_json_proto(
            host,
            state,
            id,
            503,
            &json!({ "error": "not now" }),
        );
    }
    let _ =
        crate::test_host::sync_set_online_proto(&names.device.host, &mut names.device.state, false);
    assert_eq!(names.shown(), unread());
    let next =
        crate::test_host::sync_set_online_proto(&names.device.host, &mut names.device.state, true);
    let mut asked = names.answer_all(next);
    asked.extend(names.step());
    assert_eq!(names.shown(), family(), "{asked:?}");
}

#[test]
fn nobody_reads_names_for_who_signed_out() {
    let mut names = Names::of(USER_ID);
    names.want();
    let next = crate::test_host::sync_logout_proto(&names.device.host, &mut names.device.state);
    let mut asked = names.answer_all(next);
    // Bob signs in with the same app, and shows no groups.
    let next = crate::test_host::sync_start_session_proto(
        &names.device.host,
        &mut names.device.state,
        ("https://api.example", BOB_ID, "dev-1"),
        ("tok-bob", 1_775_044_800_000_u64, None),
    );
    asked.extend(names.answer_all(next));
    names.install_keys(BOB_ID);
    asked.extend(names.step());
    assert_eq!(asked, NOTHING);
}
