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

/// They cost more requests than one pass may send.
#[test]
fn many_groups_that_the_server_hides_do_not_hold_up_the_others() {
    let hash = "a".repeat(64);
    let hidden = (10..80).map(|n| format!("{HIDDEN}0000-4000-8000-0000000000{n}"));
    let hidden: Vec<_> = hidden.collect();
    let mut names = Names::on(organization_with(&hidden, &hash), USER_ID);
    for id in &hidden {
        names.sql(
            r#"INSERT INTO "organization_read_model_groups"
                 (organization_id, group_id, sort_order, name, created_at, is_builtin,
                  state_hash, state_version, key_epoch, key_fingerprint, member_count)
               VALUES (?1, ?2, -1, '', ?3, 0, ?4, 1, 1, ?4, 1)"#,
            &[ORG_ID, id, NOW_ISO, &hash],
        );
    }
    names.refusal = Some((403, json!({ "error": "no", "code": "forbidden" })));
    names.is_refused = |id| id.starts_with(HIDDEN);
    names.want();
    let asked: Vec<_> = (0..4).flat_map(|_| names.step()).collect();
    assert_eq!(names.shown(), family());
    for id in &hidden {
        assert_eq!(times(&asked, id), 1, "{id}");
    }
}

/// What the pass verified itself is no reason to ask for the others again.
#[test]
fn an_older_state_is_recorded_after_another_name_was_read() {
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
