//! Two organizations with one founder. Eve is an admin of the second, and helps
//! the server to get at a folder of the first.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest};
use tearleads_core::canonical::StringMap;

use crate::admin::policy_types::{PrincipalHeadRef, SignedPrincipalPolicyOutput};
use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin::tests::admin_roster_vouching_fixtures::{
    ADMIN_GRP, MEMBER_GRP, MockRosterHttp, ORG_ID, add_member, init_group,
};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at, share_container_to,
};
use crate::sync::tests::sync_container_stale_projection_helpers::folder_in;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, make_root_plan,
};
use crate::test_support::{TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerShareRecipient, GroupPrincipalPolicyRef, recite_container, recite_held_descendants,
    rekey_container, verify_container_writer_projection,
};
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::policy::step_self_keys_tests::deps_of;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    CLOCK, Repaired, read_folders, stop,
};
use crate::sync::trust::organization_admins_directory_tests::OTHER_ORG;
use crate::sync::trust::organization_admins_folder_fixtures::served;
use crate::sync::trust::organization_admins_tests::{
    FOLDER, FOREIGN, Install, actor, founded_by, group_ref, opens, signed_from_outside,
};

const EVES: &str = "ctr-eves";

/// An Admins group that Alice founded and then added Eve to.
fn admins_with_eve(install: &Install, id: &str) -> [SignedPrincipalPolicyOutput; 2] {
    let (alice, eve) = (&install.founder, &install.eve);
    let mut rng = TestRng(73);
    let first = init_group(&mut rng, &alice.root_signer(), id, alice);
    let second = add_member(
        &mut rng,
        &alice.root_signer(),
        &first,
        &[(alice, "admin")],
        (eve, "admin"),
        &alice.enc_sk,
    );
    [first, second]
}

/// Alice's new device, and the folder that Eve shares with the Members group of
/// the other organization, in a state that she signed as an admin of her own.
pub(in crate::sync) fn two_organizations(name: &str) -> (Install, Value) {
    let mut install = Install::new(name, MEMBER_GRP);
    install.on_a_new_device();
    let [admins, with_eve] = admins_with_eve(&install, FOREIGN);
    let (alice, eve) = (&install.founder, &install.eve);
    let forged = signed_from_outside(&install.held, alice, eve, &with_eve.head, eve);
    let directory = founded_by(alice, OTHER_ORG, [&with_eve.head, &install.held.head]);
    let held = install.held.clone();
    let server = &mut install.server;
    server.register_user(&install.eve);
    server.register_policy("group", FOREIGN, &[&admins, &with_eve]);
    server.register_policy("organization", OTHER_ORG, &[&directory]);
    server.register_policy("group", MEMBER_GRP, &[&held, &forged]);
    let real = states_of_members(&held);
    let made_up = group_ref(&install.server, MEMBER_GRP);
    install.forged = forged;
    // Her folder names the real state too, so that Alice's device gets its key.
    let eves = eves_folder(&install, &[&real, &made_up]);
    (install, eves)
}

/// A folder of Eve's organization that names `states` of Members. It is in the root
/// folder of Alice, as only the founder of an organization makes one.
fn eves_folder(install: &Install, states: &[&GroupPrincipalPolicyRef]) -> Value {
    let [founder, signer] = [&install.founder, &install.eve].map(|user| {
        let mut user = actor(user);
        user.author.organization_id = OTHER_ORG.to_owned();
        user
    });
    let mut rng = SplitMixRng(7);
    let root = make_root_plan(&mut TestRng(5), OTHER_ORG, "ctr-other", &founder).writer_projection;
    let (root, _) = share_container_at(&mut rng, &root, &founder, &signer, "admin", SIGNED_AT);
    let mut shared = folder_in(&mut rng, &root, EVES, &signer);
    for (policy, access_level) in states.iter().zip(["read", "write"]) {
        let recipient = ContainerShareRecipient::Group {
            policy,
            access_level,
        };
        (shared, _) = share_container_to(&mut rng, &shared, &signer, &recipient, SIGNED_AT);
    }
    shared
}

fn states_of_members(real: &SignedPrincipalPolicyOutput) -> GroupPrincipalPolicyRef {
    let mut server = MockRosterHttp::new();
    server.register_policy("group", MEMBER_GRP, &[real]);
    group_ref(&server, MEMBER_GRP)
}

/// The lane reads `folders` in one request. The server has the real state of
/// Members for the first `honest` requests for it, and Eve's after that.
pub(in crate::sync) fn read_together(
    install: &mut Install,
    folders: &[&Value],
    honest: usize,
) -> Result<(), SyncError> {
    let path = format!("/principals/group/{MEMBER_GRP}/policy");
    let forged = install.server.policies[&path].clone();
    let held = install.held.clone();
    install
        .server
        .register_policy("group", MEMBER_GRP, &[&held]);
    let real = install.server.policies[&path].clone();
    let mut asked = 0;
    let result = read_together_while(install, folders, |server, url| {
        if url.ends_with(&path) {
            let answer = if asked < honest { &real } else { &forged };
            let _ = server.policies.insert(path.clone(), answer.clone());
            asked += 1;
        }
    });
    let _ = install.server.policies.insert(path, forged);
    result
}

/// The lane reads `folders` in one request. `meanwhile` runs before the server
/// answers any other request, and gets its path.
fn read_together_while(
    install: &mut Install,
    folders: &[&Value],
    mut meanwhile: impl FnMut(&mut MockRosterHttp, &str),
) -> Result<(), SyncError> {
    let server = &mut install.server;
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.method != HttpMethod::Get {
            return encode_container_query_response(folders);
        }
        meanwhile(server, &request.url);
        server.send(request).unwrap()
    });
    read_folders(&mut install.lane, &mut install.db, &mut http, folders)
}

/// The folder that `folder` is in. It is shared with no group.
fn parent_of(folder: &Value) -> Value {
    let mut parent = folder.clone();
    for levels in ["path", "containerKeks"] {
        parent[levels].as_array_mut().unwrap().truncate(1);
    }
    parent["containerId"] = parent["path"][0]["state"]["containerId"].clone();
    parent
}

/// Whether the server can open a document in Alice's folder after the folder got
/// a new key.
fn the_server_gets_in(install: &mut Install) -> bool {
    let document = install.document_in(&install.folder.current, 1);
    let rekeyed = install.rekey_folder();
    let keys = install.folder_keys_the_server_opens(&rekeyed.writes);
    opens(&keys, &document)
}

fn taken(install: &mut Install, folder: &str) -> bool {
    let db = &mut install.db;
    let held = install.lane.cached_container_projection(db, folder);
    held.unwrap().is_some()
}

fn refused(read: &Result<(), SyncError>) -> bool {
    matches!(read, Err(SyncError::Keying(_)))
}

/// Eve and the server can tie the group to her organization on a new device. That
/// costs Alice the folder there, but gives nobody a key.
#[test]
fn a_real_folder_of_the_other_organization_does_not_vouch_for_a_group() {
    let (mut install, eves) = two_organizations("other-org-folder");
    read_together(&mut install, &[&eves], 0).unwrap();
    let read = install.read_folder_while(|_, _| ());
    assert!(!the_server_gets_in(&mut install));
    assert!(refused(&read), "{read:?}");
}

/// Neither organization's claim is verified, so the device takes neither, and
/// stores nothing that would keep it from reading Alice's folder alone.
#[test]
fn two_folders_that_claim_one_group_are_both_refused_on_a_new_device() {
    for made_up in [false, true] {
        let (mut install, mut eves) = two_organizations("other-org-batch");
        if made_up {
            eves["containerKeks"][0]["keyTargetHash"] = json!("0".repeat(64));
        }
        let folder = install.folder.current.clone();
        let read = read_together(&mut install, &[&folder, &eves], 1);
        assert!(!the_server_gets_in(&mut install), "made up: {made_up}");
        assert!(refused(&read), "made up: {made_up}, {read:?}");
        assert!(!taken(&mut install, EVES));
        assert_eq!(install.checkpoint(MEMBER_GRP), None);

        read_together(&mut install, &[&folder], 1).unwrap();
        assert_eq!(install.checkpoint(MEMBER_GRP), Some(1));
    }
}

/// The device knows whose group it is, so only Eve's folder is refused, also if it
/// names nothing but the real state.
#[test]
fn a_group_stays_with_the_organization_that_it_was_verified_for() {
    let (mut install, eves) = two_organizations("other-org-known");
    let folder = install.folder.current.clone();
    read_together(&mut install, &[&folder], 1).unwrap();
    let names_the_real_state = eves_folder(&install, &[&states_of_members(&install.held)]);
    for eves in [&eves, &names_the_real_state] {
        read_together(&mut install, &[&folder, eves], 0).unwrap();
        assert!(!taken(&mut install, EVES));
        let read = read_together(&mut install, &[eves], 0);
        assert!(refused(&read), "{read:?}");
        assert_eq!(install.checkpoint(MEMBER_GRP), Some(1));
    }
    assert!(!the_server_gets_in(&mut install));
}

/// Both folders name the same state of the group, and Eve's comes first.
#[test]
fn a_refused_claim_does_not_hide_the_real_one() {
    let (mut install, _) = two_organizations("other-org-hidden");
    let folder = install.folder.current.clone();
    read_together(&mut install, &[&folder], 1).unwrap();
    let eves = eves_folder(&install, &[&states_of_members(&install.held)]);
    install.restart();
    let folders = [&parent_of(&folder), &eves, &folder];
    read_together(&mut install, &folders, usize::MAX).unwrap();
    assert!(taken(&mut install, FOLDER) && !taken(&mut install, EVES));
    assert!(install.lane.group_policies().contains_key(MEMBER_GRP));
}

/// The app holds the folder as it was before its parent got a new key, so the
/// engine asks the server again. The device knows the group in the answer as one
/// of Eve's organization.
#[test]
fn a_folder_that_is_read_again_names_no_group_of_another_organization() {
    let (mut install, eves) = two_organizations("other-org-again");
    read_together(&mut install, &[&eves], 0).unwrap();
    let newer = install.folder.needs_key.clone();
    let ctx = install.lane.mutation_context(SIGNED_AT);
    ctx.accept(
        &mut install.db,
        crate::sync::mutations::ContainerProjectionWire::from_wire(&parent_of(&newer)),
    )
    .unwrap();

    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.ends_with("/query") {
            encode_container_query_response(&[&newer])
        } else {
            stop(&newer)
        }
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(9);
    let mut held = HeldProjectionCitations::default();
    let rekeyed = rekey_container(
        &mut crate::sync::mutations::SyncLanePorts::new(
            &mut install.db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        ),
        crate::sync::mutations::ContainerProjectionWire::from_wire(&install.folder.current),
        None,
        &ctx,
        &mut StringMap::new(),
    );
    assert_eq!(http.requests.len(), 1, "the folder is read again");
    let sent = Repaired::new(http.requests, rekeyed.map(drop));
    let opened = install.folder_keys_the_server_opens(&sent.writes);
    assert!(opened.iter().next().is_none(), "the server has a new key");
    assert!(refused(&sent.result), "{:?}", sent.result);
}

/// The other places that take a folder, or a document in one, from the caller.
#[test]
fn a_document_or_a_citation_names_no_group_of_another_organization() {
    let (mut install, eves) = two_organizations("other-org-cited");
    read_together(&mut install, &[&eves], 0).unwrap();
    let folder = &install.folder.current;
    let document = served(&install.document_in(folder, 1), folder);
    let (ctx, db) = (install.lane.mutation_context(SIGNED_AT), &mut install.db);
    let mut http = DynamicMockHttp::new(|_: &HttpRequest| stop(folder));
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(9);
    let held = std::slice::from_ref(folder);
    let results = [
        ctx.accept_document(
            db,
            crate::sync::mutations::DocumentProjectionWire::from_wire(&document),
        ),
        recite_container(
            db,
            &mut client,
            &mut rng,
            crate::sync::mutations::ContainerProjectionWire::from_wire(folder),
            &ctx,
        )
        .map(drop),
        recite_held_descendants(
            db,
            &mut client,
            &mut rng,
            crate::sync::mutations::ContainerProjectionSliceWire::from_slice(held),
            &ctx,
        )
        .map(drop),
    ];
    assert!(results.iter().all(refused), "{results:?}");
}

/// The check relies on the organization that a folder's state names.
#[test]
fn a_folder_that_names_two_organizations_is_refused() {
    let mut install = Install::new("other-org-parts", MEMBER_GRP);
    install.read_folder();
    let (folder, ctx) = (
        &install.folder.current,
        install.lane.mutation_context(SIGNED_AT),
    );
    let verify = |folder: &Value| {
        let (signers, groups) = (ctx.signer_public_keys, ctx.group_policies);
        verify_container_writer_projection(
            crate::sync::mutations::projection_verify::ContainerProjectionWire::from_wire(folder),
            crate::sync::mutations::projection_verify::parse::ManifestBundleSliceWire::empty(),
            signers,
            groups,
        )
    };
    verify(folder).unwrap();
    for parts in [
        vec!["state"],
        vec!["manifest"],
        vec!["event/event"],
        vec!["state", "manifest", "event/event"],
    ] {
        let mut changed = folder.clone();
        let leaf = changed["path"].as_array_mut().unwrap().last_mut().unwrap();
        for part in &parts {
            let part = leaf.pointer_mut(&format!("/{part}")).unwrap();
            assert_eq!(part["organizationId"], ORG_ID);
            part["organizationId"] = json!(OTHER_ORG);
        }
        assert!(verify(&changed).is_err(), "{parts:?}");
    }
}

/// Only the database says whose a group is, not what the lane holds.
#[test]
fn a_held_policy_is_read_again_if_its_organization_is_not_known() {
    let (mut install, _) = two_organizations("other-org-held");
    let folder = install.folder.current.clone();
    let path = format!("/principals/group/{MEMBER_GRP}/policy");
    let read = |install: &mut Install| {
        install.server.requests.clear();
        read_together(install, &[&folder], usize::MAX).unwrap();
        install.server.requests.contains(&path)
    };
    assert!(read(&mut install));
    assert!(!read(&mut install));
    install.db = open_chacha_db(&install.dir, "newer.db", 0x24);
    assert!(read(&mut install));
}

/// Admins is also read to vouch for other groups, after a folder has claimed it.
#[test]
fn one_pass_takes_no_group_for_two_organizations() {
    let (mut install, _) = two_organizations("other-org-pass");
    let policy = states_of_members(&install.held);
    let (mut rng, mut held) = (TestRng(84), HeldProjectionCitations::default());
    let deps = deps_of(&mut install.lane, &mut install.db, &mut rng, &mut held);
    let mut step = GroupPolicyWarmupStep::for_targets(&deps, Vec::new());
    let mut record = |organization_id| {
        let hash = policy.state_hash.clone();
        step.record_staged_group(MEMBER_GRP, organization_id, 1, hash, policy.clone())
    };
    record(ORG_ID).unwrap();
    assert!(refused(&record(OTHER_ORG)));
    record(ORG_ID).unwrap();
}

/// A group that an administrator changed, and a folder that it can use.
fn custom_group(
    install: &mut Install,
    organization_id: &str,
    admins: &PrincipalHeadRef,
    [group, folder]: [&str; 2],
) -> Value {
    let (alice, eve) = (&install.founder, &install.eve);
    let first = init_group(&mut TestRng(81), &alice.root_signer(), group, alice);
    let second = signed_from_outside(&first, alice, eve, admins, eve);
    install
        .server
        .register_policy("group", group, &[&first, &second]);
    shared_with(install, organization_id, group, folder)
}

/// A folder of Alice's, shared with `group` as the server has it now.
fn shared_with(install: &Install, organization_id: &str, group: &str, folder: &str) -> Value {
    let mut signer = actor(&install.founder);
    signer.author.organization_id = organization_id.to_owned();
    let policy = group_ref(&install.server, group);
    let recipient = ContainerShareRecipient::Group {
        policy: &policy,
        access_level: "write",
    };
    let root = make_root_plan(&mut TestRng(82), organization_id, folder, &signer);
    let folder = &root.writer_projection;
    share_container_to(&mut SplitMixRng(83), folder, &signer, &recipient, SIGNED_AT).0
}

/// Alice needs the group's key of both states, so her device asks for it twice.
/// The replica that answers second is behind.
#[test]
fn an_older_answer_does_not_replace_the_group_that_was_read_before() {
    let mut install = Install::new("other-org-older", MEMBER_GRP);
    install.on_a_new_device();
    install.server.register_user(&install.eve);
    let [first, second] = admins_with_eve(&install, FOREIGN);
    install.server.register_policy("group", FOREIGN, &[&first]);
    let older = shared_with(&install, ORG_ID, FOREIGN, "ctr-older");
    let states = [&first, &second];
    install.server.register_policy("group", FOREIGN, &states);
    let newer = shared_with(&install, ORG_ID, FOREIGN, "ctr-newer");
    let mut asked = 0;
    let read = read_together_while(&mut install, &[&newer, &older], |server, url| {
        if url.ends_with(&format!("/principals/group/{FOREIGN}/policy")) {
            asked += 1;
            server.register_policy("group", FOREIGN, &states[..3 - asked]);
        }
    });
    assert_eq!(asked, 2);
    read.unwrap();
    let held = install.lane.group_policies().get(FOREIGN);
    assert_eq!(held.map(|it| it.version), Some(2));
    assert_eq!(install.checkpoint(FOREIGN), Some(2));
    assert!(taken(&mut install, "ctr-older"));
}

/// Alice founded both, Eve is an administrator of both, and each has a group of
/// its own.
#[test]
fn honest_folders_of_two_organizations_are_read_together() {
    let mut install = Install::new("other-org-honest", MEMBER_GRP);
    install.on_a_new_device();
    install.server.register_user(&install.eve);
    let mut folders = Vec::new();
    for (organization_id, admins_id, names) in [
        (ORG_ID, ADMIN_GRP, ["group-one", "ctr-one"]),
        (OTHER_ORG, FOREIGN, ["group-two", "ctr-two"]),
    ] {
        let [first, with_eve] = admins_with_eve(&install, admins_id);
        let heads = [&with_eve.head, &install.held.head];
        let directory = founded_by(&install.founder, organization_id, heads);
        let server = &mut install.server;
        server.register_policy("group", admins_id, &[&first, &with_eve]);
        server.register_policy("organization", organization_id, &[&directory]);
        folders.push(custom_group(
            &mut install,
            organization_id,
            &with_eve.head,
            names,
        ));
    }
    read_together(&mut install, &[&folders[0], &folders[1]], 0).unwrap();
    assert!(taken(&mut install, "ctr-two"));
    for group in ["group-one", "group-two"] {
        assert_eq!(install.checkpoint(group), Some(2));
    }
    assert_eq!(install.reported(), [""; 0]);
}
