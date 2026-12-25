//! Groups that a pass over the names reads one after the other, of which some fail.

use tearleads_engine::admin::policy_mutations::PrincipalHeadRef;

use super::*;

/// How the IDs of the groups begin that the server gives nothing out of.
const HIDDEN: &str = "00000000-";

/// Alice's organization with the groups `hidden` too, which all have the state `hash`.
fn organization_with(hidden: &[String], hash: &str) -> Groups {
    let mut before = Groups::new();
    let family = before.create().body["initialGroupPolicy"].clone();
    let Groups { mut fx, folder, .. } = before;
    let (host, state) = setup_sync(true);
    fx.alice.verify_as(&host, USER_ID);
    let (founder, target) = fx.alice.group_member(USER_ID, "admin");
    let mut heads: Vec<_> = [&fx.admins, &fx.members.request_json, &family]
        .map(|policy| compute_authored_policy_head(policy).unwrap())
        .into();
    heads.extend(hidden.iter().map(|id| PrincipalHeadRef {
        principal_id: id.clone(),
        state_hash: hash.to_owned(),
        ..fx.members.head.clone()
    }));
    let mut storage = HostStoragePort::new(&host);
    let signer = PrincipalSigner {
        user_id: USER_ID,
        device_id: "root",
        signing_public_key: &fx.alice.verify_key,
        signing_secret_key: &fx.alice.sign_key,
        checkpoints: RecipientCheckpoints::load_with_identities(&mut storage).unwrap(),
    };
    let directory = InitialOrgPolicyInput {
        organization_id: ORG_ID,
        admin_group_id: ADMIN_GRP,
        member_group_id: MEMBER_GRP,
        group_heads: &heads,
        founder_projection: &founder,
        founder_target: &target,
        signed_at: NOW_ISO,
    };
    let rng = &mut HostRng::new(&host);
    let directory = build_initial_organization_policy(rng, &signer, &directory).unwrap();
    fx.directory = directory.request_json;
    let mut server = Groups::with(host, state, fx);
    // The name of the family is sealed with the key of this one.
    server.folder = folder;
    cache_policy(&server.host, &family);
    server
}

fn times(asked: &[String], id: &str) -> usize {
    asked.iter().filter(|it| *it == id).count()
}

/// So many groups that the server hides them in more answers than one pass may ask for.
fn hidden_groups() -> Vec<String> {
    let ids = (10..80).map(|n| format!("{HIDDEN}0000-4000-8000-0000000000{n}"));
    ids.collect()
}

impl Names {
    /// The list has the groups `hidden`, too, and before the others.
    fn list_hidden(&mut self, hidden: &[String], hash: &str) {
        for id in hidden {
            self.sql(
                r#"INSERT INTO "organization_read_model_groups"
                     (organization_id, group_id, sort_order, name, created_at, is_builtin,
                      state_hash, state_version, key_epoch, key_fingerprint, member_count)
                   VALUES (?1, ?2, -1, '', ?3, 0, ?4, 1, 1, ?4, 1)"#,
                &[ORG_ID, id, NOW_ISO, hash],
            );
        }
        self.refusal = Some((403, json!({ "error": "no", "code": "forbidden" })));
        self.is_refused = |id| id.starts_with(HIDDEN);
    }

    /// Runs sync until it has asked for all of `hidden`, each of them once.
    fn ask_for_all(&mut self, hidden: &[String]) {
        self.want();
        let asked: Vec<_> = (0..4).flat_map(|_| self.step()).collect();
        for id in hidden {
            assert_eq!(times(&asked, id), 1, "{id}");
        }
    }
}

#[test]
fn many_groups_that_the_server_hides_do_not_hold_up_the_others() {
    let (hidden, hash) = (hidden_groups(), "a".repeat(64));
    let mut names = Names::on(organization_with(&hidden, &hash), USER_ID);
    names.list_hidden(&hidden, &hash);
    names.ask_for_all(&hidden);
    assert_eq!(names.shown(), family());
}

/// An earlier version stored a policy of the group that nobody vouches for. The pass that
/// finds it stops at its limit, and no later one asks for that group again.
#[test]
fn a_false_policy_is_recorded_by_a_pass_that_has_to_stop() {
    let (hidden, hash) = (hidden_groups(), "a".repeat(64));
    let mut names = Names::on(organization_with(&hidden, &hash), USER_ID);
    names.want();
    let _ = names.step();
    assert_eq!(names.shown(), family());

    accept_from_outside(&names.device.host, &names.server.host, GROUP_ID);
    names.sql(
        r#"DELETE FROM "organization_group_names" WHERE group_id = ?1"#,
        &[GROUP_ID],
    );
    names.sql(
        r#"UPDATE "organization_read_model_groups" SET sort_order = -2 WHERE group_id = ?1"#,
        &[GROUP_ID],
    );
    names.list_hidden(&hidden, &hash);
    names.ask_for_all(&hidden);
    assert_eq!(names.shown(), unread());
    assert_reported(&names.device.host, GROUP_ID);
}

/// What the pass verified itself is no reason to ask for the others again.
#[test]
fn an_older_state_is_recorded_after_another_name_was_read() {
    let (mut names, old) = after_bob_left();
    // Members stands for another group that somebody made. It comes first, and the
    // organization's policy that this device has names its state.
    names.sql(
        r#"UPDATE "organization_read_model_groups" SET is_builtin = 0, name = '', sort_order = -1
           WHERE group_id = ?1"#,
        &[MEMBER_GRP],
    );
    names.refusal = Some((200, old));
    names.is_refused = |id| id == ORG_ID;
    names.want();
    let asked = names.step();
    assert_eq!(names.shown_for(MEMBER_GRP), (String::new(), true));
    assert_eq!(times(&asked, ORG_ID), 1, "{asked:?}");
    assert_eq!(names.incidents(), ["principal.policy.recover"]);
}

/// The device then knows nothing about the name in the group's current state.
#[test]
fn a_name_from_a_state_that_the_group_never_had_does_not_count() {
    let mut names = Names::of(USER_ID);
    names.want();
    let _ = names.step();
    let _ = names.server.commit("addUserToGroup", &add_bob());
    names.list_groups();
    names.sql(
        r#"UPDATE "organization_group_names" SET state_hash = ?1, name = 'Made up'"#,
        &[&"f".repeat(64)],
    );
    names.want();
    let asked = names.step();
    assert_eq!(times(&asked, "query"), 1, "{asked:?}");
    assert_eq!(names.shown(), family());
}
