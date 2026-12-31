//! New root folders of an organization that somebody else founded.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::admin::tests::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin::tests::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, EVE, MEMBER_GRP, MockRosterHttp, ORG_ID, RosterUser, init_group,
};
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, share_container_at,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{assert_refused, folder_in};
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_root_plan, signer_keys_for,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::folder_key_currency::new_document::extract_target_container;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::root_founders::{Founders, check_organization};
use crate::sync::runner::executor_doc_ops::{
    SignedDocumentCreatePlan, build_document_create_plan_with_id,
};
use crate::sync::step_recipient_refresh_fixtures::{Repaired, read_folders, share_from_the_page};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::trust::organization_admins_directory_tests::OTHER_ORG;
use crate::sync::trust::organization_admins_folder_fixtures::served;
use crate::sync::trust::organization_admins_tests::{actor, founded_by};
use crate::sync::trust::served_organization::ServedProjectionRef;

const WORK: &str = "ctr-work";
const PLANS: &str = "ctr-plans";
const NOTES: &str = "ctr-notes";
const CLUB: &str = "ctr-club";
const DUES: &str = "ctr-dues";

/// How the server answers a request for an organization's policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Policies {
    Served,
    Offline,
    Status(u16),
    /// With this code.
    Forbidden(&'static str),
}

const FAILURES: [Policies; 4] = [
    Policies::Offline,
    Policies::Status(503),
    Policies::Status(403),
    Policies::Status(404),
];

/// Alice's new device. Carol founded [`ORG_ID`] and [`OTHER_ORG`].
struct Device {
    db: NativeSqliteConnection,
    lane: DefaultSyncLaneExecutor,
    server: MockRosterHttp,
    alice: UserActor,
    carol: UserActor,
    eve: UserActor,
    people: [RosterUser; 3],
    /// Every request for an organization's policy.
    asked: Vec<String>,
    _dir: TempTestDir,
}

/// Answers for `roster`, except that `policies` decides about organizations.
struct Server<'a> {
    roster: &'a mut MockRosterHttp,
    folders: &'a [&'a Value],
    policies: Policies,
    asked: &'a mut Vec<String>,
    writes: Vec<String>,
}

impl HttpPort for Server<'_> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method != HttpMethod::Get {
            if request.url.ends_with("/writer-projections/query") {
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                let ids = body["containerIds"].as_array().unwrap().clone();
                let wanted = |it: &&&Value| ids.contains(&it["containerId"]);
                let found: Vec<&Value> = self.folders.iter().filter(wanted).copied().collect();
                return Ok(encode_container_query_response(&found));
            }
            self.writes.push(request.url.clone());
            return Ok(json_resp(500, &json!({ "error": "kept what it was sent" })));
        }
        if request.url.contains("/principals/organization/") {
            self.asked.push(request.url.clone());
            match self.policies {
                Policies::Served => {}
                Policies::Offline => return Err(PortError::Network("offline".to_owned())),
                Policies::Status(status) => {
                    return Ok(json_resp(status, &json!({ "error": "not now" })));
                }
                Policies::Forbidden(code) => {
                    let body = json!({ "error": "not like this", "code": code });
                    return Ok(json_resp(403, &body));
                }
            }
        }
        self.roster.send(request)
    }
}

impl Device {
    fn new(name: &str) -> Self {
        let mut rng = TestRng(91);
        let people = [ALICE, CAROL, EVE].map(|id| RosterUser::create(&mut rng, id));
        let mut server = MockRosterHttp::new();
        for person in &people {
            server.register_user(person);
        }
        let [alice, carol, eve] = [0, 1, 2].map(|nth: usize| actor(&people[nth]));
        let dir = TempTestDir::new(name);
        let mut device = Self {
            db: open_chacha_db(&dir, "engine.db", 0x41),
            lane: lane_of(&alice),
            server,
            alice,
            carol,
            eve,
            people,
            asked: Vec::new(),
            _dir: dir,
        };
        device.serve_founder(ORG_ID, 1);
        device.serve_founder(OTHER_ORG, 1);
        device.start_again();
        device
    }

    /// The server's policy of `organization_id` has `nth` of the people as founder.
    fn serve_founder(&mut self, organization_id: &str, nth: usize) {
        let mut rng = TestRng(92);
        let founder = &self.people[nth];
        let [admins, members] = [ADMIN_GRP, MEMBER_GRP]
            .map(|id| init_group(&mut rng, &founder.root_signer(), id, founder));
        let policy = founded_by(founder, organization_id, [&admins.head, &members.head]);
        self.server
            .register_policy("organization", organization_id, &[&policy]);
    }

    /// The app starts again with the same database. The page warmed the keys.
    fn start_again(&mut self) {
        self.lane = lane_of(&self.alice);
        self.lane.register_user_target(self.alice.target.clone());
    }

    /// A root folder that `signer` made and shared with Alice.
    fn root_by(&self, signer: &UserActor, organization_id: &str, id: &str) -> Value {
        root_shared_with(&self.alice, signer, organization_id, id)
    }

    /// The lane reads `folders` in one request, the first as its target.
    fn read(&mut self, folders: &[&Value], policies: Policies) -> Result<(), SyncError> {
        let mut http = Server {
            roster: &mut self.server,
            folders,
            policies,
            asked: &mut self.asked,
            writes: Vec::new(),
        };
        read_folders(&mut self.lane, &mut self.db, &mut http, folders)
    }

    /// The page holds `folder` and shares it with Eve. Returns the requests that
    /// would have changed something.
    fn share(&mut self, folder: &Value, policies: Policies) -> (Vec<String>, Repaired) {
        for (identity, key) in signer_keys_for(&[&self.alice, &self.carol, &self.eve]) {
            self.lane
                .register_trusted_signer_key(identity, key)
                .unwrap();
        }
        let recipient = ContainerShareRecipient::User {
            target: &self.eve.target,
            access_level: "read",
        };
        let folders = [folder];
        let mut http = Server {
            roster: &mut self.server,
            folders: &folders,
            policies,
            asked: &mut self.asked,
            writes: Vec::new(),
        };
        let (lane, db) = (&mut self.lane, &mut self.db);
        let result = share_from_the_page(lane, db, &mut http, folder, &recipient);
        (http.writes, Repaired::new(Vec::new(), result))
    }

    /// What the rule says of `projection` with the policies that are stored.
    fn judge(&mut self, projection: &Value) -> Result<(), SyncError> {
        let founders = Founders::known_to(&self.alice.author, false);
        check_organization(
            &mut self.db,
            &founders,
            ServedProjectionRef::from_wire(projection),
        )
    }

    fn knows(&mut self, organization_id: &str, id: &str) -> bool {
        let db = &mut self.db;
        get_access_manifest_checkpoint(db, "container", organization_id, id)
            .unwrap()
            .is_some()
    }

    fn incidents(&mut self) -> usize {
        list_security_incidents(&mut self.db, 10).unwrap().len()
    }
}

fn root_shared_with(
    alice: &UserActor,
    signer: &UserActor,
    organization_id: &str,
    id: &str,
) -> Value {
    let mut signer = UserActor {
        author: signer.author.clone(),
        target: signer.target.clone(),
        kem_sk: signer.kem_sk.clone(),
    };
    organization_id.clone_into(&mut signer.author.organization_id);
    let root = make_root_plan(&mut TestRng(93), organization_id, id, &signer).writer_projection;
    if signer.author.signer_user_id == alice.author.signer_user_id {
        return root;
    }
    let rng = &mut SplitMixRng(94);
    share_container_at(rng, &root, &signer, alice, "admin", SIGNED_AT).0
}

/// One read for all folders of an organization, and none once they are known.
#[test]
fn a_colleagues_root_folders_cost_one_read_for_their_organization() {
    let mut device = Device::new("founder-cost");
    let folders = [WORK, PLANS, NOTES].map(|id| device.root_by(&device.carol, ORG_ID, id));
    let [work, plans, notes] = &folders;
    device
        .read(&[work, plans, notes], Policies::Served)
        .unwrap();
    for id in [WORK, PLANS, NOTES] {
        assert!(device.knows(ORG_ID, id), "{id}");
    }
    assert_eq!(device.asked.len(), 1, "{:?}", device.asked);

    device.start_again();
    device
        .read(&[work, plans, notes], Policies::Offline)
        .unwrap();
    // Nor does another root of the same organization.
    let later = device.root_by(&device.carol, ORG_ID, CLUB);
    device.read(&[&later], Policies::Offline).unwrap();
    assert!(device.knows(ORG_ID, CLUB));
    assert_eq!(device.asked.len(), 1, "{:?}", device.asked);
    assert_eq!(device.incidents(), 0);
}

/// The other folders of the request are taken, whichever is asked for first.
#[test]
fn a_root_that_a_stranger_made_in_the_organization_is_refused_alone() {
    let mut device = Device::new("founder-stranger");
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    let made_up = device.root_by(&device.eve, ORG_ID, PLANS);
    let club = device.root_by(&device.carol, OTHER_ORG, CLUB);
    device
        .read(&[&work, &made_up, &club], Policies::Served)
        .unwrap();
    assert!(device.knows(ORG_ID, WORK) && device.knows(OTHER_ORG, CLUB));
    assert!(!device.knows(ORG_ID, PLANS));
    // The policies that the true folders needed are kept.
    for (organization_id, id) in [(ORG_ID, NOTES), (OTHER_ORG, DUES)] {
        let later = device.root_by(&device.carol, organization_id, id);
        device.read(&[&later], Policies::Offline).unwrap();
    }

    let read = device.read(&[&made_up, &work], Policies::Served);
    assert_refused("made up", read, KeyingVerificationCode::SignerMismatch);
    assert!(!device.knows(ORG_ID, PLANS));
    assert!(device.incidents() > 0);
}

/// A folder in the stranger's root is refused like the root itself.
#[test]
fn a_folder_below_a_made_up_root_is_refused() {
    let mut device = Device::new("founder-below");
    let eves = make_root_plan(&mut TestRng(93), ORG_ID, PLANS, &device.eve).writer_projection;
    let below = folder_in(&mut SplitMixRng(95), &eves, NOTES, &device.eve);
    let (below, _) = share_container_at(
        &mut SplitMixRng(96),
        &below,
        &device.eve,
        &device.alice,
        "write",
        SIGNED_AT,
    );
    let read = device.read(&[&below], Policies::Served);
    assert_refused("below", read, KeyingVerificationCode::SignerMismatch);
    assert!(!device.knows(ORG_ID, NOTES) && !device.knows(ORG_ID, PLANS));
}

/// A document that Alice made in [`WORK`].
fn document_in(device: &Device, work: &Value) -> SignedDocumentCreatePlan {
    build_document_create_plan_with_id(
        &mut SplitMixRng(97),
        &device.alice.author,
        WORK,
        &extract_target_container(work).unwrap(),
        None,
        SIGNED_AT,
    )
    .unwrap()
}

/// Alice's document in Carol's [`WORK`], which Alice's device knows. The server
/// says that it is in `other` as well, which this user need not be able to open.
fn document_linked_to(device: &mut Device, other: &Value) -> Value {
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    device.read(&[&work], Policies::Served).unwrap();
    let mut document = served(&document_in(device, &work), &work);
    document["linkedContainerPublicPaths"] = json!([{
        "containerId": other["containerId"], "containerKeyEpoch": 1, "path": other["path"],
    }]);
    document
}

/// The server adds its own root to the linked folders of a real document.
#[test]
fn a_made_up_root_among_the_linked_folders_of_a_document_is_refused() {
    for (nth, taken) in [(1, true), (2, false)] {
        let mut device = Device::new("founder-linked");
        let signer = actor(&device.people[nth]);
        let other = make_root_plan(&mut TestRng(93), ORG_ID, PLANS, &signer).writer_projection;
        let document = document_linked_to(&mut device, &other);
        let accepted = device.judge(&document);
        if taken {
            accepted.unwrap();
        } else {
            let code = KeyingVerificationCode::SignerMismatch;
            assert_refused("linked", accepted, code);
        }
    }
}

/// The folder waits. Nothing is reported or stored, and no other folder waits with it.
#[test]
fn a_folder_waits_while_the_policy_cannot_be_read() {
    for policies in FAILURES {
        let mut device = Device::new("founder-unread");
        let work = device.root_by(&device.carol, ORG_ID, WORK);
        let own = device.root_by(&device.alice, OTHER_ORG, CLUB);
        let read = device.read(&[&work, &own], policies);
        let err = read.unwrap_err();
        assert!(err.is_transient_failure(), "{policies:?}: {err:?}");
        assert!(!device.knows(ORG_ID, WORK), "{policies:?}");
        device.read(&[&own, &work], policies).unwrap();
        assert!(device.knows(OTHER_ORG, CLUB), "{policies:?}");
        assert!(!device.knows(ORG_ID, WORK), "{policies:?}");
        assert_eq!(device.incidents(), 0, "{policies:?}");

        device.read(&[&work], Policies::Served).unwrap();
        assert!(device.knows(ORG_ID, WORK), "{policies:?}");
        assert_eq!(device.incidents(), 0, "{policies:?}");
    }
}

/// Alice's own root folders work offline on a new device.
#[test]
fn an_own_root_folder_needs_no_policy() {
    let mut device = Device::new("founder-own");
    let own = device.root_by(&device.alice, ORG_ID, WORK);
    device.read(&[&own], Policies::Offline).unwrap();
    assert!(device.knows(ORG_ID, WORK));
    assert!(device.asked.is_empty(), "{:?}", device.asked);
}

/// The server answers with keys of its own for Alice's user ID.
#[test]
fn a_root_with_the_own_user_id_and_another_key_is_not_an_own_one() {
    for knows_herself in [false, true] {
        let mut device = Device::new("founder-false-self");
        let mut false_alice = actor(&device.people[2]);
        ALICE.clone_into(&mut false_alice.author.signer_user_id);
        ALICE.clone_into(&mut false_alice.target.user_id);
        let mut identity = device.people[2].identity_response();
        identity["userId"] = json!(ALICE);
        let _ = device.server.identities.insert(ALICE.to_owned(), identity);
        if knows_herself {
            let own = device.people[0].pin(IdentityPinProvenance::SelfPin);
            let _ = upsert_trusted_user_identity_pin(&mut device.db, &own).unwrap();
        }
        let root = make_root_plan(&mut TestRng(93), ORG_ID, WORK, &false_alice).writer_projection;
        let _ = device.read(&[&root], Policies::Served).unwrap_err();
        assert!(!device.knows(ORG_ID, WORK), "{knows_herself}");
    }
}

/// Somebody who reads the organization's policy cannot tell that the server made
/// it up with the root, if this device has seen neither. This is the limit of the
/// rule. Once the device has the real policy, the same root is refused.
#[test]
fn limit_a_made_up_policy_vouches_for_the_same_strangers_root_on_a_new_device() {
    let mut device = Device::new("founder-limit");
    let made_up = device.root_by(&device.eve, ORG_ID, PLANS);
    device.serve_founder(ORG_ID, 2);
    device.read(&[&made_up], Policies::Served).unwrap();
    assert!(device.knows(ORG_ID, PLANS));

    let mut device = Device::new("founder-limit-known");
    let work = device.root_by(&device.carol, ORG_ID, WORK);
    device.read(&[&work], Policies::Served).unwrap();
    device.serve_founder(ORG_ID, 2);
    let read = device.read(&[&made_up], Policies::Served);
    assert_refused("known", read, KeyingVerificationCode::SignerMismatch);
}

/// The page loaded a folder that no sync pass has read, and shares it at once.
#[test]
fn a_change_reads_the_policy_once_for_a_folder_that_is_new_here() {
    let mut device = Device::new("founder-page");
    let folders = [WORK, PLANS].map(|id| device.root_by(&device.carol, ORG_ID, id));
    for (nth, folder) in folders.iter().enumerate() {
        let (writes, sent) = device.share(folder, Policies::Served);
        assert_eq!(writes.len(), 1, "{nth}: {:?}", sent.result);
        assert!(writes[0].ends_with("/share"), "{writes:?}");
        assert_eq!(device.asked.len(), 1, "{nth}: {:?}", device.asked);
    }
    let (writes, _) = device.share(&folders[0], Policies::Offline);
    assert_eq!((writes.len(), device.asked.len()), (1, 1));
    assert_eq!(device.incidents(), 0);
}

#[test]
fn a_change_to_an_own_folder_that_is_new_here_reads_no_policy() {
    let mut device = Device::new("founder-page-own");
    let own = device.root_by(&device.alice, ORG_ID, WORK);
    let (writes, sent) = device.share(&own, Policies::Offline);
    assert_eq!(writes.len(), 1, "{:?}", sent.result);
    assert!(device.asked.is_empty(), "{:?}", device.asked);
}

/// Like any request that did not get through, so that a queued change stays queued.
#[test]
fn a_change_is_not_sent_while_the_policy_cannot_be_read() {
    for policies in FAILURES {
        let mut device = Device::new("founder-page-unread");
        let work = device.root_by(&device.carol, ORG_ID, WORK);
        let (writes, sent) = device.share(&work, policies);
        let err = sent.result.unwrap_err();
        assert!(writes.is_empty(), "{policies:?}: {writes:?}");
        assert!(err.is_transient_failure(), "{policies:?}: {err:?}");
        assert!(!device.knows(ORG_ID, WORK), "{policies:?}");
        assert_eq!(device.incidents(), 0, "{policies:?}");
        let (writes, sent) = device.share(&work, Policies::Served);
        assert_eq!(writes.len(), 1, "{policies:?}: {:?}", sent.result);
    }
}

#[test]
fn a_change_to_a_made_up_root_is_not_sent() {
    let mut device = Device::new("founder-page-stranger");
    let made_up = device.root_by(&device.eve, ORG_ID, PLANS);
    let (writes, sent) = device.share(&made_up, Policies::Served);
    assert!(writes.is_empty(), "{writes:?}");
    let code = KeyingVerificationCode::SignerMismatch;
    assert_refused("made up", sent.result, code);
    assert!(!device.knows(ORG_ID, PLANS));
}

#[path = "root_founders_account_tests.rs"]
mod root_founders_account_tests;

#[path = "root_founders_behind_tests.rs"]
mod root_founders_behind_tests;

#[path = "root_founders_copies_tests.rs"]
mod root_founders_copies_tests;

#[path = "root_founders_devices_tests.rs"]
mod root_founders_devices_tests;

#[path = "root_founders_push_tests.rs"]
mod root_founders_push_tests;

#[path = "root_founders_restored_tests.rs"]
mod root_founders_restored_tests;

#[path = "root_founders_shown_tests.rs"]
mod root_founders_shown_tests;
